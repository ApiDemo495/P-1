/**
 * LoopClear — deterministic swap-ring engine.
 *
 * Pure ES module: zero DOM, zero fetch, zero Math.random, zero Date.now.
 * All functions are deterministic for a given input.
 *
 * Edge semantics (strict, used everywhere):
 *   A directed edge `U -> V` means "Desk U gives one offered item to Desk V,
 *   satisfying one of Desk V's wants."
 */

export const WEEK_MINUTES = 10080; // 7 * 24 * 60
export const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const DAY_INDEX = Object.freeze({
  Mon: 0,
  Tue: 1,
  Wed: 2,
  Thu: 3,
  Fri: 4,
  Sat: 5,
  Sun: 6,
});

const EARTH_RADIUS_KM = 6371;

/** Positive modulo. */
export function mod(n, m) {
  return ((n % m) + m) % m;
}

/** Parse "HH:MM" into minutes since midnight. Returns null when invalid. */
export function parseHhmm(value) {
  if (typeof value !== 'string') return null;
  const m = /^([0-9]{2}):([0-9]{2})$/.exec(value);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59) return null;
  if (h === 24 && min !== 0) return null;
  return h * 60 + min;
}

/** Parse "±HH:MM" UTC offset into signed minutes. Returns null when invalid. */
export function parseUtcOffset(value) {
  if (typeof value !== 'string') return null;
  const m = /^([+-])([0-9]{2}):([0-9]{2})$/.exec(value);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const h = Number(m[2]);
  const min = Number(m[3]);
  if (h > 14 || min > 59) return null;
  if (h === 14 && min !== 0) return null;
  return sign * (h * 60 + min);
}

/** Format minutes-since-midnight as HH:MM (1440 becomes 24:00). */
export function formatHhmm(minutes) {
  const m = Math.max(0, Math.min(WEEK_MINUTES, Math.round(minutes)));
  if (m === 24 * 60) return '24:00';
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * Great-circle distance in kilometres. Returns the exact float; use
 * `roundKm` for display and comparisons that need a stable epsilon.
 */
export function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/** Deterministic display rounding helper. */
export function roundKm(km, decimals = 2) {
  if (!Number.isFinite(km)) return 0;
  const f = 10 ** decimals;
  return Math.round(km * f) / f;
}

/**
 * Convert one local weekly window into one or two canonical UTC week-minute
 * intervals [start, end) within [0, WEEK_MINUTES). Cross-midnight wraparound
 * caused by the UTC offset conversion is handled by splitting at the week
 * boundary.
 */
export function windowToUtcIntervals(window) {
  if (!window || typeof window !== 'object') return [];
  const day = DAY_INDEX[window.day];
  const startMin = parseHhmm(window.start);
  const endMin = parseHhmm(window.end);
  const offset = parseUtcOffset(window.utc_offset);
  if (day === undefined || startMin === null || endMin === null || offset === null) return [];
  const duration = endMin - startMin;
  if (duration <= 0) return [];
  const localStart = day * 1440 + startMin;
  const start = mod(localStart - offset, WEEK_MINUTES);
  const intervals = [];
  let remaining = duration;
  let cursor = start;
  while (remaining > 0) {
    const take = Math.min(remaining, WEEK_MINUTES - cursor);
    intervals.push({ start: cursor, end: cursor + take, duration: take });
    remaining -= take;
    cursor = 0;
  }
  return intervals;
}

/** Sort and merge a list of {start,end,duration} intervals on the week ring. */
export function mergeIntervals(intervals) {
  const sorted = intervals
    .filter((i) => i && Number.isFinite(i.start) && Number.isFinite(i.end) && i.end > i.start)
    .map((i) => ({ start: i.start, end: i.end, duration: i.end - i.start }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) {
      if (interval.end > last.end) {
        last.end = interval.end;
        last.duration = last.end - last.start;
      }
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

/** Intersect two sorted, merged interval lists. */
export function intersectIntervalLists(a, b) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i].start, b[j].start);
    const hi = Math.min(a[i].end, b[j].end);
    if (hi > lo) out.push({ start: lo, end: hi, duration: hi - lo });
    if (a[i].end < b[j].end) i += 1;
    else j += 1;
  }
  return out;
}

