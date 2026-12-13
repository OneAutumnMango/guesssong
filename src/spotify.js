import { randomBytes, createHash } from 'node:crypto';

const SCOPE = 'user-library-read user-read-recently-played user-top-read';
const API = 'https://api.spotify.com/v1';

export class SpotifyError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'SpotifyError';
    this.status = status;
  }
}

export function makePkce() {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function authUrl({ clientId, redirectUri, state, challenge }) {
  const p = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
    scope: SCOPE, state, code_challenge_method: 'S256', code_challenge: challenge,
  });
  return 'https://accounts.spotify.com/authorize?' + p;
}

// Never put the token or Authorization header in errors; only the response body.
async function call(fetchFn, url, opts) {
  const r = await fetchFn(url, opts);
  if (!r.ok) throw new SpotifyError(r.status, await r.text());
  try {
    return await r.json();
  } catch {
    throw new SpotifyError(r.status, 'invalid JSON');
  }
}

// Returns { access, refresh, expiresAt }. Spotify may omit a new refresh token, so the old one is kept.
async function requestToken(params, fetchFn, oldRefresh) {
  const j = await call(fetchFn, 'https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  if (!j.access_token) throw new SpotifyError(502, 'no access_token in token response');
  return { access: j.access_token, refresh: j.refresh_token ?? oldRefresh, expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000 };
}

export const exchangeCode = async ({ clientId, redirectUri, code, verifier }, fetchFn = fetch) =>
  requestToken({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }, fetchFn);

export const refresh = async ({ clientId, refreshToken }, fetchFn = fetch) =>
  requestToken({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId }, fetchFn, refreshToken);

const get = (token, path, fetchFn) => call(fetchFn, API + path, { headers: { Authorization: `Bearer ${token}` } });

export async function fetchProfile(token, fetchFn = fetch) {
  const j = await get(token, '/me', fetchFn);
  return { id: j.id, name: j.display_name || j.id };
}

const toTracks = (items) => {
  const seen = new Map();
  for (const t of (items ?? []).map((i) => i?.track)) {
    if (t && t.id && !seen.has(t.id)) {
      seen.set(t.id, { id: t.id, uri: 'spotify:track:' + t.id, title: t.name, artist: (t.artists ?? []).map((a) => a.name).join(', ') });
    }
  }
  return [...seen.values()];
};

const shuffle = (a, rng) => { // Fisher-Yates, in place
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

export async function fetchPool(token, source, fetchFn = fetch, rng = Math.random, { topRange = 'short_term', topLimit = 50 } = {}) {
  if (source === 'mix') { // trim each source to the smallest, so a huge library does not drown out the others
    const all = await Promise.all(['liked', 'top', 'recents'].map((s) => fetchPool(token, s, fetchFn, rng, { topRange, topLimit })));
    const found = all.filter((p) => p.length);
    const size = Math.min(...found.map((p) => p.length));
    return [...new Map(found.flatMap((p) => shuffle(p, rng).slice(0, size)).map((t) => [t.id, t])).values()];
  }
  if (source === 'top') {
    const { items } = await get(token, `/me/top/tracks?time_range=${topRange}&limit=${topLimit}`, fetchFn);
    return toTracks((items ?? []).map((track) => ({ track })));
  }
  if (source === 'recents') {
    return toTracks((await get(token, '/me/player/recently-played?limit=50', fetchFn)).items);
  }
  const { total } = await get(token, '/me/tracks?limit=1', fetchFn);
  const pages = Array.from({ length: Math.ceil(total / 50) }, (_, i) => i);
  shuffle(pages, rng); // then take 5
  const got = await Promise.all(pages.slice(0, 5).map((p) => get(token, `/me/tracks?limit=50&offset=${p * 50}`, fetchFn)));
  return toTracks(got.flatMap((g) => g.items ?? []));
}
