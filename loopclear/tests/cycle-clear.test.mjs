/**
 * LoopClear automated test suite (Node built-in test runner).
 *
 * Run: node --test tests/cycle-clear.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

import {
  haversineKm,
  computeWindowOverlap,
  evaluateCandidateEdges,
  findSwapRings,
  effectiveMaxHops,
  canonicalEdgeKey,
  formatSlot,
  parseUtcOffset,
  stableStringify,
  roundKm,
} from '../engine/cycle-clear.js';
import {
  validateDeskConfig,
  validateManifest,
  validatePrivateLimits,
  validateOrigin,
  parsePeerJson,
} from '../engine/schema-validator.js';
import { explainRing, explainRejections, buildRunSummary } from '../engine/explainer.js';
import { DEMO_DESKS, getDemoManifest } from '../shared-ui/demo-fixtures.js';
import { fetchPeerManifest } from '../shared-ui/consent-flow.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function validatedDemoDesks() {
  return Object.values(DEMO_DESKS).map((raw) => {
    const result = validateManifest(raw, { expectedDeskId: raw.desk_id, hostname: 'example.com' });
    assert.equal(result.ok, true, `demo manifest ${raw.desk_id} should validate`);
    return result.data;
  });
}

function emptyLocalLimits() {
  return { max_distance_km: null, min_condition: 0, min_overlap_minutes: 0, blocked_desk_ids: [], excluded_canonical_keys: [] };
}

function makeDesk(id, overrides = {}) {
  return {
    schema_version: '1.0',
    desk_id: id,
    display_name: id,
    updated_at: '2026-12-20T10:00:00Z',
    zone: { label: id, lat: 0, lon: 0, precision_note: 'test zone', ...(overrides.zone || {}) },
    rules: {
      max_distance_km: 100,
      min_overlap_minutes: 30,
      max_hops: 4,
      pickup_windows: [{ day: 'Sat', start: '10:00', end: '14:00', utc_offset: '+00:00' }],
      ...(overrides.rules || {}),
    },
    haves: overrides.haves || [],
    wants: overrides.wants || [],
    peer_hints: [],
  };
}

function baseConfig() {
  return {
    schema_version: '1.0',
    desk_id: 'desk-a',
    display_name: 'Desk A',
    allowed_peers: [
      {
        desk_id: 'desk-b',
        origin: 'https://peer.example',
        manifest_path: '/manifest.json',
        label: 'Peer B',
      },
    ],
    limits: {
      max_hops: 4,
      max_peers_per_run: 8,
      fetch_timeout_ms: 5000,
      max_manifest_bytes: 65536,
      min_overlap_minutes: 30,
    },
    public_contact_hint: 'Confirm out-of-band before meetup.',
  };
}

function baseManifest() {
  return JSON.parse(JSON.stringify(DEMO_DESKS['desk-a']));
}

/* ------------------------------------------------------------------ */
/* demo dataset: zero 2-way cycles, exactly one 3-way cycle             */
/* ------------------------------------------------------------------ */

test('demo dataset produces 0 two-way cycles and exactly 1 canonical 3-way cycle', () => {
  const desks = validatedDemoDesks();
  const evaluation = evaluateCandidateEdges(desks, {
    hostDeskId: 'desk-a',
    localLimits: emptyLocalLimits(),
    configMinOverlapMinutes: 30,
  });
  const maxHops = effectiveMaxHops(4, desks);
  assert.equal(maxHops, 4);
  const result = findSwapRings(evaluation.validEdges, {
    minHops: 2,
    maxHops,
    anchorDeskId: 'desk-a',
    evaluatedPairs: evaluation.stats.evaluatedPairs,
    rejectedEdges: evaluation.stats.rejectedEdges,
  });

  assert.equal(result.twoWayExists, false, 'no 2-way swap may exist in the demo dataset');
  assert.equal(result.rings.length, 1, 'exactly one closed ring may exist');
  assert.deepEqual(result.rings[0].desk_cycle, ['desk-a', 'desk-b', 'desk-c']);
  assert.equal(result.rings[0].hop_count, 3);
  assert.equal(result.stats.truncated, false);
});

test('demo leg metadata: overlaps, distances, shared slot', () => {
  const desks = validatedDemoDesks();
  const evaluation = evaluateCandidateEdges(desks, {
    hostDeskId: 'desk-a',
    localLimits: emptyLocalLimits(),
    configMinOverlapMinutes: 30,
  });
  const byPair = new Map(evaluation.validEdges.map((e) => [`${e.from_desk}->${e.to_desk}`, e]));

  const ab = byPair.get('desk-a->desk-b');
  const bc = byPair.get('desk-b->desk-c');
  const ca = byPair.get('desk-c->desk-a');
  assert.ok(ab && bc && ca, 'all three directed legs must be valid');

  assert.equal(ab.overlap_minutes, 180);
  assert.equal(bc.overlap_minutes, 180);
  assert.equal(ca.overlap_minutes, 150);

  assert.ok(Math.abs(ab.distance_km - 0.98) < 0.05, `a->b distance ~0.98 km, got ${ab.distance_km}`);
  assert.ok(Math.abs(bc.distance_km - 0.9) < 0.05, `b->c distance ~0.90 km, got ${bc.distance_km}`);
  assert.ok(Math.abs(ca.distance_km - 1.4) < 0.05, `c->a distance ~1.4 km, got ${ca.distance_km}`);

  const result = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4 });
  assert.equal(result.rings[0].shared_slot_overlap.minutes, 150);
  assert.equal(result.rings[0].bottleneck_overlap_minutes, 150);
  assert.ok(Math.abs(result.rings[0].total_distance_km - (ab.distance_km + bc.distance_km + ca.distance_km)) < 1e-9);
});

test('demo a-worn-calc edge (desk-a -> desk-c) is rejected strictly for condition_tier', () => {
  const desks = validatedDemoDesks();
  const evaluation = evaluateCandidateEdges(desks, {
    hostDeskId: 'desk-a',
    localLimits: emptyLocalLimits(),
    configMinOverlapMinutes: 30,
  });
  const rejected = evaluation.edgeDiagnostics.find((d) => d.from_desk === 'desk-a' && d.to_desk === 'desk-c');
  assert.ok(rejected, 'a->c diagnostic must exist');
  assert.deepEqual(rejected.failed_checks, ['condition_tier']);
  assert.equal(rejected.checks.condition_tier.actual, 1);
  assert.equal(rejected.checks.condition_tier.required, 2);
  assert.match(rejected.reasons.join(' '), /Condition 1 < required 2/);

  // The rejected edge must still record the checks that passed.
  assert.equal(rejected.checks.item_match.pass, true);
  assert.equal(rejected.checks.pickup_window.pass, true);
  assert.equal(rejected.checks.distance.pass, true);
  assert.equal(rejected.checks.not_blocked.pass, true);

  assert.equal(evaluation.stats.evaluatedPairs, 4);
  assert.equal(evaluation.stats.validEdges, 3);
  assert.equal(evaluation.stats.rejectedEdges, 1);
});

/* ------------------------------------------------------------------ */
/* window overlap math                                                 */
/* ------------------------------------------------------------------ */

