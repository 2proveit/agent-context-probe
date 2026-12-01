package handler

import (
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/seifghazi/claude-code-monitor/internal/config"
	"github.com/seifghazi/claude-code-monitor/internal/model"
	"github.com/seifghazi/claude-code-monitor/internal/service"
)

func TestSessionCatalogMatchesFullGroupingAcrossWrites(t *testing.T) {
	cfg := &config.StorageConfig{DBPath: filepath.Join(t.TempDir(), "requests.db")}
	open := func() service.StorageService {
		store, err := service.NewSQLiteStorageService(cfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { store.Close() })
		return store
	}
	reader, writer := open(), open()
	manifest := &SessionManifest{sessionByRequest: map[string]string{"legacy": "hist"}, parentBySession: map[string]string{"hist": "dsh"}}
	h := &Handler{storageService: reader, options: Options{SessionManifest: manifest}}
	save := func(id string, headers map[string][]string, parent string) model.RequestLog {
		body := map[string]interface{}{"messages": []interface{}{map[string]interface{}{"role": "user", "content": id}}}
		if parent != "" {
			body["_capture"] = map[string]interface{}{deepSeekHarnessParentCaptureKey: parent}
		}
		r := model.RequestLog{RequestID: id, Timestamp: "2026-01-01T00:00:00Z", Method: "POST", Endpoint: "/v1/messages", Headers: headers, Body: body, Model: "test"}
		if _, err := writer.SaveRequest(&r); err != nil {
			t.Fatal(err)
		}
		return r
	}
	get := func(query url.Values, value interface{}) {
		t.Helper()
		rec := httptest.NewRecorder()
		h.GetSessions(rec, httptest.NewRequest("GET", "/api/sessions?"+query.Encode(), nil))
		if rec.Code != 200 {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		if err := json.Unmarshal(rec.Body.Bytes(), value); err != nil {
			t.Fatal(err)
		}
	}
	type listing struct {
		Sessions []*sessionSummary
		Total    int
		Revision string
		Reset    bool
	}
	compare := func(filters sessionFilters) string {
		t.Helper()
		logs, err := reader.GetAllRequests(filters.model, filters.header, filters.since)
		if err != nil {
			t.Fatal(err)
		}
		var records []model.RequestLog
		for _, r := range logs {
			h.enrichOpenAIRequestForDisplay(r)
			records = append(records, *r)
		}
		roots, groups := buildSessionGroups(manifest, records)
		q := url.Values{"model": {filters.model}, "header": {filters.header}, "since": {filters.since}, "limit": {"100"}}
		var list listing
		get(q, &list)
		if len(roots) != list.Total || (len(roots) > 0 && !reflect.DeepEqual(roots, list.Sessions)) {
			t.Fatalf("list mismatch: got %+v want %+v", list, roots)
		}
		for id, g := range groups {
			q.Set("session", id)
			var data struct{ Session *sessionDetail }
			get(q, &data)
			want := buildSessionDetail(g, groups)
			if !reflect.DeepEqual(data.Session, want) {
				t.Fatalf("session %s differs from full grouping", id)
			}
		}
		return list.Revision
	}
	root := save("a", map[string][]string{"Thread-Id": {"cx"}, "Session-Id": {"shared"}}, "")
	save("b", map[string][]string{"Thread-Id": {"cx-child"}, "Session-Id": {"shared"}, "X-Codex-Parent-Thread-Id": {"cx"}}, "")
	save("c", map[string][]string{deepSeekHarnessSessionHeader: {"dsh"}}, "")
	save("d", map[string][]string{deepSeekHarnessSessionHeader: {"nested"}}, "")
	save("e", map[string][]string{"X-Request-Id": {"legacy"}}, "")
	save("f", nil, "")
	all := sessionFilters{model: "all"}
	revision := compare(all)
	unchanged := h.sessionCache.all.bySession["cx"].summaries["cx"]
	save("g", map[string][]string{deepSeekHarnessSessionHeader: {"nested"}}, "hist")
	compare(all)
	if h.sessionCache.all.bySession["cx"].summaries["cx"] != unchanged {
		t.Fatal("unrelated tree summary was rebuilt")
	}
	var next listing
	get(url.Values{"page": {"2"}, "limit": {"1"}, "revision": {revision}}, &next)
	if !next.Reset || len(next.Sessions) != 2 {
		t.Fatalf("changed page did not return a consistent prefix: %+v", next)
	}
	var stable listing
	get(url.Values{"page": {"2"}, "limit": {"1"}, "revision": {next.Revision}}, &stable)
	if stable.Reset || len(stable.Sessions) != 1 || stable.Sessions[0].SessionID != next.Sessions[1].SessionID {
		t.Fatalf("stable append: %+v", stable)
	}
	topologyBeforeResponse := h.sessionCache.all
	root.Response = &model.ResponseLog{StatusCode: 200, ResponseTime: 500, Body: json.RawMessage(`{"usage":{"input_tokens":123}}`)}
	if err := writer.UpdateRequestWithResponse(&root); err != nil {
		t.Fatal(err)
	}
	compare(all)
	if topologyBeforeResponse != h.sessionCache.all {
		t.Fatal("response update rebuilt membership")
	}
	save("h", map[string][]string{"Thread-Id": {"cycle-a"}, "X-Parent-Thread-Id": {"cycle-b"}}, "")
	save("i", map[string][]string{"Thread-Id": {"cycle-b"}, "X-Parent-Thread-Id": {"cycle-a"}}, "")
	compare(all)
	compare(sessionFilters{header: "X-Parent-Thread-Id"})
	compare(sessionFilters{model: "missing"})
	if _, err := writer.ClearRequests(); err != nil {
		t.Fatal(err)
	}
	compare(all)
	rec := httptest.NewRecorder()
	h.GetSessions(rec, httptest.NewRequest("GET", "/api/sessions?session=cx", nil))
	if rec.Code != 404 {
		t.Fatalf("deleted detail returned %d", rec.Code)
	}
}
