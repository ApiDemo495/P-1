/**
 * LoopClear — deterministic tradeoff / diagnostic explainer.
 *
 * Zero external calls, zero network, zero randomness. This module only
 * summarises data that the deterministic engine already verified. It can
 * never alter or re-verify a match.
 */

import { formatSlot, roundKm } from './cycle-clear.js';

const HONESTY_NOTES = [
  'Static-site honesty: a GitHub Pages host cannot lock an item globally or prevent double-booking across separate hosts.',
  'commit_swap_leg is a local commitment record and printable meetup slip, not atomic escrow, a binding contract, or a global reservation.',
  'Confirm every leg out-of-band with all participants before travelling to a meetup.',
];

function conditionLabel(tier) {
  if (tier === 1) return 'Fair (1)';
  if (tier === 2) return 'Good (2)';
  if (tier === 3) return 'Like New (3)';
  if (tier === 4) return 'New / Verified Slot (4)';
  return `Tier ${tier}`;
}

/**
 * Build a deterministic, renderable explanation for one closed ring.
 * @param {object} ring result of findSwapRings()
 * @param {object} context { hostDeskId, desksById, hostOffsetMinutes }
 */
export function explainRing(ring, context = {}) {
  if (!ring || !Array.isArray(ring.edges)) {
    return { title: 'No ring', legs: [], tradeoffs: [], honestyNotes: HONESTY_NOTES };
  }
  const hostOffset =
    typeof context.hostOffsetMinutes === 'number' && Number.isFinite(context.hostOffsetMinutes)
      ? context.hostOffsetMinutes
      : 0;
  const desksById = context.desksById || {};

  const legs = ring.edges.map((edge, index) => {
    const fromDesk = desksById[edge.from_desk];
    const toDesk = desksById[edge.to_desk];
    return {
      index: index + 1,
      from_desk: edge.from_desk,
      to_desk: edge.to_desk,
      from_label: fromDesk ? fromDesk.display_name : edge.from_desk,
      to_label: toDesk ? toDesk.display_name : edge.to_desk,
      item_title: edge.title,
      canonical_key: edge.canonical_key,
      condition_tier: edge.condition_tier,
      condition_label: conditionLabel(edge.condition_tier),
      min_condition: edge.min_condition,
      overlap_minutes: edge.overlap_minutes,
      best_slot_display: formatSlot(edge.best_slot, hostOffset),
      distance_km: edge.distance_km_display,
    };
  });

  const shared = ring.shared_slot_overlap || { minutes: 0, slot: null };
  const tradeoffs = [];
  tradeoffs.push(`Ring length: ${ring.hop_count} legs (shorter rings need fewer simultaneous handoffs).`);
  tradeoffs.push(
    `Bottleneck pairwise overlap: ${ring.bottleneck_overlap_minutes} minutes (the tightest leg in the ring).`,
  );
  tradeoffs.push(`Total travel distance: ~${ring.total_distance_km_display} km across ${ring.hop_count} legs.`);
  if (shared.slot) {
    tradeoffs.push(
      `Simultaneous overlap across all legs: ${shared.minutes} minutes (${formatSlot(shared.slot, hostOffset)}).`,
    );
  } else {
    tradeoffs.push('No single simultaneous window covers all legs; each leg still satisfies its own pairwise overlap.');
  }
  tradeoffs.push(
    `Every leg satisfies: largest applicable minimum condition, largest applicable minimum overlap, smallest applicable distance limit.`,
  );

  return {
    title: `Closed ring ${ring.desk_cycle_display} (${ring.hop_count} legs)`,
    hop_count: ring.hop_count,
    bottleneck_overlap_minutes: ring.bottleneck_overlap_minutes,
    total_distance_km_display: ring.total_distance_km_display,
    shared_slot_minutes: shared.minutes,
    legs,
    tradeoffs,
    honestyNotes: HONESTY_NOTES,
    badge: 'Deterministic Rule Summary',
  };
}

/**
 * Group rejected edges into deterministic diagnostic buckets.
 * @param {Array} edgeDiagnostics
 */
export function explainRejections(edgeDiagnostics) {
  const list = Array.isArray(edgeDiagnostics) ? edgeDiagnostics : [];
  const buckets = new Map();
  for (const diagnostic of list) {
    const key = (diagnostic.failed_checks || []).join('+') || 'unknown';
    if (!buckets.has(key)) {
      buckets.set(key, {
        failed_checks: diagnostic.failed_checks || [],
        count: 0,
        examples: [],
      });
    }
    const bucket = buckets.get(key);
    bucket.count += 1;
    if (bucket.examples.length < 5) {
      bucket.examples.push({
        edge_id: diagnostic.edge_id,
        from_desk: diagnostic.from_desk,
        to_desk: diagnostic.to_desk,
        title: diagnostic.title,
        reasons: diagnostic.reasons || [],
      });
    }
  }
  const groups = [...buckets.values()].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.failed_checks.join('+') < b.failed_checks.join('+') ? -1 : 1;
  });
  return {
    badge: 'Deterministic Rule Summary',
    totalRejected: list.length,
    groups,
  };
}

