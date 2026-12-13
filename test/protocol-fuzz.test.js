import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createServer } from '../src/server.js';
import { SpotifyError } from '../src/spotify.js';

// Random protocol traffic against a real server. A failure names its seed; rerun it with
// FUZZ_SEED=<seed>. The replay is close but not exact: some random draws depend on which sockets are
// open and what the server has sent so far, and both depend on timing, as do the round and bot timers.
const SEEDS = process.env.FUZZ_SEED ? [Number(process.env.FUZZ_SEED)] : Array.from({ length: 20 }, (_, i) => i + 1);
const STEPS = 200;
const TYPES = ['screen', 'hello', 'settings', 'start', 'play', 'next', 'addBot', 'removeBot', 'pause', 'resume', 'reveal', 'toLobby', 'screenRemove', 'audio', 'remove', 'restore', 'ready', 'guess'];
const FORWARD = ['start', 'ready', 'play', 'guess', 'reveal', 'next']; // picked more often, or games rarely get far
const JUNK = [undefined, null, 0, -1, 1.5, 1e12, '', 'x', '__proto__', 'constructor', true, [], ['H'], {}, { perPerson: 'x' }, { toString: 1 }, 'z'.repeat(300)];
const RAW = ['not json', '[]', '{}', '5', 'null', '"hello"', '{"type":5}', '{"type":"bogus"}'];

// a crash in a handler reaches the client as an ordinary error message
const CRASH = /Cannot (read|set|convert|use|destructure|create|access|assign|define|add|mix)|is not (a function|a constructor|iterable|defined)|Assignment to constant|Invalid (array|string) length|Invalid count value|Maximum call stack|circular structure/;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function random(seed) {
  let s = seed;
  const int = (n) => (s = (s * 48271) % 2147483647) % n;
  return { int, pick: (list) => list[int(list.length)], chance: (percent) => int(100) < percent };
}

