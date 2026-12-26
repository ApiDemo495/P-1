// LoopClear — automated test suite. Run with: node --test
// Covers engine correctness, schema validation, CSP/config/vendor consistency,
// and repo-wide safety scans (no innerHTML, no inline scripts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  haversineKm,
  roundKm,
  computeWindowOverlap,
  evaluateCandidateEdges,
  findSwapRings,
  formatOverlapSlot,
  windowsToUtcIntervals,
} from '../engine/cycle-clear.js';
import {
  validateDeskConfig,
  validateManifest,
  validateOriginString,
  validateManifestPath,
  parseManifestJson,
  validatePrivateLimits,
} from '../engine/schema-validator.js';
import { explainRing, explainRejectedEdges } from '../engine/explainer.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

const manifestA = readJson('desk-a/manifest.json');
const manifestB = readJson('desk-b/manifest.json');
const manifestC = readJson('desk-c/manifest.json');
const configA = readJson('desk-a/desk.config.json');
const configB = readJson('desk-b/desk.config.json');
const configC = readJson('desk-c/desk.config.json');
const DEMO_DESKS = [manifestA, manifestB, manifestC];

function demoEvaluation(localLimits = {}) {
  return evaluateCandidateEdges(DEMO_DESKS, { hostDeskId: 'desk-a', localLimits });
}

function demoRings(localLimits = {}) {
  const ev = demoEvaluation(localLimits);
  const deskMaxHops = Object.fromEntries(DEMO_DESKS.map((d) => [d.desk_id, d.rules.max_hops]));
  const res = findSwapRings(ev.validEdges, {
    minHops: 2,
    maxHops: configA.limits.max_hops,
    maxRings: 25,
    anchorDeskId: 'desk-a',
    deskMaxHops,
    stats: ev.stats,
  });
  return { ev, res };
}

// ---------- haversine ----------

test('haversineKm: known distances', () => {
  // 1 degree of latitude ≈ 111.19 km
  assert.ok(Math.abs(haversineKm(0, 0, 1, 0) - 111.19) < 0.05);
  assert.equal(haversineKm(20, 75, 20, 75), 0);
  // Demo legs (spec §4, corrected C→A ≈ 1.4 km per §13)
  const ab = haversineKm(20.0, 75.0, 20.008, 75.004);
  const bc = haversineKm(20.008, 75.004, 20.005, 75.012);
  const ca = haversineKm(20.005, 75.012, 20.0, 75.0);
  assert.ok(ab > 0.9 && ab < 1.1, `A→B ${ab}`);
  assert.ok(bc > 0.8 && bc < 1.0, `B→C ${bc}`);
  assert.ok(ca > 1.3 && ca < 1.5, `C→A ${ca}`);
  assert.equal(roundKm(ab), Math.round(ab * 100) / 100);
});

// ---------- window overlap ----------

test('computeWindowOverlap: demo Saturday overlaps are 180/180/150', () => {
  const ab = computeWindowOverlap(manifestA.rules.pickup_windows, manifestB.rules.pickup_windows);
  const bc = computeWindowOverlap(manifestB.rules.pickup_windows, manifestC.rules.pickup_windows);
  const ca = computeWindowOverlap(manifestC.rules.pickup_windows, manifestA.rules.pickup_windows);
  assert.equal(ab.maxOverlapMinutes, 180);
  assert.equal(bc.maxOverlapMinutes, 180);
  assert.equal(ca.maxOverlapMinutes, 150);
  assert.ok(ab.bestSlot && ab.bestSlot.durationMinutes === 180);
  assert.ok(Array.isArray(ab.allOverlaps) && ab.allOverlaps.length >= 1);
});

test('computeWindowOverlap: cross-midnight UTC week wraparound', () => {
  // Mon 00:30–02:00 at +14:00 == Sun 10:30–12:00 UTC (previous week, wraps to week end)
  const x = [{ day: 'Mon', start: '00:30', end: '02:00', utc_offset: '+14:00' }];
  const y = [{ day: 'Sun', start: '10:30', end: '12:00', utc_offset: '+00:00' }];
  const o = computeWindowOverlap(x, y);
  assert.equal(o.maxOverlapMinutes, 90);
  // And the reverse direction (Sun late +14:00 → Sun morning UTC)
  const x2 = [{ day: 'Sun', start: '22:00', end: '24:00', utc_offset: '+14:00' }];
  const y2 = [{ day: 'Sun', start: '08:00', end: '10:00', utc_offset: '+00:00' }];
  assert.equal(computeWindowOverlap(x2, y2).maxOverlapMinutes, 120);
});

