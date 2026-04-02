export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const corsHeaders = {
      "Access-Control-Allow-Origin": url.origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Credentials": "true",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // API routes
    if (url.pathname.startsWith("/api/")) {
      try {
        let response;

        switch (url.pathname) {
          case "/api/login":
            response = handleLogin(env, url);
            break;
          case "/api/callback":
            response = await handleCallback(request, env, url);
            break;
          case "/api/me":
            response = await handleMe(request, env);
            break;
          case "/api/generate":
            response = await handleGenerate(request, env);
            break;
          case "/api/history":
            response = await handleHistory(url, env);
            break;
          case "/api/search-artists":
            response = await handleSearchArtists(url, env);
            break;
          default:
            response = json({ error: "Not found" }, 404);
        }

        // Add CORS to all responses (except redirects)
        if (response.status >= 300 && response.status < 400) {
          return response;
        }
        const newHeaders = new Headers(response.headers);
        Object.entries(corsHeaders).forEach(([k, v]) => newHeaders.set(k, v));
        return new Response(response.body, { status: response.status, headers: newHeaders });
      } catch (err) {
        console.error("API Error:", err.message, err.stack);
        return json({ error: err.message }, 500);
      }
    }

    // Serve static frontend
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not found", { status: 404 });
  },
};

// ============================================================
// AUTH — Spotify OAuth 2.0 Authorization Code Flow
// ============================================================

function handleLogin(env, url) {
  const scopes = "playlist-modify-public playlist-modify-private user-read-private ugc-image-upload";
  const state = crypto.randomUUID();
  const redirectUri = env.SPOTIFY_REDIRECT_URI || `${url.origin}/api/callback`;

  const authUrl = new URL("https://accounts.spotify.com/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", env.SPOTIFY_CLIENT_ID);
  authUrl.searchParams.set("scope", scopes);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);

  return Response.redirect(authUrl.toString(), 302);
}

