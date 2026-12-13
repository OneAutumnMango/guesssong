import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createServer } from '../src/server.js';
import { SpotifyError } from '../src/spotify.js';
import { joinUrl, qrSvg } from '../src/qr.js';

const spotify = {
  exchangeCode: async ({ code }) => {
    if (code === 'bad') throw new SpotifyError(403, 'nope');
    return { access: 'tok-' + code, refresh: 'ref-' + code, expiresAt: Date.now() + 3600e3 };
  },
  fetchProfile: async (token) => ({ id: token.slice(4), name: token.slice(4) }),
  fetchPool: async (token) =>
    token === 'tok-empty' ? [] : Array.from({ length: 20 }, (_, i) => ({ id: `${token}-${i}`, uri: `spotify:track:${token}-${i}`, title: 't' + i, artist: 'a' })),
};

const tmp = mkdtempSync(join(tmpdir(), 'gs-'));
const publicDir = join(tmp, 'pub');
mkdirSync(publicDir);
writeFileSync(join(publicDir, 'play.html'), '<p>hi</p>');
writeFileSync(join(tmp, 'secret.txt'), 'SENTINEL-SECRET');

async function boot(durationMs = 300, extra = {}) {
  const server = createServer({ clientId: 'cid', publicUrl: 'http://x.test', spotify: extra.spotify ?? spotify, durationMs, publicDir, ...extra.opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const sockets = [];
  const login = async (room, code) => {
    const r = await fetch(`${base}/login?room=${room}`, { redirect: 'manual' });
    if (r.status !== 302) return { res: r };
    const state = new URL(r.headers.get('location')).searchParams.get('state');
    const res = await fetch(`${base}/callback?code=${code}&state=${state}`, { redirect: 'manual' });
    const loc = res.headers.get('location');
    return { res, state, key: loc && loc.split('key=')[1] };
  };
  const loginState = async (room) => {
    const r = await fetch(`${base}/login?room=${room}`, { redirect: 'manual' });
    assert.equal(r.status, 302);
    return new URL(r.headers.get('location')).searchParams.get('state');
  };
  const callback = (code, state) => fetch(`${base}/callback?code=${code}&state=${state}`, { redirect: 'manual' });
  const snap = (code) => { const g = server.rooms.get(code).game; return JSON.stringify([g.phase, g.settings, g.round]); };
  const waitStarting = async (room) => {
    for (let i = 0; i < 200 && !room.starting; i++) await new Promise((r) => setTimeout(r, 5));
    if (!room.starting) throw new Error('start never began');
  };
  const connect = async (key) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
    sockets.push(ws);
    const c = { ws, msgs: [], waiters: [] };
    ws.on('message', (d) => { c.msgs.push(JSON.parse(d)); c.waiters.forEach((w) => w()); });
    await new Promise((r) => ws.on('open', r));
    c.send = (m) => ws.send(typeof m === 'string' ? m : JSON.stringify(m));
    c.until = (pred, ms = 3000) => new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('timeout waiting for message')), ms);
      const check = () => {
        while (c.msgs.length) {
          const m = c.msgs.shift();
          if (pred(m)) { clearTimeout(t); c.waiters = c.waiters.filter((w) => w !== check); return res(m); }
        }
      };
      c.waiters.push(check);
      check();
    });
    c.phase = (p) => c.until((m) => m.type === 'state' && m.view.phase === p);
    c.err = () => c.until((m) => m.type === 'error');
    if (key) c.send({ type: 'hello', key });
    return c;
  };
  const close = () => new Promise((r) => { sockets.forEach((s) => s.terminate()); server.close(r); });
  return { server, base, login, loginState, callback, waitStarting, sockets, snap, connect, close };
}

test('full game flow, permissions, reconnect, cleanup', async () => {
  const t = await boot(300);
  try {
    const h = await t.login('new', 'H');
    assert.equal(h.res.status, 302);
    assert.match(h.res.headers.get('location'), /^\/play\.html#key=[0-9a-f]{32}$/);
    const hc = await t.connect(h.key);
    const first = await hc.until((m) => m.type === 'state');
    assert.equal(first.view.phase, 'lobby');
    const code = first.view.code;
    assert.match(code, /^[A-Z]{4}$/);

    const j = await t.login(code, 'J');
    const jc = await t.connect(j.key);
    assert.equal((await jc.phase('lobby')).view.code, code);

    // non-host is rejected in lobby (settings/start)
    const lobbySnap = t.snap(code);
    for (const type of ['start', 'settings']) {
      jc.send({ type, settings: { perPerson: 2, buffer: 0 } });
      assert.match((await jc.err()).message, /host/i);
      assert.equal(t.snap(code), lobbySnap, type + ' changed state');
    }
    jc.send('not json');
    await jc.err();
    jc.send({ type: 'bogus' });
    await jc.err();
    hc.send({ type: 'settings', settings: 'x' });
    await hc.err();
    hc.send({ type: 'settings', settings: { perPerson: -1 } });
    assert.match((await hc.err()).message, /Invalid setting/);

    hc.send({ type: 'settings', settings: { perPerson: 2, buffer: 1 } });
    hc.send({ type: 'start' });
    const hr = await hc.phase('review');
    const jr = await jc.phase('review');
    hc.send({ type: 'remove', trackId: hr.view.myTracks[0].id });
    jc.send({ type: 'remove', trackId: jr.view.myTracks[0].id });
    hc.send({ type: 'ready' });
    jc.send({ type: 'ready' });
    await hc.phase('between');
    await jc.phase('between');

    const betweenSnap = t.snap(code);
    jc.send({ type: 'play' });
    assert.match((await jc.err()).message, /host/i);
    assert.equal(t.snap(code), betweenSnap, 'play changed state');

    // round 1: everyone guesses -> reveal well before the timer
    hc.send({ type: 'play' });
    await hc.phase('playing');
    jc.send({ type: 'guess', playerId: 'nobody' });
    assert.match((await jc.err()).message, /player/i);
    const t0 = performance.now();
    hc.send({ type: 'guess', playerId: 'J' });
    jc.send({ type: 'guess', playerId: 'H' });
    await hc.phase('reveal');
    assert.ok(performance.now() - t0 < 250);
    hc.send({ type: 'guess', playerId: 'J' });
    await hc.until((m) => m.type === 'error' && /Not accepting guesses right now/.test(m.message));
    const revealSnap = t.snap(code);
    jc.send({ type: 'next' });
    assert.match((await jc.until((m) => m.type === 'error' && /host/i.test(m.message))).message, /host/i);
    assert.equal(t.snap(code), revealSnap, 'next changed state');
    hc.send({ type: 'next' });
    await hc.phase('between');

    // reconnect: new socket with same key gets state
    const hc2 = await t.connect(h.key);
    assert.equal((await hc2.until((m) => m.type === 'state')).view.phase, 'between');

    // round 2: nobody guesses -> reveal after the timer
    const t1 = performance.now();
    hc2.send({ type: 'play' });
    await hc2.phase('reveal');
    const dt = performance.now() - t1;
    assert.ok(dt >= 250 && dt <= 1700, `reveal after ${dt}ms`); // 300 + 1100 grace
    hc2.send({ type: 'next' });
    await hc2.phase('finished');
    await jc.phase('finished');

    // the room and its sockets survive the end of the game
    assert.ok(t.server.rooms.has(code));
    assert.equal(jc.ws.readyState, WebSocket.OPEN);
    assert.equal((await t.login(code, 'S')).res.status, 403);
  } finally {
    await t.close();
  }
});

test('failed start (empty pool) names the player and stays in lobby', async () => {
  const t = await boot();
  try {
    const h = await t.login('new', 'H');
    const hc = await t.connect(h.key);
    const code = (await hc.until((m) => m.type === 'state')).view.code;
    const e = await t.login(code, 'empty');
    await t.connect(e.key);
    hc.send({ type: 'start' });
    assert.match((await hc.err()).message, /empty/);
    const hc2 = await t.connect(h.key);
    assert.equal((await hc2.until((m) => m.type === 'state')).view.phase, 'lobby');
  } finally {
    await t.close();
  }
});

test('oauth: 403 page, bad/reused state', async () => {
  const t = await boot();
  try {
    const r = await t.login('new', 'bad');
    assert.equal(r.res.status, 403);
    assert.match(await r.res.text(), /allowlist/);
    const ok = await t.login('new', 'H');
    const again = await fetch(`${t.base}/callback?code=H&state=${ok.state}`, { redirect: 'manual' });
    assert.equal(again.status, 400);
    const unknown = await fetch(`${t.base}/callback?code=H&state=zzz`, { redirect: 'manual' });
    assert.equal(unknown.status, 400);
  } finally {
    await t.close();
  }
});

test('static serving stays inside publicDir', async () => {
  const t = await boot();
  const port = t.server.address().port;
  const get = (path) => new Promise((res, rej) => http.get({ port, host: '127.0.0.1', path }, (r) => {
    let b = '';
    r.on('data', (d) => (b += d));
    r.on('end', () => res({ status: r.statusCode, headers: r.headers, body: b }));
  }).on('error', rej));
  try {
    const ok = await get('/play.html');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['x-content-type-options'], 'nosniff');
    assert.match(ok.headers['content-type'], /text\/html/);
    for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/%2e%2e%2fsecret.txt', '/%00', '//etc/passwd']) {
      const r = await get(p);
      assert.notEqual(r.status, 200, p);
      assert.ok(!r.body.includes('SENTINEL'), p);
    }
  } finally {
    await t.close();
  }
});