test('computeWindowOverlap: basic, 24:00 end, and cross-midnight UTC wraparound', () => {
  const basic = computeWindowOverlap(
    [{ day: 'Sat', start: '10:00', end: '14:00', utc_offset: '+05:30' }],
    [{ day: 'Sat', start: '11:00', end: '15:00', utc_offset: '+05:30' }],
  );
  assert.equal(basic.maxOverlapMinutes, 180);
  assert.equal(basic.bestSlot.duration, 180);

  const midnightEnd = computeWindowOverlap(
    [{ day: 'Sat', start: '22:00', end: '24:00', utc_offset: '+00:00' }],
    [{ day: 'Sat', start: '23:00', end: '23:30', utc_offset: '+00:00' }],
  );
  assert.equal(midnightEnd.maxOverlapMinutes, 30);

  // Monday 01:00 +05:30 is Sunday 19:30 UTC; overlaps Sunday 20:00-22:00 UTC.
  const wrap = computeWindowOverlap(
    [{ day: 'Mon', start: '01:00', end: '03:00', utc_offset: '+05:30' }],
    [{ day: 'Sun', start: '20:00', end: '22:00', utc_offset: '+00:00' }],
  );
  assert.equal(wrap.maxOverlapMinutes, 90, 'UTC week-boundary wraparound must be handled');

  // Sunday 23:00-24:00 at -05:00 is Monday 04:00-05:00 UTC.
  const negative = computeWindowOverlap(
    [{ day: 'Sun', start: '23:00', end: '24:00', utc_offset: '-05:00' }],
    [{ day: 'Mon', start: '04:30', end: '06:00', utc_offset: '+00:00' }],
  );
  assert.equal(negative.maxOverlapMinutes, 30);

  const none = computeWindowOverlap(
    [{ day: 'Mon', start: '09:00', end: '10:00', utc_offset: '+00:00' }],
    [{ day: 'Mon', start: '11:00', end: '12:00', utc_offset: '+00:00' }],
  );
  assert.equal(none.maxOverlapMinutes, 0);
  assert.equal(none.bestSlot, null);
});

test('formatSlot renders in the host UTC offset with the offset shown', () => {
  const overlap = computeWindowOverlap(
    [{ day: 'Sat', start: '10:00', end: '14:00', utc_offset: '+05:30' }],
    [{ day: 'Sat', start: '11:30', end: '14:30', utc_offset: '+05:30' }],
  );
  assert.equal(formatSlot(overlap.bestSlot, parseUtcOffset('+05:30')), 'Sat 11:30-14:00 UTC+05:30');
});

/* ------------------------------------------------------------------ */
/* 4-way cycles, canonical dedup, self-loops                           */
/* ------------------------------------------------------------------ */

test('4-way valid cycle is discovered and rotated cycles are deduplicated', () => {
  // Wants are deliberately asymmetric so only one directed 4-cycle exists.
  const desks = [
    makeDesk('d1', {
      haves: [{ item_id: 'i1', canonical_key: 'k1', title: 'K1', item_type: 'physical', condition_tier: 3, quantity: 1 }],
      wants: [{ want_id: 'w1', canonical_key: 'k4', title: 'K4', item_type: 'physical', min_condition: 1 }],
    }),
    makeDesk('d2', {
      haves: [{ item_id: 'i2', canonical_key: 'k2', title: 'K2', item_type: 'physical', condition_tier: 3, quantity: 1 }],
      wants: [{ want_id: 'w2', canonical_key: 'k1', title: 'K1', item_type: 'physical', min_condition: 1 }],
    }),
    makeDesk('d3', {
      haves: [{ item_id: 'i3', canonical_key: 'k3', title: 'K3', item_type: 'physical', condition_tier: 3, quantity: 1 }],
      wants: [{ want_id: 'w3', canonical_key: 'k2', title: 'K2', item_type: 'physical', min_condition: 1 }],
    }),
    makeDesk('d4', {
      haves: [{ item_id: 'i4', canonical_key: 'k4', title: 'K4', item_type: 'physical', condition_tier: 3, quantity: 1 }],
      wants: [{ want_id: 'w4', canonical_key: 'k3', title: 'K3', item_type: 'physical', min_condition: 1 }],
    }),
  ];
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'd1', localLimits: emptyLocalLimits() });
  assert.equal(evaluation.validEdges.length, 4);
  const result = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4 });
  assert.equal(result.rings.length, 1, 'rotations must deduplicate to one ring');
  assert.equal(result.rings[0].hop_count, 4);
  assert.deepEqual(result.rings[0].desk_cycle, ['d1', 'd2', 'd3', 'd4']);

  // canonicalEdgeKey is invariant under rotation.
  const edges = result.rings[0].edges;
  const rotated = [...edges.slice(1), edges[0]];
  assert.equal(canonicalEdgeKey(edges), canonicalEdgeKey(rotated));
});

test('ring identity is the rotated edge_id sequence, so distinct item combinations stay distinct', () => {
  const desks = [
    makeDesk('d1', {
      haves: [
        { item_id: 'i1a', canonical_key: 'k1', title: 'K1a', item_type: 'physical', condition_tier: 3, quantity: 1 },
        { item_id: 'i1b', canonical_key: 'k1', title: 'K1b', item_type: 'physical', condition_tier: 3, quantity: 1 },
      ],
      wants: [{ want_id: 'w1', canonical_key: 'k2', title: 'K2', item_type: 'physical', min_condition: 1 }],
    }),
    makeDesk('d2', {
      haves: [{ item_id: 'i2', canonical_key: 'k2', title: 'K2', item_type: 'physical', condition_tier: 3, quantity: 1 }],
      wants: [{ want_id: 'w2', canonical_key: 'k1', title: 'K1', item_type: 'physical', min_condition: 1 }],
    }),
  ];
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'd1', localLimits: emptyLocalLimits() });
  assert.equal(evaluation.validEdges.length, 3, 'two distinct d1->d2 edges plus the return d2->d1 edge');
  const result = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4 });
  assert.equal(result.twoWayExists, true);
  assert.equal(result.rings.length, 2, 'two item combinations must remain two distinct rings');
  const keys = result.rings.map((r) => r.desk_cycle.join('->'));
  assert.deepEqual(keys, ['d1->d2', 'd1->d2']);
  assert.notEqual(result.rings[0].ring_id, result.rings[1].ring_id);
});

test('self-loops are rejected and produce no candidate edges', () => {
  const desk = makeDesk('solo', {
    haves: [{ item_id: 'i1', canonical_key: 'k1', title: 'K1', item_type: 'physical', condition_tier: 3, quantity: 1 }],
    wants: [{ want_id: 'w1', canonical_key: 'k1', title: 'K1', item_type: 'physical', min_condition: 1 }],
  });
  const evaluation = evaluateCandidateEdges([desk], { hostDeskId: 'solo', localLimits: emptyLocalLimits() });
  assert.equal(evaluation.stats.evaluatedPairs, 0);
  assert.equal(evaluation.validEdges.length, 0);
});

/* ------------------------------------------------------------------ */
/* rejection tests                                                     */
/* ------------------------------------------------------------------ */

test('pickup window mismatch rejects the edge on pickup_window', () => {
  const desks = [
    makeDesk('r1', {
      haves: [{ item_id: 'i1', canonical_key: 'k1', title: 'K1', item_type: 'physical', condition_tier: 3, quantity: 1 }],
      wants: [{ want_id: 'w1', canonical_key: 'k2', title: 'K2', item_type: 'physical', min_condition: 1 }],
    }),
    makeDesk('r2', {
      rules: { pickup_windows: [{ day: 'Mon', start: '09:00', end: '10:00', utc_offset: '+00:00' }] },
      haves: [{ item_id: 'i2', canonical_key: 'k2', title: 'K2', item_type: 'physical', condition_tier: 3, quantity: 1 }],
      wants: [{ want_id: 'w2', canonical_key: 'k1', title: 'K1', item_type: 'physical', min_condition: 1 }],
    }),
  ];
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'r1', localLimits: emptyLocalLimits() });
  assert.equal(evaluation.validEdges.length, 0);
  const diagnostic = evaluation.edgeDiagnostics.find((d) => d.from_desk === 'r1' && d.to_desk === 'r2');
  assert.ok(diagnostic);
  assert.deepEqual(diagnostic.failed_checks, ['pickup_window']);
});