async function handleCallback(request, env, url) {
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");

  if (error || !code) {
    return new Response(redirectHtml("/?error=auth_denied"), { status: 200, headers: { "Content-Type": "text/html" } });
  }

  const redirectUri = env.SPOTIFY_REDIRECT_URI || `${url.origin}/api/callback`;

  // Exchange code for tokens
  const tokenRes = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`),
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    }),
  });

  if (!tokenRes.ok) {
    console.error("Token exchange failed:", await tokenRes.text());
    return new Response(redirectHtml("/?error=token_failed"), { status: 200, headers: { "Content-Type": "text/html" } });
  }

  const tokens = await tokenRes.json();

  // Get user profile
  const profileRes = await fetch("https://api.spotify.com/v1/me", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const profile = await profileRes.json();

  // Upsert user in D1
  await env.DB.prepare(
    `INSERT INTO users (spotify_user_id, display_name, access_token, refresh_token, token_expires_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(spotify_user_id) DO UPDATE SET
       display_name = excluded.display_name,
       access_token = excluded.access_token,
       refresh_token = excluded.refresh_token,
       token_expires_at = excluded.token_expires_at`
  )
    .bind(
      profile.id,
      profile.display_name || profile.id,
      tokens.access_token,
      tokens.refresh_token,
      Math.floor(Date.now() / 1000) + tokens.expires_in
    )
    .run();

  // Redirect back to app with user ID in a cookie-like param
  return new Response(redirectHtml(`/?uid=${profile.id}`), {
    status: 200,
    headers: { "Content-Type": "text/html" },
  });
}

function redirectHtml(path) {
  return `<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=${path}"><script>window.location.href="${path}";</script></head><body>Redirecting...</body></html>`;
}

// ============================================================
// USER INFO
// ============================================================

async function handleMe(request, env) {
  const url = new URL(request.url);
  const uid = url.searchParams.get("uid");
  if (!uid) return json({ error: "Not logged in" }, 401);

  const user = await env.DB.prepare("SELECT spotify_user_id, display_name FROM users WHERE spotify_user_id = ?")
    .bind(uid)
    .first();

  if (!user) return json({ error: "User not found" }, 404);
  return json({ user });
}

// ============================================================
// GENERATE PLAYLIST — The core feature
// ============================================================

async function handleGenerate(request, env) {
  const { uid, task, minutes, vibe, artists, tolerance } = await request.json();

  if (!uid || !task || !minutes) {
    return json({ error: "Missing uid, task, or minutes" }, 400);
  }

  const targetSeconds = minutes * 60;
  const toleranceSec = typeof tolerance === "number" ? tolerance : 30;
  const artistNames = (artists || []).map((a) => a.name);

  // 1. Get user's valid access token
  console.log("[1] Getting access token...");
  const accessToken = await getValidToken(uid, env);
  if (!accessToken) return json({ error: "Please log in again" }, 401);

  // 2. Ask AI for search queries + creative playlist name/description
  console.log("[2] Asking AI for song vibes + playlist metadata...");
  const aiResult = await getAICuration(task, minutes, vibe, artistNames, env);
  console.log("[2] AI result:", JSON.stringify(aiResult).slice(0, 300));

  // 3. Search Spotify for tracks using AI queries
  console.log("[3] Searching Spotify...");
  const candidateTracks = await searchSpotifyTracks(aiResult.queries, accessToken);

  // 3b. Also search for tracks by selected artists specifically
  if (artistNames.length > 0) {
    console.log("[3b] Searching for tracks by preferred artists...");
    const artistQueries = artistNames.map((name) => `artist:${name}`);
    const artistTracks = await searchSpotifyTracks(artistQueries, accessToken);
    // Merge artist tracks into candidates (dedup by ID)
    const existingIds = new Set(candidateTracks.map((t) => t.id));
    for (const t of artistTracks) {
      if (!existingIds.has(t.id)) {
        candidateTracks.push(t);
        existingIds.add(t.id);
      }
    }
    console.log("[3b] Total after artist merge:", candidateTracks.length);
  }

  console.log("[3] Found", candidateTracks.length, "candidate tracks");

  if (candidateTracks.length === 0) {
    return json({ error: "Couldn't find matching tracks. Try a different task description." }, 400);
  }

  // 4. Bin-pack tracks to hit exact duration (boost preferred artists)
  console.log("[4] Bin-packing to", targetSeconds, "seconds, tolerance:", toleranceSec, "s");
  const artistNamesLower = artistNames.map((n) => n.toLowerCase());
  const boostedTracks = candidateTracks.map((t) => ({
    ...t,
    isPreferred: artistNamesLower.some((a) => t.artist.toLowerCase().includes(a)),
  }));
  const selectedTracks = binPackTracks(boostedTracks, targetSeconds, toleranceSec);
  const actualSeconds = selectedTracks.reduce((sum, t) => sum + t.duration_s, 0);
  console.log("[4] Selected", selectedTracks.length, "tracks, total:", actualSeconds, "s");

  if (selectedTracks.length === 0) {
    return json({ error: "Couldn't assemble a playlist for that duration. Try adjusting the time." }, 400);
  }

  // 5. Create Spotify playlist with creative name
  console.log("[5] Creating Spotify playlist...");
  const playlistName = aiResult.name;
  const playlistDesc = aiResult.description;
  const playlist = await createSpotifyPlaylist(uid, playlistName, playlistDesc, selectedTracks, accessToken);
  console.log("[5] Playlist created:", playlist.id);

  // 6. Generate and upload cover image (non-blocking — don't fail if this errors)
  try {
    console.log("[6] Generating cover image...");
    await generateAndUploadCover(playlist.id, task, aiResult.image_prompt, accessToken, env);
    console.log("[6] Cover image uploaded!");
  } catch (imgErr) {
    console.error("[6] Cover image failed (non-critical):", imgErr.message);
  }

  // 7. Store in D1
  await env.DB.prepare(
    `INSERT INTO playlists (spotify_user_id, spotify_playlist_id, task, target_minutes, actual_seconds, track_count)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(uid, playlist.id, task, minutes, actualSeconds, selectedTracks.length)
    .run();

  return json({
    playlist: {
      id: playlist.id,
      url: playlist.external_urls?.spotify || `https://open.spotify.com/playlist/${playlist.id}`,
      name: playlistName,
    },
    tracks: selectedTracks.map((t) => ({
      name: t.name,
      artist: t.artist,
      duration_s: t.duration_s,
      album_art: t.album_art,
    })),
    target_seconds: targetSeconds,
    actual_seconds: actualSeconds,
    diff_seconds: actualSeconds - targetSeconds,
  });
}