test('bad upgrade URL does not crash the server', async () => {
  const t = await boot();
  const port = t.server.address().port;
  try {
    await new Promise((res) => {
      const s = net.connect(port, '127.0.0.1', () => s.write('GET http://[ HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'));
      s.on('error', () => {});
      s.on('close', res);
      setTimeout(() => { s.destroy(); res(); }, 500);
    });
    assert.equal((await fetch(`http://127.0.0.1:${port}/play.html`)).status, 200);
  } finally {
    await t.close();
  }
});

test('logging in again after start keeps the new token', async () => {
  const t = await boot();
  try {
    const h = await t.login('new', 'H');
    const hc = await t.connect(h.key);
    const code = (await hc.until((m) => m.type === 'state')).view.code;
    await t.connect((await t.login(code, 'J')).key);
    const state = await t.loginState(code); // taken while still in the lobby
    hc.send({ type: 'start' });
    await hc.phase('review');
    const r = await t.callback('J', state); // reaches the rotation branch
    assert.equal(r.status, 302);
    const players = [...t.server.rooms.get(code).players.values()];
    assert.equal(players.length, 2);
    for (const p of players) assert.ok(p.token);
  } finally {
    await t.close();
  }
});

test('logging in again during start keeps the new token', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const sp = { ...spotify, fetchPool: async (token, src) => { if (token === 'tok-H') await gate; return spotify.fetchPool(token, src); } };
  const t = await boot(300, { spotify: sp });
  try {
    const h = await t.login('new', 'H');
    const hc = await t.connect(h.key);
    const code = (await hc.until((m) => m.type === 'state')).view.code;
    await t.connect((await t.login(code, 'J')).key);
    const state = await t.loginState(code);
    hc.send({ type: 'start' });
    const room = t.server.rooms.get(code);
    await t.waitStarting(room);
    assert.equal((await t.callback('J', state)).status, 302); // rotation while start awaits pools
    release();
    await hc.phase('review');
    for (const p of room.players.values()) assert.ok(p.token);
  } finally {
    release();
    await t.close();
  }
});

test('hung pool fetch times out, names the player, and start can be retried', async () => {
  let hang = true;
  const sp = { ...spotify, fetchPool: (token, src) => (hang && token === 'tok-slow' ? new Promise(() => {}) : spotify.fetchPool(token, src)) };
  const t = await boot(300, { spotify: sp, opts: { fetchTimeoutMs: 100 } });
  try {
    const h = await t.login('new', 'H');
    const hc = await t.connect(h.key);
    const code = (await hc.until((m) => m.type === 'state')).view.code;
    await t.connect((await t.login(code, 'slow')).key);
    hc.send({ type: 'start' });
    assert.match((await hc.err()).message, /Could not load songs for slow/);
    hang = false;
    hc.send({ type: 'start' });
    await hc.phase('review');
  } finally {
    await t.close();
  }
});

// helper: host + joiner in a room, both connected, in lobby
async function pair(t, joiner = 'J') {
  const h = await t.login('new', 'H');
  const hc = await t.connect(h.key);
  const code = (await hc.until((m) => m.type === 'state')).view.code;
  const j = await t.login(code, joiner);
  const jc = await t.connect(j.key);
  await jc.phase('lobby');
  return { h, hc, j, jc, code };
}

test('client websocket path matches the server', async () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const m = /location\.host\s*\+\s*'([^']*)'/.exec(src);
  assert.ok(m, 'client ws url not found');
  assert.equal(m[1], '/ws');
  const t = await boot();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${t.server.address().port}${m[1]}`);
    t.sockets.push(ws);
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  } finally {
    await t.close();
  }
});

test('rejoin a started game by room code; strangers are refused', async () => {
  const t = await boot();
  try {
    const { hc, code } = await pair(t);
    hc.send({ type: 'start' });
    await hc.phase('review');
    const j2 = await t.login(code, 'J'); // J lost their key
    assert.equal(j2.res.status, 302);
    const jc2 = await t.connect(j2.key);
    assert.equal((await jc2.phase('review')).view.phase, 'review');
    const stranger = await t.login(code, 'S');
    assert.equal(stranger.res.status, 403);
    assert.match(await stranger.res.text(), /already started/);
  } finally {
    await t.close();
  }
});

test('disconnected participant does not block review', async () => {
  const t = await boot();
  try {
    const { hc, jc } = await pair(t);
    hc.send({ type: 'start' });
    await hc.phase('review');
    jc.ws.terminate();
    await hc.until((m) => m.type === 'state' && m.view.players.some((p) => !p.connected));
    hc.send({ type: 'ready' });
    await hc.phase('between');
  } finally {
    await t.close();
  }
});

test('socket closing while everyone else is ready starts the game', async () => {
  const t = await boot();
  try {
    const { hc, jc } = await pair(t);
    hc.send({ type: 'start' });
    await hc.phase('review');
    hc.send({ type: 'ready' });
    await hc.until((m) => m.type === 'state' && m.view.players.find((p) => p.id === 'H').ready);
    jc.ws.terminate();
    await hc.phase('between');
  } finally {
    await t.close();
  }
});

test('server pings websockets', async () => {
  const t = await boot(300, { opts: { pingMs: 50 } });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${t.server.address().port}/ws`);
    t.sockets.push(ws);
    await new Promise((res, rej) => { ws.on('ping', res); ws.on('error', rej); setTimeout(() => rej(new Error('no ping')), 1000); });
  } finally {
    await t.close();
  }
});

test('login state cap evicts oldest instead of refusing', async () => {
  const t = await boot();
  try {
    for (let i = 0; i < 1005; i++) await fetch(`${t.base}/login?room=new`, { redirect: 'manual' });
    assert.equal((await fetch(`${t.base}/login?room=new`, { redirect: 'manual' })).status, 302);
  } finally {
    await t.close();
  }
});

test('settings and joins are refused while starting', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const sp = { ...spotify, fetchPool: async (token, src) => { if (token === 'tok-H') await gate; return spotify.fetchPool(token, src); } };
  const t = await boot(300, { spotify: sp });
  try {
    const { hc, code } = await pair(t);
    const state = await t.loginState(code);
    hc.send({ type: 'start' });
    await t.waitStarting(t.server.rooms.get(code));
    hc.send({ type: 'settings', settings: { perPerson: 3, buffer: 0 } });
    assert.match((await hc.err()).message, /starting/);
    const r = await t.callback('X', state);
    assert.equal(r.status, 409);
    assert.match(await r.text(), /starting/);
    release();
    await hc.phase('review');
  } finally {
    release();
    await t.close();
  }
});

test('security headers on static and error responses', async () => {
  const t = await boot();
  try {
    for (const path of ['/play.html', '/nope.txt', '/callback?state=x']) {
      const r = await fetch(t.base + path);
      assert.equal(r.headers.get('content-security-policy'), "frame-ancestors 'none'", path);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff', path);
    }
  } finally {
    await t.close();
  }
});

test('review starts when the only ready player reconnects after the other dropped', async () => {
  const t = await boot();
  try {
    const { h, hc, jc } = await pair(t);
    hc.send({ type: 'start' });
    await hc.phase('review');
    hc.send({ type: 'ready' });
    await jc.until((m) => m.type === 'state' && m.view.players.find((p) => p.id === 'H').ready);
    hc.ws.terminate();
    await jc.until((m) => m.type === 'state' && !m.view.players.find((p) => p.id === 'H').connected);
    jc.ws.terminate();
    await new Promise((r) => setTimeout(r, 100));
    const hc2 = await t.connect(h.key);
    await hc2.phase('between');
  } finally {
    await t.close();
  }
});

test('peer that never answers pings is terminated and marked disconnected', async () => {
  const t = await boot(300, { opts: { pingMs: 50 } });
  try {
    const h = await t.login('new', 'H');
    const ws = new WebSocket(`ws://127.0.0.1:${t.server.address().port}/ws`, { autoPong: false });
    t.sockets.push(ws);
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'hello', key: h.key }));
    const room = [...t.server.rooms.values()][0];
    const closed = new Promise((r) => ws.on('close', r));
    await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('not terminated')), 1500))]);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(room.game.players.get('H').connected, false);
  } finally {
    await t.close();
  }
});

test('unknown key gets an error then a clean close', async () => {
  const t = await boot();
  try {
    const c = await t.connect();
    const closed = new Promise((r) => c.ws.on('close', (code) => r(code)));
    c.send({ type: 'hello', key: 'nope' });
    assert.match((await c.err()).message, /Unknown key/);
    const code = await Promise.race([closed, new Promise((r) => setTimeout(() => r('timeout'), 1000))]);
    assert.equal(code, 1000);
  } finally {
    await t.close();
  }
});