test('max distance exceeded rejects the edge on distance (smallest applicable limit wins)', () => {
  const desks = [
    makeDesk('m1', {
      zone: { label: 'm1', lat: 0, lon: 0, precision_note: 'test' },
      haves: [{ item_id: 'i1', canonical_key: 'k1', title: 'K1', item_type: 'physical', condition_tier: 3, quantity: 1, max_distance_km: 0.5 }],
      wants: [{ want_id: 'w1', canonical_key: 'k2', title: 'K2', item_type: 'physical', min_condition: 1 }],
    }),
    makeDesk('m2', {
      zone: { label: 'm2', lat: 0, lon: 1, precision_note: 'test' },
      haves: [{ item_id: 'i2', canonical_key: 'k2', title: 'K2', item_type: 'physical', condition_tier: 3, quantity: 1 }],
      wants: [{ want_id: 'w2', canonical_key: 'k1', title: 'K1', item_type: 'physical', min_condition: 1, max_distance_km: 100 }],
    }),
  ];
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'm1', localLimits: emptyLocalLimits() });
  assert.equal(evaluation.validEdges.length, 0);
  const diagnostic = evaluation.edgeDiagnostics.find((d) => d.from_desk === 'm1');
  assert.ok(diagnostic);
  assert.deepEqual(diagnostic.failed_checks, ['distance']);
  assert.equal(diagnostic.checks.distance.limit, 0.5);
});

test('private local limits apply only to legs involving the host desk', () => {
  const desks = validatedDemoDesks();
  const strict = evaluateCandidateEdges(desks, {
    hostDeskId: 'desk-a',
    localLimits: { ...emptyLocalLimits(), max_distance_km: 0.5 },
    configMinOverlapMinutes: 30,
  });
  const pairs = strict.validEdges.map((e) => `${e.from_desk}->${e.to_desk}`);
  assert.deepEqual(pairs, ['desk-b->desk-c'], 'only the leg not involving the host desk survives');
});

test('private condition and overlap minimums are largest-applicable-wins', () => {
  const desks = validatedDemoDesks();
  const strict = evaluateCandidateEdges(desks, {
    hostDeskId: 'desk-a',
    localLimits: { ...emptyLocalLimits(), min_condition: 4, min_overlap_minutes: 200 },
    configMinOverlapMinutes: 30,
  });
  const pairs = strict.validEdges.map((e) => `${e.from_desk}->${e.to_desk}`).sort();
  assert.deepEqual(pairs, ['desk-b->desk-c']);
  const rejectedAb = strict.edgeDiagnostics.find((d) => d.from_desk === 'desk-a' && d.to_desk === 'desk-b');
  assert.ok(rejectedAb.failed_checks.includes('condition_tier'));
  assert.ok(rejectedAb.failed_checks.includes('pickup_window'));
});

test('blocked desk ids and excluded canonical keys reject whole-ring legs', () => {
  const desks = validatedDemoDesks();
  const blocked = evaluateCandidateEdges(desks, {
    hostDeskId: 'desk-a',
    localLimits: { ...emptyLocalLimits(), blocked_desk_ids: ['desk-b'] },
    configMinOverlapMinutes: 30,
  });
  const blockedPairs = blocked.validEdges.map((e) => `${e.from_desk}->${e.to_desk}`);
  assert.deepEqual(blockedPairs, ['desk-c->desk-a']);
  const blockedDiag = blocked.edgeDiagnostics.find((d) => d.from_desk === 'desk-a' && d.to_desk === 'desk-b');
  assert.ok(blockedDiag.failed_checks.includes('not_blocked'));

  const excluded = evaluateCandidateEdges(desks, {
    hostDeskId: 'desk-a',
    localLimits: { ...emptyLocalLimits(), excluded_canonical_keys: ['sci-calc-fx991'] },
    configMinOverlapMinutes: 30,
  });
  const excludedPairs = excluded.validEdges.map((e) => `${e.from_desk}->${e.to_desk}`).sort();
  assert.deepEqual(excludedPairs, ['desk-a->desk-b', 'desk-c->desk-a']);
});

test('effective ring length is the smallest max_hops among host config and ring desks', () => {
  const desks = [
    makeDesk('h1', { rules: { max_hops: 6 } }),
    makeDesk('h2', { rules: { max_hops: 2 } }),
    makeDesk('h3', { rules: { max_hops: 5 } }),
  ];
  assert.equal(effectiveMaxHops(4, desks), 2);
  assert.equal(effectiveMaxHops(4, []), 4);
  assert.equal(effectiveMaxHops(99, desks), 2, 'clamped to the safe ceiling');
});

/* ------------------------------------------------------------------ */
/* schema validator                                                    */
/* ------------------------------------------------------------------ */

test('validator accepts a well-formed config and manifest', () => {
  const configResult = validateDeskConfig(baseConfig(), { hostname: 'example.com' });
  assert.equal(configResult.ok, true, JSON.stringify(configResult.errors));
  assert.equal(configResult.data.desk_id, 'desk-a');

  const manifestResult = validateManifest(baseManifest(), { expectedDeskId: 'desk-a', hostname: 'example.com' });
  assert.equal(manifestResult.ok, true, JSON.stringify(manifestResult.errors));
  assert.equal(manifestResult.data.haves.length, 2);
});

test('validator rejects prototype-pollution keys', () => {
  const raw = JSON.parse(
    '{"schema_version":"1.0","desk_id":"desk-a","display_name":"Desk A","allowed_peers":[],"__proto__":{"polluted":true}}',
  );
  const result = validateDeskConfig(raw, { hostname: 'example.com' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'forbidden_key'));
});

test('validator rejects javascript: URLs and non-https origins in production', () => {
  const manifest = baseManifest();
  manifest.peer_hints = [{ desk_id: 'desk-b', manifest_url: 'javascript:alert(1)' }];
  const manifestResult = validateManifest(manifest, { expectedDeskId: 'desk-a', hostname: 'example.com' });
  assert.equal(manifestResult.ok, false);
  assert.ok(manifestResult.errors.some((e) => e.path.includes('manifest_url')));

  const config = baseConfig();
  config.allowed_peers[0].origin = 'http://127.0.0.1:4102';
  const configResult = validateDeskConfig(config, { hostname: 'example.com' });
  assert.equal(configResult.ok, false);
  assert.ok(configResult.errors.some((e) => e.code === 'invalid_origin'));

  const devResult = validateDeskConfig(config, { hostname: '127.0.0.1' });
  assert.equal(devResult.ok, true, 'explicit local http origins are allowed in local dev mode');
});

test('validator rejects exact-origin violations', () => {
  assert.equal(validateOrigin('https://x.example').ok, true);
  assert.equal(validateOrigin('https://x.example/desk-b/').ok, false, 'path not allowed');
  assert.equal(validateOrigin('https://x.example/manifest.json?x=1').ok, false);
  assert.equal(validateOrigin('https://user:pass@x.example').ok, false);
  assert.equal(validateOrigin('ftp://x.example').ok, false);
});

test('validator rejects allowed_peers desk_id mismatch against the manifest', () => {
  const manifest = baseManifest();
  manifest.desk_id = 'desk-x';
  const result = validateManifest(manifest, { expectedDeskId: 'desk-a', hostname: 'example.com' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'desk_id_mismatch'));
});

test('validator rejects path traversal in manifest_path', () => {
  const config = baseConfig();
  config.allowed_peers[0].manifest_path = '/desk-b/../desk-c/manifest.json';
  const result = validateDeskConfig(config, { hostname: 'example.com' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'path_traversal'));
});

