// 1000 down to 500, logarithmic: points drop fast at first and slowly near the deadline
export const scoreFor = (correct, elapsedMs, durationMs = 20000) =>
  correct ? Math.round(1000 - (500 * Math.log1p(10 * Math.min(Math.max(0, elapsedMs) / durationMs, 1))) / Math.log(11)) : 0;

export const perPlayerCount = (perPerson, poolSizes) => Math.min(perPerson, ...poolSizes);

// used: track id -> number of the last game it was dealt in; unseen songs go first, then the oldest
export function pickTracks(pools, perPlayer, rng = Math.random, used = new Map()) {
  const taken = new Set();
  const out = {};
  for (const [player, pool] of Object.entries(pools)) {
    const a = [...pool];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    a.sort((x, y) => (used.get(x.id) ?? 0) - (used.get(y.id) ?? 0)); // stable: the shuffle survives within a tier
    out[player] = [];
    for (const t of a) {
      if (out[player].length >= perPlayer) break;
      if (taken.has(t.id)) continue;
      taken.add(t.id);
      out[player].push(t);
    }
  }
  return out;
}
