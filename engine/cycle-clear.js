// LoopClear — deterministic swap-ring engine.
// Pure ES module: zero DOM calls, zero fetch, zero Math.random(), zero Date.now().
// All time math is done in integer minutes on a canonical 10,080-minute UTC week ring.

export const WEEK_MINUTES = 10080; // 7 * 24 * 60

const DAY_INDEX = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/**
 * Parse a strict "±HH:MM" UTC offset string into signed minutes east of UTC.
 * @param {string} offset e.g. "+05:30", "-04:00"
 * @returns {number} minutes (e.g. 330)
 */
export function parseUtcOffsetMinutes(offset) {
  if (typeof offset !== 'string') throw new TypeError('utc_offset must be a string');
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  if (!m) throw new TypeError(`Malformed utc_offset: ${JSON.stringify(offset)}`);
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  if (hh > 14 || mm > 59 || (hh === 14 && mm !== 0)) {
    throw new RangeError(`utc_offset out of range: ${JSON.stringify(offset)}`);
  }
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (hh * 60 + mm);
}

/**
 * Parse "HH:MM" into minutes after midnight. Allows "24:00" (end-of-day).
 * @param {string} t
 * @returns {number} 0..1440
 */
export function parseTimeToMinutes(t) {
  if (typeof t !== 'string') throw new TypeError('time must be a string');
  const m = /^(\d{2}):(\d{2})$/.exec(t);
  if (!m) throw new TypeError(`Malformed time: ${JSON.stringify(t)}`);
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (mm > 59 || hh > 24 || (hh === 24 && mm !== 0)) {
    throw new RangeError(`Time out of range: ${JSON.stringify(t)}`);
  }
  return hh * 60 + mm;
}

