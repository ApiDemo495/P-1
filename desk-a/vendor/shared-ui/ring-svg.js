// LoopClear — SVG ring graph renderer.
// Built exclusively with createElementNS + textContent + setAttribute.
// No raw-HTML injection anywhere. Reduced-motion aware.

import { formatOverlapSlot } from '../engine/cycle-clear.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== null) node.textContent = text;
  return node;
}

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Render the swap graph into a container.
 * @param {HTMLElement} container
 * @param {object} data
 * @param {Array} data.desks validated manifests (host first is fine)
 * @param {Array} data.validEdges
 * @param {Array} data.rejectedEdges
 * @param {string} data.hostDeskId
 * @param {object|null} data.selectedRing ring to highlight (or null)
 * @param {string} data.hostUtcOffset e.g. "+05:30" for slot labels
 * @param {Function|null} data.onRejectedClick callback(edge) for reason badges
 */
export function renderRingGraph(container, data) {
  container.textContent = '';
  const desks = data.desks || [];
  if (desks.length === 0) {
    const p = document.createElement('p');
    p.textContent = 'No desks loaded yet. Run a scan to build the graph.';
    container.appendChild(p);
    return;
  }

  const W = 640;
  const H = 420;
  const cx = W / 2;
  const cy = H / 2;
  const R = Math.min(W, H) / 2 - 70;
  const positions = new Map();
  desks.forEach((d, i) => {
    const angle = desks.length === 1 ? -Math.PI / 2 : (i / desks.length) * Math.PI * 2 - Math.PI / 2;
    positions.set(d.desk_id, { x: cx + R * Math.cos(angle), y: cy + R * Math.sin(angle) });
  });

  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Swap ring graph' });
  svg.setAttribute('class', 'graph-svg');

  // Arrowhead marker (verified teal).
  const defs = el('defs');
  const marker = el('marker', {
    id: 'arrow-teal', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse',
  });
  marker.appendChild(el('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: '#0e7c6b' }));
  defs.appendChild(marker);
  const markerRed = el('marker', {
    id: 'arrow-red', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse',
  });
  markerRed.appendChild(el('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: '#b91c1c' }));
  defs.appendChild(markerRed);
  svg.appendChild(defs);

  const selectedIds = new Set((data.selectedRing?.edges || []).map((e) => e.edge_id));

  function drawEdge(edge, kind) {
    const from = positions.get(edge.from_desk);
    const to = positions.get(edge.to_desk);
    if (!from || !to) return;
    // Curved arc: quadratic Bézier with control point pushed outward from center.
    const mx = (from.x + to.x) / 2;
    const my = (from.y + to.y) / 2;
    const dx = mx - cx;
    const dy = my - cy;
    const len = Math.hypot(dx, dy) || 1;
    const bend = 0.35;
    const ctrlX = mx + (dx / len) * bend * 40;
    const ctrlY = my + (dy / len) * bend * 40;
    // Shorten the path so the arrowhead stops at the node circle edge.
    const cls = kind === 'verified' ? 'edge-verified' : kind === 'rejected' ? 'edge-rejected' : 'edge-pending';
    const path = el('path', {
      d: `M ${from.x} ${from.y} Q ${ctrlX} ${ctrlY} ${to.x} ${to.y}`,
      class: cls,
      'marker-end': kind === 'rejected' ? 'url(#arrow-red)' : 'url(#arrow-teal)',
    });
    if (kind === 'verified' && data.selectedRing && !selectedIds.has(edge.edge_id)) {
      path.setAttribute('opacity', '0.35');
    }
    svg.appendChild(path);

    const labelText =
      kind === 'verified'
        ? `${edge.overlap_minutes} min · ${edge.distance_km} km`
        : kind === 'rejected'
          ? rejectedReason(edge)
          : '';
    if (labelText) {
      const t = el('text', { x: ctrlX, y: ctrlY - 6, class: 'edge-label', 'text-anchor': 'middle' }, labelText);
      svg.appendChild(t);
    }
    if (kind === 'rejected' && typeof data.onRejectedClick === 'function') {
      // Clickable reason badge (keyboard accessible via <g tabindex="0" role="button">).
      const g = el('g', { tabindex: '0', role: 'button', 'aria-label': `Why was ${edge.from_desk} to ${edge.to_desk} rejected?` });
      const badge = el('text', { x: ctrlX, y: ctrlY + 16, class: 'edge-label', 'text-anchor': 'middle' }, 'ⓘ reason');
      g.appendChild(badge);
      g.addEventListener('click', () => data.onRejectedClick(edge));
      g.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          data.onRejectedClick(edge);
        }
      });
      svg.appendChild(g);
    }
  }

  for (const e of data.rejectedEdges || []) drawEdge(e, 'rejected');
  for (const e of data.validEdges || []) drawEdge(e, 'verified');

  // Nodes on top.
  for (const d of desks) {
    const pos = positions.get(d.desk_id);
    const isHost = d.desk_id === data.hostDeskId;
    const g = el('g', { tabindex: '0', role: 'img', 'aria-label': `${d.display_name} (${d.desk_id})${isHost ? ' — this desk' : ''}` });
    g.appendChild(el('circle', { cx: pos.x, cy: pos.y, r: 34, class: isHost ? 'node-circle-host' : 'node-circle' }));
    g.appendChild(el('text', { x: pos.x, y: pos.y - 2, class: 'node-label', 'text-anchor': 'middle' }, d.desk_id));
    g.appendChild(el('text', { x: pos.x, y: pos.y + 14, class: 'edge-label', 'text-anchor': 'middle' }, d.zone.label));
    svg.appendChild(g);
  }

  container.appendChild(svg);

  // Legend (text labels — status never by color alone).
  const legend = document.createElement('div');
  legend.setAttribute('class', 'graph-legend');
  const items = [
    ['Verified Leg', 'Solid teal directional arc with arrowhead.'],
    ['Blocked / Constraint Failed', 'Dashed red arc with clickable ⓘ reason badge.'],
    ['Pending Consent', 'Dashed slate outline (desk not yet scanned).'],
  ];
  for (const [label, desc] of items) {
    const p = document.createElement('p');
    p.setAttribute('class', 'muted');
    const strong = document.createElement('strong');
    strong.textContent = label;
    p.appendChild(strong);
    p.appendChild(document.createTextNode(` — ${desc}`));
    legend.appendChild(p);
  }
  if (data.selectedRing) {
    const p = document.createElement('p');
    const slot = formatOverlapSlot(data.selectedRing.shared_slot, data.hostUtcOffset || '+00:00');
    p.textContent = `Highlighted ring: ${data.selectedRing.desks.join(' → ')} → ${data.selectedRing.desks[0]}. Bottleneck ${data.selectedRing.bottleneck_overlap_minutes} min; total ${data.selectedRing.total_distance_km} km; common window ${slot}.`;
    legend.appendChild(p);
  }
  container.appendChild(legend);

  // Snap-closed animation: synchronized pulse tracing the ring, then lock-in.
  if (data.selectedRing && !prefersReducedMotion()) {
    svg.classList.add('ring-snapped');
    window.setTimeout(() => svg.classList.remove('ring-snapped'), 2600);
  }
}

function rejectedReason(edge) {
  const failed = (edge.checks || []).filter((c) => !c.pass);
  if (failed.length === 0) return 'rejected';
  const first = failed[0];
  if (first.id === 'condition_tier') {
    return `Condition ${edge.condition_tier} < ${edge.min_condition}`;
  }
  if (first.id === 'pickup_window') return `Overlap ${edge.overlap_minutes} min too short`;
  if (first.id === 'distance') return `Too far (${edge.distance_km} km)`;
  if (first.id === 'not_blocked') return 'Blocked by private limits';
  return first.id;
}
