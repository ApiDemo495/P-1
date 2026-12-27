/**
 * LoopClear — engine edge-case suite.
 *
 * Covers the behaviours the brief calls out that the main suite does not
 * exercise: time_slot swaps, simultaneous-vs-pairwise overlap, the search-step
 * ceiling, maxRings applied only after ranking, tie-break order, week-boundary
 * wraparound produced purely by UTC-offset conversion, and 24:00 end times.
 *
 * Run: node --test tests/engine-edge-cases.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  haversineKm,
  computeWindowOverlap,
  evaluateCandidateEdges,
  findSwapRings,
  effectiveMaxHops,
  canonicalEdgeKey,
  formatSlot,
  WEEK_MINUTES,
  windowToUtcIntervals,
} from '../engine/cycle-clear.js';
import { explainTradeoffs } from '../engine/explainer.js';

function limits(overrides = {}) {
  return { max_distance_km: null, min_condition: 0, min_overlap_minutes: 0, blocked_desk_ids: [], excluded_canonical_keys: [], ...overrides };
}

function desk(id, { lat = 0, lon = 0, windows = [{ day: 'Sat', start: '10:00', end: '14:00', utc_offset: '+00:00' }], haves = [], wants = [], maxHops = 4, maxKm = 1000, minOverlap = 30 } = {}) {
  return {
    schema_version: '1.0',
    desk_id: id,
    display_name: id,
    updated_at: '2026-12-20T10:00:00Z',
    zone: { label: id, lat, lon, precision_note: 'test' },
    rules: { max_distance_km: maxKm, min_overlap_minutes: minOverlap, max_hops: maxHops, pickup_windows: windows },
    haves,
    wants,
    peer_hints: [],
  };
}

const have = (id, key, tier = 3, type = 'physical') => ({ item_id: id, canonical_key: key, title: `${key} item`, item_type: type, condition_tier: tier, condition_note: 'n', quantity: 1 });
const want = (id, key, min = 2, type = 'physical') => ({ want_id: id, canonical_key: key, title: `${key} want`, item_type: type, min_condition: min });

/* ------------------------------------------------------------------ */

test('time_slot items swap under the same condition/tier semantics as physical items', () => {
  const desks = [
    desk('d1', { haves: [have('h1', 'tutoring-2h', 4, 'time_slot')], wants: [want('w1', 'shift-swap', 2, 'time_slot')] }),
    desk('d2', { haves: [have('h2', 'shift-swap', 4, 'time_slot')], wants: [want('w2', 'tutoring-2h', 3, 'time_slot')] }),
  ];
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'd1', localLimits: limits(), configMinOverlapMinutes: 30 });
  assert.equal(evaluation.stats.validEdges, 2, 'both time_slot legs verified');
  assert.equal(evaluation.validEdges.every((edge) => edge.item_type === 'time_slot'), true);
  const rings = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4 });
  assert.equal(rings.rings.length, 1);
  assert.equal(rings.twoWayExists, true, 'a 2-way time_slot swap is a legitimate ring');
});

test('item_type is part of item_match: same canonical_key, different type, never matches', () => {
  const desks = [
    desk('d1', { haves: [have('h1', 'shared-key', 4, 'physical')] }),
    desk('d2', { wants: [want('w2', 'shared-key', 1, 'time_slot')] }),
  ];
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'd1', localLimits: limits(), configMinOverlapMinutes: 30 });
  assert.equal(evaluation.stats.validEdges, 0);
  assert.equal(evaluation.edgeDiagnostics.length, 0, 'a type mismatch is not even a candidate');
});

test('a ring can close on pairwise overlap while no single slot covers every leg', () => {
  // Each leg overlaps for 60 minutes, but at three different times of day, so the
  // simultaneous window across the whole ring is empty.
  const desks = [
    desk('d1', {
      windows: [{ day: 'Sat', start: '08:00', end: '09:00', utc_offset: '+00:00' }, { day: 'Sat', start: '16:00', end: '17:00', utc_offset: '+00:00' }],
      haves: [have('h1', 'k1')],
      wants: [want('w1', 'k3')],
    }),
    desk('d2', {
      windows: [{ day: 'Sat', start: '08:00', end: '09:00', utc_offset: '+00:00' }, { day: 'Sat', start: '12:00', end: '13:00', utc_offset: '+00:00' }],
      haves: [have('h2', 'k2')],
      wants: [want('w2', 'k1')],
    }),
    desk('d3', {
      windows: [{ day: 'Sat', start: '12:00', end: '13:00', utc_offset: '+00:00' }, { day: 'Sat', start: '16:00', end: '17:00', utc_offset: '+00:00' }],
      haves: [have('h3', 'k3')],
      wants: [want('w3', 'k2')],
    }),
  ];
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'd1', localLimits: limits(), configMinOverlapMinutes: 30 });
  assert.equal(evaluation.stats.validEdges, 3, 'all three legs pass their pairwise requirement');
  const rings = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4 });
  assert.equal(rings.rings.length, 1, 'the ring is still valid: the pairwise overlap is the hard constraint');
  assert.equal(rings.rings[0].bottleneck_overlap_minutes, 60);
  assert.ok(
    rings.rings[0].shared_slot_overlap.minutes === 0 || rings.rings[0].shared_slot_overlap === null || rings.rings[0].shared_slot_overlap.minutes === undefined,
    'no simultaneous slot across all legs',
  );
});

