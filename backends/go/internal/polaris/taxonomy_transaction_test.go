package polaris

import (
	"context"
	"io"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type gatedGroupBody struct {
	io.Reader
	ready   chan<- struct{}
	release <-chan struct{}
	once    sync.Once
}

func (b *gatedGroupBody) Read(p []byte) (int, error) {
	b.once.Do(func() {
		b.ready <- struct{}{}
		<-b.release
	})
	return b.Reader.Read(p)
}

func groupTestApp(t *testing.T) *App {
	t.Helper()
	store, err := OpenStore(context.Background(), filepath.Join(t.TempDir(), "groups.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	return &App{store: store}
}

func TestManagedGroupConcurrentNames(t *testing.T) {
	app := groupTestApp(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ready, release := make(chan struct{}, 2), make(chan struct{})
	var unblock sync.Once
	defer unblock.Do(func() { close(release) })
	done := make(chan error, 2)
	for i := 0; i < 2; i++ {
		go func() {
			reader := &gatedGroupBody{Reader: strings.NewReader(encode(Object{"name": "Unique", "type": "monitor", "weight": 0})), ready: ready, release: release}
			r := httptest.NewRequest("POST", "/api/admin/groups", reader).WithContext(ctx)
			done <- app.managedGroupWrite(httptest.NewRecorder(), r)
		}()
	}
	for i := 0; i < 2; i++ {
		select {
		case <-ready:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	unblock.Do(func() { close(release) })
	successes, conflicts := 0, 0
	for i := 0; i < 2; i++ {
		err := <-done
		if err == nil {
			successes++
		} else if err.Error() == "name_exists" {
			conflicts++
		} else {
			t.Fatal(err)
		}
	}
	if successes != 1 || conflicts != 1 {
		t.Fatal("concurrent duplicate names accepted", successes, conflicts)
	}
	rows, err := app.store.list(ctx, "group")
	if err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
}

func TestManagedGroupRevalidatesAfterRequestBody(t *testing.T) {
	for _, name := range []string{"deleted", "name taken", "new member"} {
		t.Run(name, func(t *testing.T) {
			app := groupTestApp(t)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			config := defaultPresentation()
			config["agentEnabled"] = true
			if err := app.store.put(ctx, "config", "presentation", Object{"config": config, "revision": "fixture"}); err != nil {
				t.Fatal(err)
			}
			if err := app.store.put(ctx, "group", "current", Object{"id": "current", "name": "Before", "weight": 0}); err != nil {
				t.Fatal(err)
			}
			kind := "monitor"
			if name == "new member" {
				kind = "agent"
			}
			ready, release := make(chan struct{}, 1), make(chan struct{})
			var unblock sync.Once
			defer unblock.Do(func() { close(release) })
			done := make(chan error, 1)
			go func() {
				reader := &gatedGroupBody{Reader: strings.NewReader(encode(Object{"name": "After", "type": kind, "weight": 0})), ready: ready, release: release}
				r := httptest.NewRequest("PUT", "/api/admin/groups/monitor:current", reader).WithContext(ctx)
				r.SetPathValue("key", "monitor:current")
				done <- app.managedGroupWrite(httptest.NewRecorder(), r)
			}()
			select {
			case <-ready:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			want := ""
			err := app.store.mutateDomain(ctx, domainInventory, func(tx *transaction) error {
				switch name {
				case "deleted":
					want = "not_found"
					return tx.remove("group", "current")
				case "name taken":
					want = "name_exists"
					return tx.put("group", "other", Object{"id": "other", "name": "After", "weight": 0})
				default:
					want = "group_members_reset_required"
					return tx.put("monitor", "member", Object{"id": "member", "group_id": "current"})
				}
			})
			if err != nil {
				t.Fatal(err)
			}
			unblock.Do(func() { close(release) })
			if err := <-done; err == nil || err.Error() != want {
				t.Fatal("stale group validation", want, err)
			}
		})
	}
}

func TestManagedGroupMembersRechecksAfterLockPostgres(t *testing.T) {
	store, err := OpenStore(context.Background(), setupPostgresFixture(t))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	app := &App{store: store}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := store.put(ctx, "group", "g", Object{"id": "g", "name": "Group", "weight": 0}); err != nil {
		t.Fatal(err)
	}
	if err := store.put(ctx, "monitor", "m", Object{"id": "m", "group_id": nil}); err != nil {
		t.Fatal(err)
	}
	blocker, err := store.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Rollback()
	if _, err := blocker.ExecContext(ctx, "SELECT pg_advisory_xact_lock(751425306, $1::integer)", int(domainInventory)); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		r := httptest.NewRequest("PUT", "/api/admin/groups/monitor:g/members", strings.NewReader(encode(Object{"kind": "monitor", "action": "add", "ids": []string{"m"}}))).WithContext(ctx)
		r.SetPathValue("key", "monitor:g")
		done <- app.managedGroupMembers(httptest.NewRecorder(), r)
	}()
	for {
		var waiting bool
		if err := store.db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock%')").Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case err := <-done:
			t.Fatal("membership mutation did not wait for inventory lock", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(10 * time.Millisecond):
		}
	}
	if _, err := blocker.ExecContext(ctx, "DELETE FROM polaris_documents WHERE kind='group' AND id='g'"); err != nil {
		t.Fatal(err)
	}
	if err := blocker.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err == nil || err.Error() != "invalid_group" {
		t.Fatal("membership used a deleted group", err)
	}
	member, err := store.get(ctx, "monitor", "m")
	if err != nil || member["group_id"] != nil {
		t.Fatal("orphaned membership persisted", member, err)
	}
}

func TestManagedGroupMembersTransaction(t *testing.T) {
	app := groupTestApp(t)
	ctx := context.Background()
	if err := app.store.mutateDomain(ctx, domainInventory, func(tx *transaction) error {
		if err := tx.put("group", "g", Object{"id": "g", "name": "Group", "weight": 0}); err != nil {
			return err
		}
		if err := tx.put("monitor", "m", Object{"id": "m", "group_id": "g"}); err != nil {
			return err
		}
		groups, err := tx.managedGroups()
		if err != nil {
			return err
		}
		if len(groups) != 1 || integer(groups[0], "monitorCount") != 1 {
			t.Fatal("transaction did not read its own writes", groups)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	call := func(key string, ids []string) error {
		r := httptest.NewRequest("PUT", "/api/admin/groups/"+key+"/members", strings.NewReader(encode(Object{"kind": "monitor", "action": "remove", "ids": ids})))
		r.SetPathValue("key", key)
		return app.managedGroupMembers(httptest.NewRecorder(), r)
	}
	if err := call("monitor:g", []string{"m", "missing"}); err == nil || err.Error() != "not_found" {
		t.Fatal(err)
	}
	member, err := app.store.get(ctx, "monitor", "m")
	if err != nil || str(member, "group_id") != "g" {
		t.Fatal("partial membership update committed", member, err)
	}
	if err := call("monitor:g", []string{"m"}); err != nil {
		t.Fatal(err)
	}
	if err := call("monitor:missing", []string{"m"}); err == nil || err.Error() != "invalid_group" {
		t.Fatal(err)
	}
}
