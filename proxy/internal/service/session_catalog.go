package service

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"

	"github.com/seifghazi/claude-code-monitor/internal/model"
)

// Keep request payloads out of the membership scan. SQLite triggers cover older
// capture clients and independent writers using the same database.
func migrateSessionCatalog(tx *sql.Tx) error {
	const projection = `id, timestamp, endpoint, headers, model, original_model, routed_model,
		CASE WHEN endpoint = '/v1/messages' AND json_valid(body)
			AND json_type(body, '$._capture.dshParentSessionId') = 'text'
			THEN json_extract(body, '$._capture.dshParentSessionId') END`
	const columns = `id, timestamp, endpoint, headers, model, original_model, routed_model, capture_parent`
	// Match the full-row reader, which skips invalid bodies and NULL strings.
	const eligible = `json_valid(body) AND timestamp IS NOT NULL AND model IS NOT NULL
		AND original_model IS NOT NULL AND routed_model IS NOT NULL AND user_agent IS NOT NULL AND content_type IS NOT NULL`
	const insert = "INSERT INTO session_members (" + columns + ", revision) SELECT " + projection + ", (SELECT revision FROM session_clock) FROM requests WHERE " + eligible
	const tick = "UPDATE session_clock SET revision = revision + 1;"
	const membershipTick = "UPDATE session_clock SET revision = revision + 1, membership_revision = revision + 1;"
	_, err := tx.Exec(`CREATE TABLE session_clock (revision INTEGER NOT NULL, membership_revision INTEGER NOT NULL);
		INSERT INTO session_clock VALUES (1,1);
		CREATE TABLE session_members (id TEXT PRIMARY KEY, timestamp DATETIME, endpoint TEXT, headers TEXT,
			model TEXT, original_model TEXT, routed_model TEXT, capture_parent TEXT, revision INTEGER NOT NULL);
		CREATE INDEX session_members_revision ON session_members(revision);
		` + insert + `;
		CREATE TRIGGER sessions_insert AFTER INSERT ON requests BEGIN ` + membershipTick +
		"DELETE FROM session_members WHERE id = NEW.id;" + insert + ` AND id = NEW.id; END;
		CREATE TRIGGER sessions_delete AFTER DELETE ON requests BEGIN ` + membershipTick + `
			DELETE FROM session_members WHERE id = OLD.id; END;
		CREATE TRIGGER sessions_membership_update AFTER UPDATE OF id, timestamp, endpoint, headers,
			body, model, original_model, routed_model, user_agent, content_type ON requests BEGIN ` + membershipTick + `
			DELETE FROM session_members WHERE id = OLD.id;` + insert + ` AND id = NEW.id; END;
		CREATE TRIGGER sessions_payload_update AFTER UPDATE OF response, prompt_grade, method ON requests BEGIN ` + tick + `
			UPDATE session_members SET revision = (SELECT revision FROM session_clock) WHERE id = NEW.id; END;`)
	return err
}

type SessionRead struct {
	tx                 *sql.Tx
	ctx                context.Context
	Revision           int64
	MembershipRevision int64
}

func (s *sqliteStorageService) WithSessionRead(ctx context.Context, read func(*SessionRead) error) error {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return err
	}
	defer tx.Rollback()
	view := &SessionRead{tx: tx, ctx: ctx}
	if err := tx.QueryRowContext(ctx, "SELECT revision, membership_revision FROM session_clock").Scan(&view.Revision, &view.MembershipRevision); err != nil {
		return err
	}
	return read(view)
}

type SessionMember struct {
	ID, Timestamp, Endpoint, CaptureParent string
	Headers                                map[string][]string
	Revision                               int64
}

func (r *SessionRead) Members(modelFilter, headerFilter, sinceFilter string) ([]SessionMember, error) {
	where, args := requestFilters(modelFilter, headerFilter, sinceFilter)
	rows, err := r.tx.QueryContext(r.ctx, "SELECT id, timestamp, endpoint, headers, coalesce(capture_parent,''), revision FROM session_members"+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var members []SessionMember
	for rows.Next() {
		var m SessionMember
		var headers []byte
		if err := rows.Scan(&m.ID, &m.Timestamp, &m.Endpoint, &headers, &m.CaptureParent, &m.Revision); err != nil {
			return nil, err
		}
		if json.Unmarshal(headers, &m.Headers) == nil {
			members = append(members, m)
		}
	}
	return members, rows.Err()
}

// ChangedPayloads is used only while the membership revision still matches.
func (r *SessionRead) ChangedPayloads(after int64) (map[string]int64, error) {
	rows, err := r.tx.QueryContext(r.ctx, "SELECT id,revision FROM session_members WHERE revision > ?", after)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	changed := make(map[string]int64)
	for rows.Next() {
		var id string
		var revision int64
		if err := rows.Scan(&id, &revision); err != nil {
			return nil, err
		}
		changed[id] = revision
	}
	return changed, rows.Err()
}

func (r *SessionRead) Requests(ids []string) ([]*model.RequestLog, error) {
	var requests []*model.RequestLog
	for len(ids) > 0 {
		n := len(ids)
		if n > 500 {
			n = 500
		}
		args := make([]interface{}, n)
		for i, id := range ids[:n] {
			args[i] = id
		}
		rows, err := r.tx.QueryContext(r.ctx, "SELECT "+requestColumns+" FROM requests WHERE id IN ("+strings.TrimSuffix(strings.Repeat("?,", n), ",")+")", args...)
		if err != nil {
			return nil, err
		}
		batch, err := decodeRequests(rows)
		if err != nil {
			return nil, err
		}
		requests = append(requests, batch...)
		ids = ids[n:]
	}
	return requests, nil
}
