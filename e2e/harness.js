// The real app server with a fake Spotify, on a random local port.
import net from 'node:net';
import { createHash } from 'node:crypto';
import { createServer } from '../src/server.js';
import { SpotifyError } from '../src/spotify.js';

// A player's name is the login code, the access token suffix and the Spotify id.
function fakeSpotify(revoked) {
  const token = (name) => ({ access: 'tok-' + name, refresh: 'ref-' + name, expiresAt: Date.now() + 3600e3 });
  // 22 alphanumeric characters, so the client renders iframes
  const trackId = (name, i) => createHash('sha256').update(name + ':' + i).digest('hex').slice(0, 22);
  return {
    exchangeCode: async ({ code }) => { revoked.delete(code); return token(code); },
    refresh: async ({ refreshToken }) => token(refreshToken.slice(4)),
    fetchProfile: async (access) => ({ id: access.slice(4), name: access.slice(4) }),
    fetchPool: async (access) => {
      const name = access?.slice(4);
      if (!name || revoked.has(name)) throw new SpotifyError(401, 'revoked');
      return Array.from({ length: 20 }, (_, i) => {
        const id = trackId(name, i);
        return { id, uri: 'spotify:track:' + id, title: `${name} song ${i + 1}`, artist: 'Artist ' + name };
      });
    },
  };
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// publicUrl must be known before the server exists, so pick a port first and retry if it gets taken.
async function listen(make) {
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const server = make(url);
    try {
      await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
      return { url, server };
    } catch (e) {
      server.emit('close'); // stop its timers
      if (e.code !== 'EADDRINUSE' || attempt >= 5) throw e;
    }
  }
}

export async function startApp(opts = {}) {
  const revoked = new Set();
  const sockets = new Set();
  const { url, server } = await listen((publicUrl) => createServer({
    clientId: 'e2e-client', publicUrl, spotify: fakeSpotify(revoked), durationMs: 60000, returnDropMs: 60000, ...opts,
  }));
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return {
    url,
    server,
    revoke(name) { revoked.add(name); },
    drop(name) {
      let dropped = 0;
      for (const room of server.rooms.values()) {
        for (const p of room.players.values()) if (p.id === name && p.socket) { p.socket.terminate(); dropped++; }
      }
      if (!dropped) throw new Error(`drop: ${name} has no open socket`);
    },
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      for (const s of sockets) s.destroy(); // open websockets would keep close() waiting
      await closed;
    },
  };
}
