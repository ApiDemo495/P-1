// LoopClear — deterministic tradeoff/diagnostic explainer.
// Pure ES module: zero network, zero LLM, zero randomness.
// Summarizes ONLY the verified JSON produced by cycle-clear.js.

import { formatOverlapSlot } from './cycle-clear.js';

export const CONDITION_LABELS = { 1: 'Fair', 2: 'Good', 3: 'Like New', 4: 'New / Verified Slot' };

/**
 * Explain why a ring closed and what tradeoffs it involves.
 * @param {object} ring ring object from findSwapRings
 * @param {object} [opts] {hostUtcOffset: string}
 * @returns {{title:string, summary:string, lines:string[], tradeoffs:string[]}}
 */
export function explainRing(ring, opts = {}) {
  const hostUtcOffset = opts.hostUtcOffset || '+00:00';
  const lines = [];
  const tradeoffs = [];

  lines.push(`Ring of ${ring.hops} legs: ${ring.desks.join(' → ')} → ${ring.desks[0]}`);
  for (const e of ring.edges) {
    const slot = formatOverlapSlot(e.best_slot, hostUtcOffset);
    lines.push(
      `${e.from_desk} → ${e.to_desk}: gives "${e.title}" (condition ${e.condition_tier} ${CONDITION_LABELS[e.condition_tier] || ''}, required ≥ ${e.min_condition}), ` +
        `pairwise overlap ${e.overlap_minutes} min (${slot}), distance ${e.distance_km} km`,
    );
  }
  lines.push(`Bottleneck pairwise overlap: ${ring.bottleneck_overlap_minutes} min (the tightest leg sets the meetup window).`);
  lines.push(`Total ring travel distance: ${ring.total_distance_km} km (sum of all legs).`);
  if (ring.shared_slot) {
    const slot = formatOverlapSlot(ring.shared_slot, hostUtcOffset);
    lines.push(`Simultaneous overlap across ALL legs: ${ring.shared_slot_overlap_minutes} min (${slot}). This is tradeoff metadata only — the hard requirement is pairwise overlap per leg.`);
  } else {
    lines.push('Simultaneous overlap across all legs: none (legs meet at different times; coordinate each handoff separately).');
  }

  if (ring.hops === 2) tradeoffs.push('Shortest possible ring (2-way): fewest handoffs, but 2-way matches are rare in this network.');
  else if (ring.hops === 3) tradeoffs.push('3-way ring: one extra handoff versus a 2-way swap, but far more likely to close in a small community.');
  else tradeoffs.push(`${ring.hops}-way ring: more participants to coordinate; confirm every leg out-of-band before traveling.`);

  if (ring.shared_slot_overlap_minutes >= ring.bottleneck_overlap_minutes && ring.shared_slot_overlap_minutes > 0) {
    tradeoffs.push('All legs share a common window: a single synchronized meetup is possible.');
  } else if (ring.shared_slot_overlap_minutes === 0) {
    tradeoffs.push('No single window fits all legs: plan sequential handoffs (each leg has its own pairwise window above).');
  } else {
    tradeoffs.push(`Common window (${ring.shared_slot_overlap_minutes} min) is tighter than the bottleneck leg (${ring.bottleneck_overlap_minutes} min): pairwise windows are the hard constraint; the common window is a convenience.`);
  }
  tradeoffs.push(`Travel cost: ${ring.total_distance_km} km total. Prefer a ring with smaller total distance if two rings have the same hop count and bottleneck.`);

  return {
    title: 'Deterministic Rule Summary',
    summary: `Verified ${ring.hops}-way closed ring with bottleneck overlap ${ring.bottleneck_overlap_minutes} min and total distance ${ring.total_distance_km} km.`,
    lines,
    tradeoffs,
  };
}

/**
 * Explain why candidate edges were rejected (one line per failed check).
 * @param {Array} rejectedEdges rejected edge objects from evaluateCandidateEdges
 * @param {number} [limit=20]
 * @returns {string[]}
 */
export function explainRejectedEdges(rejectedEdges, limit = 20) {
  const lines = [];
  for (const e of rejectedEdges.slice(0, limit)) {
    const failed = e.checks.filter((c) => !c.pass);
    const reasons = failed.map((c) => `${c.id}: ${c.detail}`).join('; ');
    lines.push(`${e.from_desk} ⇢ ${e.to_desk} ("${e.title}"): REJECTED — ${reasons}`);
  }
  if (rejectedEdges.length > limit) {
    lines.push(`…and ${rejectedEdges.length - limit} more rejected candidate(s).`);
  }
  return lines;
}

/**
 * One-line verdict for a single edge's checks.
 * @returns {string}
 */
export function explainEdgeChecks(edge) {
  if (edge.checks.every((c) => c.pass)) return `${edge.edge_id}: VALID (all 5 hard checks passed)`;
  const failed = edge.checks.filter((c) => !c.pass).map((c) => c.id);
  return `${edge.edge_id}: REJECTED (${failed.join(', ')})`;
}
