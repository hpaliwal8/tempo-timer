export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (url.pathname.startsWith("/api/")) {
      try {
        let response;

        switch (url.pathname) {
          case "/api/generate":
            response = await handleGenerate(request, env);
            break;
          case "/api/search-artists":
            response = await handleSearchArtists(url, env);
            break;
          case "/api/history":
            response = await handleHistory(url, env);
            break;
          case "/api/setup-login":
            response = handleSetupLogin(env, url);
            break;
          case "/api/setup-callback":
            response = await handleSetupCallback(request, env, url);
            break;
          default:
            response = json({ error: "Not found" }, 404);
        }

        if (response.status >= 300 && response.status < 400) return response;
        const newHeaders = new Headers(response.headers);
        Object.entries(corsHeaders).forEach(([k, v]) => newHeaders.set(k, v));
        return new Response(response.body, { status: response.status, headers: newHeaders });
      } catch (err) {
        console.error("API Error:", err.message, err.stack);
        return json({ error: err.message }, 500);
      }
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },
};

// ============================================================
// ONE-TIME SETUP — Authenticate the service account (your Spotify)
// Visit /api/setup-login once to store your credentials in D1
// ============================================================

function handleSetupLogin(env, url) {
  const scopes = "playlist-modify-public playlist-modify-private ugc-image-upload";
  const redirectUri = env.SPOTIFY_REDIRECT_URI || `${url.origin}/api/setup-callback`;

  const authUrl = new URL("https://accounts.spotify.com/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", env.SPOTIFY_CLIENT_ID);
  authUrl.searchParams.set("scope", scopes);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", crypto.randomUUID());

  return Response.redirect(authUrl.toString(), 302);
}

async function handleSetupCallback(request, env, url) {
  const code = url.searchParams.get("code");
  if (!code) return new Response("Auth denied.", { status: 400 });

  const redirectUri = env.SPOTIFY_REDIRECT_URI || `${url.origin}/api/setup-callback`;

  const tokenRes = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`),
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
  });

  if (!tokenRes.ok) return new Response("Token exchange failed", { status: 500 });
  const tokens = await tokenRes.json();

  const profileRes = await fetch("https://api.spotify.com/v1/me", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const profile = await profileRes.json();

  await env.DB.prepare(
    `INSERT INTO service_account (id, spotify_user_id, display_name, access_token, refresh_token, token_expires_at)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       spotify_user_id = excluded.spotify_user_id, display_name = excluded.display_name,
       access_token = excluded.access_token, refresh_token = excluded.refresh_token,
       token_expires_at = excluded.token_expires_at`
  ).bind(profile.id, profile.display_name || profile.id, tokens.access_token, tokens.refresh_token, Math.floor(Date.now() / 1000) + tokens.expires_in).run();

  return new Response(`Service account linked: ${profile.display_name} (${profile.id}). All playlists will be created on this account. You can close this page.`, { status: 200 });
}

// ============================================================
// SERVICE ACCOUNT TOKEN
// ============================================================

async function getServiceToken(env) {
  const account = await env.DB.prepare(
    "SELECT access_token, refresh_token, token_expires_at FROM service_account WHERE id = 1"
  ).first();
  if (!account) return null;

  if (account.token_expires_at > Math.floor(Date.now() / 1000) + 60) {
    return account.access_token;
  }

  console.log("Refreshing service account token...");
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`),
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: account.refresh_token }),
  });

  if (!res.ok) { console.error("Token refresh failed"); return null; }
  const tokens = await res.json();

  await env.DB.prepare("UPDATE service_account SET access_token = ?, token_expires_at = ? WHERE id = 1")
    .bind(tokens.access_token, Math.floor(Date.now() / 1000) + tokens.expires_in).run();

  return tokens.access_token;
}

// ============================================================
// GENERATE PLAYLIST
// ============================================================