/**
 * Compare all discovered rings and surface practical tradeoffs.
 * @param {Array} rings
 */
export function explainTradeoffs(rings) {
  const list = Array.isArray(rings) ? rings : [];
  if (list.length === 0) {
    return { summary: 'No closed ring satisfied all hard constraints.', picks: [] };
  }
  const shortest = list.reduce((best, ring) => (ring.hop_count < best.hop_count ? ring : best), list[0]);
  const highestOverlap = list.reduce((best, ring) =>
    ring.bottleneck_overlap_minutes > best.bottleneck_overlap_minutes ? ring : best,
  );
  const shortestTravel = list.reduce((best, ring) =>
    ring.total_distance_km < best.total_distance_km ? ring : best,
  );
  const picks = [];
  if (shortest) {
    picks.push({
      kind: 'shortest-hop',
      ring_id: shortest.ring_id,
      desk_cycle_display: shortest.desk_cycle_display,
      detail: `${shortest.hop_count} legs, ${shortest.bottleneck_overlap_minutes} min bottleneck, ~${shortest.total_distance_km_display} km.`,
    });
  }
  if (highestOverlap && highestOverlap.ring_id !== shortest.ring_id) {
    picks.push({
      kind: 'highest-overlap',
      ring_id: highestOverlap.ring_id,
      desk_cycle_display: highestOverlap.desk_cycle_display,
      detail: `${highestOverlap.bottleneck_overlap_minutes} min bottleneck, ${highestOverlap.hop_count} legs.`,
    });
  }
  if (shortestTravel && shortestTravel.ring_id !== shortest.ring_id && shortestTravel.ring_id !== highestOverlap.ring_id) {
    picks.push({
      kind: 'shortest-travel',
      ring_id: shortestTravel.ring_id,
      desk_cycle_display: shortestTravel.desk_cycle_display,
      detail: `~${shortestTravel.total_distance_km_display} km total, ${shortestTravel.hop_count} legs.`,
    });
  }
  return {
    summary: `${list.length} closed ring(s) found. Shortest: ${shortest.desk_cycle_display} (${shortest.hop_count} legs).`,
    picks,
  };
}

/**
 * Full deterministic summary for a completed run.
 */
export function buildRunSummary({ evaluation, ringsResult, hostDeskId, hostOffsetMinutes, desks }) {
  const desksById = {};
  for (const desk of Array.isArray(desks) ? desks : []) {
    if (desk && desk.desk_id) desksById[desk.desk_id] = desk;
  }
  const rings = (ringsResult && Array.isArray(ringsResult.rings) ? ringsResult.rings : []).map((ring) =>
    explainRing(ring, { hostDeskId, desksById, hostOffsetMinutes }),
  );
  return {
    badge: 'Deterministic Rule Summary',
    stats: {
      desks: Object.keys(desksById).length,
      evaluatedPairs: evaluation ? evaluation.stats.evaluatedPairs : 0,
      validEdges: evaluation ? evaluation.stats.validEdges : 0,
      rejectedEdges: evaluation ? evaluation.stats.rejectedEdges : 0,
      rings: rings.length,
      twoWayExists: Boolean(ringsResult && ringsResult.twoWayExists),
      truncated: Boolean(ringsResult && ringsResult.stats.truncated),
      truncationReason: (ringsResult && ringsResult.stats.truncationReason) || null,
      edgeExaminations: ringsResult && Number.isFinite(ringsResult.stats.edgeExaminations)
        ? ringsResult.stats.edgeExaminations
        : 0,
      distinctRingsTracked: ringsResult && Number.isFinite(ringsResult.stats.distinctRingsTracked)
        ? ringsResult.stats.distinctRingsTracked
        : 0,
      candidateEdgesTruncated: Boolean(evaluation && evaluation.stats.candidateEdgesTruncated),
      maxCandidateEdges: evaluation && Number.isFinite(evaluation.stats.maxCandidateEdges)
        ? evaluation.stats.maxCandidateEdges
        : 0,
    },
    rings,
    rejections: explainRejections(evaluation ? evaluation.edgeDiagnostics : []),
    tradeoffs: explainTradeoffs(ringsResult ? ringsResult.rings : []),
    honestyNotes: HONESTY_NOTES,
  };
}

export { conditionLabel, HONESTY_NOTES };
