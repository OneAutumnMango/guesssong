// Starting audio, pausing and guessing. The embed is fake, so real autoplay policy is not covered.
// Server timers are real; page.clock only moves the client's.
import { test, expect, join, roomCode, configure, startGame, playRound, ownerAndGuessers } from './fixtures.js';

// A room with a started game, waiting on round 1. The first name is the host.
async function room(names = ['Host', 'Ann'], { host = {}, guest = {}, settings } = {}) {
  const pages = [await join(names[0], host)];
  const code = await roomCode(pages[0]);
  for (const name of names.slice(1)) pages.push(await join(name, { code, ...guest }));
  if (settings) await configure(pages[0], settings);
  await startGame(pages);
  return pages;
}

const playButton = (page) => page.locator('#now-playing [data-focus="Play"]');
const guessButtons = (page) => page.locator('#play-slot button');
const seconds = async (page) => Number.parseInt(await page.locator('#countdown').textContent(), 10);

// Presses Play without expecting the round to start.
async function pressPlay(host) {
  await host.waitForFunction(() => window.__embed?.uri);
  await playButton(host).click();
}

test('the round starts only when sound starts', async ({ app }) => {
  const host = await join('Host', { embed: 'never', clock: true });
  const code = await roomCode(host);
  const ann = await join('Ann', { code });
  const sent = []; // message types the host's page sends; watching needs a new socket
  host.on('websocket', (ws) => ws.on('framesent', (f) => sent.push(JSON.parse(f.payload).type)));
  await host.reload();
  await startGame([host, ann]);

  await pressPlay(host);
  await expect(host.getByText('Starting audio…')).toBeVisible();
  await host.clock.runFor(3000);
  await expect(host.getByText('Starting audio…')).toBeVisible();
  await expect(host.locator('#countdown')).toHaveCount(0);
  expect(sent).not.toContain('play');
  expect(app.server.rooms.get(code).game.phase).toBe('between');

  // now there is sound
  await host.evaluate(() => { window.__embed.mode = 'ok'; window.__embed.tap(); });
  await expect(host.locator('#countdown')).toBeVisible();
  await expect(ann.locator('#countdown')).toBeVisible();
  expect(sent).toContain('play');
});

test('blocked autoplay shows the fallback player', async () => {
  const [host] = await room(undefined, { host: { embed: 'blocked', clock: true } });
  await pressPlay(host);
  await expect(host.getByText('Starting audio…')).toBeVisible();
  await expect(host.locator('#embed-wrap')).toHaveClass('embed-hidden');

  await host.clock.runFor(4600);
  await expect(host.locator('#embed-wrap')).toHaveClass('embed-visible');
  await expect(host.locator('#embed-note')).toBeVisible();
  await expect(host.locator('#embed-note')).toContainText('blocked');
  await expect(host.locator('#countdown')).toHaveCount(0);

  await host.evaluate(() => window.__embed.tap());
  await expect(host.locator('#countdown')).toBeVisible();
  await expect(host.locator('#embed-wrap')).toHaveClass('embed-hidden');
  await expect(host.locator('#embed-note')).toBeHidden();
});

test('a slow player says so', async () => {
  const [host] = await room(undefined, { host: { embed: 'never', clock: true } });
  await pressPlay(host);
  const slow = host.getByText('Spotify is slow to load');
  await host.clock.runFor(10000);
  await expect(host.getByText('Starting audio…')).toBeVisible();
  await expect(slow).toHaveCount(0);

  await host.clock.runFor(2600); // 12600 in all
  await expect(slow).toBeVisible();
  await expect(playButton(host)).toHaveAttribute('aria-label', 'Play');
  await expect(playButton(host)).toBeEnabled();
});

test('a player that fails to load says so', async () => {
  const [host] = await room(undefined, { host: { embed: 'fail' } });
  await expect(host.locator('#embed-note')).toContainText('Could not load the Spotify player');
  await expect(playButton(host)).toBeDisabled();
});

test('pausing stops the countdown and resuming continues it', async () => {
  const pages = await room(undefined, { host: { clock: true }, guest: { clock: true } });
  const [host] = pages;
  await playRound(host);
  const toggle = host.locator('#audio-toggle');
  await expect(toggle).toHaveAttribute('aria-label', 'Pause');

  await toggle.click();
  const frozen = new Map();
  for (const page of pages) {
    await expect(page.locator('#paused-badge')).toBeVisible();
    frozen.set(page, await page.locator('#countdown').textContent());
  }
  for (const page of pages) {
    await page.clock.runFor(3000);
    await expect(page.locator('#countdown')).toHaveText(frozen.get(page));
  }

  await toggle.click();
  for (const page of pages) {
    await expect(page.locator('#paused-badge')).toBeHidden();
    await page.clock.runFor(3000);
    const before = Number.parseInt(frozen.get(page), 10);
    await expect.poll(() => seconds(page)).toBeLessThanOrEqual(before - 2);
    expect(await seconds(page), 'the countdown continues, it does not run out').toBeGreaterThan(before - 10);
  }
});