async function handleGenerate(request, env) {
  const { task, minutes, vibe, artists, tolerance, session_id } = await request.json();
  if (!task || !minutes) return json({ error: "Missing task or minutes" }, 400);

  const targetSeconds = minutes * 60;
  const toleranceSec = typeof tolerance === "number" ? tolerance : 30;
  const artistNames = (artists || []).map((a) => a.name);

  console.log("[1] Getting service account token...");
  const accessToken = await getServiceToken(env);
  if (!accessToken) return json({ error: "Service account not configured. Admin needs to visit /api/setup-login" }, 500);

  console.log("[2] Asking AI for song vibes + playlist metadata...");
  const aiResult = await getAICuration(task, minutes, vibe, artistNames, env);
  console.log("[2] AI result:", JSON.stringify(aiResult).slice(0, 300));

  console.log("[3] Searching Spotify...");
  const candidateTracks = await searchSpotifyTracks(aiResult.queries, accessToken);

  if (artistNames.length > 0) {
    console.log("[3b] Searching for tracks by preferred artists...");
    const artistTracks = await searchSpotifyTracks(artistNames.map((n) => `artist:${n}`), accessToken);
    const existingIds = new Set(candidateTracks.map((t) => t.id));
    for (const t of artistTracks) { if (!existingIds.has(t.id)) { candidateTracks.push(t); existingIds.add(t.id); } }
    console.log("[3b] Total after artist merge:", candidateTracks.length);
  }

  console.log("[3] Found", candidateTracks.length, "candidate tracks");
  if (candidateTracks.length === 0) return json({ error: "Couldn't find matching tracks. Try a different description." }, 400);

  console.log("[4] Bin-packing to", targetSeconds, "s, tolerance:", toleranceSec, "s");
  const artistNamesLower = artistNames.map((n) => n.toLowerCase());
  const boosted = candidateTracks.map((t) => ({ ...t, isPreferred: artistNamesLower.some((a) => t.artist.toLowerCase().includes(a)) }));
  const selectedTracks = binPackTracks(boosted, targetSeconds, toleranceSec);
  const actualSeconds = selectedTracks.reduce((sum, t) => sum + t.duration_s, 0);
  console.log("[4] Selected", selectedTracks.length, "tracks, total:", actualSeconds, "s");
  if (selectedTracks.length === 0) return json({ error: "Couldn't assemble a playlist for that duration. Try adjusting the time." }, 400);

  console.log("[5] Creating Spotify playlist...");
  const playlistName = aiResult.name;
  const playlist = await createSpotifyPlaylist(playlistName, `${aiResult.description} · Made with Tempo`, selectedTracks, accessToken);
  console.log("[5] Playlist created:", playlist.id);

  try {
    console.log("[6] Generating cover image...");
    await generateAndUploadCover(playlist.id, task, aiResult.image_prompt, accessToken, env);
  } catch (imgErr) { console.error("[6] Cover image failed:", imgErr.message); }

  await env.DB.prepare(
    `INSERT INTO playlists (session_id, spotify_playlist_id, task, target_minutes, actual_seconds, track_count) VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(session_id || "anon", playlist.id, task, minutes, actualSeconds, selectedTracks.length).run();

  return json({
    playlist: { id: playlist.id, url: playlist.external_urls?.spotify || `https://open.spotify.com/playlist/${playlist.id}`, name: playlistName },
    tracks: selectedTracks.map((t) => ({ name: t.name, artist: t.artist, duration_s: t.duration_s, album_art: t.album_art })),
    target_seconds: targetSeconds, actual_seconds: actualSeconds, diff_seconds: actualSeconds - targetSeconds,
  });
}

// ============================================================
// AI CURATION
// ============================================================

