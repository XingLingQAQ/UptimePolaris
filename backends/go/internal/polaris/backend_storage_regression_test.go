package polaris

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTwoFactorFailuresPersist(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	users, err := s.app.store.list(ctx, "user")
	if err != nil {
		t.Fatal(err)
	}
	userID := str(users[0], "id")
	if err := s.app.store.put(ctx, "user_totp", userID, Object{"enabled": true, "recovery_codes": []string{}}); err != nil {
		t.Fatal(err)
	}
	hash := digest("failure-challenge")
	if err := s.app.store.put(ctx, "two_factor_challenge", hash, Object{"user_id": userID, "attempts": 0, "expires_at": time.Now().Unix() + 300}); err != nil {
		t.Fatal(err)
	}
	for attempt := int64(1); attempt <= twoFactorMaxAttempts+1; attempt++ {
		code, result := s.request(t, "POST", "/api/auth/2fa/verify", Object{"challengeToken": "failure-challenge", "code": "not-a-recovery-code"}, false)
		expectStatus(t, code, 401, result)
		want := "invalid_two_factor_code"
		if attempt > twoFactorMaxAttempts {
			want = "two_factor_challenge_expired"
		}
		if str(result, "error") != want {
			t.Fatal(result)
		}
		challenge, err := s.app.store.get(ctx, "two_factor_challenge", hash)
		if err != nil {
			t.Fatal(err)
		}
		if attempt < twoFactorMaxAttempts {
			if integer(challenge, "attempts") != attempt {
				t.Fatal("failure count was rolled back", challenge)
			}
		} else if challenge != nil {
			t.Fatal("exhausted challenge was not deleted", challenge)
		}
	}
}

func TestTwoFactorChallengeStorageErrors(t *testing.T) {
	for _, tc := range []struct {
		name, operation   string
		attempts, expires int64
		enabled           bool
		status            int
	}{
		{"increment", "INSERT", 0, 300, true, 401},
		{"last failure", "DELETE", twoFactorMaxAttempts - 1, 300, true, 401},
		{"exhausted", "DELETE", twoFactorMaxAttempts, 300, true, 429},
		{"expired", "DELETE", 0, -1, true, 401},
		{"disabled", "DELETE", 0, 300, false, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newTestServer(t)
			ctx := context.Background()
			users, err := s.app.store.list(ctx, "user")
			if err != nil {
				t.Fatal(err)
			}
			userID, hash := str(users[0], "id"), digest("storage-challenge")
			if err := s.app.store.put(ctx, "user_totp", userID, Object{"enabled": tc.enabled}); err != nil {
				t.Fatal(err)
			}
			initial := Object{"user_id": userID, "attempts": tc.attempts, "expires_at": time.Now().Unix() + tc.expires}
			if err := s.app.store.put(ctx, "two_factor_challenge", hash, initial); err != nil {
				t.Fatal(err)
			}
			row := "NEW"
			if tc.operation == "DELETE" {
				row = "OLD"
			}
			if _, err := s.app.store.db.Exec("CREATE TRIGGER challenge_failure BEFORE " + tc.operation + " ON polaris_documents WHEN " + row + ".kind='two_factor_challenge' BEGIN SELECT RAISE(ABORT,'challenge storage failure'); END"); err != nil {
				t.Fatal(err)
			}
			verify := func(want int) {
				t.Helper()
				code, result := s.request(t, "POST", "/api/auth/2fa/verify", Object{"challengeToken": "storage-challenge", "code": "not-a-recovery-code"}, false)
				expectStatus(t, code, want, result)
			}
			verify(500)
			stored, err := s.app.store.get(ctx, "two_factor_challenge", hash)
			if err != nil || encode(stored) != encode(initial) {
				t.Fatal("failed storage changed challenge", stored, err)
			}
			if _, err := s.app.store.db.Exec("DROP TRIGGER challenge_failure"); err != nil {
				t.Fatal(err)
			}
			verify(tc.status)
			stored, err = s.app.store.get(ctx, "two_factor_challenge", hash)
			if err != nil {
				t.Fatal(err)
			}
			if tc.operation == "DELETE" && stored != nil {
				t.Fatal("business rejection rolled back deletion", stored)
			}
		})
	}
}

func TestDeleteAgentRejectsAllMonitorReferences(t *testing.T) {
	for _, reference := range []string{"agent_id", "check_source", "check_sources"} {
		t.Run(reference, func(t *testing.T) {
			s := newTestServer(t)
			ctx := context.Background()
			code, agent := s.request(t, "POST", "/api/admin/agents", Object{"name": "Referenced"}, true)
			expectStatus(t, code, 201, agent)
			id := str(agent, "id")
			m := Object{"id": "referencing-monitor", "type": "http", "active": false}
			source := Object{"type": "agent", "agent_id": id}
			switch reference {
			case "agent_id":
				m["type"], m["agent_id"] = "agent", id
			case "check_source":
				m["options_json"] = encode(Object{"check_source": source})
			case "check_sources":
				m["options_json"] = encode(Object{"check_sources": []Object{{"type": "server"}, source}, "check_consensus": "any_down"})
			}
			if err := s.app.store.put(ctx, "monitor", str(m, "id"), m); err != nil {
				t.Fatal(err)
			}
			code, result := s.request(t, "DELETE", "/api/admin/agents/"+id, nil, true)
			expectStatus(t, code, 409, result)
			if str(result, "error") != "agent_in_use" {
				t.Fatal(result)
			}
			if err := s.app.store.mutate(ctx, func(tx *transaction) error { return tx.remove("monitor", str(m, "id")) }); err != nil {
				t.Fatal(err)
			}
			code, result = s.request(t, "DELETE", "/api/admin/agents/"+id, nil, true)
			expectStatus(t, code, 200, result)
		})
	}
}

