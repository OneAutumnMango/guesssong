import { test, expect, join, openScreen, roomCode, configure, startGame, playRound } from './fixtures.js';

const calls = (page) => page.evaluate(() => window.__embed.calls);
const uri = (page) => page.evaluate(() => window.__embed.uri);

// A host and a guest on phones plus a TV screen, all on round 1 and waiting for Play.
async function startWithScreen() {
  const host = await join('Host', { phone: true });
  const code = await roomCode(host);
  const ann = await join('Ann', { code, phone: true });
  // the host's own player loads in the lobby, before there is a TV
  await host.waitForFunction(() => window.__embed?.uri);
  const screen = await openScreen(code);
  await expect(host.getByRole('button', { name: 'Disconnect TV screen' })).toBeVisible();
  await configure(host, { perPerson: 2, buffer: 0, rounds: 2 });
  await startGame([host, ann, screen]);
  return { host, ann, screen };
}

test('the TV plays when the host presses Play on the phone', async () => {
  const { host, screen } = await startWithScreen();
  await expect(host.locator('#now-playing [data-focus="Play"]')).toHaveText('Play on the TV');
  await playRound(host);
  await expect(screen.getByText('Lock in your guess on your phone.')).toBeVisible();
  expect(await calls(screen)).toContain('play');
  expect(await calls(host)).not.toContain('play');
});

test('the phone pauses and resumes the TV', async () => {
  const { host, screen } = await startWithScreen();
  await playRound(host);
  await expect(screen.getByText('Lock in your guess on your phone.')).toBeVisible();
  const toggle = host.locator('[data-focus="remote-toggle"]');
  await expect(toggle).toHaveText('Pause');

  let before = (await calls(screen)).length;
  const sinceClick = async () => (await calls(screen)).slice(before);
  await toggle.click();
  await expect.poll(sinceClick).toEqual(['pause']);
  for (const page of [host, screen]) await expect(page.locator('#paused-badge')).toBeVisible();
  await expect(toggle).toHaveText('Resume');

  before = (await calls(screen)).length;
  await toggle.click();
  await expect.poll(sinceClick).toEqual(['resume']);
  for (const page of [host, screen]) await expect(page.locator('#paused-badge')).toBeHidden();
  await expect(toggle).toHaveText('Pause');
});

test('disconnecting the TV hands audio back to the phone', async () => {
  const { host, screen } = await startWithScreen();
  const track = await uri(screen);
  await host.getByRole('button', { name: 'Disconnect TV screen' }).click();
  await expect(screen.getByText(/^This session ended/)).toBeVisible();
  await expect(host.getByRole('button', { name: 'Disconnect TV screen' })).toBeHidden();
  await expect(host.locator('#now-playing [data-focus="Play"]')).toHaveAttribute('aria-label', 'Play');

  await playRound(host);
  await expect(host.locator('#audio-toggle')).toHaveAttribute('aria-label', 'Pause');
  expect(await calls(host)).toContain('play');
  expect(await uri(host)).toBe(track);
});

// Assumes resume() starts an embed that never played, as the fake's does: the phone's player has not
// played this track. This does not show that music restarts with real Spotify: that needs a manual check.
test('a TV that drops while paused leaves the phone able to resume', async () => {
  const { host, ann, screen } = await startWithScreen();
  await playRound(host);
  const track = await uri(screen);
  await host.locator('[data-focus="remote-toggle"]').click();
  for (const page of [host, ann]) await expect(page.locator('#paused-badge')).toBeVisible();

  await screen.close();
  const toggle = host.locator('#audio-toggle');
  await expect(toggle).toHaveAttribute('aria-label', 'Resume');
  await expect(host.locator('#paused-badge')).toBeVisible();
  await toggle.click();
  // Ann's badge only follows the server, so the round clock really runs again
  for (const page of [host, ann]) await expect(page.locator('#paused-badge')).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-label', 'Pause');
  expect(await calls(host)).toContain('resume');
  expect(await uri(host)).toBe(track);
});