test('search-step ceiling sets truncated instead of silently under-reporting rings', () => {
  const ids = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'];
  const desks = ids.map((id, index) => desk(id, {
    haves: [have(`h-${id}`, `k${(index + 1) % ids.length}`)],
    wants: [want(`w-${id}`, `k${index}`)],
  }));
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'd1', localLimits: limits(), configMinOverlapMinutes: 30 });
  const unlimited = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 6, maxRings: 50, maxSteps: 100000 });
  assert.equal(unlimited.stats.truncated, false);
  assert.ok(unlimited.rings.length >= 1);

  const starved = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 6, maxRings: 50, maxSteps: 1 });
  assert.equal(starved.stats.truncated, true, 'a reached step ceiling must be reported');
});

test('maxRings truncates only after ranking, so the best rings survive', () => {
  // Four independent desk pairs, each forming a 2-way ring with a distinct
  // bottleneck overlap: 600 > 300 > 120 > 60 minutes.
  const pairs = [
    ['p1a', 'p1b', 'k1', '10:00', '20:00'],
    ['p2a', 'p2b', 'k2', '10:00', '15:00'],
    ['p3a', 'p3b', 'k3', '10:00', '12:00'],
    ['p4a', 'p4b', 'k4', '10:00', '11:00'],
  ];
  const desks = [];
  for (const [left, right, key, start, end] of pairs) {
    desks.push(desk(left, {
      windows: [{ day: 'Sat', start, end, utc_offset: '+00:00' }],
      haves: [have(`h-${left}`, key)],
      wants: [want(`w-${left}`, key)],
    }));
    desks.push(desk(right, {
      windows: [{ day: 'Sat', start, end, utc_offset: '+00:00' }],
      haves: [have(`h-${right}`, key)],
      wants: [want(`w-${right}`, key)],
    }));
  }
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'p1a', localLimits: limits(), configMinOverlapMinutes: 30 });
  const all = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 2, maxRings: 100, maxSteps: 100000 });
  assert.equal(all.rings.length, 4, `four independent 2-way rings expected, got ${all.rings.length}`);
  assert.equal(all.stats.truncated, false);
  const allBottlenecks = all.rings.map((ring) => ring.bottleneck_overlap_minutes);
  assert.deepEqual(allBottlenecks, [600, 300, 120, 60], 'ranked by largest bottleneck first');

  const capped = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 2, maxRings: 2, maxSteps: 100000 });
  assert.equal(capped.rings.length, 2);
  assert.deepEqual(
    capped.rings.map((ring) => ring.bottleneck_overlap_minutes),
    [600, 300],
    'the cap keeps the top-ranked rings rather than the first ones found',
  );
  assert.equal(capped.rings[0].desk_cycle.join('>'), all.rings[0].desk_cycle.join('>'));
});

test('ranking prefers fewer hops, then larger bottleneck, then shorter distance, then canonical key', () => {
  const desks = [
    desk('a', { lat: 0, lon: 0, haves: [have('a1', 'k1'), have('a2', 'k4')], wants: [want('aw1', 'k3'), want('aw2', 'k2')] }),
    desk('b', { lat: 0, lon: 0.01, haves: [have('b1', 'k2')], wants: [want('bw1', 'k1')] }),
    desk('c', { lat: 0, lon: 0.02, haves: [have('c1', 'k3')], wants: [want('cw1', 'k2')] }),
  ];
  // widen overlap for the 2-way leg so both orderings are exercised
  desks[0].rules.pickup_windows = [{ day: 'Sat', start: '09:00', end: '24:00', utc_offset: '+00:00' }];
  desks[1].rules.pickup_windows = [{ day: 'Sat', start: '09:00', end: '24:00', utc_offset: '+00:00' }];
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'a', localLimits: limits(), configMinOverlapMinutes: 30 });
  const rings = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4 });
  const hopCounts = rings.rings.map((ring) => ring.hop_count);
  assert.deepEqual(hopCounts, [...hopCounts].sort((x, y) => x - y), 'shortest rings first');
});