test('key rotation re-checks readiness', async () => {
  const t = await boot();
  try {
    const { hc, code } = await pair(t);
    hc.send({ type: 'start' });
    await hc.phase('review');
    hc.send({ type: 'ready' });
    await hc.until((m) => m.type === 'state' && m.view.players.find((p) => p.id === 'H').ready);
    await t.login(code, 'J'); // J logs in again; its old socket closes under a deleted key
    await hc.phase('between');
  } finally {
    await t.close();
  }
});

test('dev mode off: addBot is refused', async () => {
  const t = await boot();
  try {
    const h = await t.login('new', 'H');
    const hc = await t.connect(h.key);
    const first = await hc.until((m) => m.type === 'state');
    assert.ok(!first.view.dev);
    hc.send({ type: 'addBot' });
    assert.match((await hc.err()).message, /Dev mode is off/);
    hc.send({ type: 'removeBot' });
    assert.match((await hc.err()).message, /Dev mode is off/);
    assert.equal(t.server.rooms.values().next().value.game.players.size, 1);
  } finally {
    await t.close();
  }
});

test('dev mode: solo host plays a full game with test players', async () => {
  const t = await boot(5000, { opts: { devMode: true, botDelayMs: [10, 40] } });
  try {
    const h = await t.login('new', 'H');
    const hc = await t.connect(h.key);
    const first = await hc.until((m) => m.type === 'state');
    assert.equal(first.view.dev, true);
    const code = first.view.code;
    const room = t.server.rooms.get(code);
    hc.send({ type: 'addBot' });
    hc.send({ type: 'addBot' });
    const s3 = await hc.until((m) => m.type === 'state' && m.view.players.length === 3);
    assert.deepEqual(s3.view.players.map((p) => p.bot), [false, true, true]);
    assert.ok(s3.view.players.every((p) => p.connected));
    hc.send({ type: 'removeBot' });
    await hc.until((m) => m.type === 'state' && m.view.players.length === 2);
    assert.ok(!room.game.players.has('bot:2'));
    hc.send({ type: 'addBot' });
    for (let i = 0; i < 5; i++) hc.send({ type: 'addBot' }); // reaches 8, the 9th is refused
    await hc.until((m) => m.type === 'state' && m.view.players.length === 8);
    hc.send({ type: 'addBot' });
    assert.match((await hc.err()).message, /full/i);
    for (let i = 0; i < 5; i++) hc.send({ type: 'removeBot' });
    await hc.until((m) => m.type === 'state' && m.view.players.length === 3);

    hc.send({ type: 'settings', settings: { perPerson: 2, buffer: 0 } });
    hc.send({ type: 'start' });
    const rv = await hc.phase('review'); // only the host's pool was fetched
    assert.equal(rv.view.myTracks.length, 2);
    hc.send({ type: 'ready' }); // bots are already ready
    await hc.phase('between');

    let rounds = 0;
    for (;;) {
      const t0 = performance.now();
      hc.send({ type: 'play' });
      hc.send({ type: 'guess', playerId: 'bot:1' }); // rejected when the host owns the song
      const rev = await hc.phase('reveal');
      assert.ok(performance.now() - t0 < 2000, 'round should end early once everyone guessed');
      assert.ok(rev.view.reveal.deltas);
      rounds++;
      hc.send({ type: 'next' });
      const nx = await hc.until((m) => m.type === 'state' && (m.view.phase === 'between' || m.view.phase === 'finished'));
      if (nx.view.phase === 'finished') break;
    }
    assert.equal(rounds, 6);
    assert.equal(t.server.rooms.size, 1);
    assert.equal(room.botTimers.size, 0);
  } finally {
    await t.close();
  }
});

test('DEV_MODE entry point refuses public URLs and accepts loopback', async () => {
  const run = (url, port = '0') => spawn(process.execPath, ['src/server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { PATH: process.env.PATH, DEV_MODE: '1', PUBLIC_URL: url, SPOTIFY_CLIENT_ID: 'x', PORT: port },
  });
  const bad = run('https://example.com');
  let err = '';
  bad.stderr.on('data', (d) => (err += d));
  const code = await new Promise((r) => bad.on('close', r));
  assert.notEqual(code, 0);
  assert.match(err, /dev mode/i);

  const good = run('http://127.0.0.1:0');
  let gerr = '';
  good.stderr.on('data', (d) => (gerr += d));
  const exited = await Promise.race([new Promise((r) => good.on('close', () => r(true))), new Promise((r) => setTimeout(() => r(false), 700))]);
  good.kill();
  assert.equal(exited, false, gerr);
  assert.match(gerr, /DEV MODE ON/);
});

const devOpts = { devMode: true, botDelayMs: [10, 40] };
async function devHost(t, hostPlays = true) {
  const h = await t.login('new', 'H');
  const hc = await t.connect(h.key);
  const code = (await hc.until((m) => m.type === 'state')).view.code;
  if (!hostPlays) { hc.send({ type: 'settings', settings: { hostPlays: false } }); }
  return { h, hc, code, room: t.server.rooms.get(code) };
}
const players = (hc, n) => hc.until((m) => m.type === 'state' && m.view.players.length === n);

test('dev: removeBot after start is refused and keeps state consistent', async () => {
  const t = await boot(5000, { opts: devOpts });
  try {
    const { hc, room } = await devHost(t);
    hc.send({ type: 'addBot' });
    await players(hc, 2);
    hc.send({ type: 'settings', settings: { perPerson: 2, buffer: 0 } });
    hc.send({ type: 'start' });
    await hc.phase('review');
    hc.send({ type: 'ready' });
    await hc.phase('between');
    hc.send({ type: 'removeBot' });
    assert.ok((await hc.err()).message);
    assert.deepEqual(room.bots, ['bot:1']);
    assert.ok(room.game.players.has('bot:1'));
    const t0 = performance.now();
    hc.send({ type: 'play' });
    hc.send({ type: 'guess', playerId: 'bot:1' });
    await hc.until((m) => m.type === 'state' && m.view.phase === 'reveal', 2500);
    assert.ok(performance.now() - t0 < 2000);
  } finally {
    await t.close();
  }
});

