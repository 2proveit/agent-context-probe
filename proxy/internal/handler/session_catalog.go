package handler

import (
	"context"
	"errors"
	"slices"
	"sort"
	"strconv"
	"sync"

	"github.com/seifghazi/claude-code-monitor/internal/model"
	"github.com/seifghazi/claude-code-monitor/internal/service"
)

type sessionFilters struct{ model, header, since string }
type sessionQuery struct {
	filters      sessionFilters
	id, revision string
	page, limit  int
}
type memberVersion struct {
	id       string
	revision int64
}
type sessionFamily struct {
	root      *sessionSummary
	members   []memberVersion
	summaries map[string]*sessionSummary
}
type sessionCatalog struct {
	filters   sessionFilters
	revision  int64
	roots     []*sessionFamily
	bySession map[string]*sessionFamily
	parents   map[string]string
	requests  map[string][]memberVersion
}
type sessionCache struct {
	sync.Mutex
	all, filtered *sessionCatalog
}

// Build only topology from the narrow membership rows. Full grouping (usage,
// historical calls and task results) is independent for each resolved root.
func indexSessionMembers(members []service.SessionMember, manifest *SessionManifest, previous *sessionCatalog) *sessionCatalog {
	sort.Slice(members, func(i, j int) bool {
		a, b := members[i], members[j]
		c := compareTimestamps(a.Timestamp, b.Timestamp)
		return c < 0 || (c == 0 && a.ID < b.ID)
	})
	groups := map[string]*sessionGroup{}
	requests := map[string][]memberVersion{}
	for _, m := range members {
		req := model.RequestLog{RequestID: m.ID, Endpoint: m.Endpoint, Headers: m.Headers}
		id := resolvedSessionID(req, manifest)
		g := groups[id]
		if g == nil {
			g = &sessionGroup{summary: &sessionSummary{SessionID: id}}
			groups[id] = g
		}
		if g.summary.ParentSessionID == "" {
			g.summary.ParentSessionID = parentFromMetadata(m.Headers, m.Endpoint, id, m.CaptureParent)
		}
		g.summary.LastTimestamp = m.Timestamp
		requests[id] = append(requests[id], memberVersion{m.ID, m.Revision})
	}
	for id, g := range groups {
		if g.summary.ParentSessionID == "" && manifest != nil {
			g.summary.ParentSessionID = manifest.parentBySession[id]
		}
	}
	discardSessionParentCycles(groups)
	c := &sessionCatalog{requests: requests, bySession: map[string]*sessionFamily{}, parents: map[string]string{}}
	children := map[string][]string{}
	for id, g := range groups {
		parent := g.summary.ParentSessionID
		c.parents[id] = parent
		if groups[parent] == nil {
			c.roots = append(c.roots, &sessionFamily{root: g.summary})
		} else {
			children[parent] = append(children[parent], id)
		}
	}
	var add func(*sessionFamily, string)
	add = func(f *sessionFamily, id string) {
		c.bySession[id] = f
		f.members = append(f.members, requests[id]...)
		sort.Strings(children[id])
		for _, child := range children[id] {
			add(f, child)
		}
	}
	for _, f := range c.roots {
		id := f.root.SessionID
		add(f, id)
		if previous != nil {
			old := previous.bySession[id]
			if old != nil && old.root.SessionID == id && slices.Equal(old.members, f.members) && previous.parents[id] == c.parents[id] {
				f.summaries = old.summaries
			}
		}
	}
	sort.Slice(c.roots, func(i, j int) bool { return rootBefore(c.roots[i].root, c.roots[j].root) })
	return c
}

func (h *Handler) catalogFor(view *service.SessionRead, filters sessionFilters) (*sessionCatalog, error) {
	slot := &h.sessionCache.all
	if filters != (sessionFilters{model: "all"}) {
		slot = &h.sessionCache.filtered
	}
	previous := *slot
	if previous != nil && previous.filters != filters {
		previous = nil
	}
	if previous != nil && previous.revision == view.Revision {
		return previous, nil
	}
	// Response completion and grading change summaries without changing any
	// memberships. Keep the resolved topology and invalidate affected roots.
	if previous != nil && previous.revision >= view.MembershipRevision {
		changed, err := view.ChangedPayloads(previous.revision)
		if err != nil {
			return nil, err
		}
		for _, family := range previous.roots {
			for i, member := range family.members {
				if revision, ok := changed[member.id]; ok {
					family.members[i].revision = revision
					family.summaries = nil
				}
			}
		}
		previous.revision = view.Revision
		return previous, nil
	}
	members, err := view.Members(filters.model, filters.header, filters.since)
	if err != nil {
		return nil, err
	}
	catalog := indexSessionMembers(members, h.options.SessionManifest, previous)
	catalog.revision = view.Revision
	catalog.filters = filters
	*slot = catalog
	return catalog, nil
}

