package polaris

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"path/filepath"
	"strings"
	"testing"
)

func TestDatabaseOpenErrorUnwrapAndSanitize(t *testing.T) {
	dsn := "postgres://polaris_user:s3cr%40t%2Fpass!@db.internal:5432/uptime?sslmode=require"
	rawErr := errors.New("connect failed for " + dsn + " (password=s3cr@t/pass! encoded=s3cr%40t%2Fpass!)")
	sanitized := sanitizeDatabaseError(rawErr, dsn)
	for _, secret := range []string{"s3cr@t/pass!", "s3cr%40t%2Fpass!", "polaris_user:", "db.internal:5432"} {
		if strings.Contains(sanitized, secret) {
			t.Fatalf("sanitized error leaked %q: %s", secret, sanitized)
		}
	}
	if !strings.Contains(sanitized, "[redacted]") {
		t.Fatalf("expected redaction marker in %q", sanitized)
	}

	openErr := &databaseOpenError{stage: "schema_check", cause: rawErr}
	if openErr.Error() != "database unavailable" {
		t.Fatalf("unexpected Error(): %q", openErr.Error())
	}
	if !errors.Is(openErr, rawErr) {
		t.Fatalf("expected Unwrap() to preserve cause")
	}
}

func TestNewAppLogsStartupDatabaseFailureWithoutLeakingSecrets(t *testing.T) {
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	defer slog.SetDefault(prev)

	cfg := DefaultConfig()
	cfg.DataDir = t.TempDir()
	cfg.DatabaseURL = filepath.Join(cfg.DataDir, "missing-dir", "polaris.sqlite")

	_, err := New(context.Background(), cfg)
	if err == nil {
		t.Fatal("expected New to fail on invalid sqlite path")
	}
	if err.Error() != "database unavailable" {
		t.Fatalf("expected sanitized error message, got %q", err.Error())
	}
	var openErr *databaseOpenError
	if !errors.As(err, &openErr) || openErr.cause == nil {
		t.Fatalf("expected databaseOpenError with underlying cause, got %#v", err)
	}
	out := logs.String()
	if !strings.Contains(out, "database_startup_failed") || !strings.Contains(out, "backend=sqlite") || !strings.Contains(out, "stage=") {
		t.Fatalf("expected structured startup failure log, got %q", out)
	}
}