test('dev: a bot cannot start the game while the host is disconnected in review', async () => {
  const t = await boot(300, { opts: devOpts });
  try {
    const { h, hc, room } = await devHost(t);
    hc.send({ type: 'addBot' });
    await players(hc, 2);
    hc.send({ type: 'start' });
    await hc.phase('review');
    hc.ws.terminate();
    for (let i = 0; i < 100 && room.game.players.get('H').connected; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(room.game.phase, 'review');
    const hc2 = await t.connect(h.key);
    await hc2.phase('review');
    hc2.send({ type: 'ready' });
    await hc2.phase('between');
  } finally {
    await t.close();
  }
});

test('dev: host who does not play can play with test players to the end', async () => {
  const t = await boot(5000, { opts: devOpts });
  try {
    const { hc, room } = await devHost(t, false);
    hc.send({ type: 'addBot' });
    hc.send({ type: 'addBot' });
    await players(hc, 3);
    hc.send({ type: 'settings', settings: { perPerson: 3, buffer: 0 } });
    hc.send({ type: 'start' });
    await hc.phase('between');
    for (;;) {
      hc.send({ type: 'play' });
      await hc.until((m) => m.type === 'state' && m.view.phase === 'reveal', 2500);
      for (const [id, g] of room.game.guesses) assert.ok(g.id !== 'H' && g.id !== id, 'bot guessed a non-participant or itself');
      hc.send({ type: 'next' });
      const nx = await hc.until((m) => m.type === 'state' && ['between', 'finished'].includes(m.view.phase));
      if (nx.view.phase === 'finished') break;
    }
    assert.equal(t.server.rooms.size, 1);
    assert.equal(room.botTimers.size, 0);
  } finally {
    await t.close();
  }
});

test('dev: too few songs for the test players is a clear error', async () => {
  const sp = { ...spotify, fetchPool: async (token) => (await spotify.fetchPool(token)).slice(0, 3) };
  const t = await boot(300, { spotify: sp, opts: devOpts });
  try {
    const { hc, room } = await devHost(t);
    for (let i = 0; i < 3; i++) hc.send({ type: 'addBot' });
    await players(hc, 4);
    hc.send({ type: 'start' });
    assert.match((await hc.err()).message, /Not enough songs for 3 test players; lower Songs per person or add fewer test players/);
    assert.equal(room.game.phase, 'lobby');
  } finally {
    await t.close();
  }
});

test('join url and qr.svg come from the configured publicUrl, not the Host header', async () => {
  const pub = 'https://game.example.test';
  const t = await boot(300, { opts: { publicUrl: pub + '/' } });
  try {
    const h = await t.login('new', 'H');
    const hc = await t.connect(h.key);
    const view = (await hc.until((m) => m.type === 'state')).view;
    const code = view.code;
    assert.equal(view.joinUrl, `${pub}/login?room=${code}`);
    const getRaw = (path, host) => new Promise((res, rej) => http.get({ port: t.server.address().port, host: '127.0.0.1', path, headers: { Host: host } }, (r) => {
      let b = '';
      r.on('data', (d) => (b += d));
      r.on('end', () => res({ status: r.statusCode, headers: r.headers, body: b }));
    }).on('error', rej));
    const a = await getRaw(`/qr.svg?room=${code}`, '127.0.0.1');
    const b = await getRaw(`/qr.svg?room=${code}`, 'evil.example');
    assert.equal(a.status, 200);
    assert.match(a.headers['content-type'], /^image\/svg\+xml/);
    assert.equal(a.headers['cache-control'], 'no-store');
    assert.equal(a.headers['x-content-type-options'], 'nosniff');
    assert.equal(a.headers['set-cookie'], undefined);
    assert.equal(a.body, qrSvg(joinUrl(pub, code)));
    assert.equal(b.body, a.body);
    for (const q of ['room=ZZZZ', `room=${code.toLowerCase()}`, 'room=ABC', 'room=ABCDE', '', `room=${code}%26x%3D1`, `room=${code}&room=${code}x`]) {
      const r = await getRaw('/qr.svg?' + q, '127.0.0.1');
      assert.equal(r.status, 404, q);
    }
  } finally {
    await t.close();
  }
});

test('qr changes when publicUrl changes', async () => {
  const svgFor = async (pub) => {
    const t = await boot(300, { opts: { publicUrl: pub } });
    try {
      const h = await t.login('new', 'H');
      const code = [...t.server.rooms.keys()][0];
      assert.ok(h.key);
      return await (await fetch(`${t.base}/qr.svg?room=${code}`)).text();
    } finally {
      await t.close();
    }
  };
  assert.notEqual(await svgFor('https://a.example.test'), await svgFor('https://b.example.test'));
});

test('dev: shortage check uses the real per-player count', async () => {
  const sp = { ...spotify, fetchPool: async (token) => { const p = await spotify.fetchPool(token); return token === 'tok-low' ? p.slice(0, 3) : p; } };
  const t = await boot(300, { spotify: sp, opts: devOpts });
  try {
    const { hc, code } = await devHost(t);
    await t.connect((await t.login(code, 'low')).key);
    hc.send({ type: 'addBot' });
    hc.send({ type: 'addBot' });
    await players(hc, 4);
    hc.send({ type: 'settings', settings: { perPerson: 25, buffer: 0 } });
    hc.send({ type: 'start' });
    await hc.phase('review'); // per player is 3, so 3 sharers need 9 of the host's 20 songs
  } finally {
    await t.close();
  }
});

test('dev: one test player gets correct grammar in the shortage error', async () => {
  const sp = { ...spotify, fetchPool: async (token) => (await spotify.fetchPool(token)).slice(0, 3) };
  const t = await boot(300, { spotify: sp, opts: devOpts });
  try {
    const { hc } = await devHost(t);
    hc.send({ type: 'addBot' });
    await players(hc, 2);
    hc.send({ type: 'start' });
    assert.match((await hc.err()).message, /for 1 test player; lower/);
  } finally {
    await t.close();
  }
});

test('qr generation failure is a 500 and the server survives', async () => {
  const t = await boot(300, { opts: { publicUrl: 'https://' + 'a'.repeat(3500) + '.example' } });
  try {
    await t.login('new', 'H');
    const code = [...t.server.rooms.keys()][0];
    const r = await fetch(`${t.base}/qr.svg?room=${code}`);
    assert.equal(r.status, 500);
    assert.ok((await r.text()).length > 0);
    assert.equal((await fetch(`${t.base}/play.html`)).status, 200);
  } finally {
    await t.close();
  }
});

// raw client that answers pings itself, after delayMs, with the exact payload
async function slowClient(t, key, delayMs) {
  const ws = new WebSocket(`ws://127.0.0.1:${t.server.address().port}/ws`, { autoPong: false });
  t.sockets.push(ws);
  ws.pings = [];
  ws.on('ping', (d) => { ws.pings.push(d); setTimeout(() => { if (ws.readyState === 1) ws.pong(d); }, delayMs); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', key }));
  return ws;
}
const serverSocket = (t, code, id) => [...t.server.rooms.get(code).players.values()].find((p) => p.id === id).socket;
async function waitFor(fn, ms = 2000) {
  for (let i = 0; i < ms / 10; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error('condition not met');
}

test('rtt is measured from our own ping nonce and cannot be forged', async () => {
  const t = await boot(300, { opts: { pingMs: 60000 } });
  try {
    const h = await t.login('new', 'H');
    const ws = await slowClient(t, h.key, 150);
    const code = [...t.server.rooms.keys()][0];
    await waitFor(() => serverSocket(t, code, 'H')?.rtt >= 140);
    const sock = serverSocket(t, code, 'H');
    const measured = sock.rtt;
    assert.ok(measured < 400, `rtt ${measured}`);
    ws.pong(Buffer.from('forged'));
    ws.pong();
    ws.pong(ws.pings[0]); // replay of an already-used payload
    ws.pong(Buffer.alloc(100, 1));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(sock.rtt, measured);
    assert.equal(t.server.rooms.size, 1); // still alive
  } finally {
    await t.close();
  }
});

test('forged pongs alone give no rtt', async () => {
  const t = await boot(300, { opts: { pingMs: 60000 } });
  try {
    const h = await t.login('new', 'H');
    const ws = new WebSocket(`ws://127.0.0.1:${t.server.address().port}/ws`, { autoPong: false });
    t.sockets.push(ws);
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'hello', key: h.key }));
    ws.pong('made-up');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(serverSocket(t, [...t.server.rooms.keys()][0], 'H').rtt, 0);
  } finally {
    await t.close();
  }
});

// plays rounds (waiting out the others) until the song is owned by ownerId; returns with that round playing
async function roundOwnedBy(hc, game, ownerId) {
  for (let i = 0; i < 4; i++) {
    const t0 = performance.now();
    hc.send({ type: 'play' });
    await hc.phase('playing');
    if (game.queue[game.round].ownerId === ownerId) return t0;
    await hc.phase('reveal');
    hc.send({ type: 'next' });
    await hc.until((m) => m.type === 'state' && m.view.phase === 'between');
  }
  throw new Error('no such round');
}

test('round stays open a fixed 1100 ms past the nominal duration while a human can guess', async () => {
  const t = await boot(300, { opts: { pingMs: 60000 } });
  try {
    const { hc, jc, code } = await pair(t);
    hc.send({ type: 'settings', settings: { perPerson: 1, buffer: 0 } });
    hc.send({ type: 'start' });
    await hc.phase('review');
    hc.send({ type: 'ready' });
    jc.send({ type: 'ready' });
    await hc.phase('between');
    const game = t.server.rooms.get(code).game;
    for (let round = 0; round < 2; round++) { // each player owns one song, so both kinds of round run
      const t0 = performance.now();
      hc.send({ type: 'play' });
      const pl = await hc.phase('playing');
      assert.ok(pl.view.round.remainingMs <= 300 && pl.view.round.remainingMs > 100);
      assert.equal(pl.view.round.deadline, undefined);
      await hc.phase('reveal');
      const dt = performance.now() - t0;
      assert.ok(dt >= 1300 && dt <= 2000, `closed after ${dt}ms`); // 300 + 1100
      hc.send({ type: 'next' });
      await hc.until((m) => m.type === 'state' && ['between', 'finished'].includes(m.view.phase));
    }
  } finally {
    await t.close();
  }
});

test('dev: rounds with only test players stay short (no grace)', async () => {
  const t = await boot(300, { opts: { devMode: true, botDelayMs: [5000, 6000] } });
  try {
    const { hc } = await devHost(t, false);
    hc.send({ type: 'addBot' });
    hc.send({ type: 'addBot' });
    await players(hc, 3);
    hc.send({ type: 'settings', settings: { perPerson: 1, buffer: 0 } });
    hc.send({ type: 'start' });
    await hc.phase('between');
    const t0 = performance.now();
    hc.send({ type: 'play' });
    await hc.phase('reveal');
    const dt = performance.now() - t0;
    assert.ok(dt >= 280 && dt <= 900, `closed after ${dt}ms`);
  } finally {
    await t.close();
  }
});

test('guesser who connects after Play still gets the fixed grace', async () => {
  const t = await boot(800, { opts: { pingMs: 60000 } });
  try {
    const { hc, jc, j, code } = await pair(t);
    const kc = await t.connect((await t.login(code, 'K')).key);
    await kc.phase('lobby');
    hc.send({ type: 'settings', settings: { perPerson: 1, buffer: 0 } });
    hc.send({ type: 'start' });
    await hc.phase('review');
    hc.send({ type: 'ready' });
    jc.send({ type: 'ready' });
    kc.send({ type: 'ready' });
    await hc.phase('between');
    const game = t.server.rooms.get(code).game;
    jc.ws.terminate();
    await waitFor(() => !game.players.get('J').connected);
    const t0 = await roundOwnedBy(hc, game, 'H');
    const jw = await slowClient(t, j.key, 600);
    jw.msgs = [];
    jw.on('message', (d) => jw.msgs.push(JSON.parse(d)));
    await waitFor(() => serverSocket(t, code, 'J')?.rtt >= 580);
    await new Promise((r) => setTimeout(r, Math.max(0, 800 + 500 - (performance.now() - t0))));
    jw.send(JSON.stringify({ type: 'guess', playerId: 'H' }));
    const rev = await kc.until((m) => m.type === 'state' && m.view.phase === 'reveal' && m.view.reveal.ownerId === 'H'); // skip reveals of earlier rounds
    assert.ok(!jw.msgs.some((m) => m.type === 'error'), JSON.stringify(jw.msgs.filter((m) => m.type === 'error')));
    assert.ok(rev.view.reveal.deltas.J >= 505 && rev.view.reveal.deltas.J <= 560, `J scored ${rev.view.reveal.deltas.J}`); // about 700 of 800 ms compensated
  } finally {
    await t.close();
  }
});

test('high-rtt guess inside the grace window is accepted and scored from compensated elapsed', async () => {
  const t = await boot(600, { opts: { pingMs: 60000 } });
  try {
    const h = await t.login('new', 'H');
    const hc = await t.connect(h.key);
    const code = (await hc.until((m) => m.type === 'state')).view.code;
    const j = await t.login(code, 'J');
    const jw = await slowClient(t, j.key, 300);
    jw.msgs = [];
    jw.on('message', (d) => jw.msgs.push(JSON.parse(d)));
    await waitFor(() => serverSocket(t, code, 'J')?.rtt >= 290);
    hc.send({ type: 'settings', settings: { perPerson: 1, buffer: 0 } });
    hc.send({ type: 'start' });
    await hc.phase('review');
    hc.send({ type: 'ready' });
    jw.send(JSON.stringify({ type: 'ready' }));
    await hc.phase('between');
    const game = t.server.rooms.get(code).game;
    const t0 = await roundOwnedBy(hc, game, 'H');
    await new Promise((r) => setTimeout(r, Math.max(0, 800 - (performance.now() - t0)))); // 200 ms after the nominal end
    jw.send(JSON.stringify({ type: 'guess', playerId: 'H' }));
    const rev = await hc.phase('reveal');
    assert.ok(!jw.msgs.some((m) => m.type === 'error'), JSON.stringify(jw.msgs));
    const d = rev.view.reveal.deltas.J; // about 500 ms compensated of 600 -> about 534
    assert.ok(d >= 510 && d <= 560, `J scored ${d}`);
  } finally {
    await t.close();
  }
});

test('default settings: review view carries keep/removalsLeft and players carry streak', async () => {
  const t = await boot();
  try {
    const { hc } = await pair(t);
    hc.send({ type: 'start' });
    const v = (await hc.phase('review')).view;
    assert.deepEqual(v.settings, { source: 'top', topRange: 'short_term', topLimit: 50, perPerson: 4, buffer: 1, hostPlays: true, timer: true, rounds: 0 });
    assert.equal(v.myTracks.length, 4);
    assert.equal(v.keep, 3);
    assert.equal(v.removalsLeft, 1);
    assert.ok(v.players.every((p) => p.streak === 0));
  } finally {
    await t.close();
  }
});

// timer pause / no timer over the websocket
async function startedPair(t, settings = {}) {
  const p = await pair(t);
  p.hc.send({ type: 'settings', settings: { perPerson: 2, buffer: 0, ...settings } });
  p.hc.send({ type: 'start' });
  await p.hc.phase('review');
  p.hc.send({ type: 'ready' });
  p.jc.send({ type: 'ready' });
  await p.hc.phase('between');
  p.game = t.server.rooms.get(p.code).game;
  return p;
}
const errMsg = (c, re) => c.until((m) => m.type === 'error' && re.test(m.message));

test('pause keeps the round open past the deadline; resume reschedules the end', async () => {
  const t = await boot(300);
  try {
    const { hc, jc, game } = await startedPair(t);
    hc.send({ type: 'pause' });
    await errMsg(hc, /Not playing/);
    hc.send({ type: 'play' });
    await hc.phase('playing');
    jc.send({ type: 'pause' });
    await errMsg(jc, /host/i);
    hc.send({ type: 'resume' });
    await errMsg(hc, /Not paused/);
    hc.send({ type: 'reveal' });
    await errMsg(hc, /This round has a timer/);
    hc.send({ type: 'pause' });
    const ps = await hc.until((m) => m.type === 'state' && m.view.round.paused);
    assert.equal(ps.view.round.timed, true);
    hc.send({ type: 'pause' });
    await errMsg(hc, /Already paused/);
    await new Promise((r) => setTimeout(r, 2000)); // well past 300 + 1100
    assert.equal(game.phase, 'playing');
    const frozen = game.view('H').round.remainingMs;
    assert.ok(frozen > 150 && frozen <= 300, `remaining ${frozen}`);
    const t0 = performance.now();
    hc.send({ type: 'resume' });
    await hc.phase('reveal');
    const dt = performance.now() - t0;
    assert.ok(dt >= 1200 && dt <= 1900, `ended ${dt}ms after resume`); // remaining (~280) + 1100 grace
  } finally {
    await t.close();
  }
});

test('no timer: round lasts until everyone guessed or the host reveals', async () => {
  const t = await boot(300);
  try {
    const { hc, jc, game } = await startedPair(t, { timer: false });
    hc.send({ type: 'play' });
    const pl = await hc.phase('playing');
    assert.deepEqual([pl.view.round.timed, pl.view.round.remainingMs], [false, null]);
    await new Promise((r) => setTimeout(r, 1800));
    assert.equal(game.phase, 'playing'); // no timer fired
    hc.send({ type: 'pause' });
    await errMsg(hc, /no timer/);
    jc.send({ type: 'reveal' });
    await errMsg(jc, /host/i);
    hc.send({ type: 'reveal' });
    await hc.phase('reveal');
    hc.send({ type: 'next' });
    await hc.phase('between');
    hc.send({ type: 'play' });
    await hc.phase('playing');
    const owner = game.queue[game.round].ownerId;
    const guesser = owner === 'H' ? jc : hc;
    guesser.send({ type: 'guess', playerId: owner });
    const rev = await hc.phase('reveal'); // early end, flat score
    assert.equal(rev.view.reveal.deltas[owner === 'H' ? 'J' : 'H'], 1000);
  } finally {
    await t.close();
  }
});

test('dev: untimed round with only test players still ends', async () => {
  const t = await boot(300, { opts: devOpts });
  try {
    const { hc } = await devHost(t, false);
    hc.send({ type: 'addBot' });
    hc.send({ type: 'addBot' });
    await players(hc, 3);
    hc.send({ type: 'settings', settings: { timer: false, perPerson: 1, buffer: 0 } });
    hc.send({ type: 'start' });
    await hc.phase('between');
    hc.send({ type: 'play' });
    await hc.until((m) => m.type === 'state' && m.view.phase === 'reveal', 2500);
  } finally {
    await t.close();
  }
});

test('top-track settings reach fetchPool', async () => {
  const seen = [];
  const sp = { ...spotify, fetchPool: async (token, src, f, r, opts) => { seen.push([src, opts.topRange, opts.topLimit]); return spotify.fetchPool(token); } };
  const t = await boot(300, { spotify: sp });
  try {
    const h = await t.login('new', 'H');
    const hc = await t.connect(h.key);
    const code = (await hc.until((m) => m.type === 'state')).view.code;
    await t.connect((await t.login(code, 'J')).key);
    hc.send({ type: 'settings', settings: { source: 'top', topRange: 'long_term', topLimit: 25 } });
    hc.send({ type: 'start' });
    await hc.phase('review');
    assert.ok(seen.length >= 2);
    for (const s of seen) assert.deepEqual(s, ['top', 'long_term', 25]);
  } finally {
    await t.close();
  }
});

test('favicon is linked from both pages and served as svg', () => {
  for (const f of ['index.html', 'play.html']) assert.match(readFileSync(new URL('../public/' + f, import.meta.url), 'utf8'), /<link rel="icon" href="favicon\.svg"/);
  assert.match(readFileSync(new URL('../public/favicon.svg', import.meta.url), 'utf8'), /^<svg /);
});

// return to the lobby ("New game" / "Stop game")
const state = (c, pred) => c.until((m) => m.type === 'state' && pred(m.view));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// what the client does when its state says needsToken
async function relogin(t, code, name) {
  const r = await t.login(code, name);
  assert.equal(r.res.status, 302);
  const c = await t.connect(r.key);
  return { c, key: r.key, view: (await c.phase('lobby')).view };
}

test('toLobby: host only, refused in the lobby; keeps code, host and settings and resets the game', async () => {
  const t = await boot(300);
  try {
    const { h, hc, jc, code } = await pair(t);
    hc.send({ type: 'toLobby' });
    await errMsg(hc, /Already in the lobby/);
    hc.send({ type: 'settings', settings: { perPerson: 2, buffer: 0 } });
    hc.send({ type: 'start' });
    await hc.phase('review');
    jc.send({ type: 'toLobby' });
    await errMsg(jc, /host/i);
    forgetTokens(t, code);
    hc.send({ type: 'toLobby' });
    const hv = (await hc.phase('lobby')).view;
    const jv = (await jc.phase('lobby')).view;
    assert.deepEqual([hv.code, hv.hostId, hv.settings.perPerson], [code, 'H', 2]);
    assert.deepEqual([hv.needsToken, jv.needsToken], [true, true]);
    assert.deepEqual([hv.waiting, hv.loggingIn], [['H', 'J'], ['H', 'J']]);
    assert.doesNotMatch(JSON.stringify([hv, jv]), new RegExp(`tok-|ref-|${h.key}`));
    hc.send({ type: 'start' });
    await errMsg(hc, /waiting for: H, J/i);

    // same-account login stores a fresh token and rotates the key
    const h2 = await relogin(t, code, 'H');
    assert.equal(h2.view.needsToken, false);
    assert.notEqual(h2.key, h.key);
    assert.deepEqual(h2.view.waiting, ['J']);
    h2.c.send({ type: 'start' });
    await errMsg(h2.c, /waiting for: J/i);
    const j2 = await relogin(t, code, 'J');
    assert.deepEqual([j2.view.needsToken, j2.view.waiting], [false, []]);
    const k = await relogin(t, code, 'K'); // new people can join
    assert.deepEqual([k.view.players.length, k.view.waiting], [3, []]);
    h2.c.send({ type: 'start' });
    await h2.c.phase('review');
  } finally {
    await t.close();
  }
});

test('toLobby after a finished game resets scores; the old key still says hello', async () => {
  const t = await boot(300);
  try {
    const { h, hc, jc, game } = await startedPair(t, { timer: false, rounds: 1 });
    hc.send({ type: 'play' });
    await hc.phase('playing');
    const owner = game.queue[0].ownerId;
    (owner === 'H' ? jc : hc).send({ type: 'guess', playerId: owner });
    await hc.phase('reveal');
    hc.send({ type: 'next' });
    await hc.phase('finished');
    const again = await t.connect(h.key);
    await again.phase('finished');
    again.send({ type: 'toLobby' });
    const v = (await again.phase('lobby')).view;
    assert.ok(v.players.every((p) => p.score === 0 && p.streak === 0 && !p.ready));
  } finally {
    await t.close();
  }
});

for (const phase of ['between', 'playing', 'reveal']) {
  test(`toLobby from ${phase} cancels round and test player timers`, async () => {
    const t = await boot(200, { opts: { devMode: true, botDelayMs: [150, 200] } });
    try {
      const { hc, room } = await devHost(t);
      hc.send({ type: 'addBot' });
      await players(hc, 2);
      hc.send({ type: 'settings', settings: { perPerson: 2, buffer: 0, timer: phase !== 'reveal' } });
      hc.send({ type: 'start' });
      await hc.phase('review');
      hc.send({ type: 'ready' });
      await hc.phase('between');
      if (phase !== 'between') { hc.send({ type: 'play' }); await hc.phase('playing'); }
      if (phase === 'reveal') { hc.send({ type: 'reveal' }); await hc.phase('reveal'); }
      hc.send({ type: 'toLobby' });
      const v = (await hc.phase('lobby')).view;
      assert.deepEqual(v.players.map((p) => p.id), ['H', 'bot:1']); // test players are kept
      assert.equal(room.botTimers.size, 0);
      hc.msgs.length = 0;
      await sleep(1500); // past 200 + 1100 grace
      assert.equal(room.game.phase, 'lobby');
      assert.equal(room.game.guesses.size, 0);
      assert.deepEqual(hc.msgs, []);
    } finally {
      await t.close();
    }
  });
}

test('toLobby removes disconnected players but never test players', async () => {
  const t = await boot(300);
  try {
    const { hc, jc, j, code } = await pair(t);
    hc.send({ type: 'start' });
    await hc.phase('review');
    jc.ws.terminate();
    await state(hc, (v) => v.players.some((p) => !p.connected));
    hc.send({ type: 'toLobby' });
    const v = (await hc.phase('lobby')).view;
    assert.deepEqual(v.players.map((p) => p.id), ['H']);
    assert.equal(t.server.rooms.get(code).players.size, 1);
    const old = await t.connect(j.key);
    await errMsg(old, /Unknown key/);
  } finally {
    await t.close();
  }
});

test('after toLobby, a player still away after the delay is removed; others and the host stay', async () => {
  const t = await boot(300, { opts: { returnDropMs: 250 } });
  try {
    const { hc, jc, code } = await pair(t);
    const k = await t.connect((await t.login(code, 'K')).key);
    await k.phase('lobby');
    hc.send({ type: 'start' });
    await hc.phase('review');
    forgetTokens(t, code);
    hc.send({ type: 'toLobby' });
    await hc.phase('lobby');
    // everyone leaves for /login; only J comes back
    for (const c of [hc, jc, k]) c.ws.terminate();
    const j2 = await relogin(t, code, 'J');
    const room = t.server.rooms.get(code);
    await state(j2.c, (v) => !v.players.some((p) => p.id === 'K'));
    await sleep(350);
    assert.deepEqual([...room.game.players.keys()], ['H', 'J']);
    assert.equal(room.players.size, 2);
  } finally {
    await t.close();
  }
});

test('a player who drops while a start is in flight is not removed mid-start', async () => {
  let release, hold = false;
  const gate = new Promise((r) => { release = r; });
  const sp = { ...spotify, fetchPool: async (token) => { if (hold) await gate; return spotify.fetchPool(token); } };
  const t = await boot(300, { spotify: sp, opts: { returnDropMs: 80 } });
  try {
    const { hc, code } = await pair(t);
    hc.send({ type: 'start' });
    await hc.phase('review');
    hc.send({ type: 'toLobby' });
    await hc.phase('lobby');
    const h2 = await relogin(t, code, 'H');
    await relogin(t, code, 'J');
    const oauth = await t.loginState(code);
    hold = true;
    h2.c.send({ type: 'start' });
    const room = t.server.rooms.get(code);
    await t.waitStarting(room);
    assert.equal((await t.callback('J', oauth)).status, 302); // J is now away and holds no token
    await sleep(250);
    assert.equal(room.game.players.size, 2);
    release();
    await h2.c.phase('review');
    await sleep(150);
    assert.equal(room.game.players.size, 2);
  } finally {
    release();
    await t.close();
  }
});

test('first lobby: nobody is removed for being away', async () => {
  const t = await boot(300, { opts: { returnDropMs: 50 } });
  try {
    const { hc, jc, code } = await pair(t);
    jc.ws.terminate();
    const v = (await state(hc, (x) => x.players.some((p) => !p.connected))).view;
    assert.deepEqual([v.waiting, v.needsToken], [[], false]);
    await sleep(200);
    assert.equal(t.server.rooms.get(code).players.size, 2);
  } finally {
    await t.close();
  }
});

// what a lost Spotify grant looks like: the player must log in again
const forgetTokens = (t, code) => { for (const e of t.server.rooms.get(code).players.values()) e.token = null; };

// a returned-to lobby with H (host), J and K, who have all lost Spotify access
async function returned(t) {
  const p = await pair(t);
  p.kc = await t.connect((await t.login(p.code, 'K')).key);
  await p.kc.phase('lobby');
  p.hc.send({ type: 'start' });
  await p.hc.phase('review');
  forgetTokens(t, p.code);
  p.hc.send({ type: 'toLobby' });
  await p.hc.phase('lobby');
  p.room = t.server.rooms.get(p.code);
  return p;
}

test('a logged-in player who goes away again stops blocking Start after the delay but stays', async () => {
  const t = await boot(300, { opts: { returnDropMs: 200 } });
  try {
    const { code, room } = await returned(t);
    const h = await relogin(t, code, 'H');
    const j = await relogin(t, code, 'J');
    const k = await relogin(t, code, 'K');
    const t0 = performance.now();
    j.c.ws.terminate(); // locked phone
    const v = (await state(k.c, (x) => x.waiting.includes('J'))).view;
    assert.deepEqual(v.loggingIn, []);
    h.c.send({ type: 'start' });
    await errMsg(h.c, /waiting for: J/i);
    await state(h.c, (x) => x.waiting.length === 0); // broadcast when the delay expires
    assert.ok(performance.now() - t0 >= 180, 'stopped waiting too early');
    assert.ok(room.game.players.has('J'));
    // coming back and leaving again starts a new delay
    const back = await t.connect(j.key);
    await back.phase('lobby');
    back.ws.terminate();
    await state(h.c, (x) => x.waiting.includes('J'));
    await state(h.c, (x) => x.waiting.length === 0);
    h.c.send({ type: 'start' });
    assert.equal((await h.c.phase('review')).view.players.length, 3);
  } finally {
    await t.close();
  }
});

test('a host who lost Spotify access and is away hands over to the first connected player after 4x the delay', async () => {
  const t = await boot(300, { opts: { returnDropMs: 100 } });
  try {
    const { h, hc, code, room } = await returned(t);
    const j = await relogin(t, code, 'J');
    await relogin(t, code, 'K');
    const t0 = performance.now();
    hc.ws.terminate();
    const v = (await state(j.c, (x) => x.hostId !== 'H')).view;
    assert.ok(performance.now() - t0 >= 380, 'handed over too early');
    assert.deepEqual([v.hostId, v.players.map((p) => p.id), v.waiting], ['J', ['J', 'K'], []]);
    assert.equal(room.players.size, 2);
    await errMsg(await t.connect(h.key), /Unknown key/);
    assert.equal(v.settings.hostPlays, true);
    j.c.send({ type: 'start' });
    await j.c.phase('review');
  } finally {
    await t.close();
  }
});

test('host handover waits for someone to be connected', async () => {
  const t = await boot(300, { opts: { returnDropMs: 50 } });
  try {
    const { hc, jc, kc, code, room } = await returned(t);
    const oauth = await t.loginState(code);
    for (const c of [hc, jc, kc]) c.ws.terminate();
    await sleep(400); // J and K removed, the host's time is up, nobody to take over
    assert.equal(room.game.hostId, 'H');
    const res = await t.callback('N', oauth);
    const n = await t.connect(res.headers.get('location').split('key=')[1]);
    await state(n, (x) => x.hostId === 'N');
  } finally {
    await t.close();
  }
});

test('a host with a token or a socket keeps the role', async () => {
  const t = await boot(300, { opts: { returnDropMs: 50 } });
  try {
    const { code, room } = await returned(t); // H's socket stays, without a token
    await relogin(t, code, 'J');
    await sleep(400);
    assert.equal(room.game.hostId, 'H');
    const h = await relogin(t, code, 'H');
    h.c.ws.terminate(); // token, no socket
    await sleep(400);
    assert.equal(room.game.hostId, 'H');
  } finally {
    await t.close();
  }
});

test('pages show the version they are served with', async (t) => {
  writeFileSync(join(publicDir, 'ver.html'), '<p>Version {{version}}</p>');
  const app = createServer({ clientId: 'c', publicUrl: 'http://127.0.0.1', spotify, publicDir, version: '1.2.3<' });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => app.close(r)));
  const res = await fetch(`http://127.0.0.1:${app.address().port}/ver.html`);
  assert.equal(await res.text(), '<p>Version 1.2.3&#60;</p>');
});

