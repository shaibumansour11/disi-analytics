-- Session recordings.
--
-- Off for every site until someone turns it on: a recording shows how one
-- person moved through a page, which is a different promise to visitors than a
-- pageview count, and it must never start because of an upgrade.
ALTER TABLE sites ADD COLUMN recording_enabled INTEGER NOT NULL DEFAULT 0;

-- The share of consenting sessions to record, in percent.
ALTER TABLE sites ADD COLUMN recording_sample INTEGER NOT NULL DEFAULT 10
	CHECK (recording_sample BETWEEN 1 AND 100);

-- The index only. The recordings themselves are files on the data volume:
-- they are megabytes each, written once and read rarely.
--
-- There is deliberately no visitor_hash here. A recording is not linked to the
-- analytics events of the person in it.
CREATE TABLE recordings (
	-- Chosen by the browser: 128 random bits, hex.
	id         TEXT PRIMARY KEY,
	site_id    TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
	started_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	-- The page the recording began on. Path only, never the query string.
	path       TEXT NOT NULL DEFAULT '',
	country    TEXT NOT NULL DEFAULT '',
	device     TEXT NOT NULL DEFAULT '',
	browser    TEXT NOT NULL DEFAULT '',
	os         TEXT NOT NULL DEFAULT '',
	chunks     INTEGER NOT NULL DEFAULT 0,
	-- On disk, and before compression. The first bounds storage, the second
	-- bounds what a browser is asked to load for playback.
	bytes      INTEGER NOT NULL DEFAULT 0,
	raw_bytes  INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_recordings_site ON recordings (site_id, started_at DESC);
CREATE INDEX idx_recordings_started ON recordings (started_at);
