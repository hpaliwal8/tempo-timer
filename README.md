# Tempo — Your playlist is your timer.

An AI-powered Spotify playlist generator that creates exact-duration playlists matched to your task. Pick what you're working on, set a time, and get a playlist that ends exactly when you should stop.

## Architecture

| Component          | Service                     | Purpose                                      |
|--------------------|-----------------------------|----------------------------------------------|
| **LLM**            | Workers AI (Llama 3.3 70B) | Analyzes task vibe, generates search queries  |
| **Workflow**        | Worker                     | OAuth flow, AI orchestration, bin-packing, Spotify API calls |
| **User Input**      | Pages (static assets)      | Dark moody UI with task + time picker         |
| **Memory / State**  | D1 (SQLite)               | User tokens, playlist history                 |

## How It Works

1. User connects their Spotify account (OAuth 2.0)
2. User describes their task ("deep focus coding") and sets a time (30 min)
3. Workers AI analyzes the task and generates vibe-appropriate Spotify search queries
4. Worker searches Spotify's catalog and collects candidate tracks with real durations
5. A bin-packing algorithm selects tracks that sum to the exact target duration (±30s tolerance)
6. Worker creates a playlist in the user's Spotify account via the API
7. The playlist appears instantly in their Spotify app

## Project Structure

```
tempo-timer/
├── wrangler.toml                  # Worker config (AI, D1, assets, secrets)
├── package.json                   # Scripts
├── src/
│   └── worker.js                  # Worker backend (OAuth + AI + Spotify API + bin-packing)
├── frontend/
│   └── index.html                 # Dark moody single-file frontend
├── migrations/
│   └── 0001_create_tables.sql     # D1 schema: users + playlists
└── README.md
```

## Setup

### Prerequisites

- Node.js 18+
- Cloudflare account (free tier works)
- Spotify Developer account (free)

### 1. Create a Spotify App

1. Go to [Spotify Developer Dashboard](https://developer.spotify.com/dashboard)
2. Click "Create App"
3. Fill in:
   - App name: `Tempo Timer` (or whatever you like)
   - App description: anything
   - Redirect URI: `http://localhost:8787/api/callback` (for local dev)
4. Note your **Client ID** and **Client Secret**
5. Later, add your production redirect URI too: `https://tempo-timer.YOUR_SUBDOMAIN.workers.dev/api/callback`

### 2. Set up Cloudflare

```bash
cd tempo-timer
npm install
wrangler login

# Create D1 database
wrangler d1 create tempo-db
# Copy the database_id into wrangler.toml

# Run migration
npm run db:migrate

# Set secrets
wrangler secret put SPOTIFY_CLIENT_ID
# paste your client ID

wrangler secret put SPOTIFY_CLIENT_SECRET
# paste your client secret

wrangler secret put SPOTIFY_REDIRECT_URI
# for local dev: http://127.0.0.1:8787/api/callback
# for production: https://tempo-timer.YOUR_SUBDOMAIN.workers.dev/api/callback
```

### 3. Local Development

```bash
npm run dev
# (runs wrangler dev --remote since Workers AI needs remote)
```

Visit `http://localhost:8787`

### 4. Deploy

```bash
# Update SPOTIFY_REDIRECT_URI to production URL
wrangler secret put SPOTIFY_REDIRECT_URI
# https://tempo-timer.YOUR_SUBDOMAIN.workers.dev/api/callback

# Also add this URL to your Spotify app's redirect URIs in the dashboard

wrangler deploy
```

## API Endpoints

### `GET /api/login`
Redirects to Spotify OAuth. Starts the auth flow.

### `GET /api/callback?code=...`
Handles OAuth callback. Exchanges code for tokens, stores in D1, redirects to app.

### `GET /api/me?uid=SPOTIFY_USER_ID`
Returns user info if logged in.

### `POST /api/generate`
Core endpoint. Generates and creates a playlist.

```json
{
  "uid": "spotify_user_id",
  "task": "deep focus coding session",
  "minutes": 30
}
```

Response:
```json
{
  "playlist": {
    "id": "...",
    "url": "https://open.spotify.com/playlist/...",
    "name": "deep focus coding session — 30min"
  },
  "tracks": [
    { "name": "...", "artist": "...", "duration_s": 234, "album_art": "..." }
  ],
  "target_seconds": 1800,
  "actual_seconds": 1812,
  "diff_seconds": 12
}
```

### `GET /api/history?uid=SPOTIFY_USER_ID`
Returns past generated playlists.

## Key Technical Details

### Bin-Packing Algorithm
The duration-matching uses a randomized greedy approach:
- Runs 50 attempts with shuffled track orderings
- Each attempt greedily adds tracks until within ±30s of target
- Keeps the best result across all attempts
- Breaks early on near-perfect matches (≤10s off)

### Token Refresh
Spotify tokens expire after 1 hour. The Worker automatically refreshes tokens using the stored refresh token before making API calls.

### AI Search Queries
Rather than searching Spotify with the raw task description, the LLM generates 5 curated search queries that capture the *vibe* of the task. This produces much better track diversity than a single search.

## License

MIT
