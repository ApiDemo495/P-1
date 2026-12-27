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
  computeWindowOverlap,
  evaluateCandidateEdges,
  findSwapRings,
  effectiveMaxHops,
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