test('computeWindowOverlap: no overlap returns zeros', () => {
  const a = [{ day: 'Mon', start: '09:00', end: '10:00', utc_offset: '+00:00' }];
  const b = [{ day: 'Tue', start: '09:00', end: '10:00', utc_offset: '+00:00' }];
  const o = computeWindowOverlap(a, b);
  assert.equal(o.maxOverlapMinutes, 0);
  assert.equal(o.bestSlot, null);
  assert.deepEqual(o.allOverlaps, []);
});

test('windowsToUtcIntervals: 24:00 end allowed, start<end enforced', () => {
  const iv = windowsToUtcIntervals([{ day: 'Sat', start: '22:00', end: '24:00', utc_offset: '+00:00' }]);
  assert.equal(iv.length, 1);
  assert.equal(iv[0].endUtcMinute - iv[0].startUtcMinute, 120);
  assert.throws(() => windowsToUtcIntervals([{ day: 'Sat', start: '14:00', end: '14:00', utc_offset: '+00:00' }]));
});

test('formatOverlapSlot: renders host offset', () => {
  const o = computeWindowOverlap(manifestA.rules.pickup_windows, manifestB.rules.pickup_windows);
  const s = formatOverlapSlot(o.bestSlot, '+05:30');
  assert.match(s, /Sat 11:00–14:00 \+05:30/);
});

// ---------- demo dataset: exactly one 3-way ring, zero 2-way ----------

test('demo dataset: exactly one canonical 3-way ring, zero 2-way cycles', () => {
  const { ev, res } = demoRings();
  assert.equal(ev.stats.validEdges, 3);
  assert.equal(res.rings.length, 1);
  assert.equal(res.twoWayExists, false);
  const ring = res.rings[0];
  assert.equal(ring.hops, 3);
  assert.deepEqual(ring.desks, ['desk-a', 'desk-b', 'desk-c']);
  assert.deepEqual(
    ring.edges.map((e) => e.edge_id),
    ['desk-a->desk-b:a-lin-alg:b-want-lin-alg', 'desk-b->desk-c:b-calc:c-want-calc', 'desk-c->desk-a:c-arduino:a-want-arduino'],
  );
  assert.equal(ring.bottleneck_overlap_minutes, 150);
  assert.ok(ring.total_distance_km > 3.2 && ring.total_distance_km < 3.5, `total ${ring.total_distance_km}`);
  // Simultaneous overlap across all three legs: Sat 11:30–14:00 = 150 min
  assert.equal(ring.shared_slot_overlap_minutes, 150);
});

test('demo dataset: a-worn-calc edge desk-a ⇢ desk-c rejected strictly on condition_tier', () => {
  const { ev } = demoRings();
  const rejected = ev.rejectedEdges.find((e) => e.edge_id === 'desk-a->desk-c:a-worn-calc:c-want-calc');
  assert.ok(rejected, 'expected rejected edge to exist');
  const failed = rejected.checks.filter((c) => !c.pass).map((c) => c.id);
  assert.deepEqual(failed, ['condition_tier']);
  const cond = rejected.checks.find((c) => c.id === 'condition_tier');
  assert.match(cond.detail, /1 >= required 2/);
  // All other checks pass (key matches, overlap 150, distance ~1.4 ≤ 5, not blocked)
  assert.equal(rejected.checks.find((c) => c.id === 'pickup_window').pass, true);
  assert.equal(rejected.checks.find((c) => c.id === 'distance').pass, true);
  // And it must NOT create a second valid cycle
  const { res } = demoRings();
  assert.equal(res.rings.length, 1);
});

test('demo dataset: every valid edge records all 5 checks in fixed order', () => {
  const { ev } = demoRings();
  for (const e of ev.validEdges) {
    assert.deepEqual(
      e.checks.map((c) => c.id),
      ['item_match', 'condition_tier', 'pickup_window', 'distance', 'not_blocked'],
    );
    assert.ok(e.checks.every((c) => c.pass));
  }
});

// ---------- ring discovery: 4-way, rotation dedup, edge-identity ----------

