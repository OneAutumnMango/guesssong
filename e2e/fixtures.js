// Fixtures and helpers for the browser tests. Every player is its own browser context; all requests to
// Spotify are answered here. A request to anywhere else, or an uncaught page error, fails the test.
import { readFileSync } from 'node:fs';
import { test as base, expect, devices } from '@playwright/test';
import { startApp } from './harness.js';

export { expect };

const fakeEmbed = readFileSync(new URL('./fake-embed.js', import.meta.url), 'utf8');
let current = null; // the running test's { app, browser, contexts, escaped, errors }; a worker runs one test at a time
const EMBED_API = 'https://open.spotify.com/embed/iframe-api/v1';
const EMBED_TRACK = 'https://open.spotify.com/embed/track/';

export const test = base.extend({
  // options for startApp; override with test.use({ appOptions: { ... } })
  appOptions: [{}, { option: true }],
  // automatic, so join() and openScreen() work in every test
  app: [async ({ appOptions, browser }, use) => {
    const app = await startApp(appOptions);
    const state = current = { app, browser, contexts: [], escaped: new Set(), errors: [] };
    try {
      await use(app);
    } finally {
      await Promise.all(state.contexts.map((c) => c.close()));
      await app.close();
      current = null;
    }
    expect.soft([...state.escaped], 'requests that left the app').toEqual([]);
    expect.soft(state.errors, 'uncaught page errors').toEqual([]);
  }, { auto: true }],
});

async function newPage({ name, phone = false, embed = 'ok', clock = false }) {
  const { app, browser, contexts, escaped, errors } = current;
  const context = await browser.newContext(phone ? devices['Pixel 7'] : {});
  contexts.push(context);
  const ours = (url) => url.startsWith(app.url + '/');
  context.on('weberror', (e) => errors.push(e.error().message));
  // routes do not see redirect hops; this event does
  context.on('request', (request) => {
    const url = request.url();
    if (!ours(url) && url !== EMBED_API && !url.startsWith(EMBED_TRACK)) escaped.add(url);
  });
  // later routes win
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (ours(url)) return route.continue();
    escaped.add(url);
    return route.abort();
  });
  await context.route(EMBED_API, (route) => (embed === 'fail'
    ? route.abort()
    : route.fulfill({ contentType: 'text/javascript', body: `window.__embedMode = ${JSON.stringify(embed)};\n${fakeEmbed}` })));
  await context.route(EMBED_TRACK + '**', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  // Spotify's consent page: log in as `name` and go straight back to the callback
  await context.route(/\/login\?room=/, async (route) => {
    const url = route.request().url();
    if (!ours(url)) return route.fallback();
    const r = await fetch(url, { redirect: 'manual' });
    if (r.status !== 302) return route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: await r.text() });
    const state = new URL(r.headers.get('location')).searchParams.get('state');
    const callback = '/callback?' + new URLSearchParams({ code: name, state });
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><script>location.replace(${JSON.stringify(callback)})</script>` });
  });
  const page = await context.newPage();
  if (clock) await page.clock.install();
  return page;
}

// the app has drawn its first screen (the room, or why there is none)
const connected = (page) => expect(page.locator('#app')).not.toHaveText('Connecting…');

// Logs `name` in and returns their page. code 'new' creates a room (read it with roomCode).
// A refused login resolves too, with the server's message on the page.
export async function join(name, { code = 'new', phone = false, embed = 'ok', clock = false } = {}) {
  const page = await newPage({ name, phone, embed, clock });
  const res = await page.goto(`${current.app.url}/login?room=${code}`);
  if (res.status() !== 200) return page;
  await page.waitForURL((u) => u.pathname === '/play.html' || u.pathname === '/callback');
  if (new URL(page.url()).pathname === '/play.html') await connected(page);
  return page;
}

// A browser connected as the room's TV screen.
export async function openScreen(code, { embed = 'ok', clock = false } = {}) {
  const page = await newPage({ name: 'screen', embed, clock });
  await page.goto(`${current.app.url}/play.html#screen=${code}`);
  await page.locator('[data-focus="connect-screen"]').click();
  await connected(page);
  // the host's Play only works once the screen's player exists
  if (embed !== 'fail') await page.waitForFunction(() => window.__embed?.uri || document.querySelector('.terminal'));
  return page;
}

// The room code shown in a lobby.
export async function roomCode(page) {
  const code = page.locator('#lobby-players .big');
  await expect(code).toHaveText(/^[A-Z]{4}$/);
  return code.textContent();
}

// Sets the given settings in the host's form (timer: false ticks "No timer") and waits for the server.
export async function configure(hostPage, { perPerson, buffer, rounds, timer } = {}) {
  const code = await roomCode(hostPage);
  await expect(hostPage.locator('#f-per')).toBeVisible();
  const wanted = Object.fromEntries(Object.entries({ perPerson, buffer, rounds, timer }).filter(([, v]) => v !== undefined));
  // all fields at once and one change event: filling them one by one races the server's echo of the form
  await hostPage.evaluate((s) => {
    const set = (id, v) => { if (v !== undefined) document.getElementById(id).value = String(v); };
    set('f-per', s.perPerson); set('f-buffer', s.buffer); set('f-rounds', s.rounds);
    if (s.timer !== undefined) document.getElementById('f-notimer').checked = !s.timer;
    document.getElementById('f-per').dispatchEvent(new Event('change'));
  }, wanted);
  await expect.poll(() => current.app.server.rooms.get(code).game.settings).toMatchObject(wanted);
}

// The host presses Start, every page presses Ready, and all pages reach round 1.
export async function startGame(pages) {
  let host;
  // a page may still be on its way to the lobby, for example right after "New game"
  await expect.poll(async () => {
    for (const page of pages) if (await page.locator('#start-btn').isVisible()) host = page;
    return !!host;
  }, { message: 'startGame: none of the pages is a host in the lobby' }).toBe(true);
  await host.locator('#start-btn').click();
  for (const page of pages) {
    const ready = page.locator('#review-ready');
    // a screen, and a host who does not play, have nothing to confirm and may already be on round 1
    await expect(ready.or(page.getByText(/^(Waiting for the other players…|Check your songs|Round 1 of \d+)$/))).toBeVisible();
    if (await ready.count()) await ready.click();
  }
  for (const page of pages) await expect(page.getByText(/^Round 1 of \d+$/)).toBeVisible();
}

// The host presses Play (or "Play on the TV") and the round starts.
export async function playRound(hostPage) {
  const play = hostPage.locator('#now-playing [data-focus="Play"]');
  await expect(play).toBeVisible();
  // the host's own player loads in the background; a TV's was awaited by openScreen
  if ((await play.textContent()) !== 'Play on the TV') await hostPage.waitForFunction(() => window.__embed?.uri);
  await play.click();
  await expect(hostPage.locator('#countdown')).toBeVisible();
}

// Sorts the pages of a running round. A host who does not play and a screen are in neither group.
export async function ownerAndGuessers(pages) {
  let owner;
  const guessers = [];
  for (const page of pages) {
    const slot = page.locator('#play-slot');
    await expect(slot).toHaveAttribute('data-sig', /./);
    const variant = (await slot.getAttribute('data-sig')).split(':')[0];
    if (variant === 'owner') owner = page;
    else if (variant === 'guess' || variant === 'locked') guessers.push(page);
  }
  return { owner, guessers };
}