func TestAgentAlertStorageErrorsStopPersistence(t *testing.T) {
	for _, operation := range []string{"read", "write"} {
		t.Run(operation, func(t *testing.T) {
			s := newTestServer(t)
			ctx := context.Background()
			now := time.Now().Unix()
			m := Object{"id": "agent-monitor", "active": true, "type": "agent", "agent_id": "a", "interval_sec": 60, "options_json": encode(Object{"alerts": Object{"cpu": Object{"enabled": true, "threshold": 80, "duration_sec": 0, "recovery_pct": 80}}})}
			machine := Object{"reported_at": now, "report_interval_secs": 60, "cpu_usage": 95}
			for kind, value := range map[string]Object{"monitor": m, "agent": {"id": "a", "active": true}, "machine": machine} {
				id := "a"
				if kind == "monitor" {
					id = str(m, "id")
				}
				if err := s.app.store.put(ctx, kind, id, value); err != nil {
					t.Fatal(err)
				}
			}
			if operation == "read" {
				if _, err := s.app.store.db.Exec("INSERT INTO polaris_documents(kind,id,data,updated_at) VALUES('alert_state','agent-monitor','[]',0)"); err != nil {
					t.Fatal(err)
				}
			} else if _, err := s.app.store.db.Exec("CREATE TRIGGER alert_failure BEFORE INSERT ON polaris_documents WHEN NEW.kind='alert_state' BEGIN SELECT RAISE(ABORT,'alert storage failure'); END"); err != nil {
				t.Fatal(err)
			}
			if _, err := s.app.evaluateAgentAlerts(ctx, m, machine, CheckResult{Status: 1}); err == nil {
				t.Fatal("alert storage error was ignored")
			}
			if err := s.app.passiveCheck(ctx, m); err == nil {
				t.Fatal("passive check ignored alert storage error")
			}
			for _, kind := range []string{"live", "event"} {
				rows, err := s.app.store.list(ctx, kind)
				if err != nil || len(rows) != 0 {
					t.Fatal("failed check persisted state", kind, rows, err)
				}
			}
			var count int
			if err := s.app.store.db.QueryRow("SELECT count(*) FROM polaris_readings").Scan(&count); err != nil || count != 0 {
				t.Fatal("failed check persisted history", count, err)
			}
		})
	}
}

func TestOpenStoreDoesNotRewriteExistingDocuments(t *testing.T) {
	for _, presentation := range []bool{false, true} {
		t.Run(map[bool]string{false: "missing presentation", true: "invalid presentation"}[presentation], func(t *testing.T) {
			ctx := context.Background()
			path := filepath.Join(t.TempDir(), "startup.db")
			store, err := OpenStore(ctx, path)
			if err != nil {
				t.Fatal(err)
			}
			rows := map[string]Object{
				"ai_channel": {"id": "fixture", "revision": "channel-revision"},
				"ai_model":   {"id": "fixture", "revision": "model-revision"},
				"agent":      {"id": "fixture", "name": "Host"},
				"machine":    {"ipv4": "192.0.2.1"},
			}
			for kind, row := range rows {
				if err := store.put(ctx, kind, "fixture", row); err != nil {
					t.Fatal(err)
				}
			}
			invalid := Object{"config": Object{"agentEnabled": false, "pages": Object{}}, "revision": "existing"}
			if presentation {
				if err := store.put(ctx, "config", "presentation", invalid); err != nil {
					t.Fatal(err)
				}
			}
			if err := store.Close(); err != nil {
				t.Fatal(err)
			}
			store, err = OpenStore(ctx, path)
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			for kind, row := range rows {
				got, err := store.get(ctx, kind, "fixture")
				if err != nil || encode(got) != encode(row) {
					t.Fatal("startup rewrote existing data", kind, got, err)
				}
			}
			got, err := store.get(ctx, "config", "presentation")
			if err != nil || !presentation && got != nil || presentation && encode(got) != encode(invalid) {
				t.Fatal("startup rewrote presentation", got, err)
			}
			app := &App{store: store}
			state, err := app.presentation(ctx)
			if presentation {
				if err == nil || !strings.Contains(err.Error(), "invalid_presentation") {
					t.Fatal("invalid stored contract was accepted", state, err)
				}
			} else if err != nil || boolean(object(state["config"])["aiEnabled"]) {
				t.Fatal("missing config adopted existing AI channels", state, err)
			}
		})
	}
}