function mkDesk(id, { haves = [], wants = [], lat = 20, lon = 75, windows = null, maxHops = 6 } = {}) {
  return {
    schema_version: '1.0',
    desk_id: id,
    display_name: id,
    updated_at: '2026-01-01T00:00:00Z',
    zone: { label: id, lat, lon, precision_note: 'coarse test zone' },
    rules: {
      max_distance_km: 50,
      min_overlap_minutes: 30,
      max_hops: maxHops,
      pickup_windows: windows || [{ day: 'Sat', start: '09:00', end: '17:00', utc_offset: '+00:00' }],
    },
    haves,
    wants,
  };
}
const have = (item_id, key) => ({ item_id, canonical_key: key, title: item_id, item_type: 'physical', condition_tier: 3, condition_note: '', quantity: 1 });
const want = (want_id, key) => ({ want_id, canonical_key: key, title: want_id, item_type: 'physical', min_condition: 2 });

test('4-way valid cycle discovery + canonical rotation dedup', () => {
  const desks = [
    mkDesk('d1', { haves: [have('i1', 'k1')], wants: [want('w4', 'k4')] }),
    mkDesk('d2', { haves: [have('i2', 'k2')], wants: [want('w1', 'k1')] }),
    mkDesk('d3', { haves: [have('i3', 'k3')], wants: [want('w2', 'k2')] }),
    mkDesk('d4', { haves: [have('i4', 'k4')], wants: [want('w3', 'k3')] }),
  ];
  const ev = evaluateCandidateEdges(desks, { hostDeskId: 'd1' });
  assert.equal(ev.validEdges.length, 4);
  const res = findSwapRings(ev.validEdges, { minHops: 2, maxHops: 4, stats: ev.stats });
  assert.equal(res.rings.length, 1, 'rotations of the same cycle must dedupe to one ring');
  assert.equal(res.rings[0].hops, 4);
  assert.deepEqual(res.rings[0].desks, ['d1', 'd2', 'd3', 'd4']);
});

test('ring identity is edge_id sequence: two item combos over same desks stay distinct', () => {
  const desks = [
    mkDesk('d1', { haves: [have('i1a', 'k1'), have('i1b', 'k1')], wants: [want('w2', 'k2')] }),
    mkDesk('d2', { haves: [have('i2', 'k2')], wants: [want('w1', 'k1')] }),
  ];
  const ev = evaluateCandidateEdges(desks, { hostDeskId: 'd1' });
  const res = findSwapRings(ev.validEdges, { minHops: 2, maxHops: 4, stats: ev.stats });
  assert.equal(res.rings.length, 2, 'different item combinations must be distinct rings');
  assert.equal(res.twoWayExists, true);
});

test('maxRings applied after ranking; search-step ceiling sets truncated', () => {
  const desks = [
    mkDesk('d1', { haves: [have('i1a', 'k1'), have('i1b', 'k1'), have('i1c', 'k1')], wants: [want('w2', 'k2')] }),
    mkDesk('d2', { haves: [have('i2', 'k2')], wants: [want('w1', 'k1')] }),
  ];
  const ev = evaluateCandidateEdges(desks, { hostDeskId: 'd1' });
  const res = findSwapRings(ev.validEdges, { minHops: 2, maxHops: 4, maxRings: 2, stats: ev.stats });
  assert.equal(res.rings.length, 2);
  assert.equal(res.stats.ringsFound, 3);
  const res2 = findSwapRings(ev.validEdges, { minHops: 2, maxHops: 4, maxSearchSteps: 1, stats: ev.stats });
  assert.equal(res2.stats.truncated, true);
});

test('anchorDeskId filters rings to those containing the host', () => {
  const desks = [
    mkDesk('d1', { haves: [have('i1', 'k1')], wants: [want('w2', 'k2')] }),
    mkDesk('d2', { haves: [have('i2', 'k2')], wants: [want('w1', 'k1')] }),
    mkDesk('d3', { haves: [have('i3', 'k3')], wants: [want('w4', 'k4')] }),
    mkDesk('d4', { haves: [have('i4', 'k4')], wants: [want('w3', 'k3')] }),
  ];
  const ev = evaluateCandidateEdges(desks, { hostDeskId: 'd1' });
  const res = findSwapRings(ev.validEdges, { minHops: 2, maxHops: 4, anchorDeskId: 'd1', stats: ev.stats });
  assert.equal(res.rings.length, 1);
  assert.ok(res.rings[0].desks.includes('d1'));
});