// Assumes resume() starts an embed that never played, as the fake's does. This does not show that music
// restarts with real Spotify: that needs a manual check.
test('a host who reloads while paused can resume', async () => {
  const pages = await room();
  const [host, ann] = pages;
  await playRound(host);
  await host.locator('#audio-toggle').click();
  for (const page of pages) await expect(page.locator('#paused-badge')).toBeVisible();

  await host.reload();
  await expect(host.locator('#paused-badge')).toBeVisible();
  const toggle = host.locator('#audio-toggle');
  await expect(toggle).toHaveAttribute('aria-label', 'Resume');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-label', 'Pause');
  for (const page of pages) await expect(page.locator('#paused-badge')).toBeHidden();
  const left = await seconds(ann);
  await expect.poll(() => seconds(ann)).toBeLessThan(left);
});

test.describe('a short timer', () => {
  test.use({ appOptions: { durationMs: 5000 } });

  test('a timed round runs out', async () => {
    const pages = await room(undefined, { host: { clock: true }, guest: { clock: true } });
    await playRound(pages[0]);
    const { guessers: [guesser] } = await ownerAndGuessers(pages);
    await expect(guessButtons(guesser)).toHaveCount(1);
    await expect(guessButtons(guesser)).toBeEnabled();

    // the client's clock runs out first; the server still waits out its real time and grace period
    await guesser.clock.runFor(5100);
    await expect(guesser.locator('#countdown')).toHaveText('Time is up');
    await expect(guessButtons(guesser)).toBeDisabled();

    for (const page of pages) await expect(page.locator('#reveal-card')).toBeVisible({ timeout: 10000 });
    await expect(guesser.locator('#reveal-card')).toContainText('No guess, +0');
  });
});

test('an untimed round ends with Reveal now', async () => {
  const pages = await room(undefined, { settings: { timer: false } });
  const [host] = pages;
  await playRound(host);
  for (const page of pages) await expect(page.locator('#countdown')).toHaveText('No timer');
  await host.locator('#reveal-btn').click();
  for (const page of pages) await expect(page.locator('#reveal-card')).toBeVisible();
});

test('the owner sits out and buttons lock after a guess', async () => {
  const pages = await room(['Host', 'Ann', 'Bob']);
  await playRound(pages[0]);
  const { owner, guessers } = await ownerAndGuessers(pages);
  expect(guessers).toHaveLength(2);
  await expect(owner.getByText('This one is yours!')).toBeVisible();
  await expect(guessButtons(owner)).toHaveCount(0);

  const [first, second] = guessers;
  await expect(guessButtons(first)).toHaveCount(2); // everyone but themselves
  await guessButtons(first).first().click();
  await expect(first.getByText('Locked in')).toBeVisible();
  await expect(guessButtons(first)).toHaveCount(0);
  await expect(guessButtons(second)).toHaveCount(2);
  for (const b of await guessButtons(second).all()) await expect(b).toBeEnabled();
});

test('a rejected guess unlocks the buttons', async () => {
  const host = await join('Host');
  const code = await roomCode(host);
  const guests = [await join('Ann', { code }), await join('Bob', { code })];
  const reject = new Map(); // page -> answers its held-back guess with an error
  for (const page of guests) {
    await page.routeWebSocket(/\/ws$/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        if (JSON.parse(message).type !== 'guess') return server.send(message);
        // the server never sees it, so this error is the only reply
        reject.set(page, () => ws.send(JSON.stringify({ type: 'error', message: 'Guess refused' })));
      });
    });
    await page.reload(); // only new sockets are routed
  }
  const pages = [host, ...guests];
  await startGame(pages);
  await playRound(host);
  const { guessers } = await ownerAndGuessers(pages);
  const guest = guessers.find((page) => page !== host);

  await guessButtons(guest).first().click();
  await expect(guessButtons(guest)).toHaveCount(2);
  for (const b of await guessButtons(guest).all()) await expect(b).toBeDisabled();
  await expect.poll(() => reject.has(guest)).toBe(true);
  reject.get(guest)();

  await expect(guest.locator('#error')).toHaveText('Guess refused');
  await expect(guessButtons(guest)).toHaveCount(2);
  for (const b of await guessButtons(guest).all()) await expect(b).toBeEnabled();
  // a later state from the server does not lock them again
  await host.locator('#audio-toggle').click();
  await expect(guest.locator('#paused-badge')).toBeVisible();
  await expect(guest.locator('#error')).toHaveText('Guess refused');
  await expect(guessButtons(guest)).toHaveCount(2);
  for (const b of await guessButtons(guest).all()) await expect(b).toBeEnabled();
});
