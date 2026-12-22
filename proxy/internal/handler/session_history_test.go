package handler

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/seifghazi/claude-code-monitor/internal/config"
	"github.com/seifghazi/claude-code-monitor/internal/model"
	"github.com/seifghazi/claude-code-monitor/internal/service"
)

func rawSessionRequest(id string, second int, body string) model.RequestLog {
	return model.RequestLog{
		RequestID: id,
		Timestamp: fmt.Sprintf("2026-08-13T11:00:%02dZ", second),
		Headers:   map[string][]string{"X-Session-Affinity": {"s"}},
		Body:      json.RawMessage(body),
	}
}

func TestDecodeSessionBodiesMatchesFullDecodeAndDeltasAreLossless(t *testing.T) {
	bodies := []string{
		`{"messages":[{"role":"user","content":"quote \" slash \\"}],"model":"m","tools":[{"name":"a"}]}`,
		`{"messages":[{"role":"user","content":"quote \" slash \\"},{"role":"assistant","content":"],}"}],"model":"m","tools":[{"name":"a"}]}`,
		`{"messages":[{"role":"user","content":"quote \" slash \\"},{"role":"assistant","content":"edited"}],"model":"n"}`,
		`{"input":[1,2],"model":"n","stream":true}`,
		`{"input":[1,22,null],"model":"n","stream":false}`,
		`{"input":"text","model":"n"}`,
		`{"input":[],"model":"n"}`,
		`{ "input": [1], "model": "spaced" }`,
		`{"input":[1],"model":"n"}`,
		`{}`,
		`null`,
		`{"input":[1],"model":"n"}`,
	}
	requests := []model.RequestLog{rawSessionRequest("broken", 59, `{"model":[}`)}
	for i, body := range bodies {
		requests = append(requests, rawSessionRequest(fmt.Sprintf("r%02d", i), i, body))
	}

	decoded, deltas := decodeSessionBodies(nil, requests)
	if len(decoded) != len(bodies) {
		t.Fatalf("decoded %d requests, want %d", len(decoded), len(bodies))
	}
	var previous map[string]interface{}
	for i, body := range bodies {
		var want interface{}
		if err := json.Unmarshal([]byte(body), &want); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(decoded[i].Body, want) {
			t.Fatalf("body %d = %#v, want %#v", i, decoded[i].Body, want)
		}
		if delta := deltas[decoded[i].RequestID]; delta != nil {
			restored := map[string]interface{}{}
			for key, value := range delta.body {
				restored[key] = value
			}
			for _, key := range delta.base.Fields {
				restored[key] = previous[key]
			}
			for key, count := range delta.base.Prefixes {
				shared := append([]interface{}{}, previous[key].([]interface{})[:count]...)
				restored[key] = append(shared, delta.body[key].([]interface{})...)
			}
			if !reflect.DeepEqual(restored, want) {
				t.Fatalf("restored body %d = %#v, want %#v", i, restored, want)
			}
		}
		previous, _ = want.(map[string]interface{})
	}

	base := deltas["r01"].base
	if !reflect.DeepEqual(base.Fields, []string{"model", "tools"}) || base.Prefixes["messages"] != 1 {
		t.Fatalf("unexpected delta base: %#v", base)
	}
	if base.RequestID != "r00" {
		t.Fatalf("delta base request = %q", base.RequestID)
	}
	if deltas["r00"] != nil || deltas["r07"] != nil || deltas["r08"] != nil {
		t.Fatal("bodies without a usable predecessor must stay complete")
	}
	if deltas["r04"].base.Prefixes["input"] != 1 {
		t.Fatal("a number must not match a longer number sharing its digits")
	}
}

