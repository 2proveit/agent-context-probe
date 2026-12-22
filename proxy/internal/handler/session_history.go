package handler

import (
	"encoding/json"
	"sort"
	"strings"

	"github.com/seifghazi/claude-code-monitor/internal/model"
)

// Agents resend the whole conversation on every step, so consecutive request
// bodies in a session are mostly identical. The helpers below exploit that to
// decode each shared value once and, on request, to send it once.

// bodyBase describes the parts of a request body that were omitted because they
// equal the body of the previous request in the same session.
type bodyBase struct {
	// RequestID identifies that previous request.
	RequestID string `json:"requestId"`
	// Fields are top-level fields copied unchanged.
	Fields []string `json:"fields,omitempty"`
	// Prefixes maps an array field to the number of leading elements copied; the
	// elements in the body follow them.
	Prefixes map[string]int `json:"prefixes,omitempty"`
}

type bodyDelta struct {
	body map[string]interface{}
	base bodyBase
}

type sessionRequest struct {
	model.RequestLog
	BodyBase *bodyBase `json:"bodyBase,omitempty"`
}

type decodedField struct {
	raw   string
	value interface{}
	// elements holds the raw form of each element when the value is an array.
	elements []string
}

type decodedBody map[string]decodedField

// decodeSessionBodies replaces the raw JSON body of each request with its
// decoded form, sharing decoded values between consecutive requests of a
// session. It sorts the requests chronologically, drops those whose body is not
// valid JSON, and returns the delta for every body that has a usable
// predecessor, keyed by request ID.
func decodeSessionBodies(manifest *SessionManifest, requests []model.RequestLog) ([]model.RequestLog, map[string]*bodyDelta) {
	sort.SliceStable(requests, func(i, j int) bool {
		return requestPrecedes(requests[i], requests[j])
	})
	previous := make(map[string]decodedBody)
	previousID := make(map[string]string)
	deltas := make(map[string]*bodyDelta)
	decoded := requests[:0]
	for _, request := range requests {
		raw, ok := request.Body.(json.RawMessage)
		if !ok {
			decoded = append(decoded, request)
			continue
		}
		sessionID := resolveSessionID(manifest, request)
		body, delta, ok := decodeBody(string(raw), previous[sessionID])
		if !ok {
			// Not the compact object this package stores; decode it as a whole.
			var value interface{}
			if json.Unmarshal(raw, &value) != nil {
				continue
			}
			request.Body = value
			delete(previous, sessionID)
			decoded = append(decoded, request)
			continue
		}
		values := make(map[string]interface{}, len(body))
		for key, field := range body {
			values[key] = field.value
		}
		request.Body = values
		if previous[sessionID] != nil {
			delta.base.RequestID = previousID[sessionID]
			deltas[request.RequestID] = delta
		}
		previous[sessionID] = body
		previousID[sessionID] = request.RequestID
		decoded = append(decoded, request)
	}
	return decoded, deltas
}

func decodeBody(raw string, previous decodedBody) (decodedBody, *bodyDelta, bool) {
	fields, ok := splitJSONObject(raw)
	if !ok {
		return nil, nil, false
	}
	body := make(decodedBody, len(fields))
	delta := &bodyDelta{body: make(map[string]interface{})}
	for key, fieldRaw := range fields {
		before, hadBefore := previous[key]
		if hadBefore && before.raw == fieldRaw {
			body[key] = before
			delta.base.Fields = append(delta.base.Fields, key)
			continue
		}
		if fieldRaw[0] != '[' {
			field := decodedField{raw: fieldRaw}
			if json.Unmarshal([]byte(fieldRaw), &field.value) != nil {
				return nil, nil, false
			}
			body[key] = field
			delta.body[key] = field.value
			continue
		}

		elements, shared, ok := splitJSONArray(fieldRaw, before.elements)
		if !ok {
			return nil, nil, false
		}
		values := make([]interface{}, len(elements))
		if shared > 0 {
			copy(values, before.value.([]interface{})[:shared])
		}
		for i := shared; i < len(elements); i++ {
			if json.Unmarshal([]byte(elements[i]), &values[i]) != nil {
				return nil, nil, false
			}
		}
		body[key] = decodedField{raw: fieldRaw, value: values, elements: elements}
		delta.body[key] = values[shared:]
		if shared > 0 {
			if delta.base.Prefixes == nil {
				delta.base.Prefixes = make(map[string]int)
			}
			delta.base.Prefixes[key] = shared
		}
	}
	sort.Strings(delta.base.Fields)
	return body, delta, true
}