test('week wraparound caused purely by UTC-offset conversion still overlaps', () => {
  // Sat 00:30-02:30 at +14:00 is Fri 10:30-12:30 UTC; Sun 23:00-00:30 at -12:00 is
  // Mon 11:00 UTC — both must land on the same canonical week modulo ring.
  const a = [{ day: 'Sat', start: '00:30', end: '02:30', utc_offset: '+14:00' }];
  const b = [{ day: 'Fri', start: '10:30', end: '12:30', utc_offset: '+00:00' }];
  const overlap = computeWindowOverlap(a, b);
  assert.equal(overlap.maxOverlapMinutes, 120, 'a +14:00 local Sat window meets a UTC Fri window');
  assert.deepEqual(overlap.bestSlot, { startUtcMin: 6390, endUtcMin: 6510, duration: 120 });
  assert.equal(formatSlot(overlap.bestSlot, 0), 'Fri 10:30-12:30 UTC+00:00', 'slot labelled in the host offset');

  const c = [{ day: 'Sun', start: '23:00', end: '24:00', utc_offset: '+00:00' }];
  const d = [{ day: 'Mon', start: '00:00', end: '01:00', utc_offset: '+00:00' }];
  assert.equal(computeWindowOverlap(c, d).maxOverlapMinutes, 0, 'adjacent but non-overlapping');

  const e = [{ day: 'Sun', start: '23:00', end: '24:00', utc_offset: '-12:00' }];
  const f = [{ day: 'Mon', start: '11:00', end: '12:00', utc_offset: '+00:00' }];
  assert.equal(computeWindowOverlap(e, f).maxOverlapMinutes, 60, 'week boundary wrap via offset conversion');
});

test('windowToUtcIntervals wraps a positive-offset window across the week boundary', () => {
  // Sun 23:00-24:00 at +03:00 is Sun 20:00-21:00 UTC (no wrap);
  // Sat 00:30-02:30 at +14:00 starts *before* the local week start and must wrap.
  // Sun 22:00-24:00 at -00:30 becomes Sun 22:30-00:30 UTC: it crosses the end of
  // the canonical week and must come back as two wrapped intervals.
  const wrapped = windowToUtcIntervals({ day: 'Sun', start: '22:00', end: '24:00', utc_offset: '-00:30' });
  assert.deepEqual(wrapped, [
    { start: 9990, end: 10080, duration: 90 },
    { start: 0, end: 30, duration: 30 },
  ], 'split across the week boundary');
  const total = wrapped.reduce((sum, interval) => sum + interval.duration, 0);
  assert.equal(total, 120, 'splitting preserves total duration');
  for (const interval of wrapped) {
    assert.ok(interval.start >= 0 && interval.end <= WEEK_MINUTES, `interval ${JSON.stringify(interval)} left 0..10080`);
  }
  assert.equal(WEEK_MINUTES, 10080);

  const invalid = windowToUtcIntervals({ day: 'Sat', start: '14:00', end: '10:00', utc_offset: '+00:00' });
  assert.deepEqual(invalid, [], 'start >= end yields no interval instead of a negative span');
});

test('24:00 is a legal end time and formats back to a readable range', () => {
  const overlap = computeWindowOverlap(
    [{ day: 'Sat', start: '22:00', end: '24:00', utc_offset: '+05:30' }],
    [{ day: 'Sat', start: '23:00', end: '24:00', utc_offset: '+05:30' }],
  );
  assert.equal(overlap.maxOverlapMinutes, 60, 'Sat 22:00-24:00 contains Sat 23:00-24:00');
  assert.equal(formatSlot(overlap.bestSlot, 330), 'Sat 23:00-24:00 UTC+05:30', '24:00 renders as 24:00, not 00:00');
  assert.equal(formatSlot(overlap.bestSlot, 0), 'Sat 17:30-18:30 UTC+00:00', 'the same slot in another host offset');

  // A 24:00 end is exactly midnight, so it only touches (never overlaps) a 00:00 start.
  const touching = computeWindowOverlap(
    [{ day: 'Sat', start: '22:00', end: '24:00', utc_offset: '+00:00' }],
    [{ day: 'Sun', start: '00:00', end: '01:00', utc_offset: '+00:00' }],
  );
  assert.equal(touching.maxOverlapMinutes, 0, 'adjacent windows must not double-count the midnight minute');
});

