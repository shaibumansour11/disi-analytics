-- What a site's recordings may contain, and whether visitors are asked.
--
-- Each column is named for the less private choice, so that 0 -- the default,
-- and what every existing site gets -- is always the more private one.
ALTER TABLE sites ADD COLUMN recording_skip_consent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sites ADD COLUMN recording_show_text INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sites ADD COLUMN recording_private_pages INTEGER NOT NULL DEFAULT 0;