// ============================================================
// AI — Generate search queries, creative name, description, image prompt
// ============================================================

async function getAICuration(task, minutes, vibe, artistNames, env) {
  const vibeContext = vibe ? `\nPreferred vibe/genre: "${vibe}"` : "";
  const artistContext = artistNames.length > 0
    ? `\nPreferred artists: ${artistNames.join(", ")}. Include songs by or similar to these artists.`
    : "";

  const prompt = `You are a creative music curator. Given a task and duration, generate:
1. A creative, catchy playlist name (short, evocative, NOT just the task repeated)
2. A short playlist description (1 sentence, witty or poetic)
3. 5 Spotify search queries to find matching songs
4. A short image prompt for generating album art (describe a moody, abstract visual)

Task: "${task}"
Duration: ${minutes} minutes${vibeContext}${artistContext}

Rules for search queries:
- Each query should be 2-4 words suitable for Spotify search
- If preferred artists are given, include 1-2 queries with "artist:" prefix for those artists
- If a vibe/genre is given, make sure queries reflect that genre
- Mix specific and discovery-oriented queries

Respond ONLY in this exact JSON format, no markdown, no backticks:
{"name":"...","description":"...","queries":["...","...","...","...","..."],"image_prompt":"..."}

Example:
{"name":"Midnight Oil","description":"Late-night fuel for minds that won't quit.","queries":["lo-fi study beats","ambient focus music","chill piano instrumental","minimal electronic calm","soft jazz concentration"],"image_prompt":"abstract dark blue and purple gradient with soft glowing orbs, vinyl record texture, moody atmosphere"}`;

  const aiResponse = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
    messages: [
      { role: "system", content: "You are a creative music curator. Respond only with valid JSON." },
      { role: "user", content: prompt },
    ],
    max_tokens: 300,
    temperature: 0.9,
  });

  const fallback = {
    name: `${task} — ${minutes}min`,
    description: `A ${minutes}-minute playlist for: ${task}. Generated by Tempo.`,
    queries: ["focus music", "concentration playlist", "ambient work", "chill beats", "instrumental focus"],
    image_prompt: "abstract colorful sound waves on dark background, musical atmosphere",
  };

  try {
    console.log("AI curation response:", JSON.stringify(aiResponse).slice(0, 500));

    let parsed;

    // Handle different response shapes from Workers AI
    if (typeof aiResponse === "object" && aiResponse.response) {
      const raw = typeof aiResponse.response === "string"
        ? aiResponse.response.replace(/```json\s*|```/g, "").trim()
        : JSON.stringify(aiResponse.response);
      parsed = typeof aiResponse.response === "object" ? aiResponse.response : JSON.parse(raw);
    } else if (typeof aiResponse === "object" && aiResponse.name && aiResponse.queries) {
      parsed = aiResponse;
    } else if (typeof aiResponse === "string") {
      parsed = JSON.parse(aiResponse.replace(/```json\s*|```/g, "").trim());
    } else {
      return fallback;
    }

    return {
      name: parsed.name || fallback.name,
      description: parsed.description || fallback.description,
      queries: Array.isArray(parsed.queries) ? parsed.queries : fallback.queries,
      image_prompt: parsed.image_prompt || fallback.image_prompt,
    };
  } catch (err) {
    console.error("AI curation parse error:", err.message);
    return fallback;
  }
}

// ============================================================
// COVER IMAGE — Generate with FLUX + upload to Spotify
// ============================================================

