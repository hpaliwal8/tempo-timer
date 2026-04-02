-- Remove spotify_user_id column from playlists.
-- SQLite (including D1) does not support DROP COLUMN in all versions,
-- so we recreate the table without the column.

DROP INDEX IF EXISTS idx_playlists_user;

CREATE TABLE IF NOT EXISTS playlists_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  spotify_playlist_id TEXT,
  task TEXT NOT NULL,
  target_minutes INTEGER NOT NULL,
  actual_seconds INTEGER,
  track_count INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  session_id TEXT DEFAULT 'anon'
);

INSERT INTO playlists_new (
  id,
  spotify_playlist_id,
  task,
  target_minutes,
  actual_seconds,
  track_count,
  created_at,
  session_id
)
SELECT
  id,
  spotify_playlist_id,
  task,
  target_minutes,
  actual_seconds,
  track_count,
  created_at,
  session_id
FROM playlists;

DROP TABLE playlists;
ALTER TABLE playlists_new RENAME TO playlists;
