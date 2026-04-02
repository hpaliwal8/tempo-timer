-- Service account stores a single Spotify credential
CREATE TABLE IF NOT EXISTS service_account (
  id INTEGER PRIMARY KEY,
  spotify_user_id TEXT NOT NULL,
  display_name TEXT,
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  token_expires_at INTEGER NOT NULL
);

-- Update playlists to use session_id instead of spotify_user_id
-- (keeping old table compatible, just adding session_id column if not exists)
ALTER TABLE playlists ADD COLUMN session_id TEXT DEFAULT 'anon';