async function getAICuration(task, minutes, vibe, artistNames, env) {
  const vibeCtx = vibe ? `\nPreferred vibe/genre: "${vibe}"` : "";
  const artistCtx = artistNames.length > 0 ? `\nPreferred artists: ${artistNames.join(", ")}. Include songs by or similar to these artists.` : "";

  const prompt = `You are a creative music curator. Given a task and duration, generate:
1. A creative, catchy playlist name (short, evocative, NOT just the task repeated)
2. A short playlist description (1 sentence, witty or poetic)
3. 5 Spotify search queries to find matching songs
4. A short image prompt for generating album art (describe a moody, abstract visual)

Task: "${task}"
Duration: ${minutes} minutes${vibeCtx}${artistCtx}

Respond ONLY in this exact JSON format, no markdown, no backticks:
{"name":"...","description":"...","queries":["...","...","...","...","..."],"image_prompt":"..."}`;

  const aiResponse = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
    messages: [
      { role: "system", content: "You are a creative music curator. Respond only with valid JSON." },
      { role: "user", content: prompt },
    ],
    max_tokens: 300, temperature: 0.9,
  });

  const fallback = {
    name: `${task} — ${minutes}min`, description: `A ${minutes}-minute playlist for: ${task}.`,
    queries: ["focus music", "concentration playlist", "ambient work", "chill beats", "instrumental focus"],
    image_prompt: "abstract colorful sound waves on dark background, musical atmosphere",
  };

  try {
    let parsed;
    if (typeof aiResponse === "object" && aiResponse.response) {
      const raw = typeof aiResponse.response === "string" ? aiResponse.response.replace(/```json\s*|```/g, "").trim() : JSON.stringify(aiResponse.response);
      parsed = typeof aiResponse.response === "object" ? aiResponse.response : JSON.parse(raw);
    } else if (typeof aiResponse === "object" && aiResponse.name) { parsed = aiResponse; }
    else if (typeof aiResponse === "string") { parsed = JSON.parse(aiResponse.replace(/```json\s*|```/g, "").trim()); }
    else return fallback;

    return { name: parsed.name || fallback.name, description: parsed.description || fallback.description, queries: Array.isArray(parsed.queries) ? parsed.queries : fallback.queries, image_prompt: parsed.image_prompt || fallback.image_prompt };
  } catch (err) { console.error("AI parse error:", err.message); return fallback; }
}

// ============================================================
// COVER IMAGE
// ============================================================

async function generateAndUploadCover(playlistId, task, imagePrompt, accessToken, env) {
  const imageResponse = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", {
    prompt: `Album cover art, square, no text, no words: ${imagePrompt}`, width: 256, height: 256, num_steps: 4,
  });

  let imageBytes;
  if (imageResponse instanceof ReadableStream) {
    const chunks = []; const reader = imageResponse.getReader();
    while (true) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); }
    const totalLen = chunks.reduce((s, c) => s + c.length, 0);
    imageBytes = new Uint8Array(totalLen); let off = 0;
    for (const c of chunks) { imageBytes.set(c, off); off += c.length; }
  } else if (imageResponse instanceof ArrayBuffer) { imageBytes = new Uint8Array(imageResponse); }
  else if (imageResponse?.image) { await uploadCover(playlistId, imageResponse.image, accessToken); return; }
  else return;

  let bin = ''; const CS = 8192;
  for (let i = 0; i < imageBytes.length; i += CS) { const c = imageBytes.subarray(i, Math.min(i + CS, imageBytes.length)); for (let j = 0; j < c.length; j++) bin += String.fromCharCode(c[j]); }
  const b64 = btoa(bin);
  if (b64.length > 256 * 1024) { console.error("Image too large"); return; }
  await uploadCover(playlistId, b64, accessToken);
}

async function uploadCover(playlistId, b64, accessToken) {
  const res = await fetch(`https://api.spotify.com/v1/playlists/${playlistId}/images`, {
    method: "PUT", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "image/jpeg" }, body: b64,
  });
  if (!res.ok) console.error("Cover upload failed:", res.status, await res.text());
  else console.log("Cover uploaded OK");
}

// ============================================================
// SPOTIFY SEARCH
// ============================================================

