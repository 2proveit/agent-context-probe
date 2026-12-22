package handler

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/seifghazi/claude-code-monitor/internal/config"
	"github.com/seifghazi/claude-code-monitor/internal/model"
	"github.com/seifghazi/claude-code-monitor/internal/service"
)

// Sessions are resolved from an index and loaded one tree at a time. The result
// must match grouping every captured request at once, whatever identifies the
// sessions and their parents.
func TestIndexedSessionsMatchGroupingEverything(t *testing.T) {
	storage, err := service.NewSQLiteStorageService(&config.StorageConfig{DBPath: filepath.Join(t.TempDir(), "requests.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer storage.Close()
	manifest := &SessionManifest{
		sessionByRequest: map[string]string{"wire-1": "manifest-child", "wire-2": "manifest-root"},
		parentBySession:  map[string]string{"manifest-child": "manifest-root"},
	}
	h := &Handler{storageService: storage, options: Options{SessionManifest: manifest}}

	second := 0
	save := func(headers map[string]string, capturedParent, prompt string, response map[string]interface{}) {
		t.Helper()
		second++
		body := map[string]interface{}{
			"model":    "m",
			"messages": []interface{}{map[string]interface{}{"role": "user", "content": prompt}},
		}
		if capturedParent != "" {
			body["_capture"] = map[string]interface{}{deepSeekHarnessParentCaptureKey: capturedParent}
		}
		request := &model.RequestLog{
			RequestID: fmt.Sprintf("r%02d", second),
			Timestamp: fmt.Sprintf("2026-08-13T11:00:%02dZ", second),
			Method:    "POST",
			Endpoint:  "/v1/messages",
			Headers:   map[string][]string{},
			Body:      body,
		}
		for name, value := range headers {
			request.Headers[name] = []string{value}
		}
		if _, err := storage.SaveRequest(request); err != nil {
			t.Fatal(err)
		}
		if response != nil {
			request.Response = responseLog(t, response, 100)
			if err := storage.UpdateRequestWithResponse(request); err != nil {
				t.Fatal(err)
			}
		}
	}
	task := map[string]interface{}{"content": []interface{}{map[string]interface{}{
		"type": "tool_use", "id": "call", "name": "task",
		"input": map[string]interface{}{"description": "Delegate", "prompt": "child prompt"},
	}}}
	done := map[string]interface{}{"stop_reason": "end_turn"}
	dsh := deepSeekHarnessSessionHeader

	save(map[string]string{dsh: "dsh-root"}, "", "start", task)
	save(map[string]string{dsh: "dsh-child"}, "", "child prompt", done)
	save(map[string]string{dsh: "dsh-child"}, "dsh-root", "child prompt", done)
	save(map[string]string{dsh: "dsh-grandchild"}, "dsh-child", "deeper", done)
	save(map[string]string{"X-Session-Affinity": "plain"}, "dsh-root", "body parent without harness header", done)
	save(map[string]string{"Session-Id": "shared", "Thread-Id": "thread-root"}, "", "start", task)
	save(map[string]string{"Session-Id": "shared", "Thread-Id": "thread-child", "X-Codex-Parent-Thread-Id": "thread-root"}, "", "child prompt", nil)
	save(map[string]string{"X-Session-Affinity": "cycle-a", "X-Parent-Session-Id": "cycle-b"}, "", "a", task)
	save(map[string]string{"X-Session-Affinity": "cycle-b", "X-Parent-Session-Id": "cycle-a"}, "", "b", done)
	save(map[string]string{"X-Session-Affinity": "cycle-child", "X-Parent-Session-Id": "cycle-a"}, "", "child prompt", done)
	save(map[string]string{"X-Session-Affinity": "self", "X-Parent-Session-Id": "self"}, "", "self", done)
	save(map[string]string{"X-Session-Affinity": "orphan", "X-Parent-Session-Id": "never-captured"}, "", "orphan", done)
	save(map[string]string{"X-Request-Id": "wire-1"}, "", "from manifest", done)
	save(map[string]string{"X-Request-Id": "wire-2"}, "", "from manifest", done)
	save(map[string]string{}, "", "anonymous", done)

	stored, err := storage.GetAllRequests("", "", "")
	if err != nil {
		t.Fatal(err)
	}
	all := make([]model.RequestLog, len(stored))
	for i, request := range stored {
		all[i] = *request
	}
	wantRoots, wantGroups := buildSessionGroups(manifest, all)

	get := func(query string, target interface{}) {
		t.Helper()
		recorder := httptest.NewRecorder()
		h.GetSessions(recorder, httptest.NewRequest("GET", "/api/sessions?"+query, nil))
		if recorder.Code != 200 {
			t.Fatalf("%s: status %d", query, recorder.Code)
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), target); err != nil {
			t.Fatal(err)
		}
	}
	generic := func(value interface{}) interface{} {
		t.Helper()
		raw, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		var result interface{}
		if err := json.Unmarshal(raw, &result); err != nil {
			t.Fatal(err)
		}
		return result
	}

	// The second pass is answered from the caches.
	for pass := 0; pass < 2; pass++ {
		var list map[string]interface{}
		get("limit=100", &list)
		if want := generic(wantRoots); !reflect.DeepEqual(list["sessions"], want) {
			t.Fatalf("pass %d sessions:\n got %v\nwant %v", pass, list["sessions"], want)
		}
	}
	for id, group := range wantGroups {
		var detail map[string]interface{}
		get("session="+url.QueryEscape(id), &detail)
		if want := generic(buildSessionDetail(group, wantGroups)); !reflect.DeepEqual(detail["session"], want) {
			t.Fatalf("session %q:\n got %v\nwant %v", id, detail["session"], want)
		}
	}
	if len(wantGroups) != 14 {
		t.Fatalf("fixture produced %d sessions", len(wantGroups))
	}
}