test('both real pages carry the version and the source link', () => {
  for (const f of ['index.html', 'play.html']) {
    const html = readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
    assert.match(html, /Version \{\{version\}\}/);
    assert.match(html, /href="https:\/\/github\.com\/OneAutumnMango\/guesssong"/);
  }
});

test('remove and undo over the websocket', async () => {
  const t = await boot();
  try {
    const { hc } = await pair(t);
    hc.send({ type: 'start' });
    const first = (await hc.phase('review')).view.myTracks[0];
    const state = (left) => hc.until((m) => m.type === 'state' && m.view.removalsLeft === left);
    hc.send({ type: 'remove', trackId: first.id });
    assert.equal((await state(0)).view.myTracks[0].removed, true);
    hc.send({ type: 'restore', trackId: first.id });
    assert.ok(!(await state(1)).view.myTracks[0].removed);
    hc.send({ type: 'restore', trackId: 5 });
    assert.match((await hc.err()).message, /trackId/);
  } finally {
    await t.close();
  }
});

test('New game deals different songs after everyone logs in again', async () => {
  const t = await boot();
  try {
    const { hc, jc, code } = await pair(t);
    const room = t.server.rooms.get(code);
    const dealt = () => Object.values(room.game.tracks).flat().map((x) => x.id);
    hc.send({ type: 'settings', settings: { perPerson: 10, buffer: 0 } }); // half of each 20-song pool
    hc.send({ type: 'start' });
    await hc.phase('review');
    const firstGame = dealt();
    hc.send({ type: 'toLobby' });
    await hc.phase('lobby');
    const h2 = await t.connect((await t.login(code, 'H')).key);
    const j2 = await t.connect((await t.login(code, 'J')).key);
    await j2.phase('lobby');
    h2.send({ type: 'start' });
    await h2.phase('review');
    assert.equal(dealt().length, firstGame.length);
    assert.deepEqual(dealt().filter((id) => firstGame.includes(id)), []);
  } finally {
    await t.close();
  }
});

