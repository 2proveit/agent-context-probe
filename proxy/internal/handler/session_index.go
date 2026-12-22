package handler

import (
	"encoding/json"
	"fmt"
	"hash/fnv"
	"runtime"
	"sort"
	"sync"

	"github.com/seifghazi/claude-code-monitor/internal/model"
)

// sessionIndex arranges sessions into trees without loading payloads. Linking a
// task call to its subagent needs the parent, sibling, and descendant sessions
// but never an unrelated one, so each connected component can be loaded and
// built on its own.
type sessionIndex struct {
	groups map[string]*sessionGroup
	// related holds the direct parent and children of each session.
	related map[string][]string
	// sizes holds the stored body and response sizes of each request.
	sizes map[string][2]int64
}

func (h *Handler) loadSessionIndex(modelFilter, headerFilter, sinceFilter string) (*sessionIndex, error) {
	entries, err := h.storageService.GetRequestIndex(modelFilter, headerFilter, sinceFilter)
	if err != nil {
		return nil, err
	}
	parents, err := h.loadCapturedParents(entries)
	if err != nil {
		return nil, err
	}

	index := &sessionIndex{
		related: make(map[string][]string),
		sizes:   make(map[string][2]int64, len(entries)),
	}
	requests := make([]model.RequestLog, len(entries))
	for i, entry := range entries {
		requests[i] = model.RequestLog{
			RequestID: entry.RequestID,
			Timestamp: entry.Timestamp,
			Endpoint:  entry.Endpoint,
			Headers:   entry.Headers,
		}
		if parentID := parents[entry.RequestID]; parentID != "" {
			requests[i].Body = map[string]interface{}{
				"_capture": map[string]interface{}{deepSeekHarnessParentCaptureKey: parentID},
			}
		}
		index.sizes[entry.RequestID] = [2]int64{entry.BodyBytes, entry.ResponseBytes}
	}
	index.groups = assignSessions(h.options.SessionManifest, requests)
	// Relate sessions before cycles are broken: rebuilding a component must see
	// the whole cycle to break it the same way.
	for id, group := range index.groups {
		if parentID := group.summary.ParentSessionID; index.groups[parentID] != nil && parentID != id {
			index.related[id] = append(index.related[id], parentID)
			index.related[parentID] = append(index.related[parentID], id)
		}
	}
	discardSessionParentCycles(index.groups)
	return index, nil
}

// roots returns every root session, most recently active first.
func (index *sessionIndex) roots() []string {
	roots := make([]string, 0, len(index.groups))
	for id, group := range index.groups {
		if index.groups[group.summary.ParentSessionID] == nil {
			roots = append(roots, id)
		}
	}
	last := func(id string) model.RequestLog {
		requests := index.groups[id].requests
		return requests[len(requests)-1]
	}
	sort.Slice(roots, func(i, j int) bool {
		return requestPrecedes(last(roots[j]), last(roots[i]))
	})
	return roots
}

// requestIDs returns the requests of every session connected to sessionID, in a
// stable order.
func (index *sessionIndex) requestIDs(sessionID string) []string {
	if index.groups[sessionID] == nil {
		return nil
	}
	var ids []string
	visited := map[string]bool{sessionID: true}
	for pending := []string{sessionID}; len(pending) > 0; {
		id := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		for _, request := range index.groups[id].requests {
			ids = append(ids, request.RequestID)
		}
		for _, relatedID := range index.related[id] {
			if !visited[relatedID] {
				visited[relatedID] = true
				pending = append(pending, relatedID)
			}
		}
	}
	sort.Strings(ids)
	return ids
}

// fingerprint changes whenever a request joins or leaves the tree or receives
// its response. Request bodies are never rewritten.
func (index *sessionIndex) fingerprint(rootID string) string {
	hash := fnv.New128a()
	for _, id := range index.requestIDs(rootID) {
		fmt.Fprintf(hash, "%q %v\n", id, index.sizes[id])
	}
	return rootID + "\x00" + string(hash.Sum(nil))
}

// loadRequests loads requests prepared for display in chronological order,
// together with the deltas between consecutive bodies of a session.
func (h *Handler) loadRequests(ids []string) ([]model.RequestLog, map[string]*bodyDelta, error) {
	stored, err := h.storageService.GetRequestsByIDs(ids)
	if err != nil {
		return nil, nil, err
	}
	requests := make([]model.RequestLog, 0, len(stored))
	for _, request := range stored {
		h.enrichOpenAIRequestForDisplay(request)
		requests = append(requests, *request)
	}
	requests, deltas := decodeSessionBodies(h.options.SessionManifest, requests)
	return requests, deltas, nil
}

func (h *Handler) loadSessionGroups(index *sessionIndex, sessionID string) (map[string]*sessionGroup, map[string]*bodyDelta, error) {
	requests, deltas, err := h.loadRequests(index.requestIDs(sessionID))
	if err != nil {
		return nil, nil, err
	}
	_, groups := buildSessionGroups(h.options.SessionManifest, requests)
	return groups, deltas, nil
}

// capturedParentBatchSize bounds how many payloads are held in memory, and how
// long captures wait for the shared database connection, during a lookup.
const capturedParentBatchSize = 50