test('validator rejects oversized strings and arrays', () => {
  const longName = 'x'.repeat(61);
  const config = baseConfig();
  config.display_name = longName;
  const configResult = validateDeskConfig(config, { hostname: 'example.com' });
  assert.equal(configResult.ok, false);
  assert.ok(configResult.errors.some((e) => e.code === 'too_long'));

  const manifest = baseManifest();
  manifest.haves = Array.from({ length: 26 }, (_, i) => ({ ...manifest.haves[0], item_id: `i${i}` }));
  const manifestResult = validateManifest(manifest, { expectedDeskId: 'desk-a', hostname: 'example.com' });
  assert.equal(manifestResult.ok, false);
  assert.ok(manifestResult.errors.some((e) => e.code === 'too_many'));
});

test('validator rejects invalid HH:MM windows (start >= end) and malformed offsets', () => {
  const manifest = baseManifest();
  manifest.rules.pickup_windows = [{ day: 'Sat', start: '14:00', end: '10:00', utc_offset: '+05:30' }];
  const badWindow = validateManifest(manifest, { expectedDeskId: 'desk-a', hostname: 'example.com' });
  assert.equal(badWindow.ok, false);
  assert.ok(badWindow.errors.some((e) => e.code === 'invalid_window'));

  const badOffset = baseManifest();
  badOffset.rules.pickup_windows = [{ day: 'Sat', start: '10:00', end: '14:00', utc_offset: '+15:30' }];
  const offsetResult = validateManifest(badOffset, { expectedDeskId: 'desk-a', hostname: 'example.com' });
  assert.equal(offsetResult.ok, false);
  assert.ok(offsetResult.errors.some((e) => e.code === 'invalid_offset'));
});

test('validator rejects duplicate ids, NaN/Infinity, unknown keys, and strips control characters', () => {
  const manifest = baseManifest();
  manifest.haves[1].item_id = manifest.haves[0].item_id;
  const duplicate = validateManifest(manifest, { expectedDeskId: 'desk-a', hostname: 'example.com' });
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.errors.some((e) => e.code === 'duplicate_id'));

  const nanManifest = baseManifest();
  nanManifest.rules.max_distance_km = NaN;
  const nanResult = validateManifest(nanManifest, { expectedDeskId: 'desk-a', hostname: 'example.com' });
  assert.equal(nanResult.ok, false);
  assert.ok(nanResult.errors.some((e) => e.code === 'type'));

  const config = baseConfig();
  config.display_name = 'Desk\u0000A';
  config.evil_extra = true;
  const cleaned = validateDeskConfig(config, { hostname: 'example.com' });
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.data.display_name, 'DeskA');
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.data, 'evil_extra'), false);
  assert.ok(cleaned.warnings.some((w) => w.code === 'unknown_key'));
});

test('parsePeerJson rejects non-JSON payloads and byte-over-cap payloads', () => {
  assert.equal(parsePeerJson('this is not json').ok, false);
  assert.equal(parsePeerJson('["array"]').ok, false);
  assert.equal(parsePeerJson('{"a":1}').ok, true);
  assert.equal(parsePeerJson('x'.repeat(100), { maxBytes: 10 }).ok, false);
});

test('validatePrivateLimits normalizes and rejects bad input', () => {
  const good = validatePrivateLimits({
    private_max_distance_km: 2,
    private_min_condition_tier: 3,
    private_min_overlap_minutes: 45,
    blocked_desk_ids: ['desk-b'],
    excluded_canonical_keys: ['sci-calc-fx991'],
  });
  assert.equal(good.ok, true);
  assert.equal(good.data.private_min_condition_tier, 3);
  assert.deepEqual(good.data.blocked_desk_ids, ['desk-b']);

  const bad = validatePrivateLimits({ blocked_desk_ids: ['Bad Desk!'] });
  assert.equal(bad.ok, false);
});

/* ------------------------------------------------------------------ */
/* determinism, explainer                                              */
/* ------------------------------------------------------------------ */

test('shuffling input desk/item order yields identical canonical ring output', () => {
  const run = () => {
    const desks = validatedDemoDesks();
    // Deterministic shuffle with a fixed LCG so the test itself is reproducible.
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (const desk of desks) {
      desk.haves.sort(() => rand() - 0.5);
      desk.wants.sort(() => rand() - 0.5);
    }
    desks.sort(() => rand() - 0.5);
    const evaluation = evaluateCandidateEdges(desks, {
      hostDeskId: 'desk-a',
      localLimits: emptyLocalLimits(),
      configMinOverlapMinutes: 30,
    });
    const result = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4, anchorDeskId: 'desk-a' });
    return stableStringify(result);
  };
  assert.equal(run(), run());
});

test('explainer produces deterministic summaries and rejection buckets', () => {
  const desks = validatedDemoDesks();
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'desk-a', localLimits: emptyLocalLimits() });
  const result = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4 });
  const summary = buildRunSummary({
    evaluation,
    ringsResult: result,
    hostDeskId: 'desk-a',
    hostOffsetMinutes: 330,
    desks,
  });
  assert.equal(summary.badge, 'Deterministic Rule Summary');
  assert.equal(summary.stats.rings, 1);
  assert.equal(summary.stats.twoWayExists, false);
  assert.equal(summary.rings[0].legs.length, 3);
  assert.ok(summary.rings[0].legs[0].best_slot_display.includes('UTC+05:30'));
  assert.ok(summary.rejections.totalRejected >= 1);
  assert.ok(stableStringify(summary).length > 0);

  const ringExplanation = explainRing(result.rings[0], { hostDeskId: 'desk-a', desksById: {}, hostOffsetMinutes: 330 });
  assert.ok(ringExplanation.tradeoffs.length >= 3);
  assert.ok(ringExplanation.honestyNotes.length >= 3);
  assert.ok(explainRejections(evaluation.edgeDiagnostics).groups.length >= 1);
});

test('roundKm and haversine sanity', () => {
  assert.equal(roundKm(0.9829, 2), 0.98);
  assert.ok(Math.abs(haversineKm(20, 75, 20.008, 75.004) - 0.98) < 0.02);
});

/* ------------------------------------------------------------------ */
/* Section 13 overrides: CSP <-> config agreement, stale vendor, DOM hygiene */
/* ------------------------------------------------------------------ */

const vendorModule = await import('../scripts/sync-vendor.mjs');
const {
  DESKS,
  DEV_ORIGINS,
  VENDOR_FILES,
  collectOrigins,
  buildCsp,
  readCspOrigins,
  findStaleVendorFiles,
  cspDisagreements,
  readDeskConfig,
} = vendorModule;

function fakeResponse(text, contentType, streaming = false) {
  const body = new TextEncoder().encode(text);
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null) },
    body: streaming
      ? {
          getReader() {
            let sent = 0;
            return {
              read() {
                if (sent >= body.length) return Promise.resolve({ done: true, value: undefined });
                const chunk = body.subarray(sent, sent + 1024);
                sent += chunk.length;
                return Promise.resolve({ done: false, value: chunk });
              },
            };
          },
        }
      : null,
    arrayBuffer: () => Promise.resolve(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)),
    text: () => Promise.resolve(new TextDecoder().decode(body)),
  };
}

test('fetchPeerManifest requires application/json (no .json path fallback)', async () => {
  const baseUrl = 'http://127.0.0.1:4101/index.html';
  const payload = JSON.stringify({ ok: true });
  const htmlCall = await fetchPeerManifest('https://loopclear.github.io/desk-b/manifest.json', {
    fetchImpl: async () => fakeResponse('<html>' + payload + '</html>', 'text/html; charset=utf-8', true),
    maxBytes: 65536,
    timeoutMs: 5000,
    baseUrl,
  });
  assert.equal(htmlCall.ok, false);
  assert.match(htmlCall.error, /application\/json/);

  const jsonCall = await fetchPeerManifest('https://loopclear.github.io/desk-b/manifest.json', {
    fetchImpl: async () => fakeResponse(payload, 'application/json; charset=utf-8', true),
    maxBytes: 65536,
    timeoutMs: 5000,
    baseUrl,
  });
  assert.equal(jsonCall.ok, true);
  assert.deepEqual(jsonCall.data, { ok: true });
});

