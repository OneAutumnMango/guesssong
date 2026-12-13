import { test, expect, join, roomCode, configure } from './fixtures.js';

// room codes never contain an O, so this one cannot exist
const NO_ROOM = 'OOOO';

// A browser on the home page with no seat, which will log in as `name` if it joins a room.
// The refused login is only there to get a page from the fixtures: it saves nothing.
async function visitor(app, name) {
  const page = await join(name, { code: NO_ROOM });
  await page.goto(app.url + '/');
  return page;
}

async function joinFromHome(page, code) {
  await page.locator('#code').fill(code);
  await page.getByRole('button', { name: 'Join', exact: true }).click();
}

test('the settings form keeps focus and typed text while others join', async () => {
  const host = await join('Host');
  const code = await roomCode(host);
  const rounds = host.locator('#f-rounds');
  await rounds.focus();
  const node = await rounds.elementHandle();
  await host.keyboard.type('7'); // no blur and no Enter, so nothing is sent yet

  await join('Ann', { code, phone: true });
  // an empty status means the host has also handled Ann's connection, not just her login
  await expect(host.locator('#lobby-players li')).toHaveText(['Host (host) (you)', 'Ann']);

  // the original field, read once: retrying would accept a rebuilt one after it has caught up
  expect(await node.evaluate((n) => n === document.activeElement && n.value)).toBe('7');
});

test('guests see the settings but cannot change them', async () => {
  const host = await join('Host');
  const ann = await join('Ann', { code: await roomCode(host), phone: true });
  const summary = ann.locator('#settings-summary');

  await expect(summary.locator('dt')).toHaveText(['Songs from', 'Songs each', 'Removals each', 'Rounds', 'Timer']);
  await expect(summary.locator('dd')).toHaveText(['Top 50 tracks, last 4 weeks', '4', '1', 'All songs', '20 seconds']);
  await expect(ann.locator('#start-btn')).toHaveCount(0);
  await expect(ann.locator('#app').locator('input, select, button')).toHaveCount(0);

  await configure(host, { perPerson: 2, buffer: 0, rounds: 3, timer: false });
  await expect(summary.locator('dd')).toHaveText(['Top 50 tracks, last 4 weeks', '2', '0', '3', 'Off']);
});

test('join by code from the home page', async ({ app }) => {
  const host = await join('Host');
  const code = await roomCode(host);
  const ann = await visitor(app, 'Ann');

  await joinFromHome(ann, code.toLowerCase());

  await expect(ann).toHaveURL(app.url + '/play.html');
  await expect(ann.locator('#lobby-players .big')).toHaveText(code);
  await expect(ann.locator('#lobby-players li')).toHaveText(['Host (host)', 'Ann (you)']);
  await expect(host.locator('#lobby-players li')).toHaveText(['Host (host) (you)', 'Ann']);
});

test('the home page offers to rejoin and can forget', async ({ app }) => {
  const host = await join('Host');
  const code = await roomCode(host);
  const ann = await join('Ann', { code, phone: true });
  const rejoin = ann.getByRole('link', { name: `Rejoin game ${code}`, exact: true });
  const forget = ann.getByRole('button', { name: 'Forget this game' });

  await ann.goto(app.url + '/');
  await expect(rejoin).toBeVisible();
  await expect(rejoin).toHaveAttribute('href', '/play.html');

  await forget.click();
  await expect(ann.locator('#resume')).toBeHidden();

  await ann.reload();
  await expect(ann.locator('#join')).toBeVisible();
  await expect(ann.locator('#resume')).toBeHidden();
});

test('the home page opens the TV screen for a code', async ({ app }) => {
  const host = await join('Host');
  const code = await roomCode(host);
  const tv = await visitor(app, 'TV');

  await tv.locator('#code').fill(code.toLowerCase());
  await tv.locator('#tv').click();

  await expect(tv).toHaveURL(`${app.url}/play.html#screen=${code}`);
  await expect(tv.getByText(`Use this browser as the TV screen for room ${code}.`)).toBeVisible();
  await expect(tv.locator('[data-focus="connect-screen"]')).toBeVisible();
});

test('an unknown room code is refused', async ({ app }) => {
  const ann = await visitor(app, 'Ann');
  await expect(ann.getByText('That room does not exist.')).toHaveCount(0);

  await joinFromHome(ann, NO_ROOM.toLowerCase());

  await expect(ann.getByText('That room does not exist.')).toBeVisible();
});
