package http

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/disi-analytics/core/internal/replay"
	"github.com/disi-analytics/core/internal/storage"
	"github.com/disi-analytics/core/internal/useragent"
)

const (
	// RecordRateLimit is how many recording requests one IP may send a minute.
	// A recorder sends about twelve, so this allows an office of them.
	RecordRateLimit = 300

	// maxRecordBody caps what is read off the wire, maxRecordRaw what it may
	// decompress to. Without the second, a few kilobytes of gzip could become
	// gigabytes of memory.
	maxRecordBody = 4 << 20
	maxRecordRaw  = 12 << 20

	maxRecordingsListed = 200
)

type recordConfigResponse struct {
	Enabled bool `json:"enabled"`
	Sample  int  `json:"sample"`

	Ask          bool `json:"ask"`
	ShowText     bool `json:"show_text"`
	PrivatePages bool `json:"private_pages"`
}

// handleRecordConfig tells the recorder whether to run on this site.
//
// Asked on every load, so switching recording off in the console takes effect
// at once rather than on the client's next deploy.
func (s *Server) handleRecordConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")

	site, err := s.app.SiteBySiteKey(r.Context(), r.URL.Query().Get("site_key"))
	if errors.Is(err, storage.ErrNotFound) {
		writeError(w, http.StatusUnauthorized, "Unknown site key.")
		return
	}
	if err != nil {
		s.log.Error("record: site lookup", "err", err)
		writeError(w, http.StatusInternalServerError, "Something went wrong.")
		return
	}

	writeJSON(w, http.StatusOK, recordConfigResponse{
		Enabled: s.recordings != nil && site.RecordingEnabled,
		Sample:  site.RecordingSample,

		Ask:          !site.RecordingSkipConsent,
		ShowText:     site.RecordingShowText,
		PrivatePages: site.RecordingPrivatePages,
	})
}

type recordRequest struct {
	SiteKey string          `json:"site_key"`
	ID      string          `json:"id"`
	Seq     int             `json:"seq"`
	URL     string          `json:"url"`
	Events  json.RawMessage `json:"events"`
}

// handleRecord stores one chunk of a session recording.
//
// Like collect it is open to the internet and answers 204. Any refusal tells
// the recorder to stop, so the statuses only need to be right for a human
// reading the network tab.
func (s *Server) handleRecord(w http.ResponseWriter, r *http.Request) {
	if s.recordings == nil {
		writeError(w, http.StatusForbidden, "Recording is not available.")
		return
	}

	req, err := readRecordRequest(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, "Malformed recording payload.")
		return
	}

	site, err := s.app.SiteBySiteKey(r.Context(), req.SiteKey)
	if errors.Is(err, storage.ErrNotFound) {
		writeError(w, http.StatusUnauthorized, "Unknown site key.")
		return
	}
	if err != nil {
		s.log.Error("record: site lookup", "err", err)
		writeError(w, http.StatusInternalServerError, "Something went wrong.")
		return
	}
	// Checked here as well as in the config the browser read: the setting is
	// the site owner's promise, and it cannot depend on a client honouring it.
	if !site.RecordingEnabled {
		writeError(w, http.StatusForbidden, "Recording is off for this site.")
		return
	}

	if !replay.ValidID(req.ID) {
		writeError(w, http.StatusBadRequest, "Malformed recording id.")
		return
	}
	pageURL, err := parsePageURL(req.URL)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	agent := useragent.Parse(r.UserAgent())
	if agent.Bot {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	err = s.recordings.Append(r.Context(), storage.Recording{
		ID: req.ID, SiteID: site.ID,
		Path:    truncate(pageURL.Path, maxPathLen),
		Country: s.geo.Country(clientIP(r)),
		Device:  agent.Device, Browser: agent.Browser, OS: agent.OS,
	}, req.Seq, req.Events)

	switch {
	case err == nil:
		w.WriteHeader(http.StatusNoContent)
	case errors.Is(err, replay.ErrDuplicate):
		writeError(w, http.StatusConflict, "That part was already recorded.")
	case errors.Is(err, replay.ErrFinished):
		writeError(w, http.StatusGone, "This recording is finished.")
	case errors.Is(err, replay.ErrFull):
		writeError(w, http.StatusInsufficientStorage, "Recording storage is full.")
	default:
		s.log.Error("record: append", "err", err, "site_id", site.ID)
		writeError(w, http.StatusInternalServerError, "Something went wrong.")
	}
}