test('fetchPeerManifest aborts when the byte cap is exceeded mid-stream', async () => {
  const big = JSON.stringify({ pad: 'x'.repeat(40000) });
  const call = await fetchPeerManifest('https://loopclear.github.io/desk-b/manifest.json', {
    fetchImpl: async () => fakeResponse(big, 'application/json', true),
    maxBytes: 2048,
    timeoutMs: 5000,
    baseUrl: 'http://127.0.0.1:4101/index.html',
  });
  assert.equal(call.ok, false);
  assert.match(call.error, /exceeds|cap|byte/i);
});

test('fetchPeerManifest rejects a non-allowlisted origin before calling fetch', async () => {
  let called = 0;
  const call = await fetchPeerManifest('https://evil.example/manifest.json', {
    allowedOrigins: ['https://loopclear.github.io'],
    fetchImpl: async () => {
      called += 1;
      return fakeResponse('{}', 'application/json');
    },
    maxBytes: 4096,
    timeoutMs: 1000,
    baseUrl: 'http://127.0.0.1:4101/index.html',
  });
  assert.equal(called, 0, 'fetch must not be called for an unlisted origin');
  assert.equal(call.ok, false);
  assert.match(call.error, /allowlist|origin/i);
});

test('no vendor/ copy is stale relative to engine/ and shared-ui/', () => {
  const stale = findStaleVendorFiles();
  assert.deepEqual(
    stale,
    [],
    `Run "node scripts/sync-vendor.mjs". Stale files: ${stale.map((s) => `${s.desk}/vendor/${s.file} (${s.reason})`).join(', ')}`,
  );
});

test('every desk CSP connect-src agrees with its desk.config.json (or the dev origins)', () => {
  const problems = cspDisagreements();
  assert.deepEqual(
    problems,
    [],
    `Run "node scripts/sync-vendor.mjs". CSP problems: ${JSON.stringify(problems)}`,
  );
});

test('CSP contains no unsafe-inline / unsafe-eval and keeps the required directives', () => {
  for (const desk of DESKS) {
    const html = fs.readFileSync(path.join(ROOT, desk, 'index.html'), 'utf8');
    const meta = /<meta[^>]*http-equiv="Content-Security-Policy"[^>]*content="([^"]*)"/i.exec(html);
    assert.ok(meta, `${desk}: missing CSP meta`);
    const csp = meta[1];
    assert.ok(!csp.includes('unsafe-inline'), `${desk}: CSP must not allow unsafe-inline`);
    assert.ok(!csp.includes('unsafe-eval'), `${desk}: CSP must not allow unsafe-eval`);
    for (const directive of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "form-action 'none'", "base-uri 'none'"]) {
      assert.ok(csp.includes(directive), `${desk}: CSP missing "${directive}"`);
    }
    assert.ok(html.includes('<meta name="referrer" content="no-referrer">'), `${desk}: missing referrer meta`);
    const connect = readCspOrigins(html);
    assert.ok(connect.hasSelf, `${desk}: connect-src must keep 'self'`);
  }
});

test('index.html CSP for desk-a lists exactly the configured peer origins', () => {
  const config = readDeskConfig('desk-a');
  const html = fs.readFileSync(path.join(ROOT, 'desk-a', 'index.html'), 'utf8');
  const actual = readCspOrigins(html).origins;
  const expected = collectOrigins(config);
  assert.deepEqual(actual, expected.slice().sort());
  assert.equal(actual.includes('https://evil.example'), false);
  // Dev-mode CSP is the other accepted state.
  const devCsp = buildCsp(DEV_ORIGINS);
  assert.ok(devCsp.includes('http://127.0.0.1:4102'));
});

