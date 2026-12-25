// Package replay stores session recordings.
//
// A recording is a directory of gzipped chunks on the data volume, each a JSON
// array of rrweb events, indexed by a row in the app store. Files rather than
// a database because they are large, written once, and read rarely -- and
// because deleting one has to give the disk space back.
package replay

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"time"

	"github.com/disi-analytics/core/internal/storage"
)

const (
	// MaxChunks and MaxRawBytes bound one recording. The browser stops at 30
	// minutes on its own; these are for a client that does not.
	MaxChunks   = 2000
	MaxRawBytes = 60 << 20

	// MaxAge is how long after it began a recording still accepts chunks.
	MaxAge = time.Hour

	sweepInterval = 10 * time.Minute
	sweepBatch    = 200
)

var (
	// ErrFinished means the recording is over: too long, too big, or deleted.
	ErrFinished = errors.New("replay: recording accepts no more chunks")
	// ErrFull means the deployment's storage limit is reached.
	ErrFull = errors.New("replay: storage limit reached")
	// ErrDuplicate means this chunk, or this recording's id, is already taken.
	ErrDuplicate = errors.New("replay: duplicate")
)

// idPattern is also what makes an id safe to use as a directory name.
var idPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

// ValidID reports whether id could be a recording's.
func ValidID(id string) bool { return idPattern.MatchString(id) }

// Store writes, reads, and expires recordings.
type Store struct {
	app       storage.AppStore
	dir       string
	retention time.Duration
	maxBytes  int64
	log       *slog.Logger
}

// New returns a Store keeping files under dir.
func New(app storage.AppStore, dir string, retention time.Duration, maxBytes int64, log *slog.Logger) *Store {
	return &Store{app: app, dir: dir, retention: retention, maxBytes: maxBytes, log: log}
}

// Retention is how long a recording is kept.
func (s *Store) Retention() time.Duration { return s.retention }

// Append stores one chunk. rec carries the details used if this is the first.
//
// events must be a valid JSON array; the caller has checked.
//
// Only sequence 0 may create a recording. Every later chunk is a set of changes
// to the page the first one described, so without it they are unplayable -- and
// a recording deleted while its visitor is still on the page must stay deleted.
func (s *Store) Append(ctx context.Context, rec storage.Recording, seq int, events []byte) error {
	if !ValidID(rec.ID) || seq < 0 || seq >= MaxChunks {
		return ErrFinished
	}

	total, err := s.app.RecordingBytes(ctx)
	if err != nil {
		return err
	}
	if total >= s.maxBytes {
		return ErrFull
	}

	now := time.Now().UTC()

	if seq == 0 {
		rec.StartedAt = now
		if err := s.app.CreateRecording(ctx, rec); errors.Is(err, storage.ErrConflict) {
			return ErrDuplicate
		} else if err != nil {
			return err
		}
	} else {
		stored, err := s.app.RecordingByID(ctx, rec.ID)
		if errors.Is(err, storage.ErrNotFound) {
			return ErrFinished
		}
		if err != nil {
			return err
		}
		// The id is the only thing naming a recording, so one site must not be
		// able to write into another's.
		if stored.SiteID != rec.SiteID {
			return ErrFinished
		}
		if now.Sub(stored.StartedAt) > MaxAge || stored.RawBytes+int64(len(events)) > MaxRawBytes {
			return ErrFinished
		}
	}

	var packed bytes.Buffer
	zw := gzip.NewWriter(&packed)
	if _, err := zw.Write(events); err != nil {
		return fmt.Errorf("replay: compress: %w", err)
	}
	if err := zw.Close(); err != nil {
		return fmt.Errorf("replay: compress: %w", err)
	}

	dir := filepath.Join(s.dir, rec.ID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("replay: create dir: %w", err)
	}

	// O_EXCL: a chunk is written once. A repeated sequence number is a second
	// tab sharing the id, not a correction.
	path := filepath.Join(dir, fmt.Sprintf("%06d.json.gz", seq))
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, os.ErrExist) {
		return ErrDuplicate
	}
	if err != nil {
		return fmt.Errorf("replay: create chunk: %w", err)
	}
	_, err = f.Write(packed.Bytes())
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		// A half-written chunk would make the whole recording unreadable.
		os.Remove(path)
		return fmt.Errorf("replay: write chunk: %w", err)
	}

	err = s.app.AddRecordingChunk(ctx, rec.ID, int64(packed.Len()), int64(len(events)), now)
	if errors.Is(err, storage.ErrNotFound) {
		// Deleted between the check above and here: take the files with it.
		os.RemoveAll(dir)
		return ErrFinished
	}
	return err
}

