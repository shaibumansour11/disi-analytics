package replay_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/disi-analytics/core/internal/replay"
	"github.com/disi-analytics/core/internal/storage"
	"github.com/disi-analytics/core/internal/storage/sqlite"
)

func setup(t *testing.T, retention time.Duration, maxBytes int64) (*replay.Store, *sqlite.Store, string) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()

	app, err := sqlite.Open(ctx, filepath.Join(dir, "app.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { app.Close() })
	if err := app.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if err := app.CreateSite(ctx, storage.Site{
		ID: "s", Name: "S", Domain: "s.com", SiteKey: "k", APIKey: "a",
	}); err != nil {
		t.Fatal(err)
	}

	files := filepath.Join(dir, "recordings")
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	return replay.New(app, files, retention, maxBytes, log), app, files
}

func rec(n int) storage.Recording {
	return storage.Recording{ID: fmt.Sprintf("%032x", n), SiteID: "s"}
}

func dirs(t *testing.T, path string) int {
	t.Helper()
	entries, err := os.ReadDir(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	return len(entries)
}

// Expiry is the promise made to visitors, so it has to take the files and not
// just the listing.
func TestSweepDeletesExpiredFiles(t *testing.T) {
	ctx := context.Background()
	store, _, files := setup(t, time.Hour, 1<<20)

	if err := store.Append(ctx, rec(1), 0, []byte(`[1]`)); err != nil {
		t.Fatal(err)
	}
	if n, err := store.Sweep(ctx); err != nil || n != 0 {
		t.Fatalf("fresh recording: swept %d, err %v", n, err)
	}

	expired, app, files2 := setup(t, -time.Hour, 1<<20)
	if err := expired.Append(ctx, rec(2), 0, []byte(`[1]`)); err != nil {
		t.Fatal(err)
	}
	if n, err := expired.Sweep(ctx); err != nil || n != 1 {
		t.Fatalf("expired recording: swept %d, err %v", n, err)
	}
	if dirs(t, files2) != 0 {
		t.Error("the expired recording's files are still on disk")
	}
	if _, err := app.RecordingByID(ctx, rec(2).ID); !errors.Is(err, storage.ErrNotFound) {
		t.Errorf("index row survived: %v", err)
	}
	if dirs(t, files) != 1 {
		t.Error("an unexpired recording was deleted")
	}
}

// Full storage refuses new data, and a sweep makes room again.
func TestStorageLimit(t *testing.T) {
	ctx := context.Background()
	store, app, _ := setup(t, time.Hour, 60)

	var full bool
	for i := range 10 {
		if err := store.Append(ctx, rec(i), 0, []byte(`[1,2,3]`)); errors.Is(err, replay.ErrFull) {
			full = true
			break
		} else if err != nil {
			t.Fatal(err)
		}
	}
	if !full {
		t.Fatal("the storage limit was never enforced")
	}
	if n, err := store.Sweep(ctx); err != nil || n == 0 {
		t.Fatalf("swept %d, err %v", n, err)
	}
	if total, _ := app.RecordingBytes(ctx); total > 54 {
		t.Errorf("%d bytes left, want at most 54", total)
	}
	if err := store.Append(ctx, rec(99), 0, []byte(`[1]`)); err != nil {
		t.Errorf("still refusing after a sweep: %v", err)
	}
}

func TestDeleteSiteRemovesFiles(t *testing.T) {
	ctx := context.Background()
	store, _, files := setup(t, time.Hour, 1<<20)
	for i := range 3 {
		if err := store.Append(ctx, rec(i), 0, []byte(`[]`)); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.DeleteSite(ctx, "s"); err != nil {
		t.Fatal(err)
	}
	if n := dirs(t, files); n != 0 {
		t.Errorf("%d recordings left on disk", n)
	}
}
