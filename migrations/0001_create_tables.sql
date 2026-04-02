-- Stores Spotify OAuth tokens per user
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  spotify_user_id TEXT UNIQUE NOT NULL,
  display_name TEXT,
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  token_expires_at INTEGER NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Stores generated playlists
CREATE TABLE IF NOT EXISTS playlists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  spotify_user_id TEXT NOT NULL,
  spotify_playlist_id TEXT,
  task TEXT NOT NULL,
  target_minutes INTEGER NOT NULL,
  actual_seconds INTEGER,
  track_count INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Index for user lookups
CREATE INDEX IF NOT EXISTS idx_users_spotify ON users(spotify_user_id);
CREATE INDEX IF NOT EXISTS idx_playlists_user ON playlists(spotify_user_id);