async function searchSpotifyTracks(queries, accessToken) {
  const allTracks = new Map();
  for (const query of queries) {
    try {
      const u = new URL("https://api.spotify.com/v1/search");
      u.searchParams.set("q", query); u.searchParams.set("type", "track"); u.searchParams.set("limit", "10");
      const res = await fetch(u.toString(), { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!res.ok) { console.error("Search failed:", res.status); continue; }
      const data = await res.json();
      for (const t of data.tracks?.items || []) {
        if (!allTracks.has(t.id) && t.duration_ms > 30000) {
          allTracks.set(t.id, { id: t.id, uri: t.uri, name: t.name, artist: t.artists.map((a) => a.name).join(", "), duration_s: Math.round(t.duration_ms / 1000), duration_ms: t.duration_ms, album_art: t.album?.images?.[0]?.url || null, popularity: t.popularity });
        }
      }
    } catch (err) { console.error("Search error:", query, err.message); }
  }
  return Array.from(allTracks.values());
}

async function createSpotifyPlaylist(name, description, tracks, accessToken) {
  const createRes = await fetch("https://api.spotify.com/v1/me/playlists", {
    method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name, description, public: true }),
  });
  if (!createRes.ok) { const e = await createRes.text(); throw new Error("Playlist creation failed: " + e); }
  const playlist = await createRes.json();

  const uris = tracks.map((t) => t.uri);
  const addRes = await fetch(`https://api.spotify.com/v1/playlists/${playlist.id}/items`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ uris }),
  });
  if (!addRes.ok) console.error("Failed to add tracks:", await addRes.text());
  else console.log("Tracks added OK");

  return playlist;
}

// ============================================================
// ARTIST SEARCH
// ============================================================

async function handleSearchArtists(url, env) {
  const query = url.searchParams.get("q");
  if (!query || query.length < 2) return json({ artists: [] });

  const accessToken = await getServiceToken(env);
  if (!accessToken) return json({ artists: [] });

  const u = new URL("https://api.spotify.com/v1/search");
  u.searchParams.set("q", query); u.searchParams.set("type", "artist"); u.searchParams.set("limit", "5");
  const res = await fetch(u.toString(), { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) return json({ artists: [] });

  const data = await res.json();
  return json({ artists: (data.artists?.items || []).map((a) => ({ id: a.id, name: a.name, image: a.images?.[a.images.length - 1]?.url || null, followers: a.followers?.total || 0 })) });
}

// ============================================================
// BIN-PACKING
// ============================================================

function binPackTracks(tracks, targetSeconds, toleranceSec = 30) {
  const shuffled = tracks
    .sort((a, b) => b.popularity - a.popularity)
    .map((t) => ({ ...t, sort: Math.random() * 0.2 + (t.popularity / 100) * 0.5 + (t.isPreferred ? 0.3 : 0) }))
    .sort((a, b) => b.sort - a.sort);

  const maxAttempts = toleranceSec <= 5 ? 200 : toleranceSec <= 15 ? 100 : 50;
  const perfectThreshold = Math.max(Math.floor(toleranceSec / 3), 1);
  let bestSelection = [], bestDiff = Infinity;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const pool = [...shuffled].sort(() => Math.random() - 0.5);
    const selected = []; let totalSec = 0;
    for (const track of pool) {
      if (totalSec + track.duration_s > targetSeconds + toleranceSec) continue;
      selected.push(track); totalSec += track.duration_s;
      if (totalSec >= targetSeconds - toleranceSec) break;
    }
    const diff = Math.abs(totalSec - targetSeconds);
    if (diff < bestDiff && totalSec >= targetSeconds - toleranceSec) { bestDiff = diff; bestSelection = selected; }
    if (bestDiff <= perfectThreshold) break;
  }
  return bestSelection;
}

// ============================================================
// HISTORY
// ============================================================

async function handleHistory(url, env) {
  const sid = url.searchParams.get("session_id");
  if (!sid) return json({ error: "Missing session_id" }, 400);
  const history = await env.DB.prepare(
    `SELECT spotify_playlist_id, task, target_minutes, actual_seconds, track_count, created_at FROM playlists WHERE session_id = ? ORDER BY created_at DESC LIMIT 20`
  ).bind(sid).all();
  return json({ history: history.results });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}