// readRecordRequest decodes a chunk, which may be gzipped.
//
// Compression is announced by ?gz=1 rather than Content-Encoding: that header
// would force a CORS preflight on every chunk.
func readRecordRequest(w http.ResponseWriter, r *http.Request) (recordRequest, error) {
	var req recordRequest

	var body io.Reader = http.MaxBytesReader(w, r.Body, maxRecordBody)
	if r.URL.Query().Get("gz") == "1" {
		zr, err := gzip.NewReader(body)
		if err != nil {
			return req, err
		}
		defer zr.Close()
		body = zr
	}

	raw, err := io.ReadAll(io.LimitReader(body, maxRecordRaw+1))
	if err != nil {
		return req, err
	}
	if len(raw) > maxRecordRaw {
		return req, errors.New("recording chunk too large")
	}

	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		return req, err
	}
	// RawMessage is already known to be valid JSON; it still has to be a list.
	if events := bytes.TrimSpace(req.Events); len(events) == 0 || events[0] != '[' {
		return req, errors.New("events must be a list")
	}
	return req, nil
}

type recordingJSON struct {
	ID         string `json:"id"`
	StartedAt  string `json:"started_at"`
	DurationMS int64  `json:"duration_ms"`
	Path       string `json:"path"`
	Country    string `json:"country"`
	Device     string `json:"device"`
	Browser    string `json:"browser"`
	OS         string `json:"os"`
	Bytes      int64  `json:"bytes"`
}

type recordingsResponse struct {
	Recordings    []recordingJSON `json:"recordings"`
	RetentionDays int             `json:"retention_days"`
}

// handleListRecordings returns a site's newest recordings. Developer scope.
func (s *Server) handleListRecordings(w http.ResponseWriter, r *http.Request) {
	if !s.recordingsAvailable(w) {
		return
	}
	site, ok := s.resolveSite(w, r)
	if !ok {
		return
	}

	recs, err := s.app.RecordingsForSite(r.Context(), site.ID, maxRecordingsListed)
	if err != nil {
		s.log.Error("recordings: list", "err", err)
		writeError(w, http.StatusInternalServerError, "Couldn't load recordings. Try again.")
		return
	}

	out := recordingsResponse{
		Recordings:    make([]recordingJSON, 0, len(recs)),
		RetentionDays: int(s.recordings.Retention() / (24 * time.Hour)),
	}
	for _, rec := range recs {
		out.Recordings = append(out.Recordings, recordingJSON{
			ID: rec.ID, StartedAt: rec.StartedAt.Format(time.RFC3339),
			DurationMS: rec.UpdatedAt.Sub(rec.StartedAt).Milliseconds(),
			Path:       rec.Path, Country: rec.Country, Device: rec.Device,
			Browser: rec.Browser, OS: rec.OS, Bytes: rec.Bytes,
		})
	}
	writeJSON(w, http.StatusOK, out)
}

// handleRecordingEvents returns a recording's events for playback.
func (s *Server) handleRecordingEvents(w http.ResponseWriter, r *http.Request) {
	rec, ok := s.recordingFromURL(w, r)
	if !ok {
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")

	var out io.Writer = w
	if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		w.Header().Set("Content-Encoding", "gzip")
		zw := gzip.NewWriter(w)
		defer zw.Close()
		out = zw
	}
	if err := s.recordings.WriteEvents(out, rec.ID); err != nil {
		// The status is already sent. The truncated JSON fails to parse in the
		// console, which is the visible half of this error.
		s.log.Error("recordings: read", "err", err, "recording_id", rec.ID)
	}
}

// handleDeleteRecording removes one recording and its files.
func (s *Server) handleDeleteRecording(w http.ResponseWriter, r *http.Request) {
	rec, ok := s.recordingFromURL(w, r)
	if !ok {
		return
	}
	if err := s.recordings.Delete(r.Context(), rec.ID); err != nil {
		s.log.Error("recordings: delete", "err", err, "recording_id", rec.ID)
		writeError(w, http.StatusInternalServerError, "Couldn't delete that recording. Try again.")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) recordingsAvailable(w http.ResponseWriter) bool {
	if s.recordings == nil {
		writeError(w, http.StatusServiceUnavailable, "Recordings are not available on this deployment.")
		return false
	}
	return true
}

func (s *Server) recordingFromURL(w http.ResponseWriter, r *http.Request) (storage.Recording, bool) {
	if !s.recordingsAvailable(w) {
		return storage.Recording{}, false
	}
	rec, err := s.app.RecordingByID(r.Context(), chi.URLParam(r, "id"))
	if errors.Is(err, storage.ErrNotFound) {
		writeError(w, http.StatusNotFound, "No such recording.")
		return storage.Recording{}, false
	}
	if err != nil {
		s.log.Error("recordings: lookup", "err", err)
		writeError(w, http.StatusInternalServerError, "Couldn't load that recording. Try again.")
		return storage.Recording{}, false
	}
	return rec, true
}