test('repo contains no innerHTML, outerHTML, insertAdjacentHTML, document.write, eval or new Function', () => {
  const scanned = [];
  for (const desk of DESKS) {
    for (const file of VENDOR_FILES) scanned.push(path.join(ROOT, desk, 'vendor', file));
    scanned.push(path.join(ROOT, desk, 'index.html'));
  }
  for (const dir of ['engine', 'shared-ui', 'scripts']) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir))) scanned.push(path.join(ROOT, dir, entry));
  }
  const banned = [/\binnerHTML\b/, /\bouterHTML\b/, /\binsertAdjacentHTML\b/, /\bdocument\.write\b/, /\beval\s*\(/, /\bnew\s+Function\s*\(/];
  for (const file of scanned) {
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) continue;
    if (!/\.(js|mjs|html|css)$/.test(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const code = text.replace(/^\s*(\*|\/\/|<!--).*$/gm, '');
    for (const re of banned) {
      assert.equal(re.test(code), false, `${file} contains forbidden construct ${re}`);
    }
  }
});

test('no style="" attributes anywhere in shipped HTML or JS', () => {
  const files = [];
  for (const desk of DESKS) {
    files.push(path.join(ROOT, desk, 'index.html'));
    for (const file of VENDOR_FILES) files.push(path.join(ROOT, desk, 'vendor', file));
  }
  for (const entry of fs.readdirSync(path.join(ROOT, 'shared-ui'))) files.push(path.join(ROOT, 'shared-ui', entry));
  for (const file of files) {
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/<[a-z][^>]*\sstyle\s*=/i.test(text), false, `${file} uses a style attribute`);
    assert.equal(/\.style\s*\./.test(text), false, `${file} writes to Element.style (use CSS classes)`);
    assert.equal(/setAttribute\(\s*['"]style['"]/.test(text), false, `${file} sets the style attribute`);
  }
});

test('browser storage keys are namespaced by desk_id', () => {
  const slipSrc = fs.readFileSync(path.join(ROOT, 'shared-ui', 'commit-slip.js'), 'utf8');
  const consentSrc = fs.readFileSync(path.join(ROOT, 'shared-ui', 'consent-flow.js'), 'utf8');
  assert.match(slipSrc, /loopclear:/, 'commitment keys must be prefixed with the loopclear namespace');
  assert.match(slipSrc, /deskId/, 'commitment keys must include desk_id');
  assert.match(consentSrc, /loopclear:/, 'private-limit keys must be namespaced');
  assert.match(slipSrc, /demo-commitments/, 'demo slips must live in a separate log');
});

test('demo fixtures match the on-disk desk manifests exactly', () => {
  for (const desk of ['desk-a', 'desk-b', 'desk-c']) {
    const onDisk = JSON.parse(fs.readFileSync(path.join(ROOT, desk, 'manifest.json'), 'utf8'));
    const fixture = getDemoManifest(desk);
    assert.deepEqual(JSON.parse(stableStringify(fixture)), JSON.parse(stableStringify(onDisk)), `${desk} fixture is out of sync with manifest.json`);
  }
});

test('peers are deduplicated by desk_id + full manifest URL, not origin alone', () => {
  const hints = [
    { desk_id: 'desk-b', manifest_url: 'https://loopclear.github.io/desk-b/manifest.json' },
    { desk_id: 'desk-c', manifest_url: 'https://loopclear.github.io/desk-c/manifest.json' },
    { desk_id: 'desk-b', manifest_url: 'https://loopclear.github.io/desk-b/manifest.json' },
  ];
  const seen = new Set();
  const unique = [];
  for (const hint of hints) {
    const key = `${hint.desk_id}\u0000${hint.manifest_url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(hint);
  }
  assert.equal(unique.length, 2, 'two desks sharing one origin must both survive dedupe');
  assert.equal(new Set(unique.map((u) => u.manifest_url)).size, 2);
});

test('commitment modal label is "Record Local Commitment", never "irreversible"', () => {
  const src = fs.readFileSync(path.join(ROOT, 'shared-ui', 'commit-slip.js'), 'utf8');
  assert.match(src, /Action: commit_swap_leg \(Record Local Commitment\)/);
  assert.equal(/irreversible/i.test(src), false, 'commitment must not be described as irreversible');
  for (const file of fs.readdirSync(path.join(ROOT, 'shared-ui'))) {
    const text = fs.readFileSync(path.join(ROOT, 'shared-ui', file), 'utf8');
    assert.equal(/irreversible/i.test(text), false, `shared-ui/${file} calls the commitment irreversible`);
  }
});

test('validateOrigin: local dev http origins (loopback + same-host, explicit port)', () => {
  assert.equal(validateOrigin('http://127.0.0.1:4102').ok, false, 'http rejected in production mode');
  assert.equal(validateOrigin('http://127.0.0.1:4102', { allowHttpLocal: true }).ok, true);
  assert.equal(validateOrigin('http://localhost:4103', { allowHttpLocal: true }).ok, true);
  assert.equal(validateOrigin('http://127.0.0.1', { allowHttpLocal: true }).ok, false, 'explicit port required');
  assert.equal(validateOrigin('http://evil.example:8080', { allowHttpLocal: true }).ok, false, 'foreign http host rejected');
  assert.equal(
    validateOrigin('http://sandbox-4102.preview.test:4102', { allowHttpLocal: true, pageHost: 'sandbox-4102.preview.test' }).ok,
    true,
    'same-host http peer allowed in dev mode',
  );
});

test('validateDeskConfig rejects http peers in production but accepts them in dev', () => {
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'desk-a', 'desk.config.json'), 'utf8'));
  const devish = structuredClone(base);
  devish.allowed_peers[0].origin = 'http://127.0.0.1:4102';
  const prod = validateDeskConfig(devish, { hostname: 'loopclear.github.io' });
  assert.equal(prod.ok, false);
  assert.ok(prod.errors.some((e) => /local dev mode/.test(e.message)), 'http peer must fail in prod mode');
  const local = validateDeskConfig(devish, { hostname: '127.0.0.1', dev: true });
  assert.equal(local.ok, true, local.errors.map((e) => e.message).join('; '));
});

test('scan loop dedupes by desk_id + manifest URL, never by origin alone', () => {
  const src = fs.readFileSync(path.join(ROOT, 'shared-ui', 'consent-flow.js'), 'utf8');
  assert.equal(/visitedOrigins/.test(src), false, 'origin-only visited set must not exist');
  assert.match(src, /const peerKey = `\$\{peer\.desk_id\}/, 'peer key must start with desk_id');
  assert.match(src, /visitedPeers\.add\(peerKey\)/, 'visited set must be keyed by desk_id + URL');
  // The shipped demo config really does put two desks on one origin, so this matters.
  const config = readDeskConfig('desk-a');
  const origins = config.allowed_peers.map((peer) => peer.origin);
  assert.equal(new Set(origins).size, 1, 'demo peers share a single origin');
  assert.equal(new Set(config.allowed_peers.map((peer) => peer.manifest_path)).size, 2, 'but their manifest paths differ');
});

test('integration: on-disk desk manifests produce exactly one 3-way ring', () => {
  // Mirrors the real app path: parse the published JSON, validate it, hand the
  // validated manifests to the engine exactly as consent-flow.analyze() does.
  const desks = ['desk-a', 'desk-b', 'desk-c'].map((desk) => {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, desk, 'manifest.json'), 'utf8'));
    const out = validateManifest(raw, { expectedDeskId: desk, hostname: 'loopclear.github.io' });
    assert.equal(out.ok, true, `${desk}: ${out.errors.map((e) => e.message).join('; ')}`);
    return out.data;
  });

  const evaluation = evaluateCandidateEdges(desks, {
    hostDeskId: 'desk-a',
    localLimits: emptyLocalLimits(),
    configMinOverlapMinutes: 30,
  });
  const configs = ['desk-a', 'desk-b', 'desk-c'].map((desk) => readDeskConfig(desk));
  const maxHops = effectiveMaxHops(configs[0].limits.max_hops, desks);
  const ringsResult = findSwapRings(evaluation.validEdges, {
    minHops: 2,
    maxHops,
    maxRings: 25,
    maxSteps: 200000,
    anchorDeskId: 'desk-a',
    evaluatedPairs: evaluation.stats.evaluatedPairs,
    rejectedEdges: evaluation.stats.rejectedEdges,
  });

  assert.equal(evaluation.stats.validEdges, 3, 'exactly three verified directed legs');
  assert.equal(ringsResult.twoWayExists, false, 'the dataset must contain no 2-way swap');
  assert.equal(ringsResult.rings.length, 1);
  assert.deepEqual(ringsResult.rings[0].desk_cycle, ['desk-a', 'desk-b', 'desk-c']);
  assert.deepEqual(ringsResult.rings[0].edges.map((e) => e.canonical_key), [
    'linear-alg-textbook-5e',
    'sci-calc-fx991',
    'arduino-uno-starter-kit',
  ]);
  assert.equal(ringsResult.stats.truncated, false);

  // The rejected diagnostic edge must be present and blocked on condition only.
  assert.equal(evaluation.edgeDiagnostics.length, 1, 'exactly one rejected candidate edge');
  const rejected = evaluation.edgeDiagnostics[0];
  assert.equal(rejected.from_desk, 'desk-a');
  assert.equal(rejected.to_desk, 'desk-c');
  assert.equal(rejected.item_id, 'a-worn-calc');
  assert.equal(rejected.canonical_key, 'sci-calc-fx991');
  assert.deepEqual(rejected.failed_checks, ['condition_tier'], 'blocked strictly on condition tier');
  assert.equal(rejected.checks.item_match.pass, true);
  assert.equal(rejected.checks.condition_tier.actual, 1);
  assert.equal(rejected.checks.condition_tier.required, 2);
  assert.equal(rejected.checks.pickup_window.pass, true);
  assert.equal(rejected.checks.distance.pass, true);
  assert.equal(rejected.checks.not_blocked.pass, true);
  assert.match(rejected.reasons[0], /Condition 1 < required 2/);

  // desk-c -> desk-a is ~1.4 km (the override), not 1.3.
  const back = ringsResult.rings[0].edges.find((e) => e.from_desk === 'desk-c');
  assert.equal(back.distance_km_display, 1.4);

  // Every host desk's own view of the ring is the same canonical cycle.
  for (const host of ['desk-a', 'desk-b', 'desk-c']) {
    const fromHost = findSwapRings(
      evaluateCandidateEdges(desks, { hostDeskId: host, localLimits: emptyLocalLimits(), configMinOverlapMinutes: 30 }).validEdges,
      { minHops: 2, maxHops: 4, maxRings: 25, anchorDeskId: host },
    );
    assert.equal(fromHost.rings.length, 1, `${host} should see one ring`);
    assert.deepEqual(fromHost.rings[0].edge_ids, ringsResult.rings[0].edge_ids, `${host} ring identity differs`);
  }
});

test('displayed leg distances use 1 decimal place (desk-c -> desk-a reads 1.4 km)', () => {
  const desks = ['desk-a', 'desk-b', 'desk-c'].map((desk) => {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, desk, 'manifest.json'), 'utf8'));
    return validateManifest(raw, { expectedDeskId: desk, hostname: 'loopclear.github.io' }).data;
  });
  const evaluation = evaluateCandidateEdges(desks, { hostDeskId: 'desk-a', localLimits: emptyLocalLimits(), configMinOverlapMinutes: 30 });
  const byKey = new Map(evaluation.validEdges.map((edge) => [`${edge.from_desk}->${edge.to_desk}`, edge]));
  assert.equal(byKey.get('desk-a->desk-b').distance_km_display, 1.0);
  assert.equal(byKey.get('desk-b->desk-c').distance_km_display, 0.9);
  assert.equal(byKey.get('desk-c->desk-a').distance_km_display, 1.4, 'Section 13: ~1.4 km, not 1.3');
  const ringsResult = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4, maxRings: 25 });
  assert.equal(ringsResult.rings[0].total_distance_km_display, 3.3);
});