test('ring length capped by smallest max_hops among desks in the ring', () => {
  const desks = [
    mkDesk('d1', { haves: [have('i1', 'k1')], wants: [want('w4', 'k4')], maxHops: 6 }),
    mkDesk('d2', { haves: [have('i2', 'k2')], wants: [want('w1', 'k1')], maxHops: 6 }),
    mkDesk('d3', { haves: [have('i3', 'k3')], wants: [want('w2', 'k2')], maxHops: 6 }),
    mkDesk('d4', { haves: [have('i4', 'k4')], wants: [want('w3', 'k3')], maxHops: 3 }),
  ];
  const ev = evaluateCandidateEdges(desks, { hostDeskId: 'd1' });
  const deskMaxHops = Object.fromEntries(desks.map((d) => [d.desk_id, d.rules.max_hops]));
  const res = findSwapRings(ev.validEdges, { minHops: 2, maxHops: 6, deskMaxHops, stats: ev.stats });
  assert.equal(res.rings.length, 0, '4-way ring exceeds d4 max_hops=3');
});

// ---------- rejection cases ----------

test('rejection: pickup window mismatch', () => {
  const desks = [
    mkDesk('d1', { haves: [have('i1', 'k1')], wants: [want('w2', 'k2')], windows: [{ day: 'Mon', start: '09:00', end: '10:00', utc_offset: '+00:00' }] }),
    mkDesk('d2', { haves: [have('i2', 'k2')], wants: [want('w1', 'k1')], windows: [{ day: 'Tue', start: '09:00', end: '10:00', utc_offset: '+00:00' }] }),
  ];
  const ev = evaluateCandidateEdges(desks, { hostDeskId: 'd1' });
  assert.equal(ev.validEdges.length, 0);
  assert.ok(ev.rejectedEdges.some((e) => e.checks.find((c) => c.id === 'pickup_window' && !c.pass)));
});

test('rejection: max distance exceeded (smallest limit wins)', () => {
  const desks = [
    mkDesk('d1', { haves: [have('i1', 'k1')], wants: [want('w2', 'k2')], lat: 20, lon: 75 }),
    mkDesk('d2', { haves: [have('i2', 'k2')], wants: [want('w1', 'k1')], lat: 21, lon: 76 }),
  ];
  desks[0].rules.max_distance_km = 50;
  desks[1].rules.max_distance_km = 50;
  desks[0].haves[0].max_distance_km = 5; // tighter per-item limit
  const ev = evaluateCandidateEdges(desks, { hostDeskId: 'd1' });
  assert.equal(ev.validEdges.length, 0);
  const rej = ev.rejectedEdges.find((e) => e.from_desk === 'd1');
  assert.equal(rej.checks.find((c) => c.id === 'distance').pass, false);
});

test('rejection: private local limit override applies to host legs only', () => {
  // Tighten host distance to 0.5 km: demo legs (~1.0–1.4 km) involving desk-a must fail,
  // while desk-b → desk-c (no host leg) still passes.
  const { ev } = demoRings({ private_max_distance_km: 0.5 });
  const bc = ev.validEdges.find((e) => e.edge_id.startsWith('desk-b->desk-c'));
  assert.ok(bc, 'non-host leg must be unaffected by private distance limit');
  const ab = ev.rejectedEdges.find((e) => e.edge_id.startsWith('desk-a->desk-b'));
  assert.ok(ab && ab.checks.find((c) => c.id === 'distance' && !c.pass));
  // Private condition override
  const { ev: ev2 } = demoRings({ private_min_condition_tier: 4 });
  assert.equal(ev2.validEdges.length, 1, 'only desk-b→desk-c survives condition 4');
  // Private overlap override
  const { ev: ev3 } = demoRings({ private_min_overlap_minutes: 200 });
  assert.ok(ev3.validEdges.every((e) => !(e.from_desk === 'desk-a' || e.to_desk === 'desk-a')));
});

