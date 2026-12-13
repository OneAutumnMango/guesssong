import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreFor, perPlayerCount, pickTracks } from '../src/logic.js';

test('scoreFor', () => {
  assert.equal(scoreFor(true, 0), 1000);
  // fast falloff at first, then slower: the table the owner picked
  assert.deepEqual([1000, 2000, 3000, 5000, 7000, 10000, 15000].map((ms) => scoreFor(true, ms)), [915, 855, 809, 739, 686, 626, 554]);
  assert.equal(scoreFor(true, 20000), 500);
  assert.equal(scoreFor(true, 99999), 500);
  assert.equal(scoreFor(false, 0), 0);
});

test('perPlayerCount', () => {
  assert.equal(perPlayerCount(4, [50, 50, 50]), 4);
  assert.equal(perPlayerCount(4, [50, 2, 50]), 2);
  assert.equal(perPlayerCount(25, [50, 30]), 25);
  assert.equal(perPlayerCount(4, [50, 0, 50]), 0);
});

const t = (id) => ({ id, uri: 'spotify:track:' + id, title: id, artist: 'a' });

test('pickTracks: own pool, no duplicates across players', () => {
  const pools = { a: ['1', '2', '3', '4'].map(t), b: ['4', '5', '6', '7'].map(t) };
  const r = pickTracks(pools, 3);
  assert.equal(r.a.length, 3);
  assert.equal(r.b.length, 3);
  for (const p of ['a', 'b']) for (const x of r[p]) assert.ok(pools[p].some((y) => y.id === x.id));
  const ids = [...r.a, ...r.b].map((x) => x.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('pickTracks: short pool returns fewer, no throw', () => {
  const pools = { a: ['1', '2', '3'].map(t), b: ['1', '2', '3'].map(t) };
  const r = pickTracks(pools, 3);
  assert.equal(r.a.length + r.b.length, 3);
  assert.ok(r.b.length < 3);
});

test('scoreFor clamps negative elapsed', () => {
  assert.equal(scoreFor(true, -2000), 1000);
});

test('pickTracks: unseen songs first, then the longest-unseen', () => {
  const pools = { a: ['1', '2', '3', '4', '5'].map(t) };
  const used = new Map([['1', 2], ['2', 1], ['3', 2]]);
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(pickTracks(pools, 2, Math.random, used).a.map((x) => x.id).sort(), ['4', '5']);
    assert.deepEqual(pickTracks(pools, 3, Math.random, used).a.map((x) => x.id).sort(), ['2', '4', '5']);
  }
});