test('entry point puts APP_VERSION in the page footer, "dev" when unset', async (t) => {
  for (const [APP_VERSION, shown] of [['9.8.7', '9.8.7'], ['', 'dev']]) {
    const probe = http.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const { port } = probe.address();
    await new Promise((r) => probe.close(r));
    const child = spawn(process.execPath, ['src/server.js'], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { PATH: process.env.PATH, PUBLIC_URL: 'http://127.0.0.1', SPOTIFY_CLIENT_ID: 'x', PORT: String(port), APP_VERSION },
    });
    t.after(() => child.kill());
    let html;
    for (let i = 0; i < 100 && !html; i++) {
      html = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text(), () => new Promise((r) => setTimeout(r, 50)));
    }
    assert.ok(html.includes(`Version ${shown} ·`), `footer should show ${shown}`);
  }
});

test('the release image gets its version from the git tag', () => {
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  assert.match(read('.github/workflows/release.yml'), /build-args: APP_VERSION=\$\{\{ github\.ref_name \}\}/);
  assert.match(read('Dockerfile'), /ARG APP_VERSION=dev\n[^\n]*APP_VERSION=\$APP_VERSION/);
});

// --- TV screen: a browser with no Spotify login that shows the game and plays the audio
async function screenSetup(t) {
  const p = await pair(t);
  const sc = await t.connect();
  sc.send({ type: 'screen', code: p.code });
  await p.hc.until((m) => m.type === 'state' && m.view.hasScreen);
  return { ...p, sc };
}
const stateWhere = (c, pred) => c.until((m) => m.type === 'state' && pred(m.view));
const audio = (c, cmd) => c.until((m) => m.type === 'audio' && m.cmd === cmd);