test('rejection: blocked desk ID and excluded canonical key', () => {
  const { ev, res } = demoRings({ blocked_desk_ids: ['desk-b'] });
  // Every leg touching desk-b fails; desk-c → desk-a (no desk-b) correctly survives.
  assert.equal(ev.validEdges.length, 1);
  assert.equal(ev.validEdges[0].edge_id, 'desk-c->desk-a:c-arduino:a-want-arduino');
  assert.equal(res.rings.length, 0, 'no closed ring can form without desk-b');
  const { ev: ev2 } = demoRings({ excluded_canonical_keys: ['arduino-uno-starter-kit'] });
  assert.ok(!ev2.validEdges.some((e) => e.canonical_key === 'arduino-uno-starter-kit'));
  assert.ok(ev2.validEdges.some((e) => e.canonical_key === 'linear-alg-textbook-5e'));
});

test('rejection: self-loops never emitted', () => {
  const desks = [mkDesk('d1', { haves: [have('i1', 'k1')], wants: [want('w1', 'k1')] })];
  const ev = evaluateCandidateEdges(desks, { hostDeskId: 'd1' });
  assert.equal(ev.validEdges.length, 0);
  assert.equal(ev.rejectedEdges.length, 0);
  assert.equal(ev.stats.evaluatedPairs, 0);
});

test('item_type must match: physical have does not satisfy time_slot want', () => {
  const desks = [
    mkDesk('d1', { haves: [have('i1', 'k1')], wants: [] }),
    mkDesk('d2', { haves: [], wants: [{ want_id: 'w1', canonical_key: 'k1', title: 'w1', item_type: 'time_slot', min_condition: 1 }] }),
  ];
  const ev = evaluateCandidateEdges(desks, { hostDeskId: 'd1' });
  assert.equal(ev.stats.candidatePairs, 0);
});

// ---------- determinism ----------

test('determinism: shuffling input order yields identical canonical output', () => {
  const base = demoRings();
  const shuffled = [manifestC, manifestA, manifestB].map((d) => ({
    ...d,
    haves: [...d.haves].reverse(),
    wants: [...d.wants].reverse(),
  }));
  const ev = evaluateCandidateEdges(shuffled, { hostDeskId: 'desk-a', localLimits: {} });
  const res = findSwapRings(ev.validEdges, {
    minHops: 2,
    maxHops: 4,
    anchorDeskId: 'desk-a',
    stats: ev.stats,
  });
  assert.equal(JSON.stringify(res.rings), JSON.stringify(base.res.rings));
  assert.equal(JSON.stringify(ev.validEdges), JSON.stringify(base.ev.validEdges));
});

// ---------- explainer ----------

test('explainer: deterministic summary mentions bottleneck and legs', () => {
  const { res } = demoRings();
  const ex = explainRing(res.rings[0], { hostUtcOffset: '+05:30' });
  assert.equal(ex.title, 'Deterministic Rule Summary');
  assert.ok(ex.lines.some((l) => l.includes('desk-a → desk-b')));
  assert.ok(ex.lines.some((l) => l.includes('150')));
  assert.ok(ex.tradeoffs.length >= 2);
  const rej = explainRejectedEdges(demoRings().ev.rejectedEdges);
  assert.ok(rej.some((l) => l.includes('condition_tier')));
});

// ---------- schema validator ----------

const validConfig = () => JSON.parse(JSON.stringify(configA));
const validManifest = () => JSON.parse(JSON.stringify(manifestA));

test('validator: accepts the shipped demo configs and manifests', () => {
  for (const c of [configA, configB, configC]) {
    const r = validateDeskConfig(c, { mode: 'production' });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
  }
  for (const m of DEMO_DESKS) {
    const r = validateManifest(m, { expectedDeskId: m.desk_id });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
  }
});

test('validator: rejects prototype-pollution keys', () => {
  const m = validManifest();
  m['__proto__'] = { polluted: true };
  const r = validateManifest(m, { expectedDeskId: 'desk-a' });
  assert.equal(r.ok, false);
  const nested = validManifest();
  nested.haves[0]['constructor'] = 'x';
  assert.equal(validateManifest(nested, { expectedDeskId: 'desk-a' }).ok, false);
  assert.equal({}.polluted, undefined);
});

