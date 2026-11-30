package handler

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
)

// SessionManifest holds the request and parent associations recorded by a
// FinWork evaluation. The request keys are wire X-Request-Id values.
type SessionManifest struct {
	sessionByRequest map[string]string
	parentBySession  map[string]string
}

func LoadSessionManifest(path string) (*SessionManifest, error) {
	if path == "" {
		return nil, nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var manifest struct {
		Runs []struct {
			RequestSessions map[string]struct {
				SessionID       string `json:"sessionId"`
				ParentSessionID string `json:"parentSessionId"`
			} `json:"requestSessions"`
		} `json:"runs"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return nil, err
	}
	if manifest.Runs == nil {
		return nil, fmt.Errorf("expected a runs array")
	}
	result := &SessionManifest{sessionByRequest: make(map[string]string), parentBySession: make(map[string]string)}
	for i, run := range manifest.Runs {
		if run.RequestSessions == nil {
			return nil, fmt.Errorf("runs[%d] is missing requestSessions", i)
		}
		for requestID, ref := range run.RequestSessions {
			requestID = strings.TrimSpace(requestID)
			sessionID := strings.TrimSpace(ref.SessionID)
			parentID := strings.TrimSpace(ref.ParentSessionID)
			if requestID == "" || sessionID == "" {
				return nil, fmt.Errorf("runs[%d] contains an empty request or session ID", i)
			}
			if previous := result.sessionByRequest[requestID]; previous != "" && previous != sessionID {
				return nil, fmt.Errorf("request %q has conflicting session IDs", requestID)
			}
			result.sessionByRequest[requestID] = sessionID
			if parentID != "" {
				if previous := result.parentBySession[sessionID]; previous != "" && previous != parentID {
					return nil, fmt.Errorf("session %q has conflicting parent IDs", sessionID)
				}
				result.parentBySession[sessionID] = parentID
			}
		}
	}
	return result, nil
}