test('screen: joins with just the room code, and is not a player', async () => {
  const t = await boot();
  try {
    const s = await screenSetup(t);
    const v = (await stateWhere(s.sc, (x) => x.screen)).view;
    assert.equal(v.you, null);
    assert.equal(v.code, s.code);
    assert.equal(v.players.length, 2);
    assert.equal(t.server.rooms.get(s.code).game.players.size, 2);
    s.sc.send({ type: 'start' });
    assert.match((await s.sc.err()).message, /screen/i);
  } finally {
    await t.close();
  }
});

test('screen: unknown room is refused and the newest screen takes over', async () => {
  const t = await boot();
  try {
    const s = await screenSetup(t);
    const bad = await t.connect();
    bad.send({ type: 'screen', code: 'ZZZZ' });
    assert.match((await bad.err()).message, /room/i);
    const closed = new Promise((r) => s.sc.ws.on('close', r));
    const second = await t.connect();
    second.send({ type: 'screen', code: s.code.toLowerCase() });
    assert.equal(await closed, 1000);
    await stateWhere(second, (v) => v.screen);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(t.server.rooms.get(s.code).screen, 'the old socket closing must not detach the new one');
  } finally {
    await t.close();
  }
});

test('screen: host Play is relayed, the round starts when the screen reports sound', async () => {
  const t = await boot(5000);
  try {
    const s = await screenSetup(t);
    s.hc.send({ type: 'settings', settings: { perPerson: 2, buffer: 0 } });
    s.hc.send({ type: 'start' });
    await s.hc.phase('review');
    const rv = (await stateWhere(s.sc, (v) => v.phase === 'review')).view;
    assert.ok(!rv.myTracks && !rv.nextUri, 'no song lists on the TV');
    s.hc.send({ type: 'ready' });
    s.jc.send({ type: 'ready' });
    const bv = (await s.sc.phase('between')).view;
    assert.match(bv.nextUri, /^spotify:track:/);
    const game = t.server.rooms.get(s.code).game;

    s.hc.send({ type: 'play' });
    await audio(s.sc, 'play');
    assert.equal(game.phase, 'between');
    s.sc.send({ type: 'play' });
    const pv = (await s.sc.phase('playing')).view;
    assert.ok(!pv.reveal && !JSON.stringify(pv).includes('ownerId'), 'owner stays secret on the TV');

    s.hc.send({ type: 'audio', cmd: 'pause' });
    await audio(s.sc, 'pause');
    assert.notEqual(game.pausedAt, null);
    s.hc.send({ type: 'audio', cmd: 'resume' });
    await audio(s.sc, 'resume');
    assert.equal(game.pausedAt, null);
    s.hc.send({ type: 'audio', cmd: 'replay' }); // removed: it did not work with the real player
    assert.match((await s.hc.err()).message, /command/i);
    s.hc.send({ type: 'audio', cmd: 'explode' });
    assert.match((await s.hc.err()).message, /command/i);
    s.sc.send({ type: 'next' });
    assert.match((await s.sc.err()).message, /screen/i);
  } finally {
    await t.close();
  }
});

