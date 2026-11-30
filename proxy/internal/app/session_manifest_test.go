package app

import (
	"encoding/json"
	"io"
	"log"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/seifghazi/claude-code-monitor/internal/model"
	"github.com/seifghazi/claude-code-monitor/internal/service"
)

func TestFinWorkSessionManifestGroupsHistoricalRequests(t *testing.T) {
	cfg := testConfig(t)
	storage, err := service.NewSQLiteStorageService(&cfg.Storage)
	if err != nil {
		t.Fatal(err)
	}
	for _, call := range []struct{ captureID, modelID, threadID string }{
		{"first", "model-a", ""},
		{"child-call", "model-b", ""},
		{"second", "model-c", ""},
		{"with-thread", "model-d", "native"},
		{"model-a", "unmapped", ""},
	} {
		headers := map[string][]string{"x-request-id": {call.modelID}, "X-Turn-Id": {"shared-turn"}}
		if call.threadID != "" {
			headers["Thread-Id"] = []string{call.threadID}
		}
		_, err := storage.SaveRequest(&model.RequestLog{
			RequestID: call.captureID, Headers: headers, Method: "POST", Endpoint: "/v1/chat/completions",
			Timestamp: "2026-11-30T10:30:00Z", Body: map[string]any{"model": "example"},
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := storage.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "manifest.json")
	const manifest = `{"runs":[
		{"requestSessions":{"model-a":{"sessionId":"root"},"model-b":{"sessionId":"child","parentSessionId":"root"}}},
		{"requestSessions":{"model-c":{"sessionId":"root"},"model-d":{"sessionId":"child","parentSessionId":"root"}}}
	]}`
	if err := os.WriteFile(path, []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	application, err := New(cfg, log.New(io.Discard, "", 0), Options{Assets: testAssets(), SessionManifest: path})
	if err != nil {
		t.Fatal(err)
	}
	defer application.Close()
	get := func(url string, result any) {
		t.Helper()
		rec := httptest.NewRecorder()
		application.Handler().ServeHTTP(rec, httptest.NewRequest("GET", url, nil))
		if rec.Code != 200 {
			t.Fatalf("GET %s returned %d: %s", url, rec.Code, rec.Body.String())
		}
		if err := json.Unmarshal(rec.Body.Bytes(), result); err != nil {
			t.Fatal(err)
		}
	}
	type summary struct {
		SessionID    string
		RequestCount int
		Children     []summary
	}
	var list struct{ Sessions []summary }
	get("/api/sessions", &list)
	roots := map[string]summary{}
	for _, session := range list.Sessions {
		roots[session.SessionID] = session
	}
	root := roots["root"]
	if len(roots) != 3 || root.RequestCount != 2 || len(root.Children) != 1 ||
		root.Children[0].SessionID != "child" || root.Children[0].RequestCount != 1 ||
		roots["native"].RequestCount != 1 || roots["request:model-a"].RequestCount != 1 {
		t.Fatalf("unexpected session tree: %+v", list.Sessions)
	}
	type detail struct {
		Requests []model.RequestLog
		Children []detail
	}
	var lookup struct{ Session detail }
	get("/api/sessions?session=root", &lookup)
	if len(lookup.Session.Requests) != 2 || len(lookup.Session.Children) != 1 ||
		len(lookup.Session.Children[0].Requests) != 1 {
		t.Fatal("detail counts differ from the session list")
	}
	child := lookup.Session.Children[0].Requests[0]
	if child.RequestID != "child-call" || len(child.Headers) != 2 {
		t.Fatalf("unexpected captured child request: %s, headers %v", child.RequestID, child.Headers)
	}
}
