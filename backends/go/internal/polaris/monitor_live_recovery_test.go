package polaris

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"
	"time"
)

func TestInvalidLiveStateSelfHealsOnPersistCheck(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	id := s.createMonitor(t, "http", "https://example.com", Object{"interval_sec": 60})
	m, err := s.app.store.get(ctx, "monitor", id)
	if err != nil {
		t.Fatal(err)
	}

	corruptDocs := []string{
		`{}`,
		`{"st":null,"fails":5,"source_observed_at":9999999999}`,
		`{"st":"up","fails":3,"source_observed_at":9999999999}`,
		`{"st":99,"fails":2,"source_observed_at":9999999999}`,
	}
	for _, raw := range corruptDocs {
		if _, err := s.app.store.db.Exec(s.app.store.query("INSERT OR REPLACE INTO polaris_documents(kind,id,data,updated_at) VALUES('live',?,?,0)"), id, raw); err != nil {
			t.Fatal(err)
		}
		var logs bytes.Buffer
		prevLogger := slog.Default()
		slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
		res, err := s.app.persistCheck(ctx, m, CheckResult{Status: 1, LatencyMs: 18, StatusCode: 200, Message: "ok"}, Object{}, false)
		slog.SetDefault(prevLogger)
		if err != nil {
			t.Fatalf("expected invalid live %s to self-heal, got error: %v", raw, err)
		}
		if integer(res, "status") != 1 {
			t.Fatalf("expected settled status 1 for %s, got %#v", raw, res["status"])
		}
		if boolean(res["notified"]) {
			t.Fatalf("expected no spurious recovery notification for %s", raw)
		}
		if !strings.Contains(logs.String(), `"event":"monitor_live_state_reset"`) || !strings.Contains(logs.String(), id) {
			t.Fatalf("expected monitor_live_state_reset log for %s, got %s", raw, logs.String())
		}
		live, err := s.app.store.get(ctx, "live", id)
		if err != nil {
			t.Fatal(err)
		}
		if !validLiveState(live) || integer(live, "st") != 1 || integer(live, "fails") != 0 {
			t.Fatalf("expected clean live state after self-heal for %s, got %#v", raw, live)
		}
		if live["source_observed_at"] != nil {
			t.Fatalf("expected stale source_observed_at cleared for %s, got %#v", raw, live["source_observed_at"])
		}
	}

	events, err := s.app.store.list(ctx, "event")
	if err != nil {
		t.Fatal(err)
	}
	resetEvents := 0
	for _, ev := range events {
		if str(ev, "monitor_id") == id && integer(ev, "status") == 4 && strings.Contains(str(ev, "message"), "live state reset") {
			resetEvents++
		}
	}
	if resetEvents != len(corruptDocs) {
		t.Fatalf("expected %d diagnostic reset events, got %d", len(corruptDocs), resetEvents)
	}
}

func TestUpdateMonitorCheckSourceClearsLiveState(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	agentCode, agentRes := s.request(t, "POST", "/api/admin/agents", Object{"name": "probe-agent"}, true)
	expectStatus(t, agentCode, 201, agentRes)
	agentID := str(agentRes, "id")
	if err := s.app.store.put(ctx, "machine", agentID, Object{"agent_id": agentID, "reported_at": time.Now().Unix(), "capabilities": []string{"probe_http"}}); err != nil {
		t.Fatal(err)
	}

	id := s.createMonitor(t, "http", "https://example.com", Object{"interval_sec": 60})
	seedLive := Object{"st": 1, "fails": 0, "ts": time.Now().Unix(), "source_observed_at": time.Now().Unix()}
	if err := s.app.store.put(ctx, "live", id, seedLive); err != nil {
		t.Fatal(err)
	}

	// Non-probe update (rename) keeps live state intact.
	code, res := s.request(t, "PUT", "/api/monitors/"+id, Object{"name": "Renamed Monitor"}, true)
	expectStatus(t, code, 200, res)
	live, err := s.app.store.get(ctx, "live", id)
	if err != nil || live == nil {
		t.Fatalf("expected live state preserved on rename, got %#v %v", live, err)
	}

	// Changing check_source from server to agent clears live state atomically.
	code, res = s.request(t, "PUT", "/api/monitors/"+id, Object{
		"options_json": encode(Object{"check_source": Object{"type": "agent", "agent_id": agentID}}),
	}, true)
	expectStatus(t, code, 200, res)
	live, err = s.app.store.get(ctx, "live", id)
	if err != nil {
		t.Fatal(err)
	}
	if live != nil {
		t.Fatalf("expected live state cleared on check_source change, got %#v", live)
	}
}
