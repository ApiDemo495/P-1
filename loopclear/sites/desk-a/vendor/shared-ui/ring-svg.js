/**
 * LoopClear — SVG ring graph renderer.
 *
 * All nodes are built with document.createElementNS / setAttribute /
 * textContent. No innerHTML, no inline style attributes.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
let svgSeq = 0;

export function createSvgElement(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) el.setAttribute(key, String(value));
  }
  return el;
}

function truncate(text, max) {
  const value = String(text || '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function hashString(value) {
  let hash = 2166136261;
  const str = String(value);
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Render the swap-ring graph.
 *
 * @param {HTMLElement} container
 * @param {object} opts
 * @param {Array} opts.desks
 * @param {Array} opts.validEdges
 * @param {Array} opts.rejectedEdges
 * @param {Array} opts.rings
 * @param {string} opts.hostDeskId
 * @param {string|null} opts.selectedRingId
 */
export function renderRingGraph(container, opts = {}) {
  if (!container) return;
  container.replaceChildren();

  const desks = Array.isArray(opts.desks) ? opts.desks : [];
  const validEdges = Array.isArray(opts.validEdges) ? opts.validEdges : [];
  const rejectedEdges = Array.isArray(opts.rejectedEdges) ? opts.rejectedEdges : [];
  const rings = Array.isArray(opts.rings) ? opts.rings : [];
  const hostDeskId = opts.hostDeskId || null;

  const deskMap = new Map();
  for (const desk of desks) {
    if (desk && desk.desk_id) deskMap.set(desk.desk_id, desk);
  }
  for (const edge of [...validEdges, ...rejectedEdges]) {
    if (edge.from_desk && !deskMap.has(edge.from_desk)) {
      deskMap.set(edge.from_desk, { desk_id: edge.from_desk, display_name: edge.from_desk });
    }
    if (edge.to_desk && !deskMap.has(edge.to_desk)) {
      deskMap.set(edge.to_desk, { desk_id: edge.to_desk, display_name: edge.to_desk });
    }
  }

  const nodeIds = [...deskMap.keys()].sort();
  if (nodeIds.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = 'No desks loaded yet. Run a scan to draw the ring graph.';
    container.appendChild(empty);
    return;
  }

  const selectedRing =
    rings.find((ring) => ring.ring_id === opts.selectedRingId) ||
    (rings.length === 1 ? rings[0] : null);
  const ringEdgeIds = new Set(selectedRing ? selectedRing.edges.map((e) => e.edge_id) : []);
  const ringDeskOrder = selectedRing ? [...selectedRing.desk_cycle] : [];

  svgSeq += 1;
  const idSuffix = svgSeq;
  const reduceMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const svg = createSvgElement('svg', {
    viewBox: '0 0 640 640',
    class: 'ring-svg',
    role: 'img',
    'aria-label': 'Swap-ring graph showing directed giver-to-receiver legs.',
  });
  if (selectedRing) svg.classList.add('ring-snapped');
  if (reduceMotion) svg.classList.add('reduce-motion');

  const defs = createSvgElement('defs');
  const markerSpecs = [
    ['lc-arrow-valid', 'arrow-valid'],
    ['lc-arrow-rejected', 'arrow-rejected'],
    ['lc-arrow-ring', 'arrow-ring'],
  ];
  for (const [id, cls] of markerSpecs) {
    const marker = createSvgElement('marker', {
      id: `${id}-${idSuffix}`,
      viewBox: '0 0 10 10',
      refX: '9',
      refY: '5',
      markerWidth: '7',
      markerHeight: '7',
      orient: 'auto-start-reverse',
      markerUnits: 'userSpaceOnUse',
    });
    marker.appendChild(createSvgElement('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: cls }));
    defs.appendChild(marker);
  }
  svg.appendChild(defs);

  const center = { x: 320, y: 320 };
  const radius = 232;
  const positions = new Map();
  nodeIds.forEach((deskId, index) => {
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / nodeIds.length;
    positions.set(deskId, {
      x: center.x + radius * Math.cos(angle),
      y: center.y + radius * Math.sin(angle),
    });
  });

  const edgesGroup = createSvgElement('g', { 'aria-hidden': 'true' });

  const drawEdge = (edge, kind) => {
    const from = positions.get(edge.from_desk);
    const to = positions.get(edge.to_desk);
    if (!from || !to) return;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const sx = from.x + ux * 32;
    const sy = from.y + uy * 32;
    const ex = to.x - ux * 40;
    const ey = to.y - uy * 40;
    const mx = (sx + ex) / 2;
    const my = (sy + ey) / 2;
    // Deterministic bend direction keeps bidirectional legs separated.
    const sign = hashString(edge.edge_id) % 2 === 0 ? 1 : -1;
    const bend = Math.min(46, dist * 0.2) * sign;
    const cxp = mx + -uy * bend;
    const cyp = my + ux * bend;
    const d = `M ${sx.toFixed(2)} ${sy.toFixed(2)} Q ${cxp.toFixed(2)} ${cyp.toFixed(2)} ${ex.toFixed(2)} ${ey.toFixed(2)}`;

    const path = createSvgElement('path', { d, class: `edge edge-${kind}`, pathLength: '100' });
    const markerId =
      kind === 'valid'
        ? `lc-arrow-valid-${idSuffix}`
        : kind === 'ring'
          ? `lc-arrow-ring-${idSuffix}`
          : `lc-arrow-rejected-${idSuffix}`;
    path.setAttribute('marker-end', `url(#${markerId})`);

    const ringIndex =
      kind === 'ring' && selectedRing
        ? selectedRing.edges.findIndex((e) => e.edge_id === edge.edge_id)
        : -1;
    if (ringIndex > 0 && !reduceMotion) path.classList.add(`trace-${Math.min(ringIndex, 5)}`);

    const label = createSvgElement('text', {
      x: (0.25 * sx + 0.5 * cxp + 0.25 * ex).toFixed(2),
      y: (0.25 * sy + 0.5 * cyp + 0.25 * ey - 6).toFixed(2),
      class: `edge-item${kind === 'ring' ? ' edge-item-ring' : ''}`,
    });
    label.textContent = truncate(edge.title || edge.canonical_key || '', 22);

    if (kind === 'rejected') {
      const title = createSvgElement('title');
      title.textContent = `Rejected: ${(edge.reasons || edge.failed_checks || []).join('; ')}`;
      path.appendChild(title);
    }

    edgesGroup.appendChild(path);
    edgesGroup.appendChild(label);
  };

  for (const edge of rejectedEdges) drawEdge(edge, 'rejected');
  for (const edge of validEdges) {
    if (ringEdgeIds.has(edge.edge_id)) continue;
    drawEdge(edge, 'valid');
  }
  if (selectedRing) {
    for (const edge of selectedRing.edges) drawEdge(edge, 'ring');
  }
  svg.appendChild(edgesGroup);

  const nodesGroup = createSvgElement('g');
  nodeIds.forEach((deskId) => {
    const pos = positions.get(deskId);
    const desk = deskMap.get(deskId);
    const node = createSvgElement('g', { class: 'node' });
    if (deskId === hostDeskId) node.classList.add('node-host');
    const ringIndex = ringDeskOrder.indexOf(deskId);
    if (ringIndex >= 0) {
      node.classList.add('ring-node');
      if (ringIndex > 0 && !reduceMotion) node.classList.add(`trace-${Math.min(ringIndex, 5)}`);
    }
    node.appendChild(createSvgElement('circle', { cx: pos.x.toFixed(2), cy: pos.y.toFixed(2), r: '30', class: 'node-circle' }));
    const name = createSvgElement('text', { x: pos.x.toFixed(2), y: (pos.y + 48).toFixed(2), class: 'node-label' });
    name.textContent = truncate(desk.display_name || deskId, 20);
    const sub = createSvgElement('text', { x: pos.x.toFixed(2), y: (pos.y + 65).toFixed(2), class: 'node-sublabel' });
    sub.textContent = deskId;
    node.appendChild(name);
    node.appendChild(sub);

    // Keyboard reachable: Tab moves through desks, CSS styles the focus ring,
    // Escape returns focus to the chart. Each node carries a text description so
    // the graph conveys its state without relying on colour or animation.
    const touchesThisDesk = (edge) => edge.from_desk === deskId || edge.to_desk === deskId;
    const zoneLabel = desk && desk.zone && desk.zone.label ? desk.zone.label : 'zone unknown';
    const nodeDescription =
      `${deskId}: ${desk && desk.display_name ? desk.display_name : deskId}. Public zone ${zoneLabel}. ` +
      `Verified legs given: ${validEdges.filter((edge) => edge.from_desk === deskId).length}. ` +
      `Verified legs received: ${validEdges.filter((edge) => edge.to_desk === deskId).length}. ` +
      `Rejected candidate legs: ${rejectedEdges.filter(touchesThisDesk).length}.` +
      (deskId === hostDeskId ? ' This is your own desk.' : '');
    node.setAttribute('tabindex', '0');
    node.setAttribute('role', 'img');
    node.setAttribute('aria-label', nodeDescription);
    const nodeTitle = createSvgElement('title');
    nodeTitle.textContent = nodeDescription;
    node.appendChild(nodeTitle);
    node.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') node.blur();
    });
    nodesGroup.appendChild(node);
  });
  svg.appendChild(nodesGroup);

  const title = createSvgElement('title');
  title.textContent = selectedRing
    ? `Closed ring ${selectedRing.desk_cycle_display}`
    : 'Directed legs: giver to receiver';
  svg.insertBefore(title, svg.firstChild);

  container.appendChild(svg);
}

/**
 * Render a compact HTML legend. Kept separate from the SVG so it stays
 * accessible and localisable.
 */
export function renderGraphLegend(container) {
  if (!container) return;
  container.replaceChildren();
  const items = [
    ['badge--pending', 'Pending Consent', 'dashed slate outline'],
    ['badge--blocked', 'Blocked / Constraint Failed', 'amber dashed arc with reason'],
    ['badge--verified', 'Verified Leg', 'solid teal directional arc'],
    ['badge--ring', 'Closed Ring Snapped', 'emerald/blue pulse tracing the ring'],
    ['badge--committed', 'Committed Slip', 'locked slate-green badge'],
  ];
  const list = document.createElement('ul');
  list.className = 'graph-legend';
  for (const [cls, label, desc] of items) {
    const item = document.createElement('li');
    item.className = 'row';
    const badge = document.createElement('span');
    badge.className = `badge ${cls}`;
    badge.textContent = label;
    const text = document.createElement('span');
    text.className = 'muted small';
    text.textContent = desc;
    item.appendChild(badge);
    item.appendChild(text);
    list.appendChild(item);
  }
  container.appendChild(list);
}