test('validator: rejects javascript: URLs and non-https origins in production', () => {
  assert.equal(validateOriginString('javascript:alert(1)', 'production').ok, false);
  assert.equal(validateOriginString('http://example.com', 'production').ok, false);
  assert.equal(validateOriginString('http://127.0.0.1:4102', 'production').ok, false);
  assert.equal(validateOriginString('http://127.0.0.1:4102', 'development').ok, true);
  assert.equal(validateOriginString('https://example.com/path', 'production').ok, false);
  assert.equal(validateOriginString('https://user@example.com', 'production').ok, false);
  const c = validConfig();
  c.allowed_peers[0].origin = 'javascript:alert(1)';
  assert.equal(validateDeskConfig(c, { mode: 'production' }).ok, false);
});

test('validator: rejects allowed_peers origin mismatch (desk_id vs manifest)', () => {
  const r = validateManifest(manifestB, { expectedDeskId: 'desk-a' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('mismatch')));
});

test('validator: rejects path traversal in manifest_path', () => {
  for (const p of ['../manifest.json', '/desk-b/../secret.json', '/manifest.json?x=1', '/manifest.json#x', 'manifest.json', '/manifest.txt', '/a\\b.json']) {
    assert.equal(validateManifestPath(p).ok, false, p);
  }
  assert.equal(validateManifestPath('/desk-b/manifest.json').ok, true);
  const c = validConfig();
  c.allowed_peers[0].manifest_path = '/../manifest.json';
  assert.equal(validateDeskConfig(c, { mode: 'production' }).ok, false);
});

test('validator: rejects oversized strings/arrays and duplicates', () => {
  const m = validManifest();
  m.display_name = 'x'.repeat(61);
  assert.equal(validateManifest(m, { expectedDeskId: 'desk-a' }).ok, false);
  const m2 = validManifest();
  m2.haves = Array.from({ length: 26 }, (_, i) => ({ ...m2.haves[0], item_id: `i${i}` }));
  assert.equal(validateManifest(m2, { expectedDeskId: 'desk-a' }).ok, false);
  const m3 = validManifest();
  m3.haves.push({ ...m3.haves[0] });
  const r3 = validateManifest(m3, { expectedDeskId: 'desk-a' });
  assert.equal(r3.ok, false);
  assert.ok(r3.errors.some((e) => e.includes('Duplicate item_id')));
});

test('validator: rejects invalid HH:MM (start >= end) and malformed utc_offset', () => {
  const m = validManifest();
  m.rules.pickup_windows[0].start = '14:00';
  m.rules.pickup_windows[0].end = '10:00';
  assert.equal(validateManifest(m, { expectedDeskId: 'desk-a' }).ok, false);
  const m2 = validManifest();
  m2.rules.pickup_windows[0].utc_offset = '+5:30';
  assert.equal(validateManifest(m2, { expectedDeskId: 'desk-a' }).ok, false);
  const m3 = validManifest();
  m3.rules.pickup_windows[0].end = '24:00'; // allowed
  assert.equal(validateManifest(m3, { expectedDeskId: 'desk-a' }).ok, true);
});

test('validator: rejects non-JSON payloads and non-object JSON', () => {
  assert.throws(() => parseManifestJson('<html>not json</html>'), SyntaxError);
  assert.throws(() => parseManifestJson('[1,2,3]'), TypeError);
  assert.throws(() => parseManifestJson('42'), TypeError);
  assert.ok(parseManifestJson('{"a":1}'));
});

test('validator: warns on excessively precise zone coordinates', () => {
  const m = validManifest();
  m.zone.lat = 20.123456;
  const r = validateManifest(m, { expectedDeskId: 'desk-a' });
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => w.includes('decimal places')));
});

test('validator: rejects NaN/Infinity and wrong types', () => {
  const m = validManifest();
  m.zone.lat = NaN;
  assert.equal(validateManifest(m, { expectedDeskId: 'desk-a' }).ok, false);
  const m2 = validManifest();
  m2.zone.lon = Infinity;
  assert.equal(validateManifest(m2, { expectedDeskId: 'desk-a' }).ok, false);
  const m3 = validManifest();
  m3.haves[0].condition_tier = 9;
  assert.equal(validateManifest(m3, { expectedDeskId: 'desk-a' }).ok, false);
});

test('validator: private limits validation', () => {
  assert.equal(validatePrivateLimits({ private_min_condition_tier: 3, blocked_desk_ids: ['desk-b'] }).ok, true);
  assert.equal(validatePrivateLimits({ private_min_condition_tier: 9 }).ok, false);
  assert.equal(validatePrivateLimits({ private_min_overlap_minutes: 500 }).ok, false);
  assert.equal(validatePrivateLimits({ blocked_desk_ids: ['Bad ID!'] }).ok, false);
});