test('screen: untimed rounds can still be paused from the phone', async () => {
  const t = await boot();
  try {
    const s = await screenSetup(t);
    s.hc.send({ type: 'settings', settings: { perPerson: 2, buffer: 0, timer: false } });
    s.hc.send({ type: 'start' });
    await s.hc.phase('review');
    s.hc.send({ type: 'ready' });
    s.jc.send({ type: 'ready' });
    await s.sc.phase('between');
    s.sc.send({ type: 'play' });
    await s.sc.phase('playing');
    s.hc.send({ type: 'audio', cmd: 'pause' });
    await audio(s.sc, 'pause');
  } finally {
    await t.close();
  }
});

test('screen: when it drops the phone plays again; it can rejoin; host can remove it', async () => {
  const t = await boot();
  try {
    const s = await screenSetup(t);
    s.sc.ws.close();
    await stateWhere(s.hc, (v) => v.hasScreen === false);
    s.hc.send({ type: 'play' });
    assert.match((await s.hc.err()).message, /not between/i, 'no screen: Play goes to the game as before');
    const again = await t.connect();
    again.send({ type: 'screen', code: s.code });
    await stateWhere(s.hc, (v) => v.hasScreen);
    const closed = new Promise((r) => again.ws.on('close', r));
    s.hc.send({ type: 'screenRemove' });
    await stateWhere(s.hc, (v) => v.hasScreen === false);
    assert.equal(await closed, 1000);
  } finally {
    await t.close();
  }
});

test('home page offers the TV screen', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /Use as TV screen/);
  assert.match(html, /play\.html#screen=/);
});

// --- staying logged in between games
const loggedIn = (c) => c.until((m) => m.type === 'state' && m.view.phase === 'lobby');

test('New game starts again without anyone logging in', async () => {
  const t = await boot();
  try {
    const { hc, jc } = await pair(t);
    hc.send({ type: 'start' });
    await hc.phase('review');
    hc.send({ type: 'toLobby' });
    const v = (await loggedIn(jc)).view;
    assert.equal(v.needsToken, false);
    assert.deepEqual(v.loggingIn, []);
    hc.send({ type: 'start' });
    await hc.phase('review');
  } finally {
    await t.close();
  }
});

test('an expired token is refreshed before songs are loaded', async () => {
  const used = [], refreshed = [];
  const sp = {
    ...spotify,
    exchangeCode: async ({ code }) => ({ access: 'tok-' + code, refresh: 'ref-' + code, expiresAt: Date.now() + 1000 }),
    refresh: async ({ clientId, refreshToken }) => {
      refreshed.push([clientId, refreshToken]);
      return { access: 'tok-new' + refreshToken.slice(4), refresh: refreshToken, expiresAt: Date.now() + 3600e3 };
    },
    fetchPool: async (token) => { used.push(token); return spotify.fetchPool(token); },
  };
  const t = await boot(300, { spotify: sp });
  try {
    const { hc } = await pair(t);
    hc.send({ type: 'start' });
    await hc.phase('review');
    assert.deepEqual(refreshed.sort(), [['cid', 'ref-H'], ['cid', 'ref-J']]);
    assert.deepEqual(used.sort(), ['tok-newH', 'tok-newJ']);
    hc.send({ type: 'toLobby' });
    await loggedIn(hc);
    hc.send({ type: 'start' });
    await hc.phase('review');
    assert.equal(refreshed.length, 2, 'a fresh token is reused');
  } finally {
    await t.close();
  }
});

test('access taken away: that player alone is sent to log in again', async () => {
  let revoked = false;
  const sp = { ...spotify, fetchPool: async (token) => { if (revoked && token === 'tok-J') throw new SpotifyError(401, 'revoked'); return spotify.fetchPool(token); } };
  const t = await boot(300, { spotify: sp });
  try {
    const { hc, jc } = await pair(t);
    revoked = true;
    hc.send({ type: 'start' });
    assert.match((await hc.err()).message, /Could not load songs for J/);
    await jc.until((m) => m.type === 'state' && m.view.needsToken);
    const tokens = Object.fromEntries([...t.server.rooms.values().next().value.players.values()].map((e) => [e.id, !!e.token]));
    assert.deepEqual(tokens, { H: true, J: false });
  } finally {
    await t.close();
  }
});

test('logging in again and never connecting leaves the room marked empty', async () => {
  const t = await boot();
  try {
    const h = await t.login('new', 'H');
    const hc = await t.connect(h.key);
    const code = (await hc.until((m) => m.type === 'state')).view.code;
    const room = t.server.rooms.get(code);
    assert.equal(room.emptySince, null);
    const closed = new Promise((r) => hc.ws.on('close', r));
    await t.login(code, 'H'); // the new key is never used
    await closed;
    assert.ok(room.emptySince);
  } finally {
    await t.close();
  }
});

test('logging in again while others are connected does not mark the room empty', async () => {
  const t = await boot();
  try {
    const { jc, code } = await pair(t);
    const room = t.server.rooms.get(code);
    const closed = new Promise((r) => jc.ws.on('close', r));
    await t.login(code, 'J');
    await closed;
    assert.equal(room.emptySince, null);
  } finally {
    await t.close();
  }
});

test('a second hello on one socket is refused', async () => {
  const t = await boot();
  try {
    const a = await t.login('new', 'A');
    const ac = await t.connect(a.key);
    const code = (await ac.until((m) => m.type === 'state')).view.code;
    const b = await t.login(code, 'B');
    const bc = await t.connect(b.key);
    await bc.phase('lobby');
    ac.send({ type: 'hello', key: b.key });
    assert.match((await ac.err()).message, /Already connected/);
    assert.equal(bc.ws.readyState, WebSocket.OPEN);
    ac.ws.close();
    await bc.until((m) => m.type === 'state' && !m.view.players.find((p) => p.id === 'A').connected);
    const { game } = t.server.rooms.get(code);
    assert.equal(game.players.get('A').connected, false);
    assert.equal(game.players.get('B').connected, true);
  } finally {
    await t.close();
  }
});

test('a repeated hello with the same key is refused and changes nothing', async () => {
  const t = await boot();
  try {
    const h = await t.login('new', 'H');
    const hc = await t.connect(h.key);
    const code = (await hc.until((m) => m.type === 'state')).view.code;
    hc.send({ type: 'hello', key: h.key });
    assert.match((await hc.err()).message, /Already connected/);
    assert.equal(hc.ws.readyState, WebSocket.OPEN);
    assert.equal(t.server.rooms.get(code).game.players.get('H').connected, true);
  } finally {
    await t.close();
  }
});

// the sweep and the login state TTL run on a mocked clock; time 0 would make emptySince falsy
async function onMockedClock(run) {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  try {
    const t = await boot(300, { opts: { pingMs: 86_400_000 } });
    // close() resolves before the server's close handlers have run; a late clearInterval would hand a stale
    // handle to the next test's mock clock and silently remove its sweeper
    const closed = [];
    t.server.on('upgrade', (_, s) => closed.push(new Promise((r) => s.once('close', () => setImmediate(r)))));
    try {
      await run(t);
    } finally {
      await t.close();
      await Promise.all(closed);
    }
  } finally {
    mock.timers.reset();
  }
}

test('an abandoned room is swept after 30 minutes', () => onMockedClock(async (t) => {
  const { hc, jc, code } = await pair(t);
  const room = t.server.rooms.get(code);
  hc.ws.terminate();
  jc.ws.terminate();
  await waitFor(() => room.emptySince);
  mock.timers.tick(29 * 60_000);
  assert.equal(t.server.rooms.size, 1);
  mock.timers.tick(2 * 60_000);
  assert.equal(t.server.rooms.size, 0);
}));

test('a room with a connected player is never swept', () => onMockedClock(async (t) => {
  const { jc, code } = await pair(t);
  const { game } = t.server.rooms.get(code);
  jc.ws.terminate(); // the host stays
  await waitFor(() => !game.players.get('J').connected);
  mock.timers.tick(31 * 60_000);
  assert.equal(t.server.rooms.size, 1);
}));

test('an expired login state is refused', () => onMockedClock(async (t) => {
  const state = await t.loginState('new');
  mock.timers.tick(11 * 60_000);
  assert.equal((await t.callback('H', state)).status, 400);
  assert.equal(t.server.rooms.size, 0);
}));

test('a failed Spotify login shows a 502 page', async () => {
  const sp = { ...spotify, exchangeCode: async () => { throw new Error('boom'); } };
  const t = await boot(300, { spotify: sp });
  try {
    const { res } = await t.login('new', 'H');
    assert.equal(res.status, 502);
    assert.match(await res.text(), /Spotify login failed/);
  } finally {
    await t.close();
  }
});

test('non-object and typeless messages are refused', async () => {
  const t = await boot();
  try {
    const c = await t.connect();
    for (const raw of ['[]', '{}', '5', 'null']) {
      c.send(raw);
      assert.equal((await c.err()).message, 'Bad message', raw);
    }
  } finally {
    await t.close();
  }
});
