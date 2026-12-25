package http_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/disi-analytics/core/internal/storage"
)

const recID = "0123456789abcdef0123456789abcdef"

func recordBody(id string, seq int, events string) string {
	return fmt.Sprintf(`{"site_key":%q,"id":%q,"seq":%d,"url":"https://example.com/pricing?token=secret","events":%s}`,
		testSiteKey, id, seq, events)
}

func enableRecording(t *testing.T, h *harness, token string) {
	t.Helper()
	resp := h.patch(t, "/api/sites/site-1", `{"recording_enabled":true,"recording_sample":50}`, token)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("enable recording: status %d", resp.StatusCode)
	}
}

func wantStatus(t *testing.T, resp *http.Response, want int) string {
	t.Helper()
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != want {
		t.Fatalf("status = %d, want %d: %s", resp.StatusCode, want, body)
	}
	return string(body)
}

// An upgrade must never start recording anyone: it is off until switched on,
// and the server enforces that rather than trusting the browser to ask.
func TestRecordingIsOffByDefault(t *testing.T) {
	h := newHarness(t)
	seedSite(t, h)

	cfg := wantStatus(t, h.get(t, "/api/record/config?site_key="+testSiteKey, ""), http.StatusOK)
	if !strings.Contains(cfg, `"enabled":false`) {
		t.Errorf("config = %s, want disabled", cfg)
	}
	wantStatus(t, h.postUA(t, "/api/record", recordBody(recID, 0, `[]`), browserUA), http.StatusForbidden)
}

func TestRecordAndPlayBack(t *testing.T) {
	h := newHarness(t)
	seedSite(t, h)
	token := h.login(t)
	enableRecording(t, h, token)

	cfg := wantStatus(t, h.get(t, "/api/record/config?site_key="+testSiteKey, ""), http.StatusOK)
	if !strings.Contains(cfg, `"enabled":true,"sample":50`) {
		t.Errorf("config = %s", cfg)
	}

	wantStatus(t, h.postUA(t, "/api/record", recordBody(recID, 0, `[{"n":1},{"n":2}]`), browserUA), http.StatusNoContent)
	wantStatus(t, h.postUA(t, "/api/record", recordBody(recID, 1, `[]`), browserUA), http.StatusNoContent)

	var zipped bytes.Buffer
	zw := gzip.NewWriter(&zipped)
	io.WriteString(zw, recordBody(recID, 2, `[{"n":3}]`))
	zw.Close()
	wantStatus(t, h.postUA(t, "/api/record?gz=1", zipped.String(), browserUA), http.StatusNoContent)

	list := wantStatus(t, h.get(t, "/api/recordings?site=site-1", token), http.StatusOK)
	if !strings.Contains(list, recID) || !strings.Contains(list, `"path":"/pricing"`) {
		t.Errorf("list = %s", list)
	}
	if strings.Contains(list, "secret") {
		t.Error("the page's query string was stored")
	}

	var events []struct{ N int }
	body := wantStatus(t, h.get(t, "/api/recordings/"+recID+"/events", token), http.StatusOK)
	if err := json.Unmarshal([]byte(body), &events); err != nil {
		t.Fatalf("events are not JSON: %v: %s", err, body)
	}
	if len(events) != 3 || events[0].N != 1 || events[2].N != 3 {
		t.Errorf("events = %+v, want 1,2,3", events)
	}

	wantStatus(t, h.del(t, "/api/recordings/"+recID, token), http.StatusNoContent)
	wantStatus(t, h.get(t, "/api/recordings/"+recID+"/events", token), http.StatusNotFound)

	// The visitor may still be on the page. Deleted has to stay deleted.
	wantStatus(t, h.postUA(t, "/api/record", recordBody(recID, 3, `[]`), browserUA), http.StatusGone)
}

func TestRecordRejectsBadChunks(t *testing.T) {
	h := newHarness(t)
	seedSite(t, h)
	enableRecording(t, h, h.login(t))

	var bomb bytes.Buffer
	zw := gzip.NewWriter(&bomb)
	zw.Write(bytes.Repeat([]byte(" "), 13<<20))
	zw.Close()

	for name, tc := range map[string]struct {
		path, body string
		want       int
	}{
		"path traversal":     {"/api/record", recordBody("../../../../etc/passwd", 0, `[]`), http.StatusBadRequest},
		"events not a list":  {"/api/record", recordBody(recID, 0, `{"a":1}`), http.StatusBadRequest},
		"no events":          {"/api/record", `{"site_key":"` + testSiteKey + `"}`, http.StatusBadRequest},
		"starts midway":      {"/api/record", recordBody(recID, 4, `[]`), http.StatusGone},
		"negative sequence":  {"/api/record", recordBody(recID, -1, `[]`), http.StatusGone},
		"decompression bomb": {"/api/record?gz=1", bomb.String(), http.StatusBadRequest},
		"unknown key":        {"/api/record", strings.Replace(recordBody(recID, 0, `[]`), testSiteKey, "zk_no", 1), http.StatusUnauthorized},
	} {
		t.Run(name, func(t *testing.T) {
			wantStatus(t, h.postUA(t, tc.path, tc.body, browserUA), tc.want)
		})
	}
}