// ---------- repo consistency: CSP, vendor freshness, safety scans ----------

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (['.git', 'node_modules'].includes(name)) continue;
      walk(p, out);
    } else out.push(p);
  }
  return out;
}

const DESK_DIRS = ['desk-a', 'desk-b', 'desk-c', 'template-node'];

function cspConnectSrc(html) {
  const m = /<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]*)"/i.exec(html);
  if (!m) return null;
  const cm = /connect-src ([^;]+)/.exec(m[1]);
  return cm ? cm[1].trim() : null;
}

test('CSP connect-src matches desk.config.json allowed_peers (production)', () => {
  for (const d of ['desk-a', 'desk-b', 'desk-c']) {
    const html = readFileSync(join(ROOT, d, 'index.html'), 'utf8');
    const cfg = readJson(`${d}/desk.config.json`);
    const connect = cspConnectSrc(html);
    assert.ok(connect, `${d}: CSP meta missing`);
    const origins = [...new Set(cfg.allowed_peers.map((p) => p.origin))].sort();
    const expected = `'self' ${origins.join(' ')}`;
    assert.equal(connect, expected, `${d}: CSP connect-src "${connect}" != config "${expected}"`);
    assert.ok(!connect.includes('unsafe-'), `${d}: CSP must not contain unsafe-*`);
    assert.ok(!html.includes('style='), `${d}: no style attributes allowed`);
  }
});

test('vendor copies are fresh (identical to engine/ + shared-ui/)', () => {
  const srcFiles = [
    ...readdirSync(join(ROOT, 'engine')).map((f) => ['engine', f]),
    ...readdirSync(join(ROOT, 'shared-ui')).map((f) => ['shared-ui', f]),
  ];
  for (const d of DESK_DIRS) {
    for (const [dir, f] of srcFiles) {
      const src = readFileSync(join(ROOT, dir, f), 'utf8');
      const vend = readFileSync(join(ROOT, d, 'vendor', dir, f), 'utf8');
      assert.equal(vend, src, `${d}/vendor/${dir}/${f} is stale — run: node scripts/sync-vendor.mjs`);
    }
  }
});

test('no innerHTML / outerHTML / insertAdjacentHTML / document.write / eval in source', () => {
  const files = walk(ROOT).filter((f) => /\.(js|mjs|html)$/.test(f));
  const banned = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'new Function', 'eval('];
  for (const f of files) {
    // This test file legitimately lists the banned APIs as strings.
    if (f.endsWith('cycle-clear.test.mjs')) continue;
    const text = readFileSync(f, 'utf8');
    for (const b of banned) {
      assert.ok(!text.includes(b), `${relative(ROOT, f)} contains banned API: ${b}`);
    }
  }
});

test('no inline <script> or <style> blocks in desk HTML (CSP script-src self)', () => {
  for (const d of DESK_DIRS) {
    const html = readFileSync(join(ROOT, d, 'index.html'), 'utf8');
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${d}: inline script found`);
    assert.ok(!/<style[\s>]/i.test(html), `${d}: inline style found`);
  }
});

test('demo fixtures match shipped desk-b/desk-c manifests', async () => {
  const mod = await import('../shared-ui/demo-fixtures.js');
  const fixtures = mod.DEMO_FIXTURES;
  const byId = Object.fromEntries(fixtures.map((f) => [f.desk_id, f.manifest]));
  assert.deepEqual(byId['desk-b'], manifestB);
  assert.deepEqual(byId['desk-c'], manifestC);
});

test('template-node example files validate', () => {
  const cfg = readJson('template-node/desk.config.example.json');
  const man = readJson('template-node/manifest.example.json');
  // Example config uses placeholder https origins → production validation must pass
  assert.equal(validateDeskConfig(cfg, { mode: 'production' }).ok, true, JSON.stringify(validateDeskConfig(cfg, { mode: 'production' }).errors));
  assert.equal(validateManifest(man, { expectedDeskId: man.desk_id }).ok, true);
  // time_slot example must be present and documented
  assert.ok(man.haves.some((h) => h.item_type === 'time_slot'));
});