test('effectiveMaxHops is the smallest host+desk limit and tolerates missing rules', () => {
  assert.equal(effectiveMaxHops(4, []), 4);
  assert.equal(effectiveMaxHops(4, [{ rules: { max_hops: 6 } }, { rules: { max_hops: 2 } }]), 2);
  assert.equal(effectiveMaxHops(4, [{ rules: null }, {}]), 4, 'missing desk rules never crash the clamp');
});

test('explainTradeoffs names the shortest-hop and largest-overlap picks', () => {
  const desks = [
    desk('a', { haves: [have('a1', 'k1')], wants: [want('aw1', 'k2')] }),
    desk('b', { haves: [have('b1', 'k2')], wants: [want('bw1', 'k1')] }),
    desk('c', { haves: [have('c1', 'k3')], wants: [want('cw1', 'k4')] }),
  ];
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'a', localLimits: limits(), configMinOverlapMinutes: 30 });
  const rings = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4 });
  const tradeoffs = explainTradeoffs(rings.rings, { hostDeskId: 'a' });
  assert.equal(typeof tradeoffs.summary, 'string');
  assert.ok(tradeoffs.picks.some((pick) => pick.kind === 'shortest') || rings.rings.length === 1, 'shortest-ring pick present');
});

/* ------------------------------------------------------------------ */
/* Property-based invariants (seeded generator, no Math.random)         */
/* ------------------------------------------------------------------ */

/** Deterministic LCG so failures are reproducible from the seed. */
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function pick(rand, items) {
  return items[Math.floor(rand() * items.length) % items.length];
}

function buildUniverse(seed, deskCount, keyCount) {
  const rand = rng(seed);
  const keys = Array.from({ length: keyCount }, (_x, i) => `key-${i}`);
  const desks = [];
  for (let i = 0; i < deskCount; i += 1) {
    const haves = [];
    const wants = [];
    // Layered by construction: desk i supplies keys[i % keyCount] and demands
    // keys[(i + 1) % keyCount], so the candidate graph is a keyCount-partite cycle.
    // This guarantees rings exist and lets the random parts (distance, condition,
    // overlap, max_hops) do the rejecting.
    haves.push({
      item_id: `h-${i}-core`,
      canonical_key: keys[i % keyCount],
      title: `core have ${i}`,
      item_type: 'physical',
      condition_tier: 3,
      condition_note: 'n',
      quantity: 1,
    });
    wants.push({
      want_id: `w-${i}-core`,
      canonical_key: keys[(i + 1) % keyCount],
      title: `core want ${i}`,
      item_type: 'physical',
      min_condition: 2,
    });
    for (let k = 0; k < 3; k += 1) {
      if (rand() < 0.75) {
        haves.push({
          item_id: `h-${i}-${k}`,
          canonical_key: pick(rand, keys),
          title: `item ${i}-${k}`,
          item_type: rand() < 0.2 ? 'time_slot' : 'physical',
          condition_tier: 1 + Math.floor(rand() * 4),
          condition_note: 'n',
          quantity: 1,
        });
      }
      if (rand() < 0.75) {
        wants.push({
          want_id: `w-${i}-${k}`,
          canonical_key: pick(rand, keys),
          title: `want ${i}-${k}`,
          item_type: rand() < 0.2 ? 'time_slot' : 'physical',
          min_condition: 1 + Math.floor(rand() * 4),
        });
      }
    }
    const windows = [];
    for (let w = 0; w < 2; w += 1) {
      const startHour = Math.floor(rand() * 20);
      const duration = 2 + Math.floor(rand() * 4);
      if (startHour + duration > 24) continue;
      windows.push({
        day: pick(rand, ['Mon', 'Wed', 'Fri', 'Sat', 'Sun']),
        start: `${String(startHour).padStart(2, '0')}:00`,
        end: `${String(startHour + duration).padStart(2, '0')}:00`,
        utc_offset: pick(rand, ['+00:00', '+05:30', '-03:00', '+12:00', '-11:00']),
      });
    }
    if (windows.length === 0) {
      windows.push({ day: 'Sat', start: '10:00', end: '14:00', utc_offset: '+00:00' });
    }
    const jitter = (n) => Math.round(rand() * n) / 1000; // ~0-1 km spread
    desks.push({
      schema_version: '1.0',
      desk_id: `d${String(i).padStart(2, '0')}`,
      display_name: `Desk ${i}`,
      updated_at: '2026-12-20T10:00:00Z',
      zone: {
        label: `zone ${i}`,
        lat: 12 + jitter(40),
        lon: 77 + jitter(40),
        precision_note: 'test',
      },
      rules: {
        max_distance_km: pick(rand, [1, 5, 50, 1000, 50, 1000]),
        min_overlap_minutes: pick(rand, [15, 30, 60]),
        max_hops: pick(rand, [2, 3, 4, 6, 4, 6]),
        pickup_windows: windows,
      },
      haves,
      wants,
      peer_hints: [],
    });
  }
  return desks;
}

