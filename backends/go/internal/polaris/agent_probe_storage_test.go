package polaris

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSourceVersionDigest(t *testing.T) {
	m := Object{"type": "http", "target": "https://example.test", "method": "GET", "expected_status": "200", "keyword": "", "timeout_ms": 1000, "interval_sec": 60, "options_json": "{}", "check_ssl": 0, "check_domain": 0, "check_dns": 0, "warn_days": 30}
	version := sourceVersion(m, "agent")
	if version != "429741bf359eadb1f3c984048abe6e72e29600fa9895588bb89d258a770a0e70" {
		t.Fatal("Worker source fingerprint mismatch", version)
	}
	if sourceVersion(m, "other-agent") == version || sourceVersion(m, "") == version {
		t.Fatal("probe source omitted from fingerprint")
	}
	unicode := clone(m)
	unicode["keyword"], unicode["options_json"] = "卫星 <OK> & ready", `{"headers":{"X-Probe":"🛰"}}`
	if got := sourceVersion(unicode, "agent"); got != "563856d34aaa29ebbdef6de98aae1cf6984c62b66593169ab5b8469dba8921f1" {
		t.Fatal("Worker UTF-8 fingerprint mismatch", got)
	}
	if len(version) != 64 || strings.ToLower(version) != version {
		t.Fatal("source version must be a full SHA-256 hex digest", version)
	}
	if _, err := hex.DecodeString(version); err != nil {
		t.Fatal(err)
	}
	if sourceVersion(clone(m), "agent") != version {
		t.Fatal("JSON round trip changed source version")
	}
	for field := range m {
		changed := clone(m)
		changed[field] = "different"
		if sourceVersion(changed, "agent") == version {
			t.Fatal("probe setting not included in version", field)
		}
	}
	m["name"], m["updated_at"] = "Renamed", 123
	if sourceVersion(m, "agent") != version {
		t.Fatal("presentation changes invalidated source version")
	}
}

func probeStorageFixture(t *testing.T, databaseURL string) (*App, Object, []Object, int64) {
	t.Helper()
	ctx := context.Background()
	store, err := OpenStore(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	app := &App{store: store}
	now := time.Now().Unix()
	agent := Object{"id": "agent", "token": "fixture-token", "active": true, "probe_enabled": true}
	if err := store.put(ctx, "agent", "agent", agent); err != nil {
		t.Fatal(err)
	}
	if err := store.put(ctx, "machine", "agent", Object{"capabilities": []string{directMonitorProbeCapability, "probe_http"}}); err != nil {
		t.Fatal(err)
	}
	random := make([]byte, 4096)
	if _, err := rand.Read(random); err != nil {
		t.Fatal(err)
	}
	monitors := []Object{}
	for _, id := range []string{"a-monitor", "b-monitor"} {
		m := Object{"id": id, "active": true, "type": "http", "target": "https://example.test", "method": "GET", "expected_status": "200", "keyword": "", "timeout_ms": 1000, "interval_sec": 60, "warn_days": 30, "check_ssl": 0, "check_domain": 0, "check_dns": 0, "options_json": encode(Object{"body": hex.EncodeToString(random), "check_source": Object{"type": "agent", "agent_id": "agent"}})}
		if err := store.put(ctx, "monitor", id, m); err != nil {
			t.Fatal(err)
		}
		monitors = append(monitors, m)
	}
	return app, agent, monitors, now
}

func probeStorageSample(m Object, now int64) Object {
	return clone(Object{"monitor_id": m["id"], "source_version": sourceVersion(m, "agent"), "scheduled_at": now / 60 * 60, "observed_at": now, "status": 1, "latency_ms": 12, "status_code": 200, "message": ""})
}

func TestDirectMonitorLargeConfigStorage(t *testing.T) {
	for _, database := range []string{"sqlite", "postgres"} {
		t.Run(database, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "probe.db")
			if database == "postgres" {
				path = setupPostgresFixture(t)
			}
			app, agent, monitors, now := probeStorageFixture(t, path)
			ctx := context.Background()
			config, err := app.agentMonitorConfig(ctx, agent, []string{directMonitorProbeCapability, "probe_http"})
			if err != nil {
				t.Fatal(err)
			}
			targets := config["monitor_targets"].([]Object)
			if len(targets) != 2 || str(targets[0], "source_version") != sourceVersion(monitors[0], "agent") || len(str(targets[0], "source_version")) != 64 {
				t.Fatal(config)
			}
			first, second := probeStorageSample(monitors[0], now), probeStorageSample(monitors[1], now)
			second["latency_ms"] = float64(21)
			duplicate := clone(second)
			duplicate["latency_ms"] = float64(99)
			batch := Object{"samples": []any{second, first, duplicate}}
			result, err := app.submitDirectMonitorProbeResults(ctx, agent, batch, now)
			if err != nil || integer(result, "accepted") != 2 || integer(result, "duplicate") != 1 {
				t.Fatal(result, err)
			}
			rows, err := app.directMonitorSamples(ctx, monitors[1], "agent", now)
			if err != nil || len(rows) != 1 || number(rows[0]["latency_ms"]) != 21 {
				t.Fatal("sample order or version lookup changed", rows, err)
			}
			var maxID int
			if err := app.store.db.QueryRow("SELECT max(length(id)) FROM polaris_documents WHERE kind='probe_sample'").Scan(&maxID); err != nil || maxID > 128 {
				t.Fatal("sample key includes configuration", maxID, err)
			}
			stale := clone(first)
			stale["source_version"] = encode(project(monitors[0], []string{"type", "target", "method", "expected_status", "keyword", "timeout_ms", "interval_sec", "options_json", "check_ssl", "check_domain", "check_dns", "warn_days"}))
			if _, err := app.submitDirectMonitorProbeResults(ctx, agent, Object{"samples": []any{stale}}, now); err == nil || err.Error() != "monitor_target_stale" {
				t.Fatal("unhashed source version accepted", err)
			}
			monitors[1]["target"] = "https://changed.example.test"
			rows, err = app.directMonitorSamples(ctx, monitors[1], "agent", now)
			if err != nil || len(rows) != 0 {
				t.Fatal("stale version returned by query", rows, err)
			}
		})
	}
}

func TestDirectMonitorLocksInIDOrderPostgres(t *testing.T) {
	app, agent, monitors, now := probeStorageFixture(t, setupPostgresFixture(t))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	blocker, err := app.store.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Rollback()
	var raw string
	if err := blocker.QueryRowContext(ctx, "SELECT data FROM polaris_documents WHERE kind='monitor' AND id='a-monitor' FOR UPDATE").Scan(&raw); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := app.submitDirectMonitorProbeResults(ctx, agent, Object{"samples": []any{probeStorageSample(monitors[1], now), probeStorageSample(monitors[0], now)}}, now)
		done <- err
	}()
	for {
		var waiting bool
		if err := app.store.db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%FOR UPDATE%')").Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case err := <-done:
			t.Fatal("submission did not wait for monitor lock", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(10 * time.Millisecond):
		}
	}
	if err := blocker.QueryRowContext(ctx, "SELECT data FROM polaris_documents WHERE kind='monitor' AND id='b-monitor' FOR UPDATE NOWAIT").Scan(&raw); err != nil {
		t.Fatal("submission locked b-monitor before a-monitor", err)
	}
	if err := blocker.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