/** Format minutes-after-midnight back to "HH:MM" (1440 renders as "24:00"). */
export function minutesToTimeString(minutes) {
  const hh = Math.floor(minutes / 60);
  const mm = minutes % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * Great-circle distance in kilometres between two lat/lon points.
 * Exact float result; callers round for display.
 * @returns {number} kilometres
 */
export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371.0088; // mean Earth radius, km
  const toRad = (d) => (d * Math.PI) / 180;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dPhi = toRad(lat2 - lat1);
  const dLambda = toRad(lon2 - lon1);
  const a =
    Math.sin(dPhi / 2) * Math.sin(dPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) * Math.sin(dLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/** Round to 2 decimal places for display (deterministic, no locale dependence). */
export function roundKm(km) {
  return Math.round(km * 100) / 100;
}

function modWeek(minutes) {
  return ((minutes % WEEK_MINUTES) + WEEK_MINUTES) % WEEK_MINUTES;
}

/**
 * Convert one weekly recurring local window to UTC interval(s) on the
 * canonical week ring, splitting at the week boundary when needed.
 * @returns {Array<{startUtcMinute:number,endUtcMinute:number}>} non-wrapping, sorted
 */
export function windowToUtcIntervals(window) {
  const dayIdx = DAY_INDEX[window.day];
  if (dayIdx === undefined) throw new TypeError(`Unknown day: ${JSON.stringify(window.day)}`);
  const startMin = parseTimeToMinutes(window.start);
  const endMin = parseTimeToMinutes(window.end);
  if (startMin >= endMin) throw new RangeError('window start must be < end');
  const offset = parseUtcOffsetMinutes(window.utc_offset);
  const localStart = dayIdx * 1440 + startMin;
  const duration = endMin - startMin;
  const utcStart = modWeek(localStart - offset);
  const utcEnd = utcStart + duration; // may exceed WEEK_MINUTES
  if (utcEnd <= WEEK_MINUTES) {
    return [{ startUtcMinute: utcStart, endUtcMinute: utcEnd }];
  }
  // Wrap: split into [utcStart, WEEK) and [0, utcEnd - WEEK).
  return [
    { startUtcMinute: utcStart, endUtcMinute: WEEK_MINUTES },
    { startUtcMinute: 0, endUtcMinute: utcEnd - WEEK_MINUTES },
  ];
}

/** Merge overlapping/adjacent intervals; input need not be sorted. */
export function mergeIntervals(intervals) {
  if (!intervals || intervals.length === 0) return [];
  const sorted = intervals
    .map((i) => ({ startUtcMinute: i.startUtcMinute, endUtcMinute: i.endUtcMinute }))
    .sort((a, b) => a.startUtcMinute - b.startUtcMinute || a.endUtcMinute - b.endUtcMinute);
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const last = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur.startUtcMinute <= last.endUtcMinute) {
      if (cur.endUtcMinute > last.endUtcMinute) last.endUtcMinute = cur.endUtcMinute;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/** Intersect two sorted, merged interval lists. */
export function intersectIntervals(listA, listB) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < listA.length && j < listB.length) {
    const s = Math.max(listA[i].startUtcMinute, listB[j].startUtcMinute);
    const e = Math.min(listA[i].endUtcMinute, listB[j].endUtcMinute);
    if (s < e) out.push({ startUtcMinute: s, endUtcMinute: e });
    if (listA[i].endUtcMinute <= listB[j].endUtcMinute) i++;
    else j++;
  }
  return out;
}

/**
 * All UTC intervals covered by a desk's pickup windows (merged).
 * @param {Array} windows [{day,start,end,utc_offset}]
 */
export function windowsToUtcIntervals(windows) {
  const all = [];
  for (const w of windows || []) all.push(...windowToUtcIntervals(w));
  return mergeIntervals(all);
}

/**
 * Compute the overlap between two desks' weekly pickup windows.
 * @returns {{maxOverlapMinutes:number, bestSlot:object|null, allOverlaps:Array}}
 *   allOverlaps entries: {startUtcMinute, endUtcMinute, durationMinutes}
 */
export function computeWindowOverlap(windowsA, windowsB) {
  const a = windowsToUtcIntervals(windowsA);
  const b = windowsToUtcIntervals(windowsB);
  const raw = intersectIntervals(a, b);
  const allOverlaps = raw
    .map((i) => ({
      startUtcMinute: i.startUtcMinute,
      endUtcMinute: i.endUtcMinute,
      durationMinutes: i.endUtcMinute - i.startUtcMinute,
    }))
    .sort((x, y) => x.startUtcMinute - y.startUtcMinute || x.endUtcMinute - y.endUtcMinute);
  let bestSlot = null;
  let maxOverlapMinutes = 0;
  for (const o of allOverlaps) {
    if (o.durationMinutes > maxOverlapMinutes) {
      maxOverlapMinutes = o.durationMinutes;
      bestSlot = o;
    }
  }
  return { maxOverlapMinutes, bestSlot, allOverlaps };
}

/**
 * Format a UTC week-minute in a given UTC offset for display.
 * @param {number} utcMinute 0..10079
 * @param {string} utcOffset "±HH:MM"
 * @returns {{day:string, time:string, utcOffset:string}}
 */
export function formatUtcMinuteInOffset(utcMinute, utcOffset) {
  const offset = parseUtcOffsetMinutes(utcOffset);
  const local = modWeek(utcMinute + offset);
  const day = DAY_NAMES[Math.floor(local / 1440)];
  const time = minutesToTimeString(local % 1440);
  return { day, time, utcOffset };
}

/** Format an overlap interval as "Sat 11:00–14:00 +05:30" in the given offset. */
export function formatOverlapSlot(overlap, utcOffset) {
  if (!overlap) return 'No overlapping window';
  const s = formatUtcMinuteInOffset(overlap.startUtcMinute, utcOffset);
  const e = formatUtcMinuteInOffset(overlap.endUtcMinute, utcOffset);
  if (s.day === e.day) return `${s.day} ${s.time}–${e.time} ${utcOffset}`;
  return `${s.day} ${s.time} – ${e.day} ${e.time} ${utcOffset}`;
}

function compareStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Evaluate every ordered (giver, receiver) candidate edge.
 *
 * Hard checks run in fixed order and ALL are recorded (not just the first
 * failure) so diagnostics are complete:
 *   1. item_match   2. condition_tier   3. pickup_window   4. distance   5. not_blocked
 *
 * Constraint precedence (LoopClear §13):
 *   - distance: smallest of all applicable limits wins
 *   - min overlap / min condition: largest of all applicable minimums wins
 *   - private local limits apply only to legs involving the host desk;
 *     blocked desks / excluded keys apply to every leg.
 *
 * @param {Array} desks validated manifests
 * @param {object} [options]
 * @param {string|null} [options.hostDeskId]
 * @param {object} [options.localLimits] private browser-only limits
 * @returns {{validEdges:Array, rejectedEdges:Array, edgeDiagnostics:Array,
 *            stats:{evaluatedPairs:number, candidatePairs:number, validEdges:number, rejectedEdges:number}}}
 */
export function evaluateCandidateEdges(desks, options = {}) {
  const hostDeskId = options.hostDeskId ?? null;
  const localLimits = options.localLimits || {};
  const blocked = new Set(localLimits.blocked_desk_ids || []);
  const excludedKeys = new Set(localLimits.excluded_canonical_keys || []);
  const privateMaxDist = localLimits.private_max_distance_km ?? null;
  const privateMinCondition = localLimits.private_min_condition_tier ?? null;
  const privateMinOverlap = localLimits.private_min_overlap_minutes ?? null;

  // Deterministic iteration order regardless of input array order.
  const sortedDesks = [...desks].sort((a, b) => compareStr(a.desk_id, b.desk_id));
  const byId = new Map(sortedDesks.map((d) => [d.desk_id, d]));

  const validEdges = [];
  const rejectedEdges = [];
  const edgeDiagnostics = [];
  let evaluatedPairs = 0;
  let candidatePairs = 0;

  for (const giver of sortedDesks) {
    for (const receiver of sortedDesks) {
      if (giver.desk_id === receiver.desk_id) continue; // self-loops rejected
      evaluatedPairs++;
      const involvesHost =
        hostDeskId !== null && (giver.desk_id === hostDeskId || receiver.desk_id === hostDeskId);

      const haves = [...(giver.haves || [])].sort((a, b) => compareStr(a.item_id, b.item_id));
      const wants = [...(receiver.wants || [])].sort((a, b) => compareStr(a.want_id, b.want_id));

      for (const have of haves) {
        for (const want of wants) {
          if (have.canonical_key !== want.canonical_key) continue;
          if (have.item_type !== want.item_type) continue;
          candidatePairs++;

          const overlap = computeWindowOverlap(giver.rules.pickup_windows, receiver.rules.pickup_windows);
          const distanceKm = haversineKm(giver.zone.lat, giver.zone.lon, receiver.zone.lat, receiver.zone.lon);

          // --- condition_tier: largest minimum wins ---
          const requiredCondition = Math.max(
            want.min_condition,
            involvesHost && privateMinCondition !== null ? privateMinCondition : 0,
          );
          const conditionPass = have.condition_tier >= requiredCondition;

          // --- pickup_window: largest minimum wins ---
          const requiredOverlap = Math.max(
            giver.rules.min_overlap_minutes,
            receiver.rules.min_overlap_minutes,
            want.min_overlap_minutes ?? 0,
            involvesHost && privateMinOverlap !== null ? privateMinOverlap : 0,
          );
          const overlapPass = overlap.maxOverlapMinutes >= requiredOverlap;

          // --- distance: smallest limit wins ---
          const distLimits = [
            have.max_distance_km ?? giver.rules.max_distance_km,
            want.max_distance_km ?? receiver.rules.max_distance_km,
            involvesHost ? privateMaxDist : null,
          ].filter((v) => v !== null && v !== undefined);
          const effectiveMaxDist = distLimits.length ? Math.min(...distLimits) : Infinity;
          const distancePass = distanceKm <= effectiveMaxDist;

          // --- not_blocked: applies to every leg ---
          const blockedPass =
            !blocked.has(giver.desk_id) &&
            !blocked.has(receiver.desk_id) &&
            !excludedKeys.has(have.canonical_key);

          const checks = [
            { id: 'item_match', pass: true, detail: `canonical_key "${have.canonical_key}" + item_type "${have.item_type}" match` },
            {
              id: 'condition_tier',
              pass: conditionPass,
              detail: `have ${have.condition_tier} >= required ${requiredCondition}`,
            },
            {
              id: 'pickup_window',
              pass: overlapPass,
              detail: `max overlap ${overlap.maxOverlapMinutes} min >= required ${requiredOverlap} min`,
            },
            {
              id: 'distance',
              pass: distancePass,
              detail: `${roundKm(distanceKm)} km <= limit ${effectiveMaxDist === Infinity ? '∞' : effectiveMaxDist} km`,
            },
            {
              id: 'not_blocked',
              pass: blockedPass,
              detail: blockedPass ? 'neither desk blocked, key not excluded' : 'desk blocked or canonical_key excluded by private limits',
            },
          ];

          const edge = {
            edge_id: `${giver.desk_id}->${receiver.desk_id}:${have.item_id}:${want.want_id}`,
            from_desk: giver.desk_id,
            to_desk: receiver.desk_id,
            item_id: have.item_id,
            want_id: want.want_id,
            canonical_key: have.canonical_key,
            title: have.title,
            item_type: have.item_type,
            condition_tier: have.condition_tier,
            min_condition: requiredCondition,
            distance_km: roundKm(distanceKm),
            distance_km_exact: distanceKm,
            overlap_minutes: overlap.maxOverlapMinutes,
            best_slot: overlap.bestSlot,
            overlap_intervals: overlap.allOverlaps,
            checks,
          };

          const diag = {
            edge_id: edge.edge_id,
            from_desk: edge.from_desk,
            to_desk: edge.to_desk,
            canonical_key: edge.canonical_key,
            valid: checks.every((c) => c.pass),
            checks,
          };
          edgeDiagnostics.push(diag);
          if (diag.valid) validEdges.push(edge);
          else rejectedEdges.push(edge);
        }
      }
    }
  }

  validEdges.sort((a, b) => compareStr(a.edge_id, b.edge_id));
  rejectedEdges.sort((a, b) => compareStr(a.edge_id, b.edge_id));
  edgeDiagnostics.sort((a, b) => compareStr(a.edge_id, b.edge_id));

  return {
    validEdges,
    rejectedEdges,
    edgeDiagnostics,
    stats: {
      evaluatedPairs,
      candidatePairs,
      validEdges: validEdges.length,
      rejectedEdges: rejectedEdges.length,
    },
    // kept for callers that want desk lookup without re-indexing
    _byId: byId,
  };
}

/** Canonical identity of a ring: rotated edge_id sequence, smallest desk first. */
export function canonicalRingKey(edges) {
  if (!edges || edges.length === 0) return '';
  let minIdx = 0;
  for (let i = 1; i < edges.length; i++) {
    if (compareStr(edges[i].from_desk, edges[minIdx].from_desk) < 0) minIdx = i;
  }
  const rotated = edges.slice(minIdx).concat(edges.slice(0, minIdx));
  return rotated.map((e) => e.edge_id).join('|');
}

/**
 * Bounded DFS enumeration of simple directed cycles.
 *
 * Ring identity is the rotated sequence of edge_ids (not just desk IDs), so
 * different item combinations over the same desks remain distinct rings.
 * Candidates are ranked deterministically and maxRings is applied AFTER
 * ranking. A separate search-step ceiling guards runaway enumeration and
 * sets truncated:true when reached.
 *
 * @param {Array} validEdges output of evaluateCandidateEdges
 * @param {object} [options]
 * @param {number} [options.minHops=2]
 * @param {number} [options.maxHops=4]
 * @param {number} [options.maxRings=25]
 * @param {string|null} [options.anchorDeskId=null] keep only rings containing this desk
 * @param {number} [options.maxSearchSteps=100000]
 * @param {object|null} [options.deskMaxHops=null] desk_id -> max_hops; ring length
 *        is capped by the smallest value among desks in the ring (§13)
 * @param {object} [options.stats] pass-through stats from evaluateCandidateEdges
 * @returns {{rings:Array, twoWayExists:boolean,
 *            stats:{evaluatedPairs:number, validEdges:number, rejectedEdges:number,
 *                   truncated:boolean, searchSteps:number, ringsFound:number}}}
 */
export function findSwapRings(validEdges, options = {}) {
  const minHops = options.minHops ?? 2;
  const maxHops = options.maxHops ?? 4;
  const maxRings = options.maxRings ?? 25;
  const anchorDeskId = options.anchorDeskId ?? null;
  const maxSearchSteps = options.maxSearchSteps ?? 100000;
  const deskMaxHops = options.deskMaxHops ?? null;
  const inStats = options.stats || {};

  // Adjacency: from_desk -> edges sorted by edge_id (deterministic).
  const adjacency = new Map();
  for (const e of [...validEdges].sort((a, b) => compareStr(a.edge_id, b.edge_id))) {
    if (!adjacency.has(e.from_desk)) adjacency.set(e.from_desk, []);
    adjacency.get(e.from_desk).push(e);
  }
  const startDesks = [...adjacency.keys()].sort(compareStr);

  const found = new Map(); // canonical key -> ring
  let searchSteps = 0;
  let truncated = false;

  function recordRing(edgePath) {
    const key = canonicalRingKey(edgePath);
    if (found.has(key)) return;
    // Rotate edges so smallest desk is first (canonical order).
    let minIdx = 0;
    for (let i = 1; i < edgePath.length; i++) {
      if (compareStr(edgePath[i].from_desk, edgePath[minIdx].from_desk) < 0) minIdx = i;
    }
    const edges = edgePath.slice(minIdx).concat(edgePath.slice(0, minIdx));
    const desks = edges.map((e) => e.from_desk);
    const hops = edges.length;

    // Ring length capped by smallest max_hops among desks in the ring.
    if (deskMaxHops) {
      let cap = Infinity;
      for (const d of desks) {
        if (deskMaxHops[d] !== undefined) cap = Math.min(cap, deskMaxHops[d]);
      }
      if (hops > cap) return;
    }

    const bottleneck = Math.min(...edges.map((e) => e.overlap_minutes));
    const totalDistance = edges.reduce((s, e) => s + e.distance_km_exact, 0);

    // Simultaneous overlap across ALL legs (tradeoff metadata, not a hard rule).
    let shared = null;
    if (edges.every((e) => Array.isArray(e.overlap_intervals) && e.overlap_intervals.length > 0)) {
      let acc = edges[0].overlap_intervals.map((i) => ({
        startUtcMinute: i.startUtcMinute,
        endUtcMinute: i.endUtcMinute,
      }));
      for (let k = 1; k < edges.length && acc.length > 0; k++) {
        acc = intersectIntervals(acc, edges[k].overlap_intervals);
      }
      shared = acc
        .map((i) => ({
          startUtcMinute: i.startUtcMinute,
          endUtcMinute: i.endUtcMinute,
          durationMinutes: i.endUtcMinute - i.startUtcMinute,
        }))
        .sort((a, b) => a.startUtcMinute - b.startUtcMinute);
    }
    const sharedMinutes = shared && shared.length ? Math.max(...shared.map((s) => s.durationMinutes)) : 0;

    found.set(key, {
      ring_id: key,
      canonical_key: key,
      hops,
      desks,
      edges,
      bottleneck_overlap_minutes: bottleneck,
      total_distance_km: roundKm(totalDistance),
      shared_slot_overlap_minutes: sharedMinutes,
      shared_slot: shared && shared.length ? shared.reduce((a, b) => (b.durationMinutes > a.durationMinutes ? b : a)) : null,
      shared_slots: shared || [],
    });
  }

  function dfs(startDesk, currentDesk, pathDesks, edgePath) {
    if (truncated) return;
    const edges = adjacency.get(currentDesk) || [];
    for (const edge of edges) {
      searchSteps++;
      if (searchSteps >= maxSearchSteps) {
        truncated = true;
        return;
      }
      const next = edge.to_desk;
      const newLen = edgePath.length + 1;
      if (next === startDesk) {
        if (newLen >= minHops && newLen <= maxHops) {
          recordRing([...edgePath, edge]);
        }
      } else if (!pathDesks.includes(next) && newLen < maxHops) {
        dfs(startDesk, next, [...pathDesks, next], [...edgePath, edge]);
        if (truncated) return;
      }
    }
  }

  for (const start of startDesks) {
    if (truncated) break;
    dfs(start, start, [start], []);
  }

  let rings = [...found.values()];
  if (anchorDeskId !== null) {
    rings = rings.filter((r) => r.desks.includes(anchorDeskId));
  }

  // Deterministic ranking: hops asc, bottleneck desc, distance asc, key asc.
  rings.sort((a, b) => {
    if (a.hops !== b.hops) return a.hops - b.hops;
    if (a.bottleneck_overlap_minutes !== b.bottleneck_overlap_minutes) {
      return b.bottleneck_overlap_minutes - a.bottleneck_overlap_minutes;
    }
    if (a.total_distance_km !== b.total_distance_km) return a.total_distance_km - b.total_distance_km;
    return compareStr(a.canonical_key, b.canonical_key);
  });

  const ringsFound = rings.length;
  rings = rings.slice(0, maxRings);

  return {
    rings,
    twoWayExists: ringsFound > 0 && rings.some((r) => r.hops === 2),
    stats: {
      evaluatedPairs: inStats.evaluatedPairs ?? 0,
      candidatePairs: inStats.candidatePairs ?? 0,
      validEdges: inStats.validEdges ?? validEdges.length,
      rejectedEdges: inStats.rejectedEdges ?? 0,
      truncated,
      searchSteps,
      ringsFound,
    },
  };
}