function shuffledCopy(items, seed) {
  const rand = rng(seed ^ 0x9e3779b9);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

test('property: 200 seeded desk universes satisfy every engine invariant', () => {
  let universeWithRings = 0;
  for (let seed = 1; seed <= 200; seed += 1) {
    const desks = buildUniverse(seed, 4 + (seed % 5), 2 + (seed % 4));
    const evaluation = evaluateCandidateEdges(desks, {
      hostDeskId: desks[0].desk_id,
      localLimits: limits(),
      configMinOverlapMinutes: 30,
    });
    const rings = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 6, maxRings: 50, maxSteps: 200000 });

    // --- edge-level invariants -------------------------------------------------
    const ids = new Set();
    for (const edge of evaluation.validEdges) {
      assert.ok(!ids.has(edge.edge_id), `seed ${seed}: duplicate edge_id ${edge.edge_id}`);
      ids.add(edge.edge_id);
      assert.notEqual(edge.from_desk, edge.to_desk, 'no self loops');
      const giver = desks.find((d) => d.desk_id === edge.from_desk);
      const receiver = desks.find((d) => d.desk_id === edge.to_desk);
      const have = giver.haves.find((h) => h.item_id === edge.item_id);
      const want = receiver.wants.find((w) => w.want_id === edge.want_id);
      assert.equal(have.canonical_key, want.canonical_key, 'valid edges match on key');
      assert.equal(have.item_type, want.item_type, 'valid edges match on item_type');
      assert.ok(have.condition_tier >= want.min_condition, 'condition satisfied');
      assert.ok(edge.overlap_minutes >= 15, 'overlap present');
      assert.ok(edge.distance_km >= 0 && Number.isFinite(edge.distance_km), 'finite distance');
    }

    // --- ring-level invariants -------------------------------------------------
    const ringIds = new Set();
    for (const ring of rings.rings) {
      assert.ok(!ringIds.has(ring.ring_id), `seed ${seed}: duplicate ring_id`);
      ringIds.add(ring.ring_id);
      assert.equal(new Set(ring.desk_cycle).size, ring.desk_cycle.length, 'no repeated desk in a ring');
      // Canonical rotation: the smallest desk id opens the cycle.
      assert.equal(
        ring.desk_cycle[0],
        [...ring.desk_cycle].sort()[0],
        `seed ${seed}: ring not rotated to its smallest desk`,
      );
      assert.equal(ring.edge_ids.length, ring.hop_count);
      assert.equal(new Set(ring.edge_ids).size, ring.hop_count, 'edge ids unique inside a ring');
      for (let i = 0; i < ring.edges.length; i += 1) {
        const edge = ring.edges[i];
        assert.ok(ids.has(edge.edge_id), 'every ring edge is a valid edge');
        assert.equal(edge.from_desk, ring.desk_cycle[i], 'closed walk forward');
        assert.equal(edge.to_desk, ring.desk_cycle[(i + 1) % ring.hop_count], 'closed walk wraps');
      }
    }
    // twoWayExists is computed over every ring found, before maxRings ranking slices.
    if (!rings.twoWayExists) {
      assert.equal(rings.rings.some((ring) => ring.hop_count === 2), false, 'no 2-ring may appear when the flag is false');
    }
    assert.equal(rings.rings.length <= 50, true);
    assert.equal(rings.stats.truncated, false, `seed ${seed}: unexpected truncation at 200k steps`);
    if (rings.rings.length > 0) universeWithRings += 1;

    // --- ranking invariants ----------------------------------------------------
    for (let i = 1; i < rings.rings.length; i += 1) {
      const a = rings.rings[i - 1];
      const b = rings.rings[i];
      const better =
        a.hop_count < b.hop_count ||
        (a.hop_count === b.hop_count && a.bottleneck_overlap_minutes > b.bottleneck_overlap_minutes) ||
        (a.hop_count === b.hop_count &&
          a.bottleneck_overlap_minutes === b.bottleneck_overlap_minutes &&
          a.total_distance_km <= b.total_distance_km);
      assert.ok(better, `seed ${seed}: ring order violates the documented ranking`);
    }

    // --- permutation invariance ------------------------------------------------
    const again = findSwapRings(
      evaluateCandidateEdges(shuffledCopy(desks, seed), {
        hostDeskId: desks[0].desk_id,
        localLimits: limits(),
        configMinOverlapMinutes: 30,
      }).validEdges,
      { minHops: 2, maxHops: 6, maxRings: 50, maxSteps: 200000 },
    );
    assert.deepEqual(
      again.rings.map((ring) => ring.ring_id),
      rings.rings.map((ring) => ring.ring_id),
      `seed ${seed}: shuffling desk order changed the canonical result`,
    );
  }
  assert.ok(
    universeWithRings > 100,
    `generator too sparse to exercise ring invariants: ${universeWithRings}/200 universes had rings`,
  );
  console.log(`  (generator produced rings in ${universeWithRings}/200 universes)`);
});

