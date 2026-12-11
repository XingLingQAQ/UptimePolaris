package polaris

import (
	"context"
	"encoding/json"
	"math"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRound1ResponseEncodingFailure(t *testing.T) {
	w := httptest.NewRecorder()
	respond(w, 200, Object{"value": math.Inf(1)})
	if w.Code != 500 || !json.Valid(w.Body.Bytes()) || !strings.Contains(w.Body.String(), "internal_error") {
		t.Fatal(w.Code, w.Body.String())
	}
}

func TestRound1RejectOverflowingNetworkCounters(t *testing.T) {
	raw, err := os.ReadFile("../../../../test/fixtures/agent-report-idempotency.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture Object
	if err = json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, n := range []float64{1e308, -1, math.Inf(1), math.NaN()} {
		report := clone(object(fixture["report"]))
		report["observed_at"], report["summaries"] = float64(time.Now().Unix()), []any{}
		object(report["network"])["totalUp"] = n
		if validFrame(Object{"method": "report", "params": report}) {
			t.Fatalf("accepted network counter %v", n)
		}
	}
}

func TestRound1SubscriptionParity(t *testing.T) {
	for _, text := range []string{strings.Repeat("中", 120), strings.Repeat("😀", 60)} {
		if _, err := subscriptionText(text, 120); err != nil {
			t.Fatal(err)
		}
		if _, err := subscriptionText(text+"a", 120); err == nil {
			t.Fatal("accepted more than 120 UTF-16 units")
		}
	}
	d := subscriptionFixture(t, "json-website")
	d["observations"] = Object{"mode": "snapshot", "request": "status", "path": "$.rows", "join": Object{"path": "$.id"}, "status": Object{"path": "$.status", "map": Object{"up": "up"}}}
	responses := Object{"status": Object{"services": []any{Object{"id": float64(1000000), "name": "API"}}, "rows": []any{Object{"id": float64(1000000), "status": "up"}}}}
	result, err := parseSubscriptionResponses(d, responses, time.Now().Unix())
	if err != nil {
		t.Fatal(err)
	}
	items := result["items"].([]Object)
	if len(items) != 1 || str(items[0], "sourceItemId") != "1000000" || str(object(items[0]["observation"]), "status") != "up" {
		t.Fatal(result)
	}
	object(responses["status"])["rows"] = []any{Object{"id": float64(1000000), "status": "up"}, Object{"id": float64(1000000), "status": "up"}}
	result, err = parseSubscriptionResponses(d, responses, time.Now().Unix())
	if err != nil || boolean(result["complete"]) || len(result["items"].([]Object)) != 0 || str(result["issues"].([]Object)[0], "code") != "subscription_join_ambiguous" {
		t.Fatal(result, err)
	}
}

func TestRound1SuppressedRepeatRecovery(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	code, channel := s.request(t, "POST", "/api/notifications", Object{"name": "alerts", "type": "webhook", "config": Object{"url": "https://alerts.example/notify"}}, true)
	expectStatus(t, code, 201, channel)
	id := s.createMonitor(t, "http", "https://example.test", Object{"alert_fail_threshold": 1, "alert_repeat_interval_sec": 60})
	m, _ := s.app.store.get(ctx, "monitor", id)
	if _, err := s.app.persistCheck(ctx, m, CheckResult{Status: 0}, Object{}, false); err != nil {
		t.Fatal(err)
	}
	live, _ := s.app.store.get(ctx, "live", id)
	live["last_alert_at"] = time.Now().Unix() - 120
	if err := s.app.store.put(ctx, "live", id, live); err != nil {
		t.Fatal(err)
	}
	for _, enabled := range []bool{true, false} {
		code, result := s.request(t, "PUT", "/api/admin/settings", Object{"maintenance.enabled": enabled}, true)
		expectStatus(t, code, 200, result)
		if enabled {
			if _, err := s.app.persistCheck(ctx, m, CheckResult{Status: 0}, Object{}, false); err != nil {
				t.Fatal(err)
			}
		}
	}
	result, err := s.app.persistCheck(ctx, m, CheckResult{Status: 1}, Object{}, false)
	if err != nil || result["notified"] != true {
		t.Fatal(result, err)
	}
	events, err := s.app.store.list(ctx, "event")
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range events {
		if _, ok := event["status"]; !ok {
			t.Fatal(event)
		}
		if _, ok := event["to_status"]; ok {
			t.Fatal(event)
		}
	}
}

func TestRound1ConsensusLateSamples(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	now := time.Now().Unix() / 60 * 60
	agents := consensusAgents(t, s, now)
	id := s.createMonitor(t, "http", "https://example.test", Object{"check_sources": []Object{{"type": "agent", "agent_id": agents[0]["id"]}, {"type": "agent", "agent_id": agents[1]["id"]}}, "check_consensus": "majority"})
	m, _ := s.app.store.get(ctx, "monitor", id)
	m["interval_sec"] = 60
	if err := s.app.store.put(ctx, "monitor", id, m); err != nil {
		t.Fatal(err)
	}
	tick := func(at int64) Object {
		t.Helper()
		if _, err := s.app.store.db.Exec(s.app.store.query("DELETE FROM polaris_leases WHERE id=?"), "monitor:"+id); err != nil {
			t.Fatal(err)
		}
		if err := s.app.runConsensusRound(ctx, m, at); err != nil {
			t.Fatal(err)
		}
		live, err := s.app.store.get(ctx, "live", id)
		if err != nil {
			t.Fatal(err)
		}
		return live
	}
	tick(now)
	if live := tick(now + 60); integer(live, "st") != 4 || live["consensus_round"] != nil {
		t.Fatal(live)
	}
	jobs, err := s.app.store.list(ctx, "probe_job")
	if err != nil {
		t.Fatal(err)
	}
	for _, job := range jobs {
		if integer(job, "scheduled_at") != now {
			continue
		}
		job["state"], job["status"], job["observed_at"], job["latency_ms"] = "completed", 1, now+1, 12
		if err := s.app.store.put(ctx, "probe_job", str(job, "run_id"), job); err != nil {
			t.Fatal(err)
		}
	}
	if live := tick(now + 61); integer(live, "st") != 1 || integer(live, "consensus_round") != now {
		t.Fatal(live)
	}
}

func TestRound1HostAlertsClaimOnce(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	code, channel := s.request(t, "POST", "/api/notifications", Object{"name": "alerts", "type": "webhook", "config": Object{"url": "https://alerts.example/notify"}}, true)
	expectStatus(t, code, 201, channel)
	code, agent := s.request(t, "POST", "/api/admin/agents", Object{"name": "host"}, true)
	expectStatus(t, code, 201, agent)
	row, err := s.app.store.get(ctx, "agent", str(agent, "id"))
	if err != nil {
		t.Fatal(err)
	}
	row["billing_expires_at"], row["billing_alert_days"] = "2000-01-01", 3
	if err := s.app.store.put(ctx, "agent", str(agent, "id"), row); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()/86400*86400 + 3600
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := range 8 {
		wg.Add(1)
		go func() { defer wg.Done(); errs <- s.app.checkHostAlerts(ctx, now+int64(i)) }()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	outbox, err := s.app.store.list(ctx, "outbox")
	if err != nil || len(outbox) != 1 {
		t.Fatal(outbox, err)
	}
}