func TestRecordChunksAreWrittenOnce(t *testing.T) {
	h := newHarness(t)
	seedSite(t, h)
	enableRecording(t, h, h.login(t))

	wantStatus(t, h.postUA(t, "/api/record", recordBody(recID, 0, `[]`), browserUA), http.StatusNoContent)
	wantStatus(t, h.postUA(t, "/api/record", recordBody(recID, 0, `[]`), browserUA), http.StatusConflict)
	wantStatus(t, h.postUA(t, "/api/record", recordBody(recID, 1, `[]`), browserUA), http.StatusNoContent)
	wantStatus(t, h.postUA(t, "/api/record", recordBody(recID, 1, `[]`), browserUA), http.StatusConflict)
}

// Another site's public key must not be able to write into this recording.
func TestRecordCannotCrossSites(t *testing.T) {
	h := newHarness(t)
	seedSite(t, h)
	enableRecording(t, h, h.login(t))
	if err := h.app.CreateSite(context.Background(), storage.Site{
		ID: "site-2", Name: "Other", Domain: "other.com",
		SiteKey: "zk_other", APIKey: "zk_other_secret", RecordingEnabled: true,
	}); err != nil {
		t.Fatal(err)
	}

	wantStatus(t, h.postUA(t, "/api/record", recordBody(recID, 0, `[]`), browserUA), http.StatusNoContent)
	other := strings.Replace(recordBody(recID, 1, `[]`), testSiteKey, "zk_other", 1)
	wantStatus(t, h.postUA(t, "/api/record", other, browserUA), http.StatusGone)
}

// Recordings are the developer's alone: not public, and not readable with the
// api key a client's own dashboard uses.
func TestRecordingsAreDeveloperOnly(t *testing.T) {
	h := newHarness(t)
	seedSite(t, h)

	for _, path := range []string{"/api/recordings?site=site-1", "/api/recordings/" + recID + "/events"} {
		wantStatus(t, h.get(t, path, ""), http.StatusUnauthorized)
		wantStatus(t, h.apiKeyGet(t, path, "zk_secret_api_key"), http.StatusUnauthorized)

		owner, _, err := h.issuer.IssueOwner("site-1")
		if err != nil {
			t.Fatal(err)
		}
		wantStatus(t, h.get(t, path, owner), http.StatusForbidden)
	}
}

func TestRecordingSampleIsValidated(t *testing.T) {
	h := newHarness(t)
	seedSite(t, h)
	token := h.login(t)
	for _, n := range []string{"0", "101", "-5"} {
		wantStatus(t, h.patch(t, "/api/sites/site-1", `{"recording_sample":`+n+`}`, token), http.StatusBadRequest)
	}
}

// Every choice starts at the private end and changes only when told to, one at
// a time.
func TestRecordingOptions(t *testing.T) {
	h := newHarness(t)
	seedSite(t, h)
	token := h.login(t)
	config := func() string {
		return wantStatus(t, h.get(t, "/api/record/config?site_key="+testSiteKey, ""), http.StatusOK)
	}

	if got := config(); !strings.Contains(got, `"ask":true,"show_text":false,"private_pages":false`) {
		t.Errorf("defaults = %s", got)
	}

	wantStatus(t, h.patch(t, "/api/sites/site-1", `{"recording_ask":false}`, token), http.StatusOK)
	if got := config(); !strings.Contains(got, `"ask":false,"show_text":false,"private_pages":false`) {
		t.Errorf("after ask=false: %s", got)
	}

	// An unrelated edit must not reset them.
	wantStatus(t, h.patch(t, "/api/sites/site-1", `{"recording_show_text":true,"recording_private_pages":true}`, token), http.StatusOK)
	wantStatus(t, h.patch(t, "/api/sites/site-1", `{"name":"Renamed"}`, token), http.StatusOK)
	if got := config(); !strings.Contains(got, `"ask":false,"show_text":true,"private_pages":true`) {
		t.Errorf("after enabling all: %s", got)
	}
}
