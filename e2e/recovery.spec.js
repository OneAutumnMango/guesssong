// Getting back into a game after something went wrong, and stopping one.
import { test, expect, join, roomCode, configure, startGame, playRound, ownerAndGuessers } from './fixtures.js';

// A room in its lobby: Host and the named guests.
async function lobby(guests, settings) {
  const host = await join('Host');
  const code = await roomCode(host);
  const pages = [host];
  for (const name of guests) pages.push(await join(name, { code, phone: true }));
  if (settings) await configure(host, settings);
  return { code, pages };
}

test('a guest who reloads in review keeps removed songs removed', async ({ app }) => {
  const { code, pages } = await lobby(['Ann'], { perPerson: 3, buffer: 1 });
  const [host, ann] = pages;
  await host.locator('#start-btn').click();

  const songs = ann.locator('#review-list li');
  await expect(songs).toHaveCount(3);
  const button = songs.first().getByRole('button');
  const focus = await button.getAttribute('data-focus'); // remove-<track id>
  await button.click();
  await expect(songs.first()).toHaveClass(/\bremoved\b/);

  await ann.reload();
  await expect(songs).toHaveCount(3);
  const removed = ann.locator('#review-list li.removed');
  await expect(removed).toHaveCount(1);
  await expect(removed.locator(`[data-focus="${focus}"]`)).toHaveText('Undo');
  await expect(ann.locator('#review-head')).toContainText('Remove up to 0 more');

  for (const page of pages) await page.locator('#review-ready').click();
  for (const page of pages) await expect(page.getByText('Round 1 of 4')).toBeVisible();
  const dealt = app.server.rooms.get(code).game.queue.map((q) => q.track.id);
  expect(dealt).not.toContain(focus.slice('remove-'.length));
});

test('a guest who reloads mid-round can still guess', async () => {
  const { pages } = await lobby(['Ann', 'Bob'], { perPerson: 1, buffer: 0, rounds: 1 });
  const [host, ann, bob] = pages;
  const names = new Map([[host, 'Host'], [ann, 'Ann'], [bob, 'Bob']]);
  await startGame(pages);
  await playRound(host);
  const { owner, guessers } = await ownerAndGuessers(pages);
  const guest = guessers.find((page) => page !== host);

  await guest.reload();
  await expect(guest.getByText('Round 1 of 1')).toBeVisible();
  const guess = guest.locator(`[data-focus="guess-${names.get(owner)}"]`);
  await expect(guess).toBeEnabled();
  await guess.click();
  await expect(guest.getByText('Locked in')).toBeVisible();

  const other = guessers.find((page) => page !== guest);
  await other.locator(`[data-focus="guess-${names.get(owner)}"]`).click();
  await expect(guest.locator('#reveal-card')).toContainText('You got it!');
});

test('a dropped connection reconnects by itself', async ({ app }) => {
  const { code, pages } = await lobby(['Ann', 'Bob'], { perPerson: 1, buffer: 0, rounds: 2 });
  const [host, ann, bob] = pages;
  const names = new Map([[host, 'Host'], [ann, 'Ann'], [bob, 'Bob']]);
  await startGame(pages);
  await playRound(host);
  const first = await ownerAndGuessers(pages);
  for (const page of first.guessers) await page.locator(`[data-focus="guess-${names.get(first.owner)}"]`).click();
  await expect(host.locator('#reveal-card')).toBeVisible();

  // drop a guest who will be guessing in the next round
  const nextOwner = app.server.rooms.get(code).game.queue[1].ownerId;
  const guest = nextOwner === 'Ann' ? bob : ann;
  app.drop(names.get(guest));
  await expect(guest.getByText('Reconnecting…')).toBeVisible();
  await expect(guest.locator('#banner')).toBeHidden();
  await expect(guest.locator('#reveal-card')).toBeVisible();

  await host.getByRole('button', { name: 'Next' }).click();
  for (const page of pages) await expect(page.getByText('Round 2 of 2')).toBeVisible();
  await playRound(host);
  const { owner } = await ownerAndGuessers(pages);
  await guest.locator(`[data-focus="guess-${names.get(owner)}"]`).click();
  await expect(guest.getByText('Locked in')).toBeVisible();
  await expect.poll(() => app.server.rooms.get(code).game.guesses.has(names.get(guest))).toBe(true);
});

test('a closed tab rejoins from the saved seat', async ({ app }) => {
  const { pages } = await lobby(['Ann'], { perPerson: 1, buffer: 0, rounds: 1 });
  const [host, ann] = pages;
  await startGame(pages);
  await playRound(host);
  const slot = ann.locator('#play-slot');
  await expect(slot).toHaveAttribute('data-sig', /./);
  const sig = await slot.getAttribute('data-sig'); // Ann owns this song, or is guessing

  const context = ann.context();
  await ann.close();
  const again = await context.newPage();
  await again.goto(`${app.url}/play.html`);

  await expect(again.getByText('Round 1 of 1')).toBeVisible();
  await expect(again.locator('#scoreboard li', { hasText: '(you)' })).toContainText('Ann');
  await expect(again.locator('#scoreboard li')).toHaveCount(2);
  await expect(again.locator('#play-slot')).toHaveAttribute('data-sig', sig);
});