function slotFromInterval(interval) {
  if (!interval) return null;
  return {
    startUtcMin: interval.start,
    endUtcMin: interval.end,
    duration: interval.duration,
  };
}

/**
 * Compute the weekly overlap between two sets of recurring local pickup
 * windows. Returns the largest contiguous overlap plus every overlap.
 *
 * @returns {{
 *   maxOverlapMinutes: number,
 *   bestSlot: {startUtcMin:number,endUtcMin:number,duration:number}|null,
 *   allOverlaps: Array<{startUtcMin:number,endUtcMin:number,duration:number}>
 * }}
 */
export function computeWindowOverlap(windowsA, windowsB) {
  const a = mergeIntervals((Array.isArray(windowsA) ? windowsA : []).flatMap(windowToUtcIntervals));
  const b = mergeIntervals((Array.isArray(windowsB) ? windowsB : []).flatMap(windowToUtcIntervals));
  const overlaps = intersectIntervalLists(a, b);
  let best = null;
  for (const slot of overlaps) {
    if (
      best === null ||
      slot.duration > best.duration ||
      (slot.duration === best.duration && slot.startUtcMin < best.startUtcMin)
    ) {
      best = slot;
    }
  }
  return {
    maxOverlapMinutes: best ? best.duration : 0,
    bestSlot: slotFromInterval(best),
    allOverlaps: overlaps.map(slotFromInterval),
  };
}

/** Format a UTC week-minute slot in a display UTC offset, e.g. "Sat 11:30-14:00". */
export function formatSlot(slot, offsetMinutes) {
  if (!slot) return 'No overlapping window';
  const offset = Number.isFinite(offsetMinutes) ? offsetMinutes : 0;
  const startLocal = slot.startUtcMin + offset;
  const endLocal = slot.endUtcMin + offset;
  const startDay = DAY_NAMES[mod(Math.floor(mod(startLocal, WEEK_MINUTES) / 1440), 7)];
  const endDayIndex = mod(Math.floor(mod(endLocal - 1, WEEK_MINUTES) / 1440), 7);
  const endDay = DAY_NAMES[endDayIndex];
  const startClock = formatHhmm(mod(startLocal, 1440));
  const endClock = mod(endLocal, 1440) === 0 ? '24:00' : formatHhmm(mod(endLocal, 1440));
  const offsetLabel = formatOffset(offset);
  const range = startDay === endDay ? `${startDay} ${startClock}-${endClock}` : `${startDay} ${startClock}-${endDay} ${endClock}`;
  return `${range} UTC${offsetLabel}`;
}

