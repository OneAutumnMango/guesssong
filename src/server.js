import http from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readFile } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Game } from './game.js';
import { perPlayerCount } from './logic.js';
import * as realSpotify from './spotify.js';
import { joinUrl, qrSvg } from './qr.js';
import { SpotifyError, makePkce, authUrl } from './spotify.js';

const MAX_ROOMS = 20;
const MAX_PENDING = 1000;
const GRACE_MS = 1100;
const STATE_TTL = 10 * 60 * 1000;
const ABANDON_TTL = 30 * 60 * 1000;
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const HOST_ONLY = new Set(['settings', 'start', 'play', 'next', 'addBot', 'removeBot', 'pause', 'resume', 'reveal', 'toLobby', 'screenRemove', 'audio']);
const defaultPublic = fileURLToPath(new URL('../public', import.meta.url));

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function createServer({ clientId, publicUrl: rawPublicUrl, spotify = realSpotify, durationMs = 20000, publicDir = defaultPublic, fetchTimeoutMs = 15000, pingMs = 30000, devMode = false, botDelayMs = [2000, 15000], returnDropMs = 30000, version = 'dev' }) {
  const pending = new Map(); // state -> { verifier, room, createdAt }
  const rooms = new Map(); // code -> { game, players: Map<key,{id,token,socket}>, bots: ids, botTimers: Set, botN, timer, starting, emptySince, returned, drops, idle }
  const publicUrl = rawPublicUrl.replace(/\/$/, '');
  const redirectUri = publicUrl + '/callback';
  const root = resolve(publicDir);

  const send = (ws, m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

  // Tokens are kept while the room lives, so this is only someone whose Spotify access stopped working.
  // Not while a start is in flight: their token may be about to be replaced.
  const needsToken = (room, e) => room.game.phase === 'lobby' && !room.starting && !e.token;

  // Players a returned-to lobby is still waiting for: away, or not logged in again yet.
  function waitingFor(room) {
    if (!room.returned || room.game.phase !== 'lobby') return [];
    return [...room.players.values()].filter((e) => (!e.token || !room.game.players.get(e.id).connected) && !(e.token && room.idle.get(e.id) === null)).map((e) => e.id);
  }

  // A logged-in player who stays away for returnDropMs stays in the room but no longer blocks Start.
  // room.idle: id -> timer, or null once the delay has passed.
  function syncIdle(code, room) {
    const away = new Set(room.returned && room.game.phase === 'lobby' ? [...room.players.values()].filter((e) => e.token && !e.socket).map((e) => e.id) : []);
    for (const [id, t] of room.idle) {
      if (!away.has(id)) { clearTimeout(t); room.idle.delete(id); }
    }
    for (const id of away) {
      if (room.idle.has(id)) continue;
      room.idle.set(id, setTimeout(() => {
        room.idle.set(id, null);
        if (rooms.get(code) === room) broadcast(code, room);
      }, returnDropMs).unref());
    }
  }

  // The TV screen is not a player: it holds no Spotify token, sees only the public view, and plays the audio.
  const screenOn = (room) => !!room.screen; // its socket, or null

  function screenView(code, room) {
    const { game } = room;
    const track = ['between', 'playing', 'reveal'].includes(game.phase) ? game.queue[game.round].track : null;
    return { ...game.view(null), code, joinUrl: joinUrl(publicUrl, code), screen: true, ...(track && { nextUri: track.uri }) };
  }

  function broadcast(code, room) {
    syncDrops(code, room);
    syncIdle(code, room);
    const waiting = waitingFor(room);
    const loggingIn = waiting.filter((id) => [...room.players.values()].some((e) => e.id === id && !e.token));
    for (const p of room.players.values()) {
      if (p.socket) send(p.socket, { type: 'state', view: { ...room.game.view(p.id), code, joinUrl: joinUrl(publicUrl, code), needsToken: needsToken(room, p), waiting, loggingIn, hasScreen: screenOn(room), ...(devMode && { dev: true }) } });
    }
    if (screenOn(room)) send(room.screen, { type: 'state', view: screenView(code, room) });
  }

  function clearDrops(room) {
    for (const t of [...room.drops.values(), ...room.idle.values()]) clearTimeout(t);
    room.drops.clear();
    room.idle.clear();
  }

  // In a returned-to lobby, someone who has not logged in again (no token) and stays away must not block
  // Start: a player is removed after returnDropMs; the host, after 4x that, hands over the role. Logging in
  // protects them (a locked phone is not removed). Runs on every broadcast, which follows every change.
  const stranded = (room, e) => room.returned && room.game.phase === 'lobby' && !e.token && !e.socket;

  // The first connected human, in join order, who could take over as host.
  function heir(room) {
    const entries = [...room.players.values()];
    return [...room.game.players.keys()].find((id) => id !== room.game.hostId && entries.some((e) => e.id === id && e.socket));
  }

  // room.drops: id -> timer, or null for a host whose time is up while nobody could take over.
  function syncDrops(code, room) {
    const away = new Set([...room.players.values()].filter((e) => stranded(room, e)).map((e) => e.id));
    for (const [id, t] of room.drops) {
      if (!away.has(id)) { clearTimeout(t); room.drops.delete(id); }
    }
    for (const id of away) {
      const overdue = room.drops.get(id) === null && heir(room) !== undefined;
      if (room.drops.has(id) && !overdue) continue;
      const delay = overdue ? 0 : id === room.game.hostId ? 4 * returnDropMs : returnDropMs;
      room.drops.set(id, setTimeout(() => dropPlayer(code, room, id), delay).unref());
    }
  }

  // Timer callback: must not throw.
  function dropPlayer(code, room, id) {
    room.drops.delete(id);
    if (rooms.get(code) !== room || room.game.phase !== 'lobby') return;
    const entry = [...room.players.values()].find((e) => e.id === id);
    if (!entry || !stranded(room, entry)) return;
    if (!room.starting) { // mid-start the player list must not change; broadcast re-arms
      if (id !== room.game.hostId) removeAway(room, id);
      else {
        const next = heir(room);
        if (next === undefined) { room.drops.set(id, null); return; }
        for (const [key, e] of room.players) if (e === entry) room.players.delete(key);
        room.game.passHost(next);
      }
    }
    broadcast(code, room);
  }

  function removeAway(room, id) {
    for (const [key, e] of room.players) if (e.id === id) room.players.delete(key);
    room.game.removePlayer(id);
  }

  function returnToLobby(room) {
    room.game.reset(); // throws in the lobby, before anything else is touched
    clearTimeout(room.timer);
    clearBots(room);
    room.returned = true;
    for (const e of [...room.players.values()]) {
      if (!e.socket && e.id !== room.game.hostId) removeAway(room, e.id);
    }
  }

  // Review can become startable on any connectivity change, so every such change re-checks.
  function recheck(room) {
    try { room.game.checkReady(); } catch (e) { console.error('checkReady failed:', e.message); }
  }

  function clearBots(room) {
    for (const t of room.botTimers) clearTimeout(t);
    room.botTimers.clear();
  }

  // Dev mode only: each test player guesses once, at a random time, at a random other player.
  // Dev only: bot guess timers are deliberately not paused by pauseRound.
  function scheduleBots(code, room) {
    const [min, max] = botDelayMs;
    for (const id of room.bots) {
      const t = setTimeout(() => {
        room.botTimers.delete(t);
        try {
          const { game } = room;
          if (game.phase !== 'playing') return;
          const others = game.participants().filter((x) => x !== id);
          if (!others.length) return;
          if (!game.guess(id, others[Math.floor(Math.random() * others.length)])) return;
          if (game.allGuessed()) finishRound(code, room); else broadcast(code, room);
        } catch { /* illegal or late guess: ignore */ }
      }, min + Math.random() * (max - min));
      t.unref();
      room.botTimers.add(t);
    }
  }

  // RTT from our own pings: each carries a server nonce; unknown, malformed or reused pong payloads are ignored.
  function sendPing(ws) {
    if (ws.readyState !== 1) return;
    const nonce = String(++ws.pingSeq);
    ws.pings.set(nonce, performance.now());
    if (ws.pings.size > 10) ws.pings.delete(ws.pings.keys().next().value);
    ws.ping(nonce);
  }

  function onPong(ws, data) {
    ws.isAlive = true;
    const key = Buffer.isBuffer(data) && data.length <= 16 ? data.toString() : '';
    const sent = ws.pings.get(key);
    if (sent === undefined) return;
    ws.pings.delete(key);
    ws.rtts.push(performance.now() - sent);
    if (ws.rtts.length > 5) ws.rtts.shift();
    ws.rtt = Math.min(...ws.rtts);
  }

  // A round stays open a fixed extra time for in-flight guesses while a connected human can still guess.
  function graceFor(room) {
    for (const e of room.players.values()) if (e.socket && room.game.guessProblem(e.id) === null) return GRACE_MS;
    return 0;
  }

  function finishRound(code, room) {
    clearTimeout(room.timer);
    clearBots(room);
    if (room.game.phase !== 'playing') return; // guards double endRound
    room.game.endRound();
    broadcast(code, room);
  }

  function startRound(code, room) {
    const { game } = room;
    game.beginRound();
    scheduleBots(code, room);
    for (const e of room.players.values()) if (e.socket) sendPing(e.socket); // fresh RTT sample for the round
    if (game.settings.timer) room.timer = setTimeout(() => finishRound(code, room), durationMs + graceFor(room));
  }

  function pauseRound(room) {
    room.game.pauseRound();
    clearTimeout(room.timer);
  }

  function resumeRound(code, room) {
    const left = room.game.resumeRound();
    room.timer = setTimeout(() => finishRound(code, room), left + graceFor(room));
  }

  // The host's phone drives the screen's player. In a timed round the clock follows the music.
  function screenAudio(code, room, cmd) {
    const { game } = room;
    if (!['pause', 'resume'].includes(cmd)) throw new Error('Unknown audio command');
    if (!screenOn(room)) throw new Error('No TV screen connected');
    if (game.phase !== 'playing') throw new Error('Not playing');
    if (game.settings.timer) {
      if (cmd === 'pause' && game.pausedAt === null) pauseRound(room);
      else if (cmd === 'resume' && game.pausedAt !== null) resumeRound(code, room);
    }
    send(room.screen, { type: 'audio', cmd });
  }

  // Anyone with the room code may be the screen (friends only, by the owner's choice). The newest one wins.
  function joinScreen(ws, roomCode) {
    const code = typeof roomCode === 'string' ? roomCode.toUpperCase() : '';
    const room = rooms.get(code);
    if (!room) throw new Error('That room does not exist.');
    const old = room.screen;
    room.screen = ws;
    ws.ctx = { code, room, screen: true };
    old?.close(1000);
    sendPing(ws);
    broadcast(code, room);
  }

  // A working access token for this player, refreshed if it is about to expire.
  async function accessFor(e) {
    if (e.token.expiresAt - Date.now() < 60000) e.token = await spotify.refresh({ clientId, refreshToken: e.token.refresh });
    return e.token.access;
  }

  async function doStart(code, room) {
    if (room.starting) throw new Error('Start already in progress');
    const waiting = waitingFor(room);
    if (waiting.length) throw new Error(`Still waiting for: ${waiting.map((id) => room.game.players.get(id).name).join(', ')}`);
    room.starting = true;
    try {
      const { game } = room;
      const ids = game.participants().filter((id) => !game.players.get(id).bot);
      const hostExtra = room.bots.length > 0 && !ids.includes(game.hostId); // non-playing host still lends songs to bots
      const fetchIds = hostExtra ? [...ids, game.hostId] : ids;
      const withTimeout = (p) => {
        let t;
        const timer = new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), fetchTimeoutMs); });
        return Promise.race([p, timer]).finally(() => clearTimeout(t));
      };
      const results = await Promise.allSettled(fetchIds.map((id) => {
        const e = [...room.players.values()].find((x) => x.id === id);
        return withTimeout((async () => {
          try {
            return await spotify.fetchPool(e?.token && await accessFor(e), game.settings.source, undefined, undefined, game.settings);
          } catch (err) { // access revoked or expired for good: forget it, so they are asked to log in again
            if (e && (err?.status === 401 || (err?.status === 400 && /invalid_grant/.test(err.message)))) e.token = null;
            throw err;
          }
        })());
      }));
      const pools = {};
      let hostPool;
      for (const [i, id] of fetchIds.entries()) {
        if (results[i].status === 'rejected') throw new Error(`Could not load songs for ${game.players.get(id).name}`);
        if (id === game.hostId && hostExtra) hostPool = results[i].value; else pools[id] = results[i].value;
      }
      if (room.bots.length) { // test players borrow the host's songs (or the first real player's)
        const src = hostPool ?? pools[game.hostId] ?? pools[ids[0]];
        if (!src?.length) throw new Error('No songs available for test players');
        const sizes = [...ids.map((id) => pools[id].length), ...room.bots.map(() => src.length)];
        const per = perPlayerCount(game.settings.perPerson, sizes); // same count Game.start will use
        const sharers = room.bots.length + (hostPool ? 0 : 1); // players drawing from the one shared pool
        if (per * sharers > src.length) {
          const k = room.bots.length;
          throw new Error(`Not enough songs for ${k} test player${k === 1 ? '' : 's'}; lower Songs per person or add fewer test players`);
        }
        for (const b of room.bots) pools[b] = [...src];
      }
      game.start(pools);
      for (const b of room.bots) game.setReady(b);
      recheck(room);
    } finally {
      room.starting = false;
      // tell anyone whose access stopped working during this start
      if ([...room.players.values()].some((e) => needsToken(room, e))) broadcast(code, room);
    }
  }

  async function onMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return send(ws, { type: 'error', message: 'Bad JSON' }); }
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.type !== 'string') {
      return send(ws, { type: 'error', message: 'Bad message' });
    }
    try {
      if (m.type === 'screen') {
        if (ws.ctx) throw new Error('Already connected');
        return joinScreen(ws, m.code);
      }
      if (m.type === 'hello') {
        if (typeof m.key !== 'string') throw new Error('Bad key');
        if (ws.ctx) throw new Error('Already connected');
        for (const [code, room] of rooms) {
          const p = room.players.get(m.key);
          if (!p) continue;
          const old = p.socket;
          p.socket = ws;
          ws.ctx = { code, room, key: m.key };
          if (old && old !== ws) old.close(1000);
          room.emptySince = null;
          sendPing(ws);
          room.game.setConnected(p.id, true);
          recheck(room);
          return broadcast(code, room);
        }
        send(ws, { type: 'error', message: 'Unknown key' });
        return ws.close(1000);
      }
      const ctx = ws.ctx;
      if (!ctx) throw new Error('Say hello first');
      const { code, room } = ctx;
      const { game } = room;
      if (ctx.screen) { // all a screen may do: report that the music has started
        if (m.type !== 'play' || room.screen !== ws) throw new Error('A screen cannot do that');
        startRound(code, room);
        return broadcast(code, room);
      }
      const me = room.players.get(ctx.key).id;
      if (HOST_ONLY.has(m.type) && me !== game.hostId) throw new Error('Only the host can do that');
      switch (m.type) {
        case 'settings':
          if (room.starting) throw new Error('Game is starting; settings are locked');
          if (!m.settings || typeof m.settings !== 'object' || Array.isArray(m.settings)) throw new Error('Bad settings');
          game.configure(m.settings);
          break;
        case 'start':
          await doStart(code, room);
          break;
        case 'addBot':
        case 'removeBot': {
          if (!devMode) throw new Error('Dev mode is off');
          if (room.starting) throw new Error('Game is starting');
          if (m.type === 'addBot') {
            const n = room.botN + 1;
            game.addPlayer(`bot:${n}`, `Test ${n}`, false, true); // ':' cannot appear in a Spotify id
            room.botN = n;
            room.bots.push(`bot:${n}`);
          } else {
            if (!room.bots.length) throw new Error('No test players to remove');
            game.removePlayer(room.bots.at(-1)); // throws outside the lobby, before the list is touched
            room.bots.pop();
          }
          break;
        }
        case 'remove':
          if (typeof m.trackId !== 'string') throw new Error('Bad trackId');
          game.removeTrack(me, m.trackId);
          break;
        case 'restore':
          if (typeof m.trackId !== 'string') throw new Error('Bad trackId');
          game.restoreTrack(me, m.trackId);
          break;
        case 'ready':
          game.setReady(me);
          break;
        case 'play':
          if (screenOn(room) && game.phase === 'between') return send(room.screen, { type: 'audio', cmd: 'play' });
          startRound(code, room);
          break;
        case 'pause':
          pauseRound(room);
          break;
        case 'resume':
          resumeRound(code, room);
          break;
        case 'audio':
          screenAudio(code, room, m.cmd);
          break;
        case 'screenRemove': {
          const old = room.screen;
          room.screen = null;
          old?.close(1000);
          break;
        }
        case 'reveal':
          if (game.phase !== 'playing') throw new Error('Not playing');
          if (game.settings.timer) throw new Error('This round has a timer');
          return finishRound(code, room);
        case 'guess':
          if (typeof m.playerId !== 'string' || !game.players.has(m.playerId)) throw new Error('Unknown player');
          { const problem = game.guessProblem(me, ws.rtt);
            if (problem) throw new Error(problem);
            game.guess(me, m.playerId, ws.rtt); }
          if (game.allGuessed()) return finishRound(code, room);
          break;
        case 'toLobby':
          returnToLobby(room);
          break;
        case 'next':
          game.next();
          break;
        default:
          throw new Error('Unknown message type');
      }
      broadcast(code, room);
    } catch (e) {
      send(ws, { type: 'error', message: e instanceof Error ? e.message : 'Error' });
    }
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  wss.on('connection', (ws) => {
    ws.on('message', (d) => { onMessage(ws, d.toString()).catch((e) => console.error('ws handler failed:', e?.message)); });
    ws.on('error', () => {});
    ws.isAlive = true;
    ws.rtt = 0; ws.rtts = []; ws.pings = new Map(); ws.pingSeq = 0;
    ws.on('pong', (d) => onPong(ws, d));
    const ping = setInterval(() => { // keepalive for proxies, and drops peers that stopped answering
      if (!ws.isAlive) return ws.terminate();
      ws.isAlive = false;
      sendPing(ws);
    }, pingMs);
    ping.unref();
    ws.on('close', () => {
      clearInterval(ping);
      const c = ws.ctx;
      if (c?.screen) {
        if (c.room.screen !== ws) return; // replaced or removed
        c.room.screen = null;
        if (rooms.get(c.code) === c.room) broadcast(c.code, c.room);
        return;
      }
      const p = c?.room.players.get(c.key);
      if (!p || p.socket !== ws) return; // replaced by a reconnect
      p.socket = null;
      c.room.game.setConnected(p.id, false);
      recheck(c.room); // a leaver must not stall review
      if (![...c.room.players.values()].some((e) => e.socket)) c.room.emptySince = Date.now();
      if (rooms.get(c.code) === c.room) broadcast(c.code, c.room);
    });
  });

  const page = (res, status, msg) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Guess the Song</title><p>${esc(msg)}</p><p><a href="/">Back</a></p>`);
  };

  async function login(url, res) {
    const room = url.searchParams.get('room') ?? '';
    if (room === 'new') {
      if (rooms.size >= MAX_ROOMS) return page(res, 503, 'The server is full right now. Try again later.');
    } else {
      if (!/^[A-Z]{4}$/.test(room) || !rooms.has(room)) return page(res, 404, 'That room does not exist.');
    }
    if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value); // evict oldest so anonymous GETs cannot lock others out
    const state = randomBytes(24).toString('base64url');
    const { verifier, challenge } = makePkce();
    pending.set(state, { verifier, room, createdAt: Date.now() });
    res.writeHead(302, { Location: authUrl({ clientId, redirectUri, state, challenge }) });
    res.end();
  }

  async function callback(url, res) {
    const state = url.searchParams.get('state') ?? '';
    const code = url.searchParams.get('code') ?? '';
    const p = pending.get(state);
    pending.delete(state); // single use
    if (!p || Date.now() - p.createdAt > STATE_TTL) return page(res, 400, 'Login expired or invalid. Start again from the game page.');
    if (!code) return page(res, 400, 'Spotify did not return a login code (access was denied?).');
    let token, profile;
    try {
      token = await spotify.exchangeCode({ clientId, redirectUri, code, verifier: p.verifier });
      profile = await spotify.fetchProfile(token.access);
    } catch (e) {
      if (e instanceof SpotifyError && e.status === 403) return page(res, 403, "Your Spotify account isn't on the allowlist; ask the host to add it.");
      return page(res, 502, 'Spotify login failed. Please try again.');
    }
    let roomCode = p.room;
    let room;
    if (roomCode === 'new') {
      if (rooms.size >= MAX_ROOMS) return page(res, 503, 'The server is full right now. Try again later.');
      do { roomCode = Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join(''); } while (rooms.has(roomCode));
      room = { game: new Game({ durationMs }), players: new Map(), bots: [], botTimers: new Set(), botN: 0, timer: null, starting: false, emptySince: Date.now(), returned: false, drops: new Map(), idle: new Map(), screen: null };
      rooms.set(roomCode, room);
    } else {
      room = rooms.get(roomCode);
      if (!room) return page(res, 404, 'That room no longer exists.');
    }
    const key = randomBytes(16).toString('hex');
    const existing = [...room.players].find(([, e]) => e.id === profile.id);
    if (existing) { // same Spotify account logging in again: rotate its key
      room.players.delete(existing[0]);
      existing[1].socket?.close(1000);
      room.players.set(key, { id: profile.id, token, socket: null });
      room.game.setConnected(profile.id, false);
      recheck(room); // the old socket's close handler returns early (its key is gone)
      if (!room.emptySince && ![...room.players.values()].some((e) => e.socket)) room.emptySince = Date.now();
      broadcast(roomCode, room);
    } else {
      if (room.starting) return page(res, 409, 'The host is starting the game; try again in a moment.');
      try {
        room.game.addPlayer(profile.id, profile.name, p.room === 'new');
      } catch (e) {
        if (p.room === 'new') rooms.delete(roomCode);
        return page(res, 403, e.message === 'Room is full' ? 'That room is full.' : 'That room has already started.');
      }
      room.players.set(key, { id: profile.id, token, socket: null });
    }
    res.writeHead(302, { Location: `/play.html#key=${key}` });
    res.end();
  }

  async function qr(url, res) {
    const room = url.searchParams.getAll('room');
    if (room.length !== 1 || !/^[A-Z]{4}$/.test(room[0]) || !rooms.has(room[0])) return page(res, 404, 'Not found');
    let svg;
    try { svg = qrSvg(joinUrl(publicUrl, room[0])); } catch (e) { // the library throws plain strings for oversized input
      console.error('qr failed:', String(e));
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('QR code unavailable');
    }
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    res.end(svg);
  }

  async function serveStatic(url, res) {
    let path;
    try { path = decodeURIComponent(url.pathname); } catch { return page(res, 400, 'Bad request'); }
    if (path.includes('\0')) return page(res, 400, 'Bad request');
    if (path.endsWith('/')) path += 'index.html';
    const file = resolve(root, '.' + path);
    if (file !== root && !file.startsWith(root + sep)) return page(res, 404, 'Not found');
    try {
      let body = await readFile(file);
      if (extname(file) === '.html') body = body.toString().replaceAll('{{version}}', () => esc(version));
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
      res.end(body);
    } catch {
      page(res, 404, 'Not found');
    }
  }

  const server = http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return page(res, 400, 'Bad request'); }
    const h = req.method === 'GET' || req.method === 'HEAD'
      ? url.pathname === '/login' ? login : url.pathname === '/callback' ? callback : url.pathname === '/qr.svg' ? qr : serveStatic
      : null;
    if (!h) return page(res, 405, 'Method not allowed');
    h(url, res).catch((e) => { console.error('request failed:', e?.message); if (!res.headersSent) page(res, 500, 'Server error'); else res.end(); });
  });

  server.on('upgrade', (req, socket, head) => {
    let path;
    try { path = new URL(req.url, 'http://localhost').pathname; } catch { return socket.destroy(); }
    if (path !== '/ws') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [s, p] of pending) if (now - p.createdAt > STATE_TTL) pending.delete(s);
    for (const [code, r] of rooms) {
      if (r.emptySince && now - r.emptySince > ABANDON_TTL) { r.screen?.close(1000); clearTimeout(r.timer); clearBots(r); clearDrops(r); rooms.delete(code); }
    }
  }, 60000);
  sweep.unref();
  server.on('close', () => {
    clearInterval(sweep);
    for (const r of rooms.values()) { clearTimeout(r.timer); clearBots(r); clearDrops(r); }
    wss.close();
  });

  server.rooms = rooms; // exposed for tests only; never serialised
  return server;
}

// Entry point: `node src/server.js` reads config from env vars only.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { SPOTIFY_CLIENT_ID, PUBLIC_URL, PORT = '3000' } = process.env;
  if (!SPOTIFY_CLIENT_ID || !PUBLIC_URL) { console.error('SPOTIFY_CLIENT_ID and PUBLIC_URL are required'); process.exit(1); }
  const devMode = process.env.DEV_MODE === '1';
  if (devMode) {
    let host = '';
    try { host = new URL(PUBLIC_URL).hostname; } catch { /* refused below */ }
    if (host !== '127.0.0.1' && host !== 'localhost') {
      console.error('DEV_MODE=1 refused: dev mode only runs when PUBLIC_URL is on 127.0.0.1 or localhost');
      process.exit(1);
    }
    console.error('DEV MODE ON: test players enabled, never run this in production');
  }
  const server = createServer({ clientId: SPOTIFY_CLIENT_ID, publicUrl: PUBLIC_URL.replace(/\/$/, ''), devMode, version: process.env.APP_VERSION || undefined }).listen(Number(PORT), devMode ? '127.0.0.1' : undefined);
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); }); // open websockets would delay close
}