// capturedParentCache remembers the parent session recorded inside DeepSeek
// Harness request bodies, keyed by request ID. Bodies never change, so each is
// read at most once; requests without a parent are remembered as "".
type capturedParentCache struct {
	mu      sync.Mutex
	parents map[string]string
}

func (cache *capturedParentCache) clear() {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.parents = nil
}

// loadCapturedParents returns the parents recorded in the bodies of entries.
// Only Harness requests can have one, and only when their headers do not already
// name a parent.
func (h *Handler) loadCapturedParents(entries []model.RequestIndexEntry) (map[string]string, error) {
	parents := make(map[string]string)
	var missing []string
	cache := &h.capturedParents
	cache.mu.Lock()
	for _, entry := range entries {
		request := model.RequestLog{RequestID: entry.RequestID, Endpoint: entry.Endpoint, Headers: entry.Headers}
		if entry.Endpoint != "/v1/messages" || firstHeader(entry.Headers, deepSeekHarnessSessionHeader) == "" || requestParentSessionID(request, "") != "" {
			continue
		}
		if parentID, known := cache.parents[entry.RequestID]; known {
			parents[entry.RequestID] = parentID
		} else {
			missing = append(missing, entry.RequestID)
		}
	}
	cache.mu.Unlock()

	for len(missing) > 0 {
		batch := missing
		if len(batch) > capturedParentBatchSize {
			batch = batch[:capturedParentBatchSize]
		}
		missing = missing[len(batch):]
		stored, err := h.storageService.GetRequestsByIDs(batch)
		if err != nil {
			return nil, err
		}
		cache.mu.Lock()
		if cache.parents == nil {
			cache.parents = make(map[string]string)
		}
		for _, request := range stored {
			raw, _ := request.Body.(json.RawMessage)
			parentID := capturedParent(string(raw))
			parents[request.RequestID] = parentID
			cache.parents[request.RequestID] = parentID
		}
		cache.mu.Unlock()
	}
	return parents, nil
}

func capturedParent(body string) string {
	fields, ok := splitJSONObject(body)
	if !ok {
		var root map[string]interface{}
		_ = json.Unmarshal([]byte(body), &root)
		return stringValue(objectValue(root["_capture"])[deepSeekHarnessParentCaptureKey])
	}
	return stringValue(objectFromRaw(json.RawMessage(fields["_capture"]))[deepSeekHarnessParentCaptureKey])
}

// maxCachedSummaries bounds the cache; summaries are small compared with the
// payloads they are derived from.
const maxCachedSummaries = 1000

// maxSummaryWorkers limits how many session trees are held in memory at once.
const maxSummaryWorkers = 4

// sessionSummaryCache keeps computed root summaries by tree fingerprint. Cached
// summaries are shared between responses and must not be modified.
type sessionSummaryCache struct {
	mu      sync.Mutex
	entries map[string]*sessionSummary
}

func (cache *sessionSummaryCache) get(key string) *sessionSummary {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	return cache.entries[key]
}

func (cache *sessionSummaryCache) clear() {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.entries = nil
}

func (cache *sessionSummaryCache) put(key string, summary *sessionSummary) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if cache.entries == nil {
		cache.entries = make(map[string]*sessionSummary)
	}
	for stale := range cache.entries {
		if len(cache.entries) < maxCachedSummaries {
			break
		}
		delete(cache.entries, stale)
	}
	cache.entries[key] = summary
}

// sessionSummaries returns the summary of each root session in order, loading
// only the trees that changed since they were last summarized.
func (h *Handler) sessionSummaries(index *sessionIndex, roots []string) ([]*sessionSummary, error) {
	summaries := make([]*sessionSummary, len(roots))
	keys := make([]string, len(roots))
	var missing []int
	for i, rootID := range roots {
		keys[i] = index.fingerprint(rootID)
		if summaries[i] = h.summaryCache.get(keys[i]); summaries[i] == nil {
			missing = append(missing, i)
		}
	}

	workers := runtime.GOMAXPROCS(0)
	if workers > maxSummaryWorkers {
		workers = maxSummaryWorkers
	}
	if workers > len(missing) {
		workers = len(missing)
	}
	jobs := make(chan int, len(missing))
	for _, i := range missing {
		jobs <- i
	}
	close(jobs)
	errs := make([]error, workers)
	var wait sync.WaitGroup
	for worker := 0; worker < workers; worker++ {
		wait.Add(1)
		go func(worker int) {
			defer wait.Done()
			for i := range jobs {
				groups, _, err := h.loadSessionGroups(index, roots[i])
				if err != nil {
					errs[worker] = err
					return
				}
				if group := groups[roots[i]]; group != nil {
					summaries[i] = group.summary
					h.summaryCache.put(keys[i], group.summary)
				}
			}
		}(worker)
	}
	wait.Wait()
	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}

	// A tree has no summary when it was cleared meanwhile or is unreadable.
	available := make([]*sessionSummary, 0, len(summaries))
	for _, summary := range summaries {
		if summary != nil {
			available = append(available, summary)
		}
	}
	return available, nil
}