async function generateAndUploadCover(playlistId, task, imagePrompt, accessToken, env) {
  // Generate image with FLUX — use 256x256 to keep under Spotify's 256KB limit
  const prompt = `Album cover art, square format, no text, no words, no letters: ${imagePrompt}`;

  const imageResponse = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", {
    prompt,
    width: 256,
    height: 256,
    num_steps: 4,
  });

  console.log("Image response type:", typeof imageResponse, "isStream:", imageResponse instanceof ReadableStream);

  let imageBytes;

  if (imageResponse instanceof ReadableStream) {
    // Read the stream into a Uint8Array
    const chunks = [];
    const reader = imageResponse.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const totalLength = chunks.reduce((sum, c) => sum + c.length, 0);
    imageBytes = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      imageBytes.set(chunk, offset);
      offset += chunk.length;
    }
  } else if (imageResponse instanceof ArrayBuffer) {
    imageBytes = new Uint8Array(imageResponse);
  } else if (imageResponse?.image) {
    // Some models return { image: base64string }
    console.log("Image is already base64, length:", imageResponse.image.length);
    await uploadCoverToSpotify(playlistId, imageResponse.image, accessToken);
    return;
  } else {
    console.error("Unexpected image response shape:", Object.keys(imageResponse || {}));
    return;
  }

  console.log("Image bytes size:", imageBytes.length);

  // Convert binary to base64
  let binary = '';
  const CHUNK_SIZE = 8192;
  for (let i = 0; i < imageBytes.length; i += CHUNK_SIZE) {
    const chunk = imageBytes.subarray(i, Math.min(i + CHUNK_SIZE, imageBytes.length));
    for (let j = 0; j < chunk.length; j++) {
      binary += String.fromCharCode(chunk[j]);
    }
  }
  const base64 = btoa(binary);

  console.log("Base64 size:", base64.length, "bytes (~", Math.round(base64.length / 1024), "KB)");

  // Spotify max is 256KB base64
  if (base64.length > 256 * 1024) {
    console.error("Image too large for Spotify:", Math.round(base64.length / 1024), "KB");
    return;
  }

  await uploadCoverToSpotify(playlistId, base64, accessToken);
}

async function uploadCoverToSpotify(playlistId, base64Data, accessToken) {
  console.log("Uploading cover to Spotify, data length:", base64Data.length);

  const res = await fetch(`https://api.spotify.com/v1/playlists/${playlistId}/images`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "image/jpeg",
    },
    body: base64Data,
  });

  if (!res.ok) {
    const errText = await res.text();
    console.error("Cover upload failed:", res.status, errText);
  } else {
    console.log("Cover uploaded successfully, status:", res.status);
  }
}

// ============================================================
// SPOTIFY API HELPERS
// ============================================================

async function searchSpotifyTracks(queries, accessToken) {
  const allTracks = new Map(); // dedup by track ID

  for (const query of queries) {
    try {
      const searchUrl = new URL("https://api.spotify.com/v1/search");
      searchUrl.searchParams.set("q", query);
      searchUrl.searchParams.set("type", "track");
      searchUrl.searchParams.set("limit", "10");
      console.log("Spotify search:", query, "->", searchUrl.toString());

      const res = await fetch(searchUrl.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (!res.ok) {
        const errBody = await res.text();
        console.error("Spotify search failed:", res.status, errBody);
        continue;
      }

      const data = await res.json();
      const items = data.tracks?.items || [];
      console.log("Spotify returned", items.length, "tracks for:", query);

      for (const track of items) {
        if (!allTracks.has(track.id) && track.duration_ms > 30000) {
          allTracks.set(track.id, {
            id: track.id,
            uri: track.uri,
            name: track.name,
            artist: track.artists.map((a) => a.name).join(", "),
            duration_s: Math.round(track.duration_ms / 1000),
            duration_ms: track.duration_ms,
            album_art: track.album?.images?.[0]?.url || null,
            popularity: track.popularity,
          });
        }
      }
    } catch (err) {
      console.error("Search failed for query:", query, err.message);
    }
  }

  console.log("Total unique tracks found:", allTracks.size);
  return Array.from(allTracks.values());
}

async function createSpotifyPlaylist(userId, name, description, tracks, accessToken) {
  // Create playlist using /me/ endpoint (more reliable than /users/{id}/)
  console.log("Creating playlist for user:", userId);

  const createRes = await fetch("https://api.spotify.com/v1/me/playlists", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name,
      description,
      public: false,
    }),
  });

  if (!createRes.ok) {
    const errText = await createRes.text();
    console.error("Playlist creation failed:", createRes.status, errText);
    throw new Error("Failed to create playlist: " + errText);
  }

  const playlist = await createRes.json();

  // Add tracks
  const uris = tracks.map((t) => t.uri);
  console.log("Adding", uris.length, "tracks to playlist", playlist.id);
  console.log("First 3 URIs:", uris.slice(0, 3));

  const addRes = await fetch(`https://api.spotify.com/v1/playlists/${playlist.id}/items`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ uris }),
  });

  if (!addRes.ok) {
    const errText = await addRes.text();
    console.error("Failed to add tracks:", addRes.status, errText);
  } else {
    const addData = await addRes.json();
    console.log("Tracks added successfully, snapshot:", addData.snapshot_id);
  }

  return playlist;
}

