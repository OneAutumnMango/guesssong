import { test, expect, join, roomCode, configure, playRound, ownerAndGuessers } from './fixtures.js';

test('a full game from room creation to a new game', async ({ app }) => {
  const host = await join('Host');
  const code = await roomCode(host);
  const ann = await join('Ann', { code, phone: true });
  const bob = await join('Bob', { code, phone: true });
  const names = new Map([[host, 'Host'], [ann, 'Ann'], [bob, 'Bob']]);
  const pages = [...names.keys()];

  for (const page of pages) {
    await expect(page.locator('#lobby-players li')).toHaveText([/Host/, /Ann/, /Bob/]);
    await expect(page.locator('#qr-img')).toBeVisible();
  }

  await configure(host, { perPerson: 2, buffer: 1, rounds: 2 });
  await host.locator('#start-btn').click();

  // removing a song and undoing it leaves its player in place
  const song = ann.locator('#review-list li').first();
  const frame = await song.locator('iframe').elementHandle();
  // a player that is taken out and put back reloads, even though it ends up in the document again
  await frame.evaluate((player) => {
    window.__playerDetached = false;
    new MutationObserver((records) => {
      for (const r of records) for (const node of r.removedNodes) if (node.contains(player)) window.__playerDetached = true;
    }).observe(document, { childList: true, subtree: true });
  });
  await song.getByRole('button', { name: 'Remove' }).click();
  await expect(song).toHaveClass(/\bremoved\b/);
  await song.getByRole('button', { name: 'Undo' }).click();
  await expect(song).not.toHaveClass(/\bremoved\b/);
  expect(await song.locator('iframe').evaluate((now, before) => now === before && before.isConnected, frame)).toBe(true);
  expect(await ann.evaluate(() => window.__playerDetached), 'the player was detached').toBe(false);

  for (const page of pages) await page.locator('#review-ready').click();

  const songs = []; // [owner name, track id] of each round
  for (const round of [1, 2]) {
    for (const page of pages) {
      await expect(page.getByText(`Round ${round} of 2`)).toBeVisible();
      // the scores stay up while everyone waits for the host to start the song
      await expect(page.locator('#scoreboard li')).toHaveCount(3);
    }
    await playRound(host);
    const { owner, guessers } = await ownerAndGuessers(pages);
    expect(guessers).toHaveLength(2);
    await expect(owner.getByText('This one is yours!')).toBeVisible();

    // the first guesser is right, the second picks the first
    const [right, wrong] = guessers;
    await right.locator(`[data-focus="guess-${names.get(owner)}"]`).click();
    await wrong.locator(`[data-focus="guess-${names.get(right)}"]`).click();

    for (const page of pages) await expect(page.locator('#reveal-card')).toContainText(`It was ${names.get(owner)}’s song`);
    await expect(right.locator('#reveal-card')).toContainText('You got it!');
    await expect(wrong.locator('#reveal-card')).toContainText('Wrong guess, +0');
    // a row starts with its player's name; other names can follow in what they guessed
    const rowOn = (page, who) => page.locator('#scoreboard li').filter({ has: page.locator('.grow', { hasText: new RegExp('^' + names.get(who)) }) });
    await expect(rowOn(right, right).locator('> span').last()).toHaveText(/^[1-9]\d*/);
    const row = (who) => rowOn(host, who);
    await expect(row(right).locator('.guess')).toHaveText(`guessed ${names.get(owner)} ✓`);
    await expect(row(wrong).locator('.guess')).toHaveText(`guessed ${names.get(right)} ✗`);
    await expect(row(wrong).locator('> span').last()).toHaveText(/\(\+0\)$/);
    await expect(row(owner).locator('.guess')).toHaveText('their song');
    songs.push([names.get(owner), await host.evaluate(() => window.__embed.uri.split(':').pop())]);
    await host.getByRole('button', { name: 'Next' }).click();
  }

  for (const page of pages) await expect(page.getByRole('heading', { name: 'Game over' })).toBeVisible();
  // every song played has a player, under the name of the person it came from
  for (const page of pages) {
    await expect(page.locator('#played iframe')).toHaveCount(2);
    for (const [name, id] of songs) {
      const group = page.locator('#played .played-group').filter({ has: page.getByRole('heading', { name, exact: true }) });
      await expect(group.locator(`iframe[src*="/embed/track/${id}"]`)).toHaveCount(1);
    }
  }
  // someone leaving must not rebuild the list: that would reload every player
  const player = await ann.locator('#played iframe').first().elementHandle();
  await player.evaluate((player) => {
    window.__playerDetached = false;
    new MutationObserver((records) => {
      for (const r of records) for (const node of r.removedNodes) if (node.contains(player)) window.__playerDetached = true;
    }).observe(document, { childList: true, subtree: true });
  });
  await ann.evaluate(() => {
    window.__redrawn = false;
    new MutationObserver(() => { window.__redrawn = true; }).observe(document.getElementById('scoreboard'), { childList: true });
  });
  app.drop('Bob');
  await ann.waitForFunction(() => window.__redrawn);
  expect(await ann.evaluate(() => window.__playerDetached), 'a player was detached').toBe(false);
  // New game removes anyone still away, so wait for the server to have Bob back
  await expect.poll(() => [...app.server.rooms.get(code).players.values()].every((p) => p.socket)).toBe(true);
  await host.getByRole('button', { name: 'New game' }).click();
  for (const page of pages) {
    await expect(page.locator('#lobby-players .big')).toHaveText(code);
    await expect(page.locator('#lobby-players li')).toHaveCount(3);
  }
});