// splitJSONObject slices a compact JSON object into its raw field values. It
// only locates boundaries: callers must still decode each slice to validate it.
func splitJSONObject(raw string) (map[string]string, bool) {
	fields := make(map[string]string)
	if raw == "{}" {
		return fields, true
	}
	if len(raw) < 2 || raw[0] != '{' {
		return nil, false
	}
	for pos := 1; ; pos++ {
		if pos >= len(raw) || raw[pos] != '"' {
			return nil, false
		}
		keyEnd := jsonValueEnd(raw, pos)
		if keyEnd < 0 || keyEnd >= len(raw) || raw[keyEnd] != ':' {
			return nil, false
		}
		var key string
		if json.Unmarshal([]byte(raw[pos:keyEnd]), &key) != nil {
			return nil, false
		}
		if _, duplicate := fields[key]; duplicate {
			return nil, false
		}
		end := jsonValueEnd(raw, keyEnd+1)
		if end < 0 || end >= len(raw) {
			return nil, false
		}
		fields[key] = raw[keyEnd+1 : end]
		pos = end
		if raw[pos] == '}' {
			return fields, pos == len(raw)-1
		}
		if raw[pos] != ',' {
			return nil, false
		}
	}
}

// splitJSONArray slices a compact JSON array into raw elements and reports how
// many leading elements equal those in previous. Matching elements are compared
// rather than scanned, which keeps long histories cheap.
func splitJSONArray(raw string, previous []string) ([]string, int, bool) {
	if raw == "[]" {
		return nil, 0, true
	}
	elements := make([]string, 0, len(previous)+4)
	shared := 0
	for pos := 1; ; pos++ {
		end := -1
		if shared == len(elements) && shared < len(previous) && strings.HasPrefix(raw[pos:], previous[shared]) {
			candidate := pos + len(previous[shared])
			if candidate < len(raw) && (raw[candidate] == ',' || raw[candidate] == ']') {
				end = candidate
				shared++
			}
		}
		if end < 0 {
			end = jsonValueEnd(raw, pos)
		}
		if end < 0 || end >= len(raw) {
			return nil, 0, false
		}
		elements = append(elements, raw[pos:end])
		pos = end
		if raw[pos] == ']' {
			return elements, shared, pos == len(raw)-1
		}
		if raw[pos] != ',' {
			return nil, 0, false
		}
	}
}

// jsonValueEnd returns the index just past the value starting at pos, or -1.
func jsonValueEnd(raw string, pos int) int {
	start, depth := pos, 0
	for pos < len(raw) {
		switch raw[pos] {
		case '"':
			pos = jsonStringEnd(raw, pos)
			if pos < 0 {
				return -1
			}
			if depth == 0 {
				return pos
			}
			continue
		case '{', '[':
			depth++
		case '}', ']':
			if depth == 0 {
				return nonEmptyEnd(start, pos)
			}
			depth--
			if depth == 0 {
				return pos + 1
			}
		case ',':
			if depth == 0 {
				return nonEmptyEnd(start, pos)
			}
		}
		pos++
	}
	return -1
}

func nonEmptyEnd(start, end int) int {
	if end == start {
		return -1
	}
	return end
}

func jsonStringEnd(raw string, pos int) int {
	for pos++; ; pos++ {
		offset := strings.IndexByte(raw[pos:], '"')
		if offset < 0 {
			return -1
		}
		pos += offset
		backslashes := 0
		for raw[pos-1-backslashes] == '\\' {
			backslashes++
		}
		if backslashes%2 == 0 {
			return pos + 1
		}
	}
}

func (request *sessionRequest) applyDelta(deltas map[string]*bodyDelta) {
	if delta := deltas[request.RequestID]; delta != nil {
		request.Body = delta.body
		request.BodyBase = &delta.base
	}
}

// applyBodyDeltas replaces full bodies with deltas throughout a session tree.
// The first request of every session always keeps its full body.
func applyBodyDeltas(detail *sessionDetail, deltas map[string]*bodyDelta) {
	for i := range detail.Requests {
		detail.Requests[i].applyDelta(deltas)
	}
	for _, child := range detail.Children {
		applyBodyDeltas(child, deltas)
	}
}