async function fuzz(seed, errors) {
  const rnd = random(seed);
  const fetchRnd = random(seed + 1000);
  const spotify = {
    exchangeCode: async ({ code }) => ({ access: 'tok-' + code, refresh: 'ref-' + code, expiresAt: Date.now() + 3600e3 }),
    fetchProfile: async (token) => ({ id: token.slice(4), name: token.slice(4) }),
    fetchPool: async (token) => {
      if (fetchRnd.chance(5)) throw new SpotifyError(401, 'revoked'); // reaches the "log in again" paths
      return Array.from({ length: 20 }, (_, i) => ({ id: `${token}-${i}`, uri: `spotify:track:${token}-${i}`, title: 't' + i, artist: 'a' }));
    },
  };
  const server = createServer({ clientId: 'cid', publicUrl: 'http://x.test', spotify, durationMs: 40, devMode: true, botDelayMs: [1, 30], returnDropMs: 30 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const sockets = [];
  const clients = [];
  const crashes = [];
  let code = 'new';

  const open = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const c = { ws, view: null };
    ws.on('error', () => {});
    ws.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'state') c.view = m.view; else if (m.type === 'error' && CRASH.test(m.message)) crashes.push(m.message); });
    sockets.push(ws);
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    return c;
  };
  const send = (c, m) => { if (c.ws.readyState === WebSocket.OPEN) c.ws.send(typeof m === 'string' ? m : JSON.stringify(m)); };

  // remember which entries ever held a socket: only those promise connected === !!socket
  const greeted = new WeakSet();
  const watch = (entry) => {
    let { socket } = entry;
    Object.defineProperty(entry, 'socket', { enumerable: true, get: () => socket, set: (v) => { if (v) greeted.add(entry); socket = v; } });
  };

  const login = async (actor) => {
    const r = await fetch(`${base}/login?room=${code}`, { redirect: 'manual' });
    if (r.status !== 302) return;
    const state = new URL(r.headers.get('location')).searchParams.get('state');
    const res = await fetch(`${base}/callback?code=${actor.name}&state=${state}`, { redirect: 'manual' });
    if (res.status !== 302) return; // e.g. removed from a game that has since started
    actor.key = res.headers.get('location').split('key=')[1];
    for (const room of server.rooms.values()) { const e = room.players.get(actor.key); if (e) watch(e); }
  };
  const connect = async (actor) => {
    const c = await open();
    clients[actor.index] = c;
    send(c, actor.name ? { type: 'hello', key: actor.key } : { type: 'screen', code });
  };

  const actors = ['H', 'G1', 'G2', null].map((name, index) => ({ name, index, key: null })); // null: the TV screen
  const [host] = actors;

  const message = () => {
    const type = rnd.pick(rnd.chance(40) ? FORWARD : TYPES);
    // mostly from the sender who is allowed to, so games get far; otherwise from any socket, stale ones too
    const live = sockets.filter((ws) => ws.readyState === WebSocket.OPEN);
    let from = clients[rnd.int(clients.length)];
    if (rnd.chance(40)) from = clients[type === 'play' && rnd.chance(50) ? 3 : host.index];
    else if (rnd.chance(15) && live.length) { const ws = rnd.pick(live); from = { ws, view: from.view }; }
    const view = from.view;
    const field = (valid) => (rnd.chance(85) ? valid() : rnd.pick(JUNK));
    const settings = () => {
      const all = { source: rnd.pick(['top', 'recents', 'liked', 'mix']), topRange: 'short_term', topLimit: 25, perPerson: 1 + rnd.int(3), buffer: rnd.int(2), hostPlays: rnd.chance(75), timer: rnd.chance(75), rounds: rnd.int(4) };
      return Object.fromEntries(Object.entries(all).filter(() => rnd.chance(60)));
    };
    const m = { type };
    if (type === 'screen') m.code = field(() => code);
    if (type === 'hello') m.key = field(() => rnd.pick(actors.filter((a) => a.name)).key); // own or another player's
    if (type === 'settings') m.settings = field(settings);
    if (type === 'audio') m.cmd = field(() => rnd.pick(['pause', 'resume']));
    if (type === 'remove' || type === 'restore') m.trackId = field(() => (view?.myTracks?.length ? rnd.pick(view.myTracks).id : 'none'));
    if (type === 'guess') m.playerId = field(() => (view?.players?.length ? rnd.pick(view.players).id : 'H'));
    send(from, rnd.chance(3) ? rnd.pick(RAW) : m);
  };

  const step = async () => {
    const roll = rnd.int(100);
    const actor = rnd.pick(actors);
    if (roll < 82) message();
    else if (roll < 87) clients[actor.index].ws[rnd.chance(50) ? 'close' : 'terminate']();
    else if (roll < 96) await connect(actor);
    else if (actor.name) await login(actor);
    await pause(2);
  };

  const invariants = async (where) => {
    const probe = await open();
    const reply = new Promise((res) => probe.ws.once('message', (d) => res(JSON.parse(d))));
    send(probe, 'not json');
    const alive = await Promise.race([reply, pause(2000).then(() => null)]);
    probe.ws.terminate();
    assert.equal(alive?.type, 'error', `${where}: server did not answer`);

    const holds = () => {
      for (const room of server.rooms.values()) {
        const entries = [...room.players.values()];
        for (const e of entries) {
          if (!greeted.has(e)) continue;
          const player = room.game.players.get(e.id);
          assert.ok(player, `${where}: ${e.id} has a key but is not in the game`);
          assert.equal(player.connected, !!e.socket, `${where}: ${e.id} connected does not match its socket`);
          assert.ok(!e.socket || e.socket.readyState === WebSocket.OPEN, `${where}: ${e.id} holds a dead socket`);
        }
        if (!entries.some((e) => e.socket)) assert.ok(room.emptySince, `${where}: nobody is connected but emptySince is not set`);
      }
      assert.deepEqual(crashes, [], `${where}: a handler crashed`);
      assert.equal(errors.mock.callCount(), 0, `${where}: console.error ${errors.mock.calls.map((c) => c.arguments.join(' ')).join('; ')}`);
    };
    for (const until = performance.now() + 2000; ;) { // closes take a moment to reach the server
      try { return holds(); } catch (e) { if (performance.now() > until) throw e; }
      await pause(10);
    }
  };

  try {
    for (const actor of actors) {
      if (actor.name) await login(actor);
      if (actor === host) code = [...server.rooms.keys()][0];
      await connect(actor);
    }
    await pause(20);
    if (seed % 2 === 0) send(clients[host.index], { type: 'settings', settings: { perPerson: 1, buffer: 0, rounds: 1 } }); // short games, so some seeds reach the end
    for (let i = 1; i <= STEPS; i++) {
      await step();
      if (i % 20 === 0 || i === STEPS) await invariants(`seed ${seed}, step ${i}`);
    }
  } finally {
    sockets.forEach((ws) => ws.terminate());
    await new Promise((r) => server.close(r));
  }
}

test('random protocol traffic keeps rooms consistent', async () => {
  const errors = mock.method(console, 'error');
  try {
    for (const seed of SEEDS) {
      errors.mock.resetCalls();
      await fuzz(seed, errors);
    }
  } finally {
    errors.mock.restore();
  }
});