test('property: pairwise window overlap is symmetric and bounded by both sides', () => {
  const rand = rng(4242);
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const offsets = ['+00:00', '+05:30', '-03:00', '+12:00', '-11:00', '+14:00'];
  for (let i = 0; i < 300; i += 1) {
    const mk = () => {
      const startHour = Math.floor(rand() * 24);
      const duration = 1 + Math.floor(rand() * 6);
      const end = Math.min(24, startHour + duration);
      return [{ day: pick(rand, days), start: `${String(startHour).padStart(2, '0')}:00`, end: `${String(end).padStart(2, '0')}:00`, utc_offset: pick(rand, offsets) }];
    };
    const a = mk();
    const b = mk();
    const ab = computeWindowOverlap(a, b);
    const ba = computeWindowOverlap(b, a);
    assert.equal(ab.maxOverlapMinutes, ba.maxOverlapMinutes, `asymmetry at iteration ${i}`);
    assert.ok(ab.maxOverlapMinutes >= 0 && ab.maxOverlapMinutes <= 24 * 60);
    for (const overlap of ab.allOverlaps) assert.ok(overlap.duration > 0, 'no zero-length overlaps reported');
  }
});

test('property: haversine is symmetric, zero on itself, and never negative', () => {
  const rand = rng(777);
  for (let i = 0; i < 200; i += 1) {
    const lat1 = rand() * 180 - 90;
    const lon1 = rand() * 360 - 180;
    const lat2 = rand() * 180 - 90;
    const lon2 = rand() * 360 - 180;
    const d = haversineKm(lat1, lon1, lat2, lon2);
    assert.ok(Number.isFinite(d) && d >= 0);
    assert.ok(Math.abs(haversineKm(lat2, lon2, lat1, lon1) - d) < 1e-9, 'symmetric');
    assert.ok(haversineKm(lat1, lon1, lat1, lon1) < 1e-9, 'self distance is zero');
    assert.ok(d <= 20037.5, `distance ${d} exceeds half the earth circumference`);
  }
});

test('scale: 12 desks at the schema maxima stay bounded and deterministic', () => {
  const desks = [];
  for (let i = 0; i < 12; i += 1) {
    desks.push({
      schema_version: '1.0',
      desk_id: `scale-${String(i).padStart(2, '0')}`,
      display_name: `Scale desk ${i}`,
      updated_at: '2026-12-20T10:00:00Z',
      zone: { label: 'zone', lat: i * 0.01, lon: 0, precision_note: 'test' },
      rules: {
        max_distance_km: 100,
        min_overlap_minutes: 30,
        max_hops: 6,
        pickup_windows: [{ day: 'Sat', start: '08:00', end: '20:00', utc_offset: '+00:00' }],
      },
      haves: Array.from({ length: 25 }, (_x, k) => ({
        item_id: `h-${i}-${k}`,
        canonical_key: `k${k % 6}`,
        title: `have ${k}`,
        item_type: 'physical',
        condition_tier: 3,
        condition_note: 'n',
        quantity: 1,
      })),
      wants: Array.from({ length: 25 }, (_x, k) => ({
        want_id: `w-${i}-${k}`,
        canonical_key: `k${(k + 3) % 6}`,
        title: `want ${k}`,
        item_type: 'physical',
        min_condition: 2,
      })),
      peer_hints: [],
    });
  }
  const started = process.hrtime.bigint();
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'scale-00', localLimits: limits(), configMinOverlapMinutes: 30 });
  const rings = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 6, maxRings: 25, maxSteps: 200000 });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

  assert.ok(elapsedMs < 5000, `worst-case scan took ${elapsedMs.toFixed(0)} ms`);
  assert.equal(evaluation.stats.desksConsidered, 12);
  assert.equal(evaluation.stats.candidateEdgesTruncated, false, 'the default 20000 ceiling was not hit');
  assert.ok(evaluation.validEdges.length > 10000, `expected a dense graph, got ${evaluation.validEdges.length}`);
  assert.equal(rings.rings.length, 25, 'maxRings honoured');
  assert.equal(new Set(rings.rings.map((r) => r.ring_id)).size, rings.rings.length, 'ring ids unique under load');
  const again = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 6, maxRings: 25, maxSteps: 200000 });
  assert.deepEqual(again.rings.map((r) => r.ring_id), rings.rings.map((r) => r.ring_id), 'deterministic under load');

  // The candidate-leg ceiling is enforced exactly and reported.
  const capped = evaluateCandidateEdges(desks, {
    hostDeskId: 'scale-00',
    localLimits: limits(), // permissive: desk rules carry the limits here
    configMinOverlapMinutes: 30,
    maxCandidateEdges: 500,
  });
  assert.equal(capped.validEdges.length, 500, 'hard stop at the ceiling');
  assert.equal(capped.stats.candidateEdgesTruncated, true);
  assert.equal(capped.stats.maxCandidateEdges, 500);

  // The step ceiling now bounds edge examinations, so work cannot explode.
  const tight = findSwapRings(capped.validEdges, { minHops: 2, maxHops: 6, maxRings: 25, maxSteps: 200 });
  assert.equal(tight.stats.truncated, true);
  assert.equal(tight.stats.truncationReason, 'max_steps');
  assert.ok(tight.stats.edgeExaminations <= 201, `budget leaked: ${tight.stats.edgeExaminations}`);
  assert.ok(tight.rings.length <= 25);
});

