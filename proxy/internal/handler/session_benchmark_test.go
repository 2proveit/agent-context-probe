package handler

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/seifghazi/claude-code-monitor/internal/config"
	"github.com/seifghazi/claude-code-monitor/internal/model"
	"github.com/seifghazi/claude-code-monitor/internal/service"
)

// Copy this file onto #21 to measure the same SQLite-backed HTTP requests.
func BenchmarkSessionHTTP(b *testing.B) {
	store, err := service.NewSQLiteStorageService(&config.StorageConfig{DBPath: filepath.Join(b.TempDir(), "bench.db")})
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { store.Close() })
	payload := strings.Repeat("x", 16<<10)
	var last model.RequestLog
	for i := 0; i < 512; i++ {
		root := fmt.Sprintf("root-%03d", i/2)
		headers := map[string][]string{"Thread-Id": {root}}
		if i%2 != 0 {
			headers = map[string][]string{"Thread-Id": {root + "-child"}, "X-Codex-Parent-Thread-Id": {root}}
		}
		last = model.RequestLog{RequestID: fmt.Sprintf("req-%03d", i), Timestamp: time.Unix(int64(i), 0).UTC().Format(time.RFC3339), Endpoint: "/v1/responses", Headers: headers, Body: map[string]interface{}{"input": "hello", "instructions": payload}, Model: "test"}
		last.Response = &model.ResponseLog{StatusCode: 200, Body: json.RawMessage(`{"status":"completed","output":[{"type":"function_call","call_id":"test","name":"lookup","arguments":"{}"}],"usage":{"input_tokens":4096,"output_tokens":64}}`)}
		if _, err := store.SaveRequest(&last); err != nil {
			b.Fatal(err)
		}
		if err := store.UpdateRequestWithResponse(&last); err != nil {
			b.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name, url    string
		cold, update bool
	}{
		{"ColdPage100", "?limit=100", true, false},
		{"Refresh100", "?limit=100", false, false},
		{"Detail", "?session=root-255", false, false},
		{"SecondPage100", "?page=2&limit=100", false, false},
		{"RefreshAfterUpdate", "?limit=100", false, true},
	} {
		b.Run(tc.name, func(b *testing.B) {
			h := &Handler{storageService: store}
			req := httptest.NewRequest("GET", "/api/sessions"+tc.url, nil)
			firstPage := httptest.NewRequest("GET", "/api/sessions?limit=100", nil)
			run := func(req *http.Request) {
				rec := httptest.NewRecorder()
				h.GetSessions(rec, req)
				if rec.Code != 200 {
					b.Fatal(rec.Code, rec.Body.String())
				}
			}
			run(firstPage)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if tc.cold {
					h = &Handler{storageService: store}
				}
				if tc.name == "SecondPage100" {
					b.StopTimer()
					h = &Handler{storageService: store}
					run(firstPage)
					b.StartTimer()
				}
				if tc.update {
					b.StopTimer()
					last.Response.ResponseTime = int64(i)
					if err := store.UpdateRequestWithResponse(&last); err != nil {
						b.Fatal(err)
					}
					b.StartTimer()
				}
				run(req)
			}
		})
	}
}

// Measure the write cost of maintaining membership in the capture transaction.
func BenchmarkSessionCapture(b *testing.B) {
	store, err := service.NewSQLiteStorageService(&config.StorageConfig{DBPath: filepath.Join(b.TempDir(), "capture.db")})
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { store.Close() })
	r := model.RequestLog{Timestamp: "2026-12-01T00:00:00Z", Method: "POST", Endpoint: "/v1/messages", Model: "test",
		Headers:  map[string][]string{"X-DeepSeek-Harness-Session-Id": {"child"}},
		Body:     map[string]interface{}{"system": strings.Repeat("x", 16<<10), "_capture": map[string]string{"dshParentSessionId": "root"}},
		Response: &model.ResponseLog{StatusCode: 200, Body: json.RawMessage(`{"stop_reason":"end_turn"}`)}}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		r.RequestID = fmt.Sprint(i)
		if _, err := store.SaveRequest(&r); err != nil {
			b.Fatal(err)
		}
		if err := store.UpdateRequestWithResponse(&r); err != nil {
			b.Fatal(err)
		}
	}
}