func TestGetSessionsDetailLoadsWholeTreeOnly(t *testing.T) {
	storage, err := service.NewSQLiteStorageService(&config.StorageConfig{DBPath: filepath.Join(t.TempDir(), "requests.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer storage.Close()

	save := func(id, session, parent, timestamp string, body map[string]interface{}, response map[string]interface{}) {
		t.Helper()
		headers := map[string][]string{"X-Session-Affinity": {session}}
		if parent != "" {
			headers["X-Parent-Session-Id"] = []string{parent}
		}
		request := &model.RequestLog{RequestID: id, Timestamp: timestamp, Method: "POST", Endpoint: "/v1/messages", Headers: headers, Body: body}
		if _, err := storage.SaveRequest(request); err != nil {
			t.Fatal(err)
		}
		request.Response = responseLog(t, response, 100)
		if err := storage.UpdateRequestWithResponse(request); err != nil {
			t.Fatal(err)
		}
	}
	user := func(text string) map[string]interface{} {
		return map[string]interface{}{"role": "user", "content": text}
	}
	done := map[string]interface{}{"stop_reason": "end_turn"}
	save("p1", "parent", "", "2026-08-13T11:00:00Z",
		map[string]interface{}{"model": "m", "messages": []interface{}{user("start")}},
		map[string]interface{}{"content": []interface{}{map[string]interface{}{
			"type": "tool_use", "id": "call-1", "name": "task",
			"input": map[string]interface{}{"description": "Delegate", "prompt": "child prompt"},
		}}})
	save("c1", "child", "parent", "2026-08-13T11:00:01Z",
		map[string]interface{}{"model": "m", "messages": []interface{}{user("child prompt")}}, done)
	save("p2", "parent", "", "2026-08-13T11:00:02Z",
		map[string]interface{}{"model": "m", "messages": []interface{}{user("start"), user("more")}}, done)
	save("o1", "other", "", "2026-08-13T11:00:03Z",
		map[string]interface{}{"model": "m", "messages": []interface{}{user("unrelated")}}, done)

	get := func(query string) (int, sessionDetail) {
		t.Helper()
		recorder := httptest.NewRecorder()
		(&Handler{storageService: storage}).GetSessions(recorder, httptest.NewRequest("GET", "/api/sessions?"+query, nil))
		var payload struct {
			Session sessionDetail `json:"session"`
		}
		_ = json.Unmarshal(recorder.Body.Bytes(), &payload)
		return recorder.Code, payload.Session
	}

	_, full := get("session=parent")
	if len(full.Requests) != 2 || len(full.Children) != 1 || full.Children[0].Summary.TaskCallID != "call-1" {
		t.Fatalf("unexpected session tree: %#v", full)
	}
	if full.Requests[1].BodyBase != nil || len(arrayValue(objectValue(full.Requests[1].Body)["messages"])) != 2 {
		t.Fatal("the default response must keep complete bodies")
	}

	_, compact := get("session=parent&history=delta")
	second := compact.Requests[1]
	if second.BodyBase == nil || second.BodyBase.Prefixes["messages"] != 1 || len(arrayValue(objectValue(second.Body)["messages"])) != 1 {
		t.Fatalf("unexpected delta: %#v", second)
	}

	// A subagent opened directly still gets its task link from the parent.
	if _, child := get("session=child"); child.Summary.TaskCallID != "call-1" || len(child.Requests) != 1 {
		t.Fatalf("unexpected child: %#v", child)
	}
	if status, _ := get("session=missing"); status != 404 {
		t.Fatalf("missing session status = %d", status)
	}
}

func TestListEndpointsPageOrderAndRefreshChangedSessions(t *testing.T) {
	storage, err := service.NewSQLiteStorageService(&config.StorageConfig{DBPath: filepath.Join(t.TempDir(), "requests.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer storage.Close()
	h := &Handler{storageService: storage}

	save := func(id, session, timestamp string, messages ...interface{}) *model.RequestLog {
		t.Helper()
		request := &model.RequestLog{
			RequestID: id, Timestamp: timestamp, Method: "POST", Endpoint: "/v1/messages",
			Headers: map[string][]string{"X-Session-Affinity": {session}},
			Body:    map[string]interface{}{"model": "m", "messages": messages},
		}
		if _, err := storage.SaveRequest(request); err != nil {
			t.Fatal(err)
		}
		return request
	}
	first := map[string]interface{}{"role": "user", "content": "first"}
	second := map[string]interface{}{"role": "user", "content": "second"}
	save("a1", "a", "2026-08-13T11:00:00Z", first)
	save("b1", "b", "2026-08-13T11:00:01Z", first)
	pending := save("a2", "a", "2026-08-13T11:00:02Z", first, second)

	sessions := func(query string) ([]sessionSummary, int) {
		t.Helper()
		recorder := httptest.NewRecorder()
		h.GetSessions(recorder, httptest.NewRequest("GET", "/api/sessions?"+query, nil))
		var payload struct {
			Sessions []sessionSummary `json:"sessions"`
			Total    int              `json:"total"`
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &payload); err != nil || payload.Sessions == nil {
			t.Fatalf("invalid sessions response %q: %v", recorder.Body, err)
		}
		return payload.Sessions, payload.Total
	}
	list, total := sessions("")
	if total != 2 || len(list) != 2 || list[0].SessionID != "a" || list[0].Status != "pending" || list[0].RequestCount != 2 {
		t.Fatalf("unexpected sessions: %#v (total %d)", list, total)
	}
	if list, total = sessions("page=2&limit=1"); total != 2 || len(list) != 1 || list[0].SessionID != "b" {
		t.Fatalf("unexpected second page: %#v (total %d)", list, total)
	}
	if list, _ = sessions("page=9"); len(list) != 0 {
		t.Fatalf("page past the end returned %#v", list)
	}

	// Summaries are cached, so a stored response must be noticed.
	pending.Response = responseLog(t, map[string]interface{}{"stop_reason": "end_turn"}, 100)
	if err := storage.UpdateRequestWithResponse(pending); err != nil {
		t.Fatal(err)
	}
	if list, _ = sessions(""); list[0].Status != "completed" {
		t.Fatalf("stale status after response: %q", list[0].Status)
	}
	save("b2", "b", "2026-08-13T11:00:03Z", first)
	if list, _ = sessions(""); list[0].SessionID != "b" || list[0].RequestCount != 2 {
		t.Fatalf("stale list after new request: %#v", list)
	}

	calls := func(query string) ([]sessionRequest, int) {
		t.Helper()
		recorder := httptest.NewRecorder()
		h.GetRequests(recorder, httptest.NewRequest("GET", "/api/requests?"+query, nil))
		var payload struct {
			Requests []sessionRequest `json:"requests"`
			Total    int              `json:"total"`
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &payload); err != nil || payload.Requests == nil {
			t.Fatalf("invalid requests response %q: %v", recorder.Body, err)
		}
		return payload.Requests, payload.Total
	}
	page, total := calls("page=1&limit=2")
	if total != 4 || len(page) != 2 || page[0].RequestID != "b2" || page[1].RequestID != "a2" || page[1].BodyBase != nil {
		t.Fatalf("unexpected calls: %#v (total %d)", page, total)
	}
	page, _ = calls("page=1&limit=4&history=delta")
	if base := page[1].BodyBase; base == nil || base.RequestID != "a1" || base.Prefixes["messages"] != 1 {
		t.Fatalf("unexpected delta base: %#v", base)
	}
	if page, _ = calls("page=9&limit=2"); len(page) != 0 {
		t.Fatalf("page past the end returned %#v", page)
	}
}