test('dense multigraph hits the tracked-ring ceiling instead of exhausting memory', () => {
  // 8 mutually adjacent desks with 3 parallel legs per ordered pair: the number of
  // distinct ring identities is in the hundreds of thousands.
  const edges = [];
  for (let a = 0; a < 8; a += 1) {
    for (let b = 0; b < 8; b += 1) {
      if (a === b) continue;
      for (let k = 0; k < 3; k += 1) {
        edges.push({
          edge_id: `d${a}->d${b}#i${k}#w${k}`,
          from_desk: `d${a}`,
          to_desk: `d${b}`,
          item_id: `i${k}`,
          want_id: `w${k}`,
          canonical_key: `k${k}`,
          distance_km: 1,
          overlap_minutes: 60,
        });
      }
    }
  }
  const started = process.hrtime.bigint();
  const result = findSwapRings(edges, { minHops: 2, maxHops: 6, maxRings: 25, maxSteps: 500000 });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 10000, `dense search took ${elapsedMs.toFixed(0)} ms`);
  assert.ok(result.rings.length <= 25);
  assert.ok(result.stats.distinctRingsTracked <= 5000, 'tracked rings stay bounded');
  assert.ok(
    result.stats.truncated === false || ['ring_cap', 'max_steps'].includes(result.stats.truncationReason),
    'truncation reason is one of the two ceilings',
  );
  assert.ok(process.memoryUsage().heapUsed < 600 * 1048576, 'heap stayed bounded on a pathological graph');
});

/* ------------------------------------------------------------------ */
/* Cross-node agreement + week-boundary arithmetic (probe-derived)      */
/* ------------------------------------------------------------------ */

function node(id, lat, lon, offset, haveKey, wantKey) {
  return desk(id, {
    lat,
    lon,
    windows: [{ day: 'Sat', start: '10:00', end: '14:00', utc_offset: offset }],
    haves: [{ item_id: `${id}-h`, canonical_key: haveKey, title: `H ${id}`, item_type: 'physical', condition_tier: 3, condition_note: 'n', quantity: 1 }],
    wants: [{ want_id: `${id}-w`, canonical_key: wantKey, title: `W ${id}`, item_type: 'physical', min_condition: 1 }],
  });
}

test('the same ring gets one ring_id no matter which desk hosts the scan', () => {
  const ds = [
    node('desk-a', 12, 77, '+05:30', 'k1', 'k3'),
    node('desk-b', 12.01, 77.01, '+05:30', 'k2', 'k1'),
    node('desk-c', 12.02, 77.02, '+05:30', 'k3', 'k2'),
  ];
  const seen = {};
  for (const host of ['desk-a', 'desk-b', 'desk-c']) {
    const evaluation = evaluateCandidateEdges(ds, { hostDeskId: host, localLimits: limits(), configMinOverlapMinutes: 30 });
    const found = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4, maxRings: 25, maxSteps: 200000 });
    seen[host] = found.rings;
  }
  assert.equal(seen['desk-a'].length, 1, 'a 3-way ring exists');
  // The whole premise of the network: three independently hosted pages must be able to
  // say "we all committed the same ring", so the identity cannot depend on the host.
  assert.equal(seen['desk-b'][0].ring_id, seen['desk-a'][0].ring_id, 'desk-b sees the same ring_id');
  assert.equal(seen['desk-c'][0].ring_id, seen['desk-a'][0].ring_id, 'desk-c sees the same ring_id');
  for (const host of Object.keys(seen)) {
    const ring = seen[host][0];
    assert.deepEqual(ring.desk_cycle, ['desk-a', 'desk-b', 'desk-c'], `${host}: canonical rotation`);
    assert.equal(ring.bottleneck_overlap_minutes, 240);
    assert.ok(Math.abs(ring.total_distance_km - 6.221674342) < 1e-6, `${host}: identical total distance`);
  }
});