func (c *sessionCatalog) page(q sessionQuery) ([]*sessionFamily, bool) {
	total := len(c.roots)
	start := total
	if q.page-1 <= total/q.limit {
		start = (q.page - 1) * q.limit
	}
	end := start + min(q.limit, total-start)
	reset := q.revision != "" && q.revision != strconv.FormatInt(c.revision, 10)
	if reset {
		start = 0
	}
	return c.roots[start:end], reset
}

func (c *sessionCatalog) subtreeIDs(node *sessionSummary, ids []string) []string {
	for _, r := range c.requests[node.SessionID] {
		ids = append(ids, r.id)
	}
	for _, child := range node.Children {
		ids = c.subtreeIDs(child, ids)
	}
	return ids
}

func (h *Handler) readSessions(ctx context.Context, q sessionQuery) (interface{}, error) {
	h.sessionCache.Lock()
	defer h.sessionCache.Unlock()
	var catalog *sessionCatalog
	var page []*sessionFamily
	var cachedDetail *sessionSummary
	var rows []*model.RequestLog
	reset := false
	err := h.storageService.WithSessionRead(ctx, func(view *service.SessionRead) error {
		var err error
		catalog, err = h.catalogFor(view, q.filters)
		if err != nil {
			return err
		}
		if q.id != "" {
			if family := catalog.bySession[q.id]; family != nil {
				page = []*sessionFamily{family}
				cachedDetail = family.summaries[q.id]
			}
		} else {
			page, reset = catalog.page(q)
		}
		var ids []string
		if cachedDetail != nil {
			ids = catalog.subtreeIDs(cachedDetail, ids)
		}
		for _, family := range page {
			if family.summaries == nil {
				for _, m := range family.members {
					ids = append(ids, m.id)
				}
			}
		}
		rows, err = view.Requests(ids)
		if err == nil && len(rows) != len(ids) {
			return errors.New("session membership and request rows disagree")
		}
		return err
	})
	if err != nil {
		return nil, err
	}

	// Release the SQLite read transaction before parsing responses or writing HTTP.
	if cachedDetail != nil {
		byID := make(map[string]*model.RequestLog, len(rows))
		for _, req := range rows {
			h.enrichOpenAIRequestForDisplay(req)
			byID[req.RequestID] = req
		}
		detail := detailWithRequests(cachedDetail, func(id string) []model.RequestLog {
			members := catalog.requests[id]
			requests := make([]model.RequestLog, 0, len(members))
			for _, m := range members {
				requests = append(requests, *byID[m.id])
			}
			return requests
		})
		return map[string]interface{}{"session": detail}, nil
	}
	byFamily := make(map[*sessionFamily][]model.RequestLog)
	for _, req := range rows {
		h.enrichOpenAIRequestForDisplay(req)
		f := catalog.bySession[resolvedSessionID(*req, h.options.SessionManifest)]
		byFamily[f] = append(byFamily[f], *req)
	}
	summaries := make([]*sessionSummary, 0, len(page))
	for _, family := range page {
		if records := byFamily[family]; len(records) > 0 {
			_, groups := buildSessionGroupsForCatalog(h.options.SessionManifest, records, catalog.parents)
			family.summaries = make(map[string]*sessionSummary, len(groups))
			for id, group := range groups {
				family.summaries[id] = group.summary
			}
			if q.id != "" {
				return map[string]interface{}{"session": buildSessionDetail(groups[q.id], groups)}, nil
			}
		}
		summaries = append(summaries, family.summaries[family.root.SessionID])
	}
	if q.id != "" {
		return nil, nil
	}
	return map[string]interface{}{"sessions": summaries, "total": len(catalog.roots), "revision": strconv.FormatInt(catalog.revision, 10), "reset": reset}, nil
}