/** Format signed minutes as ±HH:MM. */
export function formatOffset(offsetMinutes) {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${sign}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Normalize private local limits. Private distance/condition/overlap limits
 * apply only to legs involving the host desk; blocked desks and excluded keys
 * apply to the whole ring.
 */
export function normalizeLocalLimits(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const strArray = (v) =>
    Array.isArray(v) ? v.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : [];
  return {
    max_distance_km: num(src.max_distance_km, null),
    min_condition: num(src.min_condition, 0),
    min_overlap_minutes: num(src.min_overlap_minutes, 0),
    blocked_desk_ids: strArray(src.blocked_desk_ids),
    excluded_canonical_keys: strArray(src.excluded_canonical_keys),
  };
}

function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Deterministic edge id. Ring identity is the rotated sequence of these ids. */
export function makeEdgeId(fromDesk, toDesk, itemId, wantId) {
  return `${fromDesk}->${toDesk}/${itemId}->${wantId}`;
}

/**
 * Evaluate every ordered (giver, receiver) pair and every matching
 * (have, want) pair. Records ALL hard-constraint checks for every candidate,
 * not just the first failure, so diagnostics are complete.
 *
 * @param {Array} desks validated desk manifests
 * @param {object} options
 * @param {string|null} options.hostDeskId host desk id (private limits scope)
 * @param {object} options.localLimits private visitor limits
 * @param {number} [options.configMinOverlapMinutes] host config minimum overlap
 * @returns {{validEdges:Array, rejectedEdges:Array, edgeDiagnostics:Array, stats:object}}
 */
export function evaluateCandidateEdges(desks, options = {}) {
  const list = Array.isArray(desks) ? desks : [];
  const hostDeskId = typeof options.hostDeskId === 'string' ? options.hostDeskId : null;
  const local = normalizeLocalLimits(options.localLimits);
  // Safety ceiling: 12 desks each carrying the schema maximum of 25 haves and 25
  // wants produce ~82k candidate edges, and the ring search multiplies that by its
  // own branching factor. Cap the graph and report the truncation.
  const maxCandidateEdges = Number.isFinite(options.maxCandidateEdges)
    ? Math.max(1, Math.floor(options.maxCandidateEdges))
    : 20000;
  let edgesTruncated = false;
  const configMinOverlap =
    typeof options.configMinOverlapMinutes === 'number' && Number.isFinite(options.configMinOverlapMinutes)
      ? options.configMinOverlapMinutes
      : 0;

  const sorted = [...list].sort((a, b) => compareStrings(String(a.desk_id), String(b.desk_id)));

  // Desk identity is desk_id. If two loaded manifests claim the same desk_id (one host
  // publishing the same slug at two manifest URLs, or a dishonest mirror), every edge id
  // derived from it would collide and ring identity would break. Keep the first
  // occurrence — stable sort makes that the caller's allowlist order — and report the
  // conflict so the UI can surface it.
  const uniqueDesks = [];
  const duplicateDeskIds = [];
  const seenDeskIds = new Set();
  for (const item of sorted) {
    const id = item && item.desk_id ? String(item.desk_id) : '';
    if (!id) continue;
    if (seenDeskIds.has(id)) {
      if (!duplicateDeskIds.includes(id)) duplicateDeskIds.push(id);
      continue;
    }
    seenDeskIds.add(id);
    uniqueDesks.push(item);
  }

  const validEdges = [];
  const rejectedEdges = [];
  const edgeDiagnostics = [];
  let evaluatedPairs = 0;

  for (const giver of uniqueDesks) {
    if (!giver || !Array.isArray(giver.haves) || !Array.isArray(giver.wants)) continue;
    if (edgesTruncated) break;
    for (const receiver of uniqueDesks) {
      if (!receiver || !Array.isArray(receiver.haves) || !Array.isArray(receiver.wants)) continue;
      if (giver.desk_id === receiver.desk_id) continue; // self-loops rejected
      const involvesHost =
        hostDeskId !== null && (giver.desk_id === hostDeskId || receiver.desk_id === hostDeskId);

      for (const have of giver.haves) {
        for (const want of receiver.wants) {
          // The ceiling is enforced per candidate leg, not per desk pair: one pair can
          // hold up to 25x25 legs, and overshooting made the cap meaningless (520 > 500).
          if (validEdges.length >= maxCandidateEdges) {
            edgesTruncated = true;
            break;
          }
          // Only exact key + type matches are candidates (edge semantics).
          if (have.canonical_key !== want.canonical_key) continue;
          if (have.item_type !== want.item_type) continue;
          evaluatedPairs += 1;

          const edgeId = makeEdgeId(giver.desk_id, receiver.desk_id, have.item_id, want.want_id);

          // 2. condition: largest applicable minimum wins.
          const requiredCondition = Math.max(
            want.min_condition,
            involvesHost ? local.min_condition : 0,
          );
          const conditionPass = have.condition_tier >= requiredCondition;

          // 3. pickup window: largest applicable minimum wins.
          const overlap = computeWindowOverlap(
            giver.rules && giver.rules.pickup_windows,
            receiver.rules && receiver.rules.pickup_windows,
          );
          const requiredOverlap = Math.max(
            (giver.rules && giver.rules.min_overlap_minutes) || 0,
            (receiver.rules && receiver.rules.min_overlap_minutes) || 0,
            want.min_overlap_minutes || 0,
            configMinOverlap,
            involvesHost ? local.min_overlap_minutes : 0,
          );
          const overlapPass = overlap.maxOverlapMinutes >= requiredOverlap;

          // 4. distance: smallest applicable limit wins.
          const giverMax = have.max_distance_km ?? (giver.rules && giver.rules.max_distance_km) ?? Infinity;
          const receiverMax = want.max_distance_km ?? (receiver.rules && receiver.rules.max_distance_km) ?? Infinity;
          const distanceLimits = [giverMax, receiverMax];
          if (involvesHost && local.max_distance_km !== null) distanceLimits.push(local.max_distance_km);
          const maxDistance = Math.min(...distanceLimits);
          const distanceKm = haversineKm(
            giver.zone.lat,
            giver.zone.lon,
            receiver.zone.lat,
            receiver.zone.lon,
          );
          const distancePass = distanceKm <= maxDistance;

          // 5. blocked desks / excluded keys apply to the whole ring.
          const blocked =
            local.blocked_desk_ids.includes(giver.desk_id) ||
            local.blocked_desk_ids.includes(receiver.desk_id) ||
            local.excluded_canonical_keys.includes(have.canonical_key);
          const blockedPass = !blocked;

          const checks = {
            item_match: {
              pass: true,
              detail: `${have.canonical_key} (${have.item_type})`,
            },
            condition_tier: {
              pass: conditionPass,
              required: requiredCondition,
              actual: have.condition_tier,
            },
            pickup_window: {
              pass: overlapPass,
              required: requiredOverlap,
              actual: overlap.maxOverlapMinutes,
            },
            distance: {
              pass: distancePass,
              limit: Number.isFinite(maxDistance) ? roundKm(maxDistance, 3) : null,
              actual: roundKm(distanceKm, 3),
            },
            not_blocked: { pass: blockedPass },
          };

          const failed = Object.entries(checks)
            .filter(([, c]) => !c.pass)
            .map(([name]) => name);

          if (failed.length === 0) {
            validEdges.push({
              edge_id: edgeId,
              from_desk: giver.desk_id,
              to_desk: receiver.desk_id,
              item_id: have.item_id,
              want_id: want.want_id,
              canonical_key: have.canonical_key,
              item_type: have.item_type,
              title: have.title,
              condition_tier: have.condition_tier,
              min_condition: requiredCondition,
              distance_km: distanceKm,
              // 1 decimal place: the spec quotes legs as ~1.0 / ~0.9 / ~1.4 km.
              // Comparisons always use the exact float in distance_km, never this value.
              distance_km_display: roundKm(distanceKm, 1),
              overlap_minutes: overlap.maxOverlapMinutes,
              best_slot: overlap.bestSlot,
              all_overlaps: overlap.allOverlaps,
              checks,
            });
          } else {
            const rejection = {
              edge_id: edgeId,
              from_desk: giver.desk_id,
              to_desk: receiver.desk_id,
              item_id: have.item_id,
              want_id: want.want_id,
              canonical_key: have.canonical_key,
              title: have.title,
              failed_checks: failed,
              checks,
            };
            rejectedEdges.push(rejection);
            edgeDiagnostics.push({
              ...rejection,
              reasons: failed.map((name) => {
                if (name === 'condition_tier') {
                  return `Condition ${checks.condition_tier.actual} < required ${checks.condition_tier.required}`;
                }
                if (name === 'pickup_window') {
                  return `Overlap ${checks.pickup_window.actual} min < required ${checks.pickup_window.required} min`;
                }
                if (name === 'distance') {
                  return `Distance ${checks.distance.actual} km > limit ${checks.distance.limit} km`;
                }
                if (name === 'not_blocked') return 'Desk blocked or canonical key excluded by private limits';
                return name;
              }),
            });
          }
        }
        if (edgesTruncated) break;
      }
      if (edgesTruncated) break;
    }
    if (edgesTruncated) break;
  }

  validEdges.sort((a, b) => compareStrings(a.edge_id, b.edge_id));
  rejectedEdges.sort((a, b) => compareStrings(a.edge_id, b.edge_id));
  edgeDiagnostics.sort((a, b) => compareStrings(a.edge_id, b.edge_id));

  return {
    validEdges,
    rejectedEdges,
    edgeDiagnostics,
    stats: {
      evaluatedPairs,
      validEdges: validEdges.length,
      rejectedEdges: rejectedEdges.length,
      desksConsidered: uniqueDesks.length,
      duplicateDeskIds,
      candidateEdgesTruncated: edgesTruncated,
      maxCandidateEdges,
    },
  };
}

/** Canonical rotation key of a cycle's edge ids (ring identity). */
export function canonicalEdgeKey(edges) {
  const ids = edges.map((e) => e.edge_id);
  const n = ids.length;
  let best = null;
  for (let i = 0; i < n; i += 1) {
    const rotation = [];
    for (let j = 0; j < n; j += 1) rotation.push(ids[(i + j) % n]);
    const key = rotation.join('|');
    if (best === null || key < best) best = key;
  }
  return best || '';
}

function rotateEdgesToSmallestDesk(edges) {
  let smallestIndex = 0;
  for (let i = 1; i < edges.length; i += 1) {
    if (edges[i].from_desk < edges[smallestIndex].from_desk) smallestIndex = i;
  }
  const rotated = [];
  for (let i = 0; i < edges.length; i += 1) rotated.push(edges[(smallestIndex + i) % edges.length]);
  return rotated;
}

function intersectSlots(slots) {
  if (slots.length === 0) return { minutes: 0, slot: null };
  let current = slots[0].best_slot
    ? [{ start: slots[0].best_slot.startUtcMin, end: slots[0].best_slot.endUtcMin }]
    : [];
  for (let i = 1; i < slots.length; i += 1) {
    const slot = slots[i].best_slot;
    if (!slot) return { minutes: 0, slot: null };
    const next = [{ start: slot.startUtcMin, end: slot.endUtcMin }];
    current = intersectIntervalLists(mergeIntervals(current), mergeIntervals(next));
    if (current.length === 0) return { minutes: 0, slot: null };
  }
  let best = null;
  for (const interval of current) {
    if (!best || interval.duration > best.duration) best = interval;
  }
  return best
    ? { minutes: best.duration, slot: { startUtcMin: best.start, endUtcMin: best.end, duration: best.duration } }
    : { minutes: 0, slot: null };
}

function buildRing(edges) {
  const ordered = rotateEdgesToSmallestDesk(edges);
  const deskCycle = ordered.map((e) => e.from_desk);
  const hopCount = ordered.length;
  const bottleneck = ordered.reduce((min, e) => Math.min(min, e.overlap_minutes), Infinity);
  const totalDistance = ordered.reduce((sum, e) => sum + e.distance_km, 0);
  const shared = intersectSlots(ordered);
  return {
    ring_id: canonicalEdgeKey(ordered),
    desk_cycle: deskCycle,
    desk_cycle_display: deskCycle.join(' -> '),
    hop_count: hopCount,
    edges: ordered,
    edge_ids: ordered.map((e) => e.edge_id),
    bottleneck_overlap_minutes: Number.isFinite(bottleneck) ? bottleneck : 0,
    total_distance_km: totalDistance,
    total_distance_km_display: roundKm(totalDistance, 1),
    shared_slot_overlap: shared,
  };
}

/**
 * Bounded DFS enumeration of simple directed cycles (no repeated desk).
 *
 * @param {Array} validEdges
 * @param {object} options
 * @returns {{rings:Array, twoWayExists:boolean, stats:object}}
 */
export function findSwapRings(validEdges, options = {}) {
  const edges = Array.isArray(validEdges) ? validEdges : [];
  const minHops = Number.isFinite(options.minHops) ? options.minHops : 2;
  const maxHops = Number.isFinite(options.maxHops) ? options.maxHops : 4;
  const maxRings = Number.isFinite(options.maxRings) ? options.maxRings : 25;
  const maxSteps = Number.isFinite(options.maxSteps) ? options.maxSteps : 200000;
  const anchorDeskId = typeof options.anchorDeskId === 'string' ? options.anchorDeskId : null;

  const adjacency = new Map();
  const deskIdSet = new Set();
  const sortedEdges = [...edges].sort((a, b) => compareStrings(a.edge_id, b.edge_id));
  for (const edge of sortedEdges) {
    if (!edge || typeof edge.from_desk !== 'string' || typeof edge.to_desk !== 'string') continue;
    if (edge.from_desk === edge.to_desk) continue; // self-loop guard
    deskIdSet.add(edge.from_desk);
    deskIdSet.add(edge.to_desk);
    if (!adjacency.has(edge.from_desk)) adjacency.set(edge.from_desk, []);
    adjacency.get(edge.from_desk).push(edge);
  }
  const deskIds = [...deskIdSet].sort(compareStrings);

  const ringsById = new Map();
  let steps = 0;
  let budget = 0;
  let truncated = false;
  let truncationReason = null;

  // Bounded memory: in a dense graph the number of distinct rings dwarfs anything
  // a person could review, and holding all of them is what exhausts the heap.
  const MAX_TRACKED_RINGS = 5000;

  for (const start of deskIds) {
    if (truncated) break;
    const visited = new Set([start]);
    const path = [];

    const visit = (node) => {
      if (truncated) return;
      steps += 1;
      const outgoing = adjacency.get(node) || [];
      for (const edge of outgoing) {
        // maxSteps budgets EDGE EXAMINATIONS (the unit of work), not node visits.
        // Counting visits alone let each visit scan thousands of outgoing edges:
        // a 12-desk manifest at the schema item maxima exhausted the heap.
        budget += 1;
        if (budget > maxSteps) {
          truncated = true;
          truncationReason = 'max_steps';
          return;
        }
        if (truncated) return;
        if (edge.to_desk === start) {
          const cycleLength = path.length + 1;
          if (cycleLength >= minHops && cycleLength <= maxHops) {
            const cycleEdges = [...path, edge];
            const key = canonicalEdgeKey(cycleEdges);
            if (!ringsById.has(key)) {
              if (ringsById.size >= MAX_TRACKED_RINGS) {
                truncated = true;
                truncationReason = 'ring_cap';
                return;
              }
              ringsById.set(key, buildRing(cycleEdges));
            }
          }
          continue;
        }
        if (visited.has(edge.to_desk)) continue;
        if (edge.to_desk < start) continue; // start must remain the smallest desk id
        if (path.length + 1 >= maxHops) continue; // closing would exceed maxHops
        visited.add(edge.to_desk);
        path.push(edge);
        visit(edge.to_desk);
        path.pop();
        visited.delete(edge.to_desk);
      }
    };

    visit(start);
  }

  let rings = [...ringsById.values()];
  if (anchorDeskId !== null) {
    rings = rings.filter((ring) => ring.desk_cycle.includes(anchorDeskId));
  }

  rings.sort((a, b) => {
    if (a.hop_count !== b.hop_count) return a.hop_count - b.hop_count;
    if (b.bottleneck_overlap_minutes !== a.bottleneck_overlap_minutes) {
      return b.bottleneck_overlap_minutes - a.bottleneck_overlap_minutes;
    }
    if (a.total_distance_km !== b.total_distance_km) return a.total_distance_km - b.total_distance_km;
    return compareStrings(a.desk_cycle.join('->'), b.desk_cycle.join('->'));
  });

  const twoWayExists = rings.some((ring) => ring.hop_count === 2);
  const ranked = rings.slice(0, Math.max(0, maxRings));

  return {
    rings: ranked,
    twoWayExists,
    stats: {
      evaluatedPairs: Number.isFinite(options.evaluatedPairs) ? options.evaluatedPairs : edges.length,
      validEdges: edges.length,
      rejectedEdges: Number.isFinite(options.rejectedEdges) ? options.rejectedEdges : 0,
      truncated,
      truncationReason,
      deskVisits: steps,
      edgeExaminations: budget,
      maxSteps,
      distinctRingsTracked: ringsById.size,
    },
  };
}

/**
 * Effective ring-length ceiling: the smallest max_hops among the host config
 * and every desk in the ring wins.
 */
export function effectiveMaxHops(hostMaxHops, desks) {
  let max = Number.isFinite(hostMaxHops) ? hostMaxHops : 4;
  for (const desk of Array.isArray(desks) ? desks : []) {
    const h = desk && desk.rules && Number.isFinite(desk.rules.max_hops) ? desk.rules.max_hops : null;
    if (h !== null) max = Math.min(max, h);
  }
  return Math.max(2, Math.min(6, Math.round(max)));
}

/** Deterministic stable JSON stringify (sorted object keys). */
export function stableStringify(value) {
  const seen = new WeakSet();
  const serialize = (v) => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (seen.has(v)) return '"[Circular]"';
    seen.add(v);
    if (Array.isArray(v)) {
      const items = v.map((item) => serialize(item));
      seen.delete(v);
      return `[${items.join(',')}]`;
    }
    const keys = Object.keys(v).sort();
    const items = keys
      .filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${serialize(v[k])}`);
    seen.delete(v);
    return `{${items.join(',')}}`;
  };
  return serialize(value);
}