// WriteEvents streams every event of a recording as one JSON array.
func (s *Store) WriteEvents(w io.Writer, id string) error {
	if !ValidID(id) {
		return storage.ErrNotFound
	}

	names, err := filepath.Glob(filepath.Join(s.dir, id, "*.json.gz"))
	if err != nil {
		return fmt.Errorf("replay: list chunks: %w", err)
	}
	sort.Strings(names)

	if _, err := io.WriteString(w, "["); err != nil {
		return err
	}
	first := true
	for _, name := range names {
		events, err := readChunk(name)
		if err != nil {
			return err
		}
		// Splice the arrays together rather than decoding them: the content is
		// opaque here, and there can be tens of megabytes of it.
		inner := bytes.TrimSpace(events)
		if len(inner) < 2 {
			continue
		}
		inner = bytes.TrimSpace(inner[1 : len(inner)-1])
		if len(inner) == 0 {
			continue
		}
		if !first {
			if _, err := io.WriteString(w, ","); err != nil {
				return err
			}
		}
		first = false
		if _, err := w.Write(inner); err != nil {
			return err
		}
	}
	_, err = io.WriteString(w, "]")
	return err
}

func readChunk(name string) ([]byte, error) {
	f, err := os.Open(name)
	if err != nil {
		return nil, fmt.Errorf("replay: open chunk: %w", err)
	}
	defer f.Close()

	zr, err := gzip.NewReader(f)
	if err != nil {
		return nil, fmt.Errorf("replay: read chunk: %w", err)
	}
	defer zr.Close()
	return io.ReadAll(zr)
}

// Delete removes a recording. Files first: a row whose files are gone can be
// deleted again, files whose row is gone can never be found.
func (s *Store) Delete(ctx context.Context, id string) error {
	if !ValidID(id) {
		return storage.ErrNotFound
	}
	if err := os.RemoveAll(filepath.Join(s.dir, id)); err != nil {
		return fmt.Errorf("replay: delete files: %w", err)
	}
	return s.app.DeleteRecording(ctx, id)
}

// DeleteSite removes every recording of a site.
func (s *Store) DeleteSite(ctx context.Context, siteID string) error {
	for {
		recs, err := s.app.RecordingsForSite(ctx, siteID, sweepBatch)
		if err != nil {
			return err
		}
		if len(recs) == 0 {
			return nil
		}
		for _, r := range recs {
			if err := s.Delete(ctx, r.ID); err != nil {
				return err
			}
		}
	}
}

// Sweep deletes recordings past retention, then the oldest ones until storage
// is back under 90% of the limit, so recording can resume.
func (s *Store) Sweep(ctx context.Context) (int, error) {
	total, err := s.app.RecordingBytes(ctx)
	if err != nil {
		return 0, err
	}

	cutoff := time.Now().UTC().Add(-s.retention)
	target := total
	if total >= s.maxBytes {
		target = s.maxBytes / 10 * 9
	}

	deleted := 0
	for {
		recs, err := s.app.OldestRecordings(ctx, sweepBatch)
		if err != nil || len(recs) == 0 {
			return deleted, err
		}
		for _, r := range recs {
			if !r.StartedAt.Before(cutoff) && total <= target {
				return deleted, nil
			}
			if err := s.Delete(ctx, r.ID); err != nil {
				return deleted, err
			}
			total -= r.Bytes
			deleted++
		}
	}
}

// Run sweeps now and then periodically until ctx is done.
func (s *Store) Run(ctx context.Context) {
	tick := time.NewTicker(sweepInterval)
	defer tick.Stop()
	for {
		if n, err := s.Sweep(ctx); err != nil {
			s.log.Error("recordings: sweep", "err", err)
		} else if n > 0 {
			s.log.Info("recordings expired", "count", n)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