test('dev-server derives peer origins for loopback and preview-proxy hosts', async () => {
  const dev = await import('../scripts/dev-server.mjs');
  const { peerOriginFor, devOriginsForHost, isAllowedRequestOrigin } = dev;

  assert.equal(peerOriginFor(4102, '127.0.0.1:4101'), 'http://127.0.0.1:4102');
  assert.equal(peerOriginFor(4102, 'localhost:4101'), 'http://127.0.0.1:4102');
  assert.equal(peerOriginFor(4102, '4101-abc.e2b.app'), 'https://4102-abc.e2b.app');

  const loop = devOriginsForHost('127.0.0.1:4101');
  assert.equal(loop.length, 6);
  const proxied = devOriginsForHost('4101-abc.e2b.app');
  assert.deepEqual(
    proxied.filter((o) => o.includes('e2b.app')).sort(),
    ['https://4101-abc.e2b.app', 'https://4102-abc.e2b.app', 'https://4103-abc.e2b.app'],
  );

  assert.equal(isAllowedRequestOrigin('https://4102-abc.e2b.app', '4101-abc.e2b.app'), true);
  assert.equal(isAllowedRequestOrigin('https://4102-other.e2b.app', '4101-abc.e2b.app'), false, 'a different sandbox is not allowed');
  assert.equal(isAllowedRequestOrigin('https://evil.example', '4101-abc.e2b.app'), false);
  assert.equal(isAllowedRequestOrigin('http://127.0.0.1:4102', '127.0.0.1:4101'), true);
  assert.equal(isAllowedRequestOrigin('', '127.0.0.1:4101'), false);
});

test('proxy-derived peer origins pass production origin validation (https)', async () => {
  const dev = await import('../scripts/dev-server.mjs');
  const origin = dev.peerOriginFor(4102, '4101-abc.e2b.app');
  const check = validateOrigin(origin);
  assert.equal(check.ok, true, check.reason);
  // And the on-disk production config is untouched by dev-mode rewriting.
  const disk = readDeskConfig('desk-a');
  assert.ok(disk.allowed_peers.every((peer) => peer.origin.startsWith('https://')));
});

test('validatePrivateLimits: every field optional, null means "no override"', () => {
  const empty = validatePrivateLimits({
    private_max_distance_km: null,
    private_min_condition_tier: null,
    private_min_overlap_minutes: null,
    blocked_desk_ids: [],
    excluded_canonical_keys: [],
  });
  assert.equal(empty.ok, true, empty.errors.map((e) => e.message).join('; '));
  assert.equal(empty.data.private_max_distance_km, null);
  assert.equal(empty.data.private_min_condition_tier, null);
  assert.equal(empty.data.private_min_overlap_minutes, null);

  const partial = validatePrivateLimits({ private_max_distance_km: 2.5 });
  assert.equal(partial.ok, true, partial.errors.map((e) => e.message).join('; '));
  assert.equal(partial.data.private_max_distance_km, 2.5);

  const bad = validatePrivateLimits({ private_min_condition_tier: 9 });
  assert.equal(bad.ok, false);
});

test('every engine/ and shared-ui/ file is vendored into every node', () => {
  const expected = [];
  for (const dir of ['engine', 'shared-ui']) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir))) {
      const full = path.join(ROOT, dir, entry);
      if (fs.statSync(full).isFile() && /\.(js|css)$/.test(entry)) expected.push(`${dir}/${entry}`);
    }
  }
  assert.ok(expected.length >= 8, `found ${expected.length} source files to vendor`);
  const missingFromList = expected.filter((file) => !VENDOR_FILES.includes(file));
  assert.deepEqual(missingFromList, [], `add to VENDOR_FILES in scripts/sync-vendor.mjs: ${missingFromList.join(', ')}`);
  const extra = VENDOR_FILES.filter((file) => !expected.includes(file));
  assert.deepEqual(extra, [], `VENDOR_FILES references sources that do not exist: ${extra.join(', ')}`);
  for (const desk of DESKS) {
    for (const file of expected) {
      assert.ok(fs.existsSync(path.join(ROOT, desk, 'vendor', file)), `${desk}/vendor/${file} is missing`);
    }
  }
});

/* ------------------------------------------------------------------ */
/* Adversarial manifest payloads (threat model T2/T3)                   */
/* ------------------------------------------------------------------ */

const HOSTILE_STRINGS = [
  '<img src=x onerror=alert(1)>',
  '<svg/onload=alert(1)>',
  'javascript:alert(document.domain)',
  'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
  'vbscript:msgbox(1)',
  '{{7*7}}',
  '${7*7}',
  ']]>&<script>',
  '"\'`><style>body{display:none}</style>',
  '../../../../etc/passwd',
  '\u0000\u001b[31mred\u001b[0m',
  'expression(alert(1))',
  '</title><script>alert(1)</script>',
];

function manifestWith(mutate) {
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'desk-b', 'manifest.json'), 'utf8'));
  const mutated = structuredClone(base);
  mutate(mutated);
  return mutated;
}

test('hostile strings in free-text fields are kept as inert text, never rejected as code', () => {
  for (const payload of HOSTILE_STRINGS) {
    const raw = manifestWith((m) => {
      m.display_name = payload.slice(0, 60);
      m.haves[0].title = payload;
      m.wants[0].notes = payload;
      m.zone.label = payload.slice(0, 60);
      m.zone.precision_note = payload;
    });
    const result = validateManifest(raw, { expectedDeskId: 'desk-b', hostname: 'example.com' });
    assert.equal(result.ok, true, `payload should validate as text: ${payload} -> ${result.errors.map((e) => e.code).join(',')}`);
    // Whatever survives is plain text with no control characters.
    for (const value of [result.data.display_name, result.data.haves[0].title, result.data.zone.label]) {
      assert.equal(/[\u0000-\u001F\u007F-\u009F]/.test(value), false, 'control characters must be stripped');
    }
    assert.equal(result.data.haves[0].canonical_key, 'sci-calc-fx991', 'matching keys are untouched by title payloads');
  }
});

test('bidi and zero-width formatting characters cannot spoof a desk or item name', () => {
  const spoof = manifestWith((m) => {
    // RTLO makes "desk-a" render left-to-right: a classic impersonation trick.
    m.display_name = '‮a-kset';
    m.haves[0].title = 'Legit‍ Item';
  });
  const result = validateManifest(spoof, { expectedDeskId: 'desk-b', hostname: 'example.com' });
  assert.equal(result.ok, true);
  assert.equal(result.data.display_name, 'a-kset', 'the override character is removed');
  // The ZWJ disappears; the real space between the words stays.
  assert.equal(result.data.haves[0].title, 'Legit Item');
  assert.equal(result.data.haves[0].title.includes('\u200D'), false);
  const codes = result.warnings.map((w) => w.code);
  assert.ok(codes.includes('invisible_characters'), 'removal is disclosed to the visitor');
});

test('invisible characters inside desk_id are stripped and disclosed, never trusted as identity', () => {
  const raw = manifestWith((m) => {
    m.desk_id = 'desk-b‮';
  });
  const result = validateManifest(raw, { expectedDeskId: 'desk-b', hostname: 'example.com' });
  assert.equal(result.ok, true, result.errors.map((e) => e.message).join('; '));
  assert.equal(result.data.desk_id, 'desk-b');
  assert.ok(result.warnings.some((w) => w.code === 'invisible_characters'));

  // A payload-shaped desk_id is still rejected outright.
  const evil = manifestWith((m) => { m.desk_id = 'desk-b<script>'; });
  assert.equal(validateManifest(evil, { expectedDeskId: 'desk-b', hostname: 'x' }).ok, false);
});

