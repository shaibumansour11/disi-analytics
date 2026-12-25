package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/disi-analytics/core/internal/storage"
)

const recordingColumns = `id, site_id, started_at, updated_at, path, country,
	device, browser, os, chunks, bytes, raw_bytes`

// CreateRecording stores a new recording's index row.
func (s *Store) CreateRecording(ctx context.Context, r storage.Recording) error {
	if r.ID == "" || r.SiteID == "" || r.StartedAt.IsZero() {
		return errors.New("sqlite: a recording needs an id, a site, and a start time")
	}

	started := r.StartedAt.UTC().Format(timeLayout)
	_, err := s.db.ExecContext(ctx, `INSERT INTO recordings
		(id, site_id, started_at, updated_at, path, country, device, browser, os)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		r.ID, r.SiteID, started, started, r.Path, r.Country, r.Device, r.Browser, r.OS)
	if err != nil {
		if isUniqueViolation(err) {
			return storage.ErrConflict
		}
		return fmt.Errorf("sqlite: create recording: %w", err)
	}
	return nil
}

// AddRecordingChunk counts one stored chunk against its recording.
func (s *Store) AddRecordingChunk(ctx context.Context, id string, bytes, rawBytes int64, at time.Time) error {
	res, err := s.db.ExecContext(ctx, `UPDATE recordings
		SET chunks = chunks + 1, bytes = bytes + ?, raw_bytes = raw_bytes + ?, updated_at = ?
		WHERE id = ?`, bytes, rawBytes, at.UTC().Format(timeLayout), id)
	if err != nil {
		return fmt.Errorf("sqlite: add recording chunk: %w", err)
	}
	if n, err := res.RowsAffected(); err == nil && n == 0 {
		return storage.ErrNotFound
	}
	return nil
}

// RecordingByID returns one recording.
func (s *Store) RecordingByID(ctx context.Context, id string) (storage.Recording, error) {
	r, err := scanRecording(s.db.QueryRowContext(ctx,
		`SELECT `+recordingColumns+` FROM recordings WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return storage.Recording{}, storage.ErrNotFound
	}
	return r, err
}

// RecordingsForSite returns a site's newest recordings.
func (s *Store) RecordingsForSite(ctx context.Context, siteID string, limit int) ([]storage.Recording, error) {
	return s.recordings(ctx, `SELECT `+recordingColumns+` FROM recordings
		WHERE site_id = ? ORDER BY started_at DESC, id LIMIT ?`, siteID, limit)
}

// OldestRecordings returns recordings across every site, oldest first.
func (s *Store) OldestRecordings(ctx context.Context, limit int) ([]storage.Recording, error) {
	return s.recordings(ctx, `SELECT `+recordingColumns+` FROM recordings
		ORDER BY started_at ASC, id LIMIT ?`, limit)
}

// RecordingBytes returns the disk space every recording uses together.
func (s *Store) RecordingBytes(ctx context.Context) (int64, error) {
	var total int64
	err := s.db.QueryRowContext(ctx, `SELECT COALESCE(SUM(bytes), 0) FROM recordings`).Scan(&total)
	if err != nil {
		return 0, fmt.Errorf("sqlite: recording bytes: %w", err)
	}
	return total, nil
}

// DeleteRecording removes a recording's index row.
func (s *Store) DeleteRecording(ctx context.Context, id string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM recordings WHERE id = ?`, id); err != nil {
		return fmt.Errorf("sqlite: delete recording: %w", err)
	}
	return nil
}

func (s *Store) recordings(ctx context.Context, q string, args ...any) ([]storage.Recording, error) {
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("sqlite: list recordings: %w", err)
	}
	defer rows.Close()

	out := []storage.Recording{}
	for rows.Next() {
		r, err := scanRecording(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func scanRecording(row rowScanner) (storage.Recording, error) {
	var (
		r                storage.Recording
		started, updated string
	)
	err := row.Scan(&r.ID, &r.SiteID, &started, &updated, &r.Path, &r.Country,
		&r.Device, &r.Browser, &r.OS, &r.Chunks, &r.Bytes, &r.RawBytes)
	if err != nil {
		// Unwrapped: RecordingByID needs to recognize ErrNoRows.
		return storage.Recording{}, err
	}
	if r.StartedAt, err = time.Parse(timeLayout, started); err != nil {
		return storage.Recording{}, fmt.Errorf("sqlite: parse started_at: %w", err)
	}
	if r.UpdatedAt, err = time.Parse(timeLayout, updated); err != nil {
		return storage.Recording{}, fmt.Errorf("sqlite: parse updated_at: %w", err)
	}
	return r, nil
}