async function getValidToken(uid, env) {
  const user = await env.DB.prepare(
    "SELECT access_token, refresh_token, token_expires_at FROM users WHERE spotify_user_id = ?"
  )
    .bind(uid)
    .first();

  if (!user) return null;

  const now = Math.floor(Date.now() / 1000);

  // Token still valid
  if (user.token_expires_at > now + 60) {
    return user.access_token;
  }

  // Refresh token
  console.log("Refreshing Spotify token for", uid);
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`),
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: user.refresh_token,
    }),
  });

  if (!res.ok) {
    console.error("Token refresh failed");
    return null;
  }

  const tokens = await res.json();

  await env.DB.prepare(
    "UPDATE users SET access_token = ?, token_expires_at = ? WHERE spotify_user_id = ?"
  )
    .bind(tokens.access_token, Math.floor(Date.now() / 1000) + tokens.expires_in, uid)
    .run();

  return tokens.access_token;
}

// ============================================================
// BIN-PACKING — Hit the exact target duration
// ============================================================

function binPackTracks(tracks, targetSeconds, toleranceSec = 30) {
  // Sort by popularity + boost preferred artists
  const shuffled = tracks
    .sort((a, b) => b.popularity - a.popularity)
    .map((t) => ({
      ...t,
      sort: Math.random() * 0.2
        + (t.popularity / 100) * 0.5
        + (t.isPreferred ? 0.3 : 0),
    }))
    .sort((a, b) => b.sort - a.sort);

  // More attempts when tolerance is tighter
  const maxAttempts = toleranceSec <= 5 ? 200 : toleranceSec <= 15 ? 100 : 50;
  const perfectThreshold = Math.max(Math.floor(toleranceSec / 3), 1);

  let bestSelection = [];
  let bestDiff = Infinity;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const pool = [...shuffled].sort(() => Math.random() - 0.5);
    const selected = [];
    let totalSec = 0;

    for (const track of pool) {
      const newTotal = totalSec + track.duration_s;

      // Don't exceed target + tolerance
      if (newTotal > targetSeconds + toleranceSec) continue;

      selected.push(track);
      totalSec = newTotal;

      // Within tolerance — stop adding
      if (totalSec >= targetSeconds - toleranceSec) break;
    }

    const diff = Math.abs(totalSec - targetSeconds);
    if (diff < bestDiff && totalSec >= targetSeconds - toleranceSec) {
      bestDiff = diff;
      bestSelection = selected;
    }

    // Good enough
    if (bestDiff <= perfectThreshold) break;
  }

  return bestSelection;
}

// ============================================================
// ARTIST SEARCH — Typeahead search for Spotify artists
// ============================================================

async function handleSearchArtists(url, env) {
  const query = url.searchParams.get("q");
  const uid = url.searchParams.get("uid");

  if (!query || query.length < 2) return json({ artists: [] });
  if (!uid) return json({ error: "Missing uid" }, 400);

  const accessToken = await getValidToken(uid, env);
  if (!accessToken) return json({ error: "Please log in again" }, 401);

  const searchUrl = new URL("https://api.spotify.com/v1/search");
  searchUrl.searchParams.set("q", query);
  searchUrl.searchParams.set("type", "artist");
  searchUrl.searchParams.set("limit", "5");

  const res = await fetch(searchUrl.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) return json({ artists: [] });

  const data = await res.json();
  const artists = (data.artists?.items || []).map((a) => ({
    id: a.id,
    name: a.name,
    image: a.images?.[a.images.length - 1]?.url || null,
    followers: a.followers?.total || 0,
  }));

  return json({ artists });
}

// ============================================================
// HISTORY
// ============================================================

async function handleHistory(url, env) {
  const uid = url.searchParams.get("uid");
  if (!uid) return json({ error: "Missing uid" }, 400);

  const history = await env.DB.prepare(
    `SELECT spotify_playlist_id, task, target_minutes, actual_seconds, track_count, created_at
     FROM playlists WHERE spotify_user_id = ? ORDER BY created_at DESC LIMIT 20`
  )
    .bind(uid)
    .all();

  return json({ history: history.results });
}

// ============================================================
// HELPERS
// ============================================================

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}