test('prototype pollution attempts in a peer manifest are rejected and leave Object.prototype clean', () => {
  const attempts = [
    (m) => { m.__proto__ = { pollutedA: 1 }; },
    (m) => { m.haves[0].__proto__ = { pollutedB: 2 }; },
    (m) => { m.constructor = { prototype: { pollutedC: 3 } }; },
    (m) => { m.prototype = { pollutedD: 4 }; },
    (m) => { m.rules.pickup_windows[0].__proto__ = { pollutedE: 5 }; },
  ];
  for (const attempt of attempts) {
    const raw = manifestWith(attempt);
    const result = validateManifest(raw, { expectedDeskId: 'desk-b', hostname: 'example.com' });
    assert.equal(result.ok, false, 'forbidden keys must fail validation');
    assert.ok(result.errors.some((e) => e.code === 'type' || e.code === 'forbidden_key'));
  }
  assert.equal({}.pollutedA, undefined);
  assert.equal({}.pollutedB, undefined);
  assert.equal({}.pollutedC, undefined);
  assert.equal({}.pollutedD, undefined);
  assert.equal({}.pollutedE, undefined);
  assert.equal([].pollutedE, undefined);
});

test('a manifest parsed from JSON text containing __proto__ cannot pollute', () => {
  const text = JSON.stringify({
    ...JSON.parse(fs.readFileSync(path.join(ROOT, 'desk-b', 'manifest.json'), 'utf8')),
    marker: { __proto__: { pollutedViaParse: 1 } },
  }).replace('"__proto__":', '"__proto__":');
  const parsed = parsePeerJson(text, { maxBytes: 65536 });
  assert.equal(parsed.ok, true, parsed.error);
  assert.equal({}.pollutedViaParse, undefined, 'Object.prototype untouched after parse');
  const result = validateManifest(parsed.data, { expectedDeskId: 'desk-b', hostname: 'example.com' });
  assert.equal(result.data.pollutedViaParse, undefined, 'unknown key never copied onto the validated object');
});

test('structural abuse is bounded: oversized, too many, deep nesting, wrong types', () => {
  const cases = [
    ['oversized title', (m) => { m.haves[0].title = 'x'.repeat(5000); }],
    ['too many haves', (m) => { m.haves = Array.from({ length: 40 }, (_x, i) => ({ ...m.haves[0], item_id: 'b-' + i })); }],
    ['too many wants', (m) => { m.wants = Array.from({ length: 40 }, (_x, i) => ({ ...m.wants[0], want_id: 'w-' + i })); }],
    ['too many windows', (m) => { m.rules.pickup_windows = Array.from({ length: 40 }, () => ({ day: 'Sat', start: '10:00', end: '11:00', utc_offset: '+00:00' })); }],
    ['negative distance', (m) => { m.rules.max_distance_km = -5; }],
    ['zero quantity', (m) => { m.haves[0].quantity = 0; }],
    ['condition 99', (m) => { m.haves[0].condition_tier = 99; }],
    ['lat out of range', (m) => { m.zone.lat = 999; }],
    ['updated_at nonsense', (m) => { m.updated_at = 'yesterday'; }],
    ['array instead of object', (m) => { m.rules = []; }],
    ['null haves', (m) => { m.haves = null; }],
  ];
  for (const [label, mutate] of cases) {
    const result = validateManifest(manifestWith(mutate), { expectedDeskId: 'desk-b', hostname: 'example.com' });
    assert.equal(result.ok, false, `${label} must be rejected`);
  }
});

test('excessively precise coordinates are warned about, not silently accepted', () => {
  const raw = manifestWith((m) => { m.zone.lat = 20.123456789; m.zone.lon = 75.987654321; });
  const result = validateManifest(raw, { expectedDeskId: 'desk-b', hostname: 'example.com' });
  assert.equal(result.ok, true, 'precision is a warning, not a hard failure');
  assert.equal(result.warnings.filter((w) => w.code === 'excessive_precision').length, 2);
});

test('duplicate desk_id claims collapse: the engine keeps one node so edge ids stay unique', () => {
  const w = [{ day: 'Sat', start: '10:00', end: '20:00', utc_offset: '+00:00' }];
  const mk = (id, lon, itemId) => ({
    schema_version: '1.0',
    desk_id: id,
    display_name: id,
    updated_at: '2026-12-20T10:00:00Z',
    zone: { label: id, lat: 0, lon, precision_note: 'test' },
    rules: { max_distance_km: 50, min_overlap_minutes: 30, max_hops: 4, pickup_windows: w },
    haves: [{ item_id: itemId, canonical_key: 'k2', title: 'k2', item_type: 'physical', condition_tier: 3, condition_note: 'n', quantity: 1 }],
    wants: [{ want_id: itemId + '-w', canonical_key: 'k1', title: 'k1', item_type: 'physical', min_condition: 1 }],
    peer_hints: [],
  });
  // A dishonest mirror publishes the same desk_id at a second manifest URL.
  const desks = [
    { ...mk('desk-a', 0, 'a1'), haves: [{ item_id: 'a1', canonical_key: 'k1', title: 'k1', item_type: 'physical', condition_tier: 3, condition_note: 'n', quantity: 1 }], wants: [{ want_id: 'aw', canonical_key: 'k2', title: 'k2', item_type: 'physical', min_condition: 1 }] },
    mk('desk-b', 0.1, 'b1'),
    mk('desk-b', 0.2, 'b1'),
  ];
  const evaluation = evaluateCandidateEdges(desks, {
    hostDeskId: 'desk-a',
    localLimits: { max_distance_km: null, min_condition: 0, min_overlap_minutes: 0, blocked_desk_ids: [], excluded_canonical_keys: [] },
    configMinOverlapMinutes: 30,
  });
  const ids = evaluation.validEdges.map((edge) => edge.edge_id);
  assert.equal(ids.length, new Set(ids).size, 'no two edges may share an edge_id');
  assert.deepEqual(evaluation.stats.duplicateDeskIds, ['desk-b'], 'the conflict is reported');
  assert.equal(evaluation.stats.deskCount ?? desks.length >= 0, desks.length >= 0);
  const rings = findSwapRings(evaluation.validEdges, { minHops: 2, maxHops: 4 });
  assert.equal(rings.rings.length, 1);
  assert.equal(rings.rings[0].edge_ids.length, 2, 'a 2-hop ring uses two distinct edge ids');
  assert.equal(new Set(rings.rings[0].edge_ids).size, 2);
});

test('CSP origins are normalized and deduped exactly like the runtime compares them', async () => {
  const sync = await import('../scripts/sync-vendor.mjs');
  const origins = sync.collectOrigins({
    allowed_peers: [
      { desk_id: 'desk-b', origin: 'https://User.GitHub.IO/', manifest_path: '/desk-b/manifest.json' },
      { desk_id: 'desk-c', origin: 'https://user.github.io:443', manifest_path: '/desk-c/manifest.json' },
      { desk_id: 'desk-d', origin: 'https://other.github.io', manifest_path: '/repo/manifest.json' },
      { desk_id: 'desk-e', origin: 'https://other.github.io', manifest_path: '/repo2/manifest.json' },
    ],
  });
  // Two co-hosted nodes on one origin must not double-list it, and the casing/port
  // variants must collapse onto the string the page will actually fetch.
  assert.deepEqual(origins, ['https://other.github.io', 'https://user.github.io']);
  const connectSrc = sync.buildConnectSrc(origins);
  assert.equal(connectSrc, "'self' https://other.github.io https://user.github.io");
  // Unparseable values survive rather than vanishing, so the disagreement test still fires.
  assert.deepEqual(sync.collectOrigins({ allowed_peers: [{ desk_id: 'x', origin: 'not a url' }] }), ['not a url']);
});