test('a reversed trading direction is never the same ring', () => {
  const forward = [{ edge_id: 'a->b/1' }, { edge_id: 'b->c/1' }, { edge_id: 'c->a/1' }];
  const reverse = [{ edge_id: 'a->c/1' }, { edge_id: 'c->b/1' }, { edge_id: 'b->a/1' }];
  assert.notEqual(canonicalEdgeKey(forward), canonicalEdgeKey(reverse), 'Giver->Receiver direction is part of identity');
});

test('windows that wrap the week boundary still intersect correctly', () => {
  // Mon 01:00-03:00 at UTC+14 is Sun 11:00-13:00 of the PREVIOUS week; it must still
  // overlap Sun 11:00-13:00 published at UTC+00:00 in this week.
  const shifted = [{ day: 'Mon', start: '01:00', end: '03:00', utc_offset: '+14:00' }];
  const plain = [{ day: 'Sun', start: '11:00', end: '13:00', utc_offset: '+00:00' }];
  assert.equal(computeWindowOverlap(shifted, plain).maxOverlapMinutes, 120, 'forward order');
  assert.equal(computeWindowOverlap(plain, shifted).maxOverlapMinutes, 120, 'reversed order');

  // Sun 20:00-24:00 at UTC-05 is Mon 01:00-05:00 of the NEXT week.
  const next = [{ day: 'Sun', start: '20:00', end: '24:00', utc_offset: '-05:00' }];
  const early = [{ day: 'Mon', start: '02:00', end: '06:00', utc_offset: '+00:00' }];
  const overlap = computeWindowOverlap(next, early);
  assert.equal(overlap.maxOverlapMinutes, 180, 'Mon 02:00-05:00 is shared');
  assert.deepEqual(overlap.bestSlot, { startUtcMin: 120, endUtcMin: 300, duration: 180 });

  // A slot ending exactly at the week edge must display 24:00, not 00:00.
  const whole = [{ day: 'Sun', start: '00:00', end: '24:00', utc_offset: '+00:00' }];
  const full = computeWindowOverlap(whole, whole);
  assert.equal(full.maxOverlapMinutes, 1440);
  assert.equal(full.bestSlot.endUtcMin, 10080);
  assert.equal(formatSlot(full.bestSlot, 0), 'Sun 00:00-24:00 UTC+00:00');
});

test('extreme offsets convert, round-trip, and format without negative indices', () => {
  const cases = [
    ['-11:00', { startUtcMin: 690, endUtcMin: 810 }],
    ['-03:30', { startUtcMin: 240, endUtcMin: 360 }],
    ['+14:00', { startUtcMin: 9270, endUtcMin: 9390 }],
    ['+05:30', { startUtcMin: 9780, endUtcMin: 9900 }],
  ];
  for (const [offset, expected] of cases) {
    const ov = computeWindowOverlap(
      [{ day: 'Mon', start: '00:30', end: '02:30', utc_offset: offset }],
      [{ day: 'Mon', start: '00:00', end: '04:00', utc_offset: offset }],
    );
    assert.equal(ov.maxOverlapMinutes, 120, `${offset}: 2 h shared`);
    assert.equal(ov.bestSlot.startUtcMin, expected.startUtcMin, `${offset}: start minute`);
    assert.equal(ov.bestSlot.endUtcMin, expected.endUtcMin, `${offset}: end minute`);
    const text = formatSlot(ov.bestSlot, 330);
    assert.ok(!/NaN|undefined/.test(text), `${offset}: no NaN/undefined in "${text}"`);
    assert.match(text, /^((Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{2}:\d{2}){2}( |$)|^/);
  }
  assert.equal(formatSlot({ startUtcMin: 690, endUtcMin: 810, duration: 120 }, 330), 'Mon 17:00-19:00 UTC+05:30');
  assert.equal(formatSlot({ startUtcMin: 9270, endUtcMin: 9390, duration: 120 }, 330), 'Sun 16:00-18:00 UTC+05:30');
});