test('a player whose Spotify access is lost is sent to log in again', async ({ app }) => {
  const { code, pages } = await lobby(['Ann'], { perPerson: 1, buffer: 0, rounds: 1 });
  const [host, ann] = pages;
  await startGame(pages);
  await playRound(host);
  const { owner, guessers } = await ownerAndGuessers(pages);
  await guessers[0].locator(`[data-focus="guess-${owner === host ? 'Host' : 'Ann'}"]`).click();
  await host.getByRole('button', { name: 'Next' }).click();
  await expect(host.getByRole('heading', { name: 'Game over' })).toBeVisible();

  app.revoke('Ann');
  await host.getByRole('button', { name: 'New game' }).click();
  await expect(ann.locator('#lobby-players .big')).toHaveText(code);
  const relogin = ann.waitForRequest((r) => new URL(r.url()).pathname === '/callback');
  await host.locator('#start-btn').click();
  await relogin;

  await expect(ann.locator('#lobby-players .big')).toHaveText(code);
  await expect(ann.locator('#lobby-players li', { hasText: '(you)' })).toContainText('Ann');
  await expect(host.locator('#lobby-players li')).toHaveText([/Host/, /^Ann$/]); // no "offline" or "logging in…"
  await expect(host.locator('#error')).toHaveText('Could not load songs for Ann'); // outlives those updates

  await host.locator('#start-btn').click();
  for (const page of pages) await expect(page.locator('#review-ready')).toBeVisible();
  await expect(host.locator('#error')).toBeHidden();
});

test('stopping a game returns everyone to the lobby', async () => {
  const host = await join('Host', { clock: true });
  const code = await roomCode(host);
  const ann = await join('Ann', { code, phone: true });
  const pages = [host, ann];
  await configure(host, { perPerson: 1, buffer: 0, rounds: 1 });
  await startGame(pages);
  await playRound(host);
  const stop = host.getByRole('button', { name: 'Stop game' });
  const lastCall = () => host.evaluate(() => window.__embed.calls.at(-1));

  let asked = '';
  host.once('dialog', (dialog) => { asked = dialog.message(); return dialog.dismiss(); });
  await stop.click();
  expect(asked).toContain('Are you sure you want to stop this game?');
  await host.clock.runFor(1000); // past any delayed send
  // the server takes messages in order: it only pauses the round if no stop arrived before this
  await host.locator('#audio-toggle').click();
  await expect(ann.locator('#paused-badge')).toBeVisible();
  for (const page of pages) await expect(page.getByText('Round 1 of 1')).toBeVisible();
  await host.locator('#audio-toggle').click(); // play again, so stopping has something to pause
  await expect(ann.locator('#paused-badge')).toBeHidden();
  expect(await lastCall()).toBe('resume');

  host.once('dialog', (dialog) => dialog.accept());
  await stop.click();
  for (const page of pages) {
    await expect(page.locator('#lobby-players .big')).toHaveText(code);
    await expect(page.locator('#lobby-players li')).toHaveCount(2);
  }
  await expect.poll(lastCall).toBe('pause');
});

test('the same account on a second device ends the first session', async () => {
  const { code, pages } = await lobby(['Ann']);
  const [host, first] = pages;

  const second = await join('Ann', { code });

  await expect(first.getByText('This session ended')).toBeVisible();
  // read once: a retrying assertion would wait out the banner of an attempt to take the seat back
  expect(await first.locator('#banner').isHidden()).toBe(true);
  await expect(second.locator('#lobby-players .big')).toHaveText(code);
  await expect(second.locator('#lobby-players li', { hasText: '(you)' })).toContainText('Ann');
  await expect(host.locator('#lobby-players li')).toHaveText([/Host/, /^Ann$/]);
});

test('"Still waiting for" clears once the player is back', async ({ app }) => {
  const { pages } = await lobby(['Ann'], { perPerson: 1, buffer: 0, rounds: 1 });
  const [host, ann] = pages;
  let hold = false, releaseStart = null; // sends the host's held-back Start
  await host.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (!hold || JSON.parse(message).type !== 'start') return server.send(message);
      releaseStart = () => server.send(message);
    });
  });
  await host.reload(); // only new sockets are routed
  // only a lobby that a game returned to waits for players
  await startGame(pages);
  host.once('dialog', (dialog) => dialog.accept());
  await host.getByRole('button', { name: 'Stop game' }).click();
  await expect(host.locator('#start-btn')).toBeEnabled();
  hold = true; // Ann leaves while this Start is on its way

  await host.locator('#start-btn').click();
  await expect.poll(() => !!releaseStart).toBe(true);
  const context = ann.context();
  await ann.close();
  await expect(host.locator('#start-btn')).toBeDisabled();
  releaseStart();
  await expect(host.locator('#error')).toHaveText('Still waiting for: Ann');

  const again = await context.newPage();
  await again.goto(`${app.url}/play.html`);
  await expect(host.locator('#start-btn')).toBeEnabled();
  await expect(host.locator('#error')).toBeHidden();
});
