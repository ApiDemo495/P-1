/**
 * LoopClear — per-desk application controller.
 *
 * Loads only the host desk's own config/manifest on initial load (or local
 * fixtures in Offline Preview), then discovers allowed peers one at a time
 * behind explicit visitor consent. All DOM construction uses createElement,
 * createElementNS, textContent and setAttribute — never innerHTML.
 */

import {
  evaluateCandidateEdges,
  findSwapRings,
  effectiveMaxHops,
  formatSlot,
  formatOffset,
  parseUtcOffset,
} from '../engine/cycle-clear.js';
import {
  validateDeskConfig,
  validateManifest,
  validatePrivateLimits,
  parsePeerJson,
} from '../engine/schema-validator.js';
import { buildRunSummary, explainRing as explainRingDetails, explainTradeoffs } from '../engine/explainer.js';
import { renderRingGraph, renderGraphLegend } from './ring-svg.js';
import {
  openCommitModal,
  createSlipElement,
  loadCommitments,
  clearCommitments,
  findCommitmentByRing,
  recordCommitment as recordCommitmentShared,
} from './commit-slip.js';
import { getDemoManifest, getDemoConfig } from './demo-fixtures.js';

/* ------------------------------------------------------------------ */
/* small DOM helpers                                                   */
/* ------------------------------------------------------------------ */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clear(node) {
  if (node) node.replaceChildren();
}

function isLocalHostname(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '';
}

function formatWindow(window) {
  const offset = parseUtcOffset(window.utc_offset);
  const sign = offset === null ? '' : ` UTC${formatOffset(offset)}`;
  return `${window.day} ${window.start}-${window.end}${sign}`;
}

// The peer fetch lives in engine/peer-fetch.js so the action bridge (which has no page)
// can use the same hardened fetch. Re-exported here for the pages and tests that import it
// from the flow module.
import { fetchPeerManifest } from '../engine/peer-fetch.js';

export { fetchPeerManifest };

/* ------------------------------------------------------------------ */
/* hardened same-origin bootstrap                                      */
/* ------------------------------------------------------------------ */

async function fetchOwnJson(path) {
  const response = await fetch(path, {
    method: 'GET',
    mode: 'same-origin',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`);
  const contentType = response.headers.get('content-type') || '';
  if (!/application\/json/i.test(contentType)) {
    throw new Error(`Expected application/json from ${path}, got "${contentType}"`);
  }
  const text = await response.text();
  const parsed = parsePeerJson(text, { maxBytes: 262144 });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.data;
}

/* ------------------------------------------------------------------ */
/* app state                                                           */
/* ------------------------------------------------------------------ */

// Guarded so this module can also be imported by the Node test runner.
const hasDom = typeof document !== 'undefined' && typeof window !== 'undefined';
const deskId = hasDom
  ? (document.querySelector('meta[name="loopclear-desk-id"]') || {}).content || ''
  : '';
const hostname = hasDom ? window.location.hostname : '';
const pageProtocol = hasDom ? window.location.protocol : 'https:';
// GitHub Pages always serves https:, so a page loaded over plain http: cannot be
// a production node: it is the local multi-origin dev harness. This is the only
// way http: peer origins are ever accepted.
const devMode = isLocalHostname(hostname) || pageProtocol === 'http:';
const demoToggle = hasDom ? document.getElementById('demo-toggle') : null;
const demoFromQuery = hasDom ? new URLSearchParams(window.location.search).has('demo') : false;
if (demoToggle && demoFromQuery) demoToggle.checked = true;

// Result-area warning notices, keyed so each render pass shows exactly the ones whose
// condition currently holds and deletes the rest. Without that sweep a stale "your limits
// were dropped" warning would keep alarming the visitor after the limits were fixed.
const NOTICE_IDS = [
  'duplicate-desk-notice',
  'edge-cap-notice',
  'search-truncated-notice',
  'limits-problem-notice',
  'limits-noop-notice',
];

const state = {
  config: null,
  manifest: null,
  desks: [],
  audit: [],
  scanning: false,
  // Bumped by every operation that changes what the page shows or stores, so an agent
  // (or another tab) can detect that state moved underneath it and refuse a stale write.
  version: 0,
  results: null,
  demo: Boolean(demoToggle && demoToggle.checked),
  // Engine ceilings. Kept on state so a developer (and tests/browser-flow.test.mjs) can
  // lower them and watch the partial-results notices render from the real code path.
  search: { maxSteps: 200000, maxCandidateEdges: 20000 },
  // Set by readPrivateLimits() when stored limits are unusable, and by analyze() when
  // limits match nothing in the loaded data.
  limitsProblem: null,
  ineffectiveLimits: { blocked: [], excluded: [] },
};

// The host desk's UTC offset, used for every meetup-time display. A desk may publish
// windows with different offsets, so take the most common one; ties resolve to the
// earliest window, which keeps the display stable across runs.
const hostOffsetMinutes = () => {
  const windows = state.manifest && state.manifest.rules ? state.manifest.rules.pickup_windows : [];
  const counts = new Map();
  for (const window of windows) {
    const offset = parseUtcOffset(window.utc_offset);
    if (offset === null) continue;
    counts.set(offset, (counts.get(offset) || 0) + 1);
  }
  if (counts.size === 0) return 0;
  let best = null;
  let bestCount = -1;
  for (const window of windows) {
    const offset = parseUtcOffset(window.utc_offset);
    if (offset === null) continue;
    const count = counts.get(offset);
    if (count > bestCount) {
      bestCount = count;
      best = offset;
    }
  }
  return best === null ? 0 : best;
};

/* ------------------------------------------------------------------ */
/* private limits (sessionStorage by default; opt-in localStorage)      */
/* ------------------------------------------------------------------ */

const limitsKey = () => `loopclear:${deskId}:private-limits`;
const limitsModeKey = () => `loopclear:${deskId}:limits-storage-mode`;

function limitsStore(mode) {
  const useLocal = mode === 'local';
  return useLocal ? window.localStorage : window.sessionStorage;
}

// Private limits are a visitor control: if stored values cannot be used, the scan
// silently widens what the visitor asked to hide. That must never be invisible, so every
// failure records a human-readable reason in state.limitsProblem, which renderResults()
// prints above the summary.
function readPrivateLimits() {
  state.limitsProblem = null;
  let raw = null;
  try {
    const mode = window.localStorage.getItem(limitsModeKey()) === 'local' ? 'local' : 'session';
    raw = limitsStore(mode).getItem(limitsKey());
  } catch {
    state.limitsProblem =
      'Stored private limits could not be read from this browser, so this scan applied no private limits.';
    return null;
  }
  if (!raw) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    state.limitsProblem =
      'Stored private limits are not readable data (truncated or hand-edited), so this scan applied no private limits.';
    return null;
  }
  const result = validatePrivateLimits(parsed);
  if (!result.ok) {
    const codes = [...new Set(result.errors.map((e) => e.code))].join(', ');
    state.limitsProblem =
      `Stored private limits were rejected (${codes}) and are NOT in effect: this scan applied no ` +
      'private limits. Correct the values in the Private deal limits form and save again.';
    return null;
  }
  return result.data;
}

function persistPrivateLimits(data, mode) {
  const json = JSON.stringify(data);
  const target = limitsStore(mode);
  const other = mode === 'local' ? window.sessionStorage : window.localStorage;
  try {
    other.removeItem(limitsKey());
  } catch {
    /* ignore */
  }
  target.setItem(limitsKey(), json);
  // The storage-mode flag itself must not leak into localStorage before the
  // visitor opts in: session mode keeps the whole footprint in sessionStorage.
  try {
    if (mode === 'local') window.localStorage.setItem(limitsModeKey(), 'local');
    else window.localStorage.removeItem(limitsModeKey());
  } catch {
    /* ignore */
  }
}

function engineLimitsFromPrivate(data) {
  if (!data) {
    return { max_distance_km: null, min_condition: 0, min_overlap_minutes: 0, blocked_desk_ids: [], excluded_canonical_keys: [] };
  }
  return {
    max_distance_km: data.private_max_distance_km,
    min_condition: data.private_min_condition_tier || 0,
    min_overlap_minutes: data.private_min_overlap_minutes || 0,
    blocked_desk_ids: data.blocked_desk_ids || [],
    excluded_canonical_keys: data.excluded_canonical_keys || [],
  };
}

function readLimitsForm() {
  const maxDistanceRaw = document.getElementById('pl-max-distance').value.trim();
  const minConditionRaw = document.getElementById('pl-min-condition').value;
  const minOverlapRaw = document.getElementById('pl-min-overlap').value.trim();
  const blockedRaw = document.getElementById('pl-blocked').value;
  const excludedRaw = document.getElementById('pl-excluded').value;
  return {
    private_max_distance_km: maxDistanceRaw === '' ? null : Number(maxDistanceRaw),
    private_min_condition_tier: minConditionRaw === '' ? null : Number(minConditionRaw),
    private_min_overlap_minutes: minOverlapRaw === '' ? null : Number(minOverlapRaw),
    blocked_desk_ids: blockedRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    excluded_canonical_keys: excludedRaw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  };
}

function writeLimitsForm(data) {
  document.getElementById('pl-max-distance').value = data.private_max_distance_km === null ? '' : String(data.private_max_distance_km);
  document.getElementById('pl-min-condition').value = data.private_min_condition_tier === null ? '' : String(data.private_min_condition_tier);
  document.getElementById('pl-min-overlap').value = data.private_min_overlap_minutes === null ? '' : String(data.private_min_overlap_minutes);
  document.getElementById('pl-blocked').value = (data.blocked_desk_ids || []).join(', ');
  document.getElementById('pl-excluded').value = (data.excluded_canonical_keys || []).join(', ');
}

function currentLimitsMode() {
  const toggle = document.getElementById('pl-storage-toggle');
  return toggle && toggle.checked ? 'local' : 'session';
}

function saveLimitsFromForm() {
  const form = readLimitsForm();
  const result = validatePrivateLimits(form);
  const status = document.getElementById('pl-status');
  if (!result.ok) {
    status.textContent = `Limits not saved: ${result.errors.map((e) => e.message).join(' ')}`;
    return;
  }
  persistPrivateLimits(result.data, currentLimitsMode());
  status.textContent = currentLimitsMode() === 'local'
    ? 'Private limits saved in localStorage (this browser only).'
    : 'Private limits saved in sessionStorage (this tab only).';
}

function clearAllLocalData() {
  const warning =
    'Clear all local data for this desk? This erases your private deal limits AND every local commitment slip stored by this browser. ' +
    'It cannot be undone.';
  if (!window.confirm(warning)) return;
  try {
    window.localStorage.removeItem(limitsKey());
    window.sessionStorage.removeItem(limitsKey());
    window.localStorage.removeItem(limitsModeKey());
    clearCommitments(deskId, false);
    clearCommitments(deskId, true);
  } catch {
    /* ignore */
  }
  writeLimitsForm({ private_max_distance_km: null, private_min_condition_tier: null, private_min_overlap_minutes: null, blocked_desk_ids: [], excluded_canonical_keys: [] });
  document.getElementById('pl-status').textContent = 'Local data cleared.';
  renderCommitments();
}

/* ------------------------------------------------------------------ */
/* audit log                                                           */
/* ------------------------------------------------------------------ */

function addAudit(entry) {
  state.audit.push(entry);
  renderAudit();
}

function renderAudit() {
  const log = document.getElementById('audit-log');
  if (!log) return;
  clear(log);
  if (state.audit.length === 0) {
    const item = el('li', 'muted small', 'No peer requests yet. Zero cross-origin requests have been made.');
    log.appendChild(item);
    return;
  }
  for (const entry of state.audit) {
    const row = el('li', `audit-row audit-row--${entry.decisionClass}`);
    const time = el('span', 'audit-row__time', entry.time);
    const decision = el('span', 'audit-row__decision', entry.decision);
    const detail = el('span', 'audit-row__detail', entry.detail);
    row.appendChild(time);
    row.appendChild(decision);
    row.appendChild(detail);
    log.appendChild(row);
  }
}

/* ------------------------------------------------------------------ */
/* consent card                                                        */
/* ------------------------------------------------------------------ */

function buildPeerUrl(peer) {
  try {
    const url = new URL(peer.manifest_path, peer.origin);
    return url.href;
  } catch {
    return null;
  }
}

function createConsentCard({ peer, url, demo, allowlisted }) {
  const element = el('div', 'consent-card');
  element.setAttribute('role', 'group');
  element.setAttribute('aria-label', `Consent card for ${peer.label || peer.desk_id}`);

  const title = el('h3', 'consent-card__title', `Contact ${peer.label || peer.desk_id} (${peer.desk_id})?`);
  element.appendChild(title);

  const badgeRow = el('div', 'row');
  badgeRow.appendChild(el('span', allowlisted ? 'badge badge--verified' : 'badge badge--blocked', allowlisted ? 'Verified in host allowed_peers' : 'Untrusted peer_hint — BLOCKED'));
  if (demo) badgeRow.appendChild(el('span', 'badge badge--demo', 'Offline Preview (local fixture — zero network requests)'));
  element.appendChild(badgeRow);

  const facts = el('dl', 'consent-fact');
  const addFact = (term, value) => {
    facts.appendChild(el('dt', null, term));
    facts.appendChild(el('dd', null, value));
  };
  addFact('Destination', `GET ${url || '(invalid URL)'}`);
  addFact('Allowlist source', allowlisted ? 'Verified in host allowed_peers' : 'Untrusted peer_hint — BLOCKED');
  addFact('Data transmitted', 'None (read-only static JSON; standard IP/browser headers apply)');
  addFact('Validation', 'Strict runtime schema validation before use');
  element.appendChild(facts);

  const note = el('p', null,
    'LoopClear sends zero form or personal data (credentials omitted, referrer policy no-referrer). ' +
    'A standard browser GET still exposes normal network metadata — your IP address and browser user-agent — to the target static host (for example GitHub Pages).');
  note.className = 'notice';
  element.appendChild(note);

  const actions = el('div', 'row');
  const allowBtn = el('button', 'btn--primary', demo ? 'Allow & Use Local Fixture' : 'Allow & Fetch Once');
  allowBtn.type = 'button';
  const skipBtn = el('button', 'btn--ghost', 'Skip Desk');
  skipBtn.type = 'button';
  const abortBtn = el('button', 'btn--danger', 'Abort Scan');
  abortBtn.type = 'button';
  actions.appendChild(allowBtn);
  actions.appendChild(skipBtn);
  actions.appendChild(abortBtn);
  element.appendChild(actions);

  let resolveDecision;
  const decision = new Promise((resolve) => {
    resolveDecision = resolve;
  });
  allowBtn.addEventListener('click', () => resolveDecision('allow'));
  skipBtn.addEventListener('click', () => resolveDecision('skip'));
  abortBtn.addEventListener('click', () => resolveDecision('abort'));

  return { element, decision, allowBtn };
}

/* ------------------------------------------------------------------ */
/* rendering: own desk                                                 */
/* ------------------------------------------------------------------ */

function renderOwnDesk() {
  const root = document.getElementById('own-desk-summary');
  if (!root || !state.manifest) return;
  clear(root);
  const manifest = state.manifest;
  const config = state.config;

  const head = el('div', 'row spread');
  head.appendChild(el('h3', null, manifest.display_name));
  head.appendChild(el('span', 'badge badge--info', `desk_id: ${manifest.desk_id}`));
  root.appendChild(head);

  const kv = el('dl', 'kv');
  const addKv = (term, value) => {
    kv.appendChild(el('dt', null, term));
    kv.appendChild(el('dd', null, value));
  };
  addKv('Zone', `${manifest.zone.label} (coarse public zone)`);
  addKv('Zone coordinates', `${manifest.zone.lat}, ${manifest.zone.lon} — ${manifest.zone.precision_note}`);
  addKv('Pickup windows', manifest.rules.pickup_windows.map(formatWindow).join('; '));
  addKv('Rules', `max ${manifest.rules.max_distance_km} km · min overlap ${manifest.rules.min_overlap_minutes} min · max hops ${manifest.rules.max_hops}`);
  addKv('Public coordination', config && config.public_contact_hint ? config.public_contact_hint : 'None published.');
  addKv('Manifest updated', manifest.updated_at);
  root.appendChild(kv);

  const haveHead = el('h4', null, `Haves (${manifest.haves.length})`);
  root.appendChild(haveHead);
  const haveList = el('ul');
  for (const have of manifest.haves) {
    const item = el('li', null, `${have.title} — ${have.canonical_key} · condition ${have.condition_tier} · qty ${have.quantity}`);
    haveList.appendChild(item);
  }
  root.appendChild(haveList);

  const wantHead = el('h4', null, `Wants (${manifest.wants.length})`);
  root.appendChild(wantHead);
  const wantList = el('ul');
  for (const want of manifest.wants) {
    const bits = [`min condition ${want.min_condition}`];
    if (want.max_distance_km !== undefined) bits.push(`max ${want.max_distance_km} km`);
    if (want.min_overlap_minutes !== undefined) bits.push(`min overlap ${want.min_overlap_minutes} min`);
    wantList.appendChild(el('li', null, `${want.title} — ${want.canonical_key} · ${bits.join(' · ')}`));
  }
  root.appendChild(wantList);

  // Untrusted peer_hints that are NOT in the allowlist are reported as blocked.
  const allowlisted = new Set((config ? config.allowed_peers : []).map((peer) => peer.desk_id));
  const blockedHints = (manifest.peer_hints || []).filter((hint) => !allowlisted.has(hint.desk_id));
  if (blockedHints.length > 0) {
    const note = el('p', null,
      `Blocked untrusted peer_hints (never auto-fetched): ${blockedHints.map((hint) => hint.desk_id).join(', ')}`);
    note.className = 'notice notice--warn';
    root.appendChild(note);
  }
}

/* ------------------------------------------------------------------ */
/* rendering: results                                                  */
/* ------------------------------------------------------------------ */

function renderResults(summary, ringsResult, evaluation, demo) {
  const statsRoot = document.getElementById('summary-stats');
  clear(statsRoot);
  // Publish the run for the site actions, so an assistant reads exactly what the page
  // shows rather than a second, re-derived answer.
  state.results = {
    at: new Date().toISOString(),
    demo: Boolean(demo),
    summary,
    rings: ringsResult.rings,
    evaluation,
  };

  // Notices above the stats grid are keyed so re-scanning replaces rather than stacks them.
  const notices = [];
  if (evaluation.stats.duplicateDeskIds && evaluation.stats.duplicateDeskIds.length > 0) {
    notices.push([
      'duplicate-desk-notice',
      `Duplicate desk_id ignored by the engine: ${evaluation.stats.duplicateDeskIds.join(', ')}. ` +
        'Only the first manifest loaded for each desk_id takes part in ring discovery.',
    ]);
  }
  if (summary.stats.candidateEdgesTruncated) {
    notices.push([
      'edge-cap-notice',
      `Partial results: the candidate-leg ceiling (${summary.stats.maxCandidateEdges} legs) was reached, ` +
        'so not every desk pair was examined. Tighter private limits (distance, condition, overlap) shrink the graph.',
    ]);
  }
  if (summary.stats.truncated) {
    const why =
      summary.stats.truncationReason === 'ring_cap'
        ? `the tracked-ring ceiling (${summary.stats.distinctRingsTracked} distinct rings) was reached`
        : `the search budget (${state.search.maxSteps} leg examinations) was spent`;
    notices.push([
      'search-truncated-notice',
      `Partial results: ring discovery stopped early because ${why}. ` +
        'More rings may exist that are not listed below.',
    ]);
  }
  if (state.limitsProblem) {
    notices.push(['limits-problem-notice', `Private limits are not in effect: ${state.limitsProblem}`]);
  }
  const noop = state.ineffectiveLimits || { blocked: [], excluded: [] };
  if (noop.blocked.length > 0 || noop.excluded.length > 0) {
    const parts = [];
    if (noop.blocked.length > 0) parts.push(`blocked desk_id ${noop.blocked.map((x) => `"${x}"`).join(', ')}`);
    if (noop.excluded.length > 0) {
      parts.push(`excluded canonical_key ${noop.excluded.map((x) => `"${x}"`).join(', ')}`);
    }
    notices.push([
      'limits-noop-notice',
      `Private limits that matched nothing: ${parts.join(' and ')}. Nothing loaded carries ` +
        'those ids or keys, so they hid no legs this run. Desk ids and keys are matched exactly.',
    ]);
  }

  const wanted = new Set(notices.map((entry) => entry[0]));
  for (const id of NOTICE_IDS) {
    if (wanted.has(id)) continue;
    const stale = document.querySelector('#' + id);
    if (stale) stale.remove();
  }
  // Rebuild the ones that apply so the text always matches this exact run.
  for (const [id, text] of notices) {
    // querySelector (not getElementById) because these ids only exist after the first
    // render, and a missing id must read as null rather than throw.
    const previous = document.querySelector('#' + id);
    if (previous) previous.remove();
    const warn = document.createElement('p');
    warn.id = id;
    warn.className = 'notice notice--warn';
    warn.textContent = text;
    if (statsRoot.parentNode) statsRoot.parentNode.insertBefore(warn, statsRoot);
  }


  const stats = [
    [summary.stats.desks, 'Desks loaded'],
    [summary.stats.evaluatedPairs, 'Candidate legs evaluated'],
    [summary.stats.validEdges, 'Valid legs'],
    [summary.stats.rejectedEdges, 'Rejected legs'],
    [summary.stats.rings, 'Closed rings'],
    [summary.stats.twoWayExists ? 'Yes' : 'No', '2-way swaps exist'],
  ];
  for (const [value, label] of stats) {
    const stat = el('div', 'stat');
    stat.appendChild(el('div', 'stat__value', String(value)));
    stat.appendChild(el('div', 'stat__label', label));
    statsRoot.appendChild(stat);
  }

  const badge = document.getElementById('summary-badge');
  if (badge) badge.textContent = summary.badge;

  const tradeoffsRoot = document.getElementById('tradeoffs');
  clear(tradeoffsRoot);
  const tradeoffList = el('ul');
  for (const line of summary.tradeoffs.summary ? [summary.tradeoffs.summary, ...summary.tradeoffs.picks.map((p) => `${p.kind}: ${p.desk_cycle_display} — ${p.detail}`)] : []) {
    tradeoffList.appendChild(el('li', null, line));
  }
  tradeoffsRoot.appendChild(tradeoffList);

  const honestyRoot = document.getElementById('honesty-notes');
  clear(honestyRoot);
  const honestyList = el('ul');
  for (const line of summary.honestyNotes) honestyList.appendChild(el('li', null, line));
  honestyRoot.appendChild(honestyList);

  const ringsRoot = document.getElementById('rings');
  clear(ringsRoot);
  if (summary.rings.length === 0) {
    ringsRoot.appendChild(el('p', 'muted', 'No closed ring satisfied every hard constraint for the loaded desks.'));
  }
  summary.rings.forEach((explanation, index) => {
    const ring = ringsResult.rings[index];
    const card = el('article', `ring-card${ring.desk_cycle.includes(deskId) ? ' ring-card--host' : ''}`);
    const head = el('div', 'ring-card__head');
    head.appendChild(el('h3', 'ring-card__title', explanation.title));
    head.appendChild(el('span', 'badge badge--ring', `${explanation.hop_count} legs`));
    if (ring.desk_cycle.includes(deskId)) head.appendChild(el('span', 'badge badge--verified', 'Involves your desk'));
    if (demo) head.appendChild(el('span', 'badge badge--demo', 'Demo data'));
    card.appendChild(head);
    card.setAttribute('data-ring-id', ring.ring_id);

    const kv = el('dl', 'kv');
    kv.appendChild(el('dt', null, 'Bottleneck overlap'));
    kv.appendChild(el('dd', null, `${explanation.bottleneck_overlap_minutes} minutes`));
    kv.appendChild(el('dt', null, 'Total travel'));
    kv.appendChild(el('dd', null, `~${explanation.total_distance_km_display} km`));
    kv.appendChild(el('dt', null, 'Simultaneous overlap'));
    kv.appendChild(el('dd', null, explanation.shared_slot_minutes > 0 ? `${explanation.shared_slot_minutes} minutes` : 'None covering all legs'));
    card.appendChild(kv);

    const tableWrap = el('div', 'table-wrap');
    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const heading of ['Giver → Receiver', 'Item', 'Condition', 'Overlap window', 'Zone distance']) {
      headRow.appendChild(el('th', null, heading));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const leg of explanation.legs) {
      const row = document.createElement('tr');
      row.appendChild(el('td', null, `${leg.from_label} → ${leg.to_label}`));
      row.appendChild(el('td', null, `${leg.item_title} (${leg.canonical_key})`));
      row.appendChild(el('td', null, `${leg.condition_label} (min ${leg.min_condition})`));
      row.appendChild(el('td', null, `${leg.overlap_minutes} min — ${leg.best_slot_display}`));
      row.appendChild(el('td', null, `${leg.distance_km} km`));
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    card.appendChild(tableWrap);

    const tradeoffList = el('ul');
    for (const line of explanation.tradeoffs) tradeoffList.appendChild(el('li', null, line));
    card.appendChild(tradeoffList);

    const commitBtn = el('button', 'btn--primary', 'Prepare Commitment Slip (commit_swap_leg)');
    commitBtn.type = 'button';
    commitBtn.setAttribute('data-ring-id', ring.ring_id);
    commitBtn.addEventListener('click', () => {
      openCommitModal({
        ring,
        desksById: Object.fromEntries(state.desks.map((d) => [d.desk_id, d])),
        hostDeskId: deskId,
        hostOffsetMinutes: hostOffsetMinutes(),
        demo,
        contactHint: state.config ? state.config.public_contact_hint : '',
        onConfirmed: (record) => renderCommitment(record),
      });
    });
    card.appendChild(commitBtn);
    ringsRoot.appendChild(card);
  });

  const graphRoot = document.getElementById('graph');
  renderRingGraph(graphRoot, {
    desks: state.desks,
    validEdges: evaluation.validEdges,
    rejectedEdges: evaluation.rejectedEdges,
    rings: ringsResult.rings,
    hostDeskId: deskId,
    selectedRingId: ringsResult.rings[0] ? ringsResult.rings[0].ring_id : null,
  });
  renderGraphLegend(document.getElementById('graph-legend'));

  const diagnosticsRoot = document.getElementById('diagnostics');
  clear(diagnosticsRoot);
  const diagHead = el('h3', null, 'Rejected candidate legs');
  diagnosticsRoot.appendChild(diagHead);
  diagnosticsRoot.appendChild(el('p', 'muted small', 'Every hard constraint is checked and recorded, not just the first failure.'));
  if (summary.rejections.groups.length === 0) {
    diagnosticsRoot.appendChild(el('p', 'muted', 'No rejected candidate legs.'));
  }
  for (const group of summary.rejections.groups) {
    const box = el('div', 'diag');
    box.appendChild(el('p', 'diag__title', `${group.failed_checks.join(' + ')} — ${group.count} leg(s)`));
    const list = el('ul');
    for (const example of group.examples) {
      list.appendChild(el('li', null, `${example.from_desk} → ${example.to_desk}: ${example.title} — ${example.reasons.join('; ')}`));
    }
    box.appendChild(list);
    diagnosticsRoot.appendChild(box);
  }

  refreshCommitStateOnRings();

  const status = document.getElementById('scan-status');
  status.textContent = `Scan complete: ${summary.stats.validEdges} valid leg(s), ${summary.stats.rings} closed ring(s), ${summary.stats.rejectedEdges} rejected leg(s).`;
}

/* ------------------------------------------------------------------ */
/* rendering: commitments                                              */
/* ------------------------------------------------------------------ */

function renderCommitment(record) {
  // Rebuild the whole list so the "no slips yet" placeholder can never linger
  // next to a freshly created card, then restate the ring cards' commit buttons
  // and prime the print root with the new slip.
  renderCommitments();
  refreshCommitStateOnRings();
  const printRoot = document.getElementById('slip-print-root');
  clear(printRoot);
  printRoot.appendChild(createSlipElement(record));
}

function refreshCommitStateOnRings() {
  const ringsRoot = document.getElementById('rings');
  if (!ringsRoot) return;
  for (const card of ringsRoot.querySelectorAll('.ring-card')) {
    const button = card.querySelectorAll('button').find((b) => /commit_swap_leg/.test(b.textContent));
    if (!button || button.disabled) continue;
    const ringId = button.getAttribute('data-ring-id');
    const existing = ringId ? findCommitmentByRing(deskId, ringId, state.demo) : null;
    if (existing) {
      button.disabled = true;
      button.textContent = `Already recorded locally as ${existing.slip_ref}`;
      button.setAttribute('aria-disabled', 'true');
      const head = card.querySelector('.ring-card__head');
      if (head && !head.querySelector('[data-committed-badge]')) {
        const badge = el('span', 'badge badge--committed', 'Committed Slip');
        badge.setAttribute('data-committed-badge', '1');
        head.appendChild(badge);
      }
    }
  }
}

function renderCommitments() {
  const list = document.getElementById('commitments-list');
  if (!list) return;
  clear(list);
  const real = loadCommitments(deskId, false);
  const demo = loadCommitments(deskId, true);
  if (real.length === 0 && demo.length === 0) {
    list.appendChild(el('p', 'muted small', 'No local commitment slips yet.'));
    return;
  }
  for (const record of [...demo, ...real]) {
    const card = el('article', 'commitment');
    const head = el('div', 'row spread');
    head.appendChild(el('span', 'commitment__ref', record.slip_ref));
    head.appendChild(el('span', 'badge ' + (record.demo ? 'badge--demo' : 'badge--committed'), record.demo ? 'Demo – not a real swap' : 'Local commitment'));
    card.appendChild(head);
    card.appendChild(el('p', 'small muted', `${record.ring.desk_cycle_display} · ${record.ring.hop_count} legs · created ${record.committed_at}`));
    const printBtn = el('button', 'btn--ghost', 'Print meetup slip');
    printBtn.type = 'button';
    printBtn.addEventListener('click', () => {
      // querySelector, not getElementById: a forked template may lack the print area,
      // and a missing id must read as null instead of throwing inside a click handler.
      const printRoot = document.querySelector('#slip-print-root');
      if (!printRoot) {
        setStatus('This page has no print area (#slip-print-root), so the slip could not be sent to the printer. Your commitment is still stored locally.');
        return;
      }
      clear(printRoot);
      printRoot.appendChild(createSlipElement(record));
      try {
        window.print();
        setStatus('Print dialog opened. The slip never leaves this browser.');
      } catch (error) {
        // Do not leave a half-used slip mounted, and never die silently: the visitor
        // still holds a local commitment and must know printing did not happen.
        clear(printRoot);
        const reason = error && error.message ? String(error.message) : 'unknown error';
        setStatus(`Printing failed (${reason}). Your commitment is still stored locally and listed below.`);
      }
    });
    card.appendChild(printBtn);
    list.appendChild(card);
  }
}

/* ------------------------------------------------------------------ */
/* scan + analysis                                                     */
/* ------------------------------------------------------------------ */

function setStatus(text) {
  const status = document.getElementById('scan-status');
  if (status) status.textContent = text;
}

function dedupePeers(peers) {
  const seen = new Set();
  const out = [];
  for (const peer of peers || []) {
    const url = buildPeerUrl(peer);
    const key = `${peer.desk_id}|${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(peer);
  }
  return out;
}

async function runScan() {
  if (state.scanning) return;
  if (!state.config || !state.manifest) {
    setStatus('Load the host desk config and manifest before scanning.');
    return;
  }
  state.scanning = true;
  const scanBtn = document.getElementById('scan-btn');
  scanBtn.disabled = true;
  const demo = Boolean(demoToggle && demoToggle.checked);
  state.demo = demo;
  const peers = dedupePeers(state.config.allowed_peers).slice(0, state.config.limits.max_peers_per_run);
  const allowedOrigins = [...new Set(peers.map((peer) => peer.origin))];
  // Section 13: peers are identified by desk_id + full manifest URL, never by
  // origin alone, because several desks legitimately share one GitHub Pages origin.
  const visitedPeers = new Set();
  const fetched = [];
  // desk_id is the engine's node identity: two manifests claiming one id would
  // collide in every derived edge_id, so only the first one loaded wins.
  const loadedDeskIds = new Set([state.manifest ? state.manifest.desk_id : deskId].filter(Boolean));

  const acceptPeerManifest = (peer, data, note) => {
    if (loadedDeskIds.has(data.desk_id)) {
      addAudit({
        time: new Date().toISOString(),
        decision: 'Blocked',
        decisionClass: 'blocked',
        detail: `${peer.desk_id} — desk_id "${data.desk_id}" was already loaded from another manifest URL; duplicate identity ignored (${note}).`,
      });
      return false;
    }
    loadedDeskIds.add(data.desk_id);
    fetched.push(data);
    return true;
  };
  let aborted = false;

  setStatus(demo ? 'Offline preview: using local fixtures — zero network requests.' : `Scanning ${peers.length} allowed desk(s), one consent card at a time…`);

  for (const peer of peers) {
    const url = buildPeerUrl(peer);
    const peerKey = `${peer.desk_id}\u0000${url}`;
    const allowlisted = url !== null && allowedOrigins.includes(new URL(url).origin);
    const card = createConsentCard({ peer, url, demo, allowlisted });
    const consentArea = document.getElementById('consent-area');
    clear(consentArea);
    consentArea.appendChild(card.element);
    const decision = await card.decision;
    if (decision === 'abort') {
      addAudit({
        time: new Date().toISOString(),
        decision: 'Aborted',
        decisionClass: 'aborted',
        detail: `Visitor aborted the scan at ${peer.desk_id}.`,
      });
      aborted = true;
      break;
    }
    if (decision === 'skip') {
      addAudit({
        time: new Date().toISOString(),
        decision: 'Skipped',
        decisionClass: 'skipped',
        detail: `${peer.desk_id} (${peer.origin}) — no request made.`,
      });
      continue;
    }

    if (visitedPeers.has(peerKey)) {
      addAudit({
        time: new Date().toISOString(),
        decision: 'Skipped',
        decisionClass: 'skipped',
        detail: `${peer.desk_id} — duplicate desk_id + manifest URL already fetched this run.`,
      });
      continue;
    }
    visitedPeers.add(peerKey);

    if (demo) {
      const fixture = getDemoManifest(peer.desk_id);
      if (!fixture) {
        addAudit({
          time: new Date().toISOString(),
          decision: 'Blocked',
          decisionClass: 'blocked',
          detail: `${peer.desk_id} — no offline fixture available.`,
        });
        continue;
      }
      const validated = validateManifest(fixture, { expectedDeskId: peer.desk_id, hostname, dev: devMode });
      if (!validated.ok) {
        addAudit({
          time: new Date().toISOString(),
          decision: 'Blocked',
          decisionClass: 'blocked',
          detail: `${peer.desk_id} — fixture failed validation: ${validated.errors.map((e) => e.message).join(' ')}`,
        });
        continue;
      }
      if (acceptPeerManifest(peer, validated.data, 'offline fixture')) {
        addAudit({
          time: new Date().toISOString(),
          decision: 'Allowed',
          decisionClass: 'allowed',
          detail: `${peer.desk_id} — offline fixture validated (zero network requests, 0 bytes).`,
        });
      }
      continue;
    }

    const result = await fetchPeerManifest(url, {
      timeoutMs: state.config.limits.fetch_timeout_ms,
      maxBytes: state.config.limits.max_manifest_bytes,
      allowedOrigins,
      expectedOrigin: peer.origin,
    });
    if (!result.ok) {
      addAudit({
        time: new Date().toISOString(),
        decision: 'Blocked',
        decisionClass: 'failed',
        detail: `${peer.desk_id} (${peer.origin}) — ${result.error}`,
      });
      continue;
    }
    const validated = validateManifest(result.data, { expectedDeskId: peer.desk_id, hostname, dev: devMode });
    if (!validated.ok) {
      addAudit({
        time: new Date().toISOString(),
        decision: 'Blocked',
        decisionClass: 'blocked',
        detail: `${peer.desk_id} — schema validation failed: ${validated.errors.map((e) => e.message).join(' ')}`,
      });
      continue;
    }
    if (acceptPeerManifest(peer, validated.data, `${result.bytes} bytes`)) {
      addAudit({
        time: new Date().toISOString(),
        decision: 'Allowed',
        decisionClass: 'allowed',
        detail: `${peer.desk_id} — HTTP ${result.status}, ${result.bytes} bytes, schema valid.`,
      });
    }
  }

  clear(document.getElementById('consent-area'));

  if (aborted && fetched.length === 0) {
    state.scanning = false;
    scanBtn.disabled = false;
    setStatus('Scan aborted before any peer was loaded.');
    return;
  }
  // Analysis and rendering are part of the scan: state.scanning must not go false
  // while results are still being produced, and it must never stay true if the render
  // throws — otherwise the page is stuck on "Scanning…" with a disabled button.
  const area = document.getElementById('consent-area');
  try {
    analyze([state.manifest, ...fetched], demo);
  } catch (error) {
    const message = error && error.message ? String(error.message) : 'unknown error';
    clear(area);
    const note = el('p', 'notice notice--danger', `Could not finish showing results: ${message}`);
    note.id = 'scan-error-notice';
    area.appendChild(note);
    addAudit({
      time: new Date().toISOString(),
      decision: 'Error',
      decisionClass: 'blocked',
      detail: `Result rendering failed — ${message}. No data left this browser.`,
    });
    setStatus('Scan finished, but results could not be displayed.');
  } finally {
    state.scanning = false;
    scanBtn.disabled = false;
  }
}

function ineffectiveLimits(localLimits, desks) {
  const loadedDeskIds = new Set(desks.map((d) => d && d.desk_id).filter(Boolean));
  const presentKeys = new Set();
  for (const d of desks) {
    for (const item of [...((d && d.haves) || []), ...((d && d.wants) || [])]) {
      if (item && item.canonical_key) presentKeys.add(item.canonical_key);
    }
  }
  return {
    blocked: (localLimits.blocked_desk_ids || []).filter((id) => !loadedDeskIds.has(id)),
    excluded: (localLimits.excluded_canonical_keys || []).filter((key) => !presentKeys.has(key)),
  };
}

function analyze(desks, demo) {
  state.desks = desks;
  const localLimits = engineLimitsFromPrivate(readPrivateLimits());
  state.ineffectiveLimits = ineffectiveLimits(localLimits, desks);
  const evaluation = evaluateCandidateEdges(desks, {
    hostDeskId: deskId,
    localLimits,
    configMinOverlapMinutes: state.config.limits.min_overlap_minutes,
    maxCandidateEdges: state.search.maxCandidateEdges,
  });
  const maxHops = effectiveMaxHops(state.config.limits.max_hops, desks);
  const ringsResult = findSwapRings(evaluation.validEdges, {
    minHops: 2,
    maxHops,
    maxRings: 25,
    maxSteps: state.search.maxSteps,
    evaluatedPairs: evaluation.stats.evaluatedPairs,
    rejectedEdges: evaluation.stats.rejectedEdges,
  });
  const summary = buildRunSummary({
    evaluation,
    ringsResult,
    hostDeskId: deskId,
    hostOffsetMinutes: hostOffsetMinutes(),
    desks,
  });
  renderResults(summary, ringsResult, evaluation, demo);
}

/* ------------------------------------------------------------------ */
/* init                                                                */
/* ------------------------------------------------------------------ */

function showFatal(message) {
  const root = document.getElementById('own-desk-summary');
  clear(root);
  const note = el('p', null, message);
  note.className = 'notice notice--danger';
  root.appendChild(note);
  setStatus('Initialization failed.');
}

async function init() {
  if (!deskId) {
    showFatal('Missing <meta name="loopclear-desk-id">. This page cannot identify its desk.');
    return;
  }
  const demo = Boolean(demoToggle && demoToggle.checked);
  state.demo = demo;

  if (demo) {
    const config = getDemoConfig(deskId);
    const manifest = getDemoManifest(deskId);
    // Offline Preview validates bundled fixtures; no network is used, so dev mode is forced on
    // to accept either production or local harness origins in the fixtures.
    const configResult = validateDeskConfig(config, { hostname, dev: true, pageProtocol });
    const manifestResult = validateManifest(manifest, { expectedDeskId: deskId, hostname, dev: true, pageProtocol });
    if (!configResult.ok || !manifestResult.ok) {
      showFatal('Offline fixtures failed validation: ' + [...(configResult.errors || []), ...(manifestResult.errors || [])].map((e) => e.message).join(' '));
      return;
    }
    state.config = configResult.data;
    state.manifest = manifestResult.data;
  } else {
    try {
      const configRaw = await fetchOwnJson('./desk.config.json');
      const configResult = validateDeskConfig(configRaw, { hostname, dev: devMode, pageProtocol });
      if (!configResult.ok) {
        showFatal('desk.config.json failed validation: ' + configResult.errors.map((e) => e.message).join(' '));
        return;
      }
      if (configResult.data.desk_id !== deskId) {
        showFatal(`desk.config.json desk_id "${configResult.data.desk_id}" does not match this page's desk_id "${deskId}".`);
        return;
      }
      const manifestRaw = await fetchOwnJson('./manifest.json');
      const manifestResult = validateManifest(manifestRaw, { expectedDeskId: deskId, hostname, dev: devMode });
      if (!manifestResult.ok) {
        showFatal('manifest.json failed validation: ' + manifestResult.errors.map((e) => e.message).join(' '));
        return;
      }
      state.config = configResult.data;
      state.manifest = manifestResult.data;
    } catch (err) {
      showFatal('Could not load this desk’s own config/manifest: ' + (err && err.message ? err.message : 'unknown error'));
      return;
    }
  }

  renderOwnDesk();
  renderAudit();
  renderCommitments();

  // Restore private limits into the form.
  const saved = readPrivateLimits();
  if (saved) {
    writeLimitsForm(saved);
    const toggle = document.getElementById('pl-storage-toggle');
    if (toggle) toggle.checked = window.localStorage.getItem(limitsModeKey()) === 'local';
  }

  // The form and the assistant go through the same functions, so both obey the same rules.
  const saveOnInput = () => {
    saveLimitsFromForm();
    DeskPage.touch();
  };
  for (const id of ['pl-max-distance', 'pl-min-condition', 'pl-min-overlap', 'pl-blocked', 'pl-excluded']) {
    document.getElementById(id).addEventListener('input', saveOnInput);
    document.getElementById(id).addEventListener('change', saveOnInput);
  }
  document.getElementById('pl-storage-toggle').addEventListener('change', () => {
    saveLimitsFromForm();
  });
  document.getElementById('pl-clear').addEventListener('click', () => {
    clearAllLocalData();
    DeskPage.touch();
  });
  // Same entry point the agent action uses: one consent-gated scan, not two.
  document.getElementById('scan-btn').addEventListener('click', () => DeskPage.startScan());

  setStatus('Ready. Zero cross-origin requests have been made.');
}

// Auto-start in a browser; harmless no-op when imported by Node tests.
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}

// Exported for tests and advanced embedding.
export { runScan, analyze, state };

/* ------------------------------------------------------------------ */
/* page facade for site actions (agentify-website)                     */
/* ------------------------------------------------------------------ */

/**
 * Read the private limits currently in effect, in the form the page itself uses.
 *
 * :return: The stored limits object, or null when none are stored or usable.
 */
function readStoredLimits() {
  return readPrivateLimits();
}

/**
 * The desk page as an object other code can drive: the same methods the page's own
 * buttons call, so the assistant and a visitor share one set of rules.
 *
 * Every operation returns plain JSON data. A refusal returns {ok: false, reason}
 * without changing anything; a throw means an unexpected failure, which the runtime
 * reports as an unknown outcome.
 */
export class DeskPage {
  /**
   * Bump the page version after a change.
   */
  static touch() {
    state.version += 1;
    return state.version;
  }

  /**
   * Read the desk's published facts and this page's current state.
   *
   * :return: Plain JSON state, versioned for stale-write checks.
   */
  static getState() {
    const manifest = state.manifest || {};
    const results = state.results;
    const real = DeskPage.safe(() => loadCommitments(deskId, false), []);
    const demoRecords = DeskPage.safe(() => loadCommitments(deskId, true), []);
    return {
      ok: true,
      version: state.version,
      desk_id: deskId,
      display_name: manifest.display_name || deskId,
      page_url: typeof document !== 'undefined' && document.URL ? document.URL : '',
      offline_preview: Boolean(state.demo),
      published: {
        haves: (manifest.haves || []).map((h) => ({
          item_id: h.item_id,
          canonical_key: h.canonical_key,
          title: h.title,
          condition_tier: h.condition_tier,
          quantity: h.quantity,
        })),
        wants: (manifest.wants || []).map((w) => ({
          want_id: w.want_id,
          canonical_key: w.canonical_key,
          title: w.title,
          min_condition: w.min_condition,
        })),
        pickup_windows: (manifest.rules && manifest.rules.pickup_windows) || [],
        rules: manifest.rules || {},
        zone: manifest.zone ? { label: manifest.zone.label, precision_note: manifest.zone.precision_note } : null,
      },
      allowed_peers: state.config
        ? state.config.allowed_peers.map((peer) => ({ desk_id: peer.desk_id, label: peer.label, origin: peer.origin }))
        : [],
      scan: results
        ? {
            done: true,
            at: results.at,
            offline_preview: results.demo,
            valid_legs: results.evaluation.validEdges.map((edge) => ({
              edge_id: edge.edge_id,
              from_desk: edge.from_desk,
              to_desk: edge.to_desk,
              canonical_key: edge.canonical_key,
              title: edge.title,
              distance_km: edge.distance_km_display,
              overlap_minutes: edge.overlap_minutes,
            })),
            rejected_legs: (results.evaluation.edgeDiagnostics || []).map((edge) => ({
              edge_id: edge.edge_id,
              from_desk: edge.from_desk,
              to_desk: edge.to_desk,
              item: edge.title,
              reasons: edge.reasons || edge.failed_checks || [],
            })),
            rings: results.rings.map((ring) => ({
              ring_id: ring.ring_id,
              desk_cycle: ring.desk_cycle,
              cycle: ring.desk_cycle_display,
              hop_count: ring.hop_count,
              bottleneck_overlap_minutes: ring.bottleneck_overlap_minutes,
              total_distance_km: ring.total_distance_km_display,
              already_recorded: Boolean(findCommitmentByRing(deskId, ring.ring_id, results.demo)),
            })),
            partial: {
              edges_truncated: Boolean(results.summary.stats.candidateEdgesTruncated),
              search_truncated: Boolean(results.summary.stats.truncated),
              truncation_reason: results.summary.stats.truncationReason || null,
            },
          }
        : { done: false, valid_legs: [], rejected_legs: [], rings: [] },
      commitments: {
        real: real.map((record) => ({ slip_ref: record.slip_ref, ring_id: record.ring.ring_id, cycle: record.ring.desk_cycle_display })),
        demo: demoRecords.map((record) => ({ slip_ref: record.slip_ref, ring_id: record.ring.ring_id, cycle: record.ring.desk_cycle_display })),
      },
      private_limits_in_effect: readStoredLimits(),
      limits_warning: state.limitsProblem || null,
      limits_matched_nothing: state.ineffectiveLimits || { blocked: [], excluded: [] },
      not_supported: [
        'No payment, escrow or contract of any kind.',
        'No server, no account, no cross-device sync: commitments live in this browser only.',
        'Two people can still commit the same item; the site cannot prevent double-booking.',
        'No global directory of desks: only the desk_ids and origins this desk lists as allowed peers.',
      ],
    };
  }

  /**
   * Run a scan through the page's own consent-gated path and wait for it to finish.
   *
   * :return: Promise of the scan summary as plain data.
   */
  static async startScan() {
    if (state.scanning) {
      return { ok: false, reason: 'A scan is already running. Wait for it and read the results.' };
    }
    await runScan();
    DeskPage.touch();
    const results = state.results;
    if (!results) {
      return { ok: false, reason: 'The scan produced no results. Read website_get_desk_state for the status line.' };
    }
    return {
      ok: true,
      version: state.version,
      offline_preview: results.demo,
      rings: results.rings.map((ring) => ring.desk_cycle_display),
      valid_legs: results.evaluation.validEdges.length,
      rejected_legs: results.evaluation.rejectedEdges.length,
      partial: {
        edges_truncated: Boolean(results.summary.stats.candidateEdgesTruncated),
        search_truncated: Boolean(results.summary.stats.truncated),
      },
      note: 'Each peer contact went through the page consent card the visitor answered.',
    };
  }

  /**
   * Replace the visitor's private deal limits, through the page's own validator.
   *
   * :param object input: max_distance_km, min_condition, min_overlap_minutes,
   *   blocked_desk_ids, excluded_canonical_keys.
   * :return: {ok: true, applied} or {ok: false, reason}.
   */
  static setPrivateLimits(input = {}) {
    const current = readStoredLimits() || {
      private_max_distance_km: null,
      private_min_condition_tier: null,
      private_min_overlap_minutes: null,
      blocked_desk_ids: [],
      excluded_canonical_keys: [],
    };
    const candidate = {
      private_max_distance_km: input.max_distance_km === undefined ? current.private_max_distance_km : input.max_distance_km,
      private_min_condition_tier: input.min_condition === undefined ? current.private_min_condition_tier : input.min_condition,
      private_min_overlap_minutes: input.min_overlap_minutes === undefined ? current.private_min_overlap_minutes : input.min_overlap_minutes,
      blocked_desk_ids: input.blocked_desk_ids === undefined ? current.blocked_desk_ids : input.blocked_desk_ids,
      excluded_canonical_keys: input.excluded_canonical_keys === undefined ? current.excluded_canonical_keys : input.excluded_canonical_keys,
    };
    const validated = validatePrivateLimits(candidate);
    if (!validated.ok) {
      return { ok: false, reason: validated.errors.map((e) => e.message).join(' ') };
    }
    persistPrivateLimits(validated.data, currentLimitsMode());
    writeLimitsForm(validated.data);
    DeskPage.touch();
    if (state.desks.length > 0) analyze(state.desks, state.demo);
    return {
      ok: true,
      version: state.version,
      applied: validated.data,
      rings_now: state.results ? state.results.rings.length : null,
      note: 'Limits stay in this browser. They only hide results here; they change nothing on any other desk.',
    };
  }

  /**
   * Explain one ring from the current results, using the deterministic explainer only.
   *
   * :param string ringId: The ring_id exactly as returned by a scan.
   * :return: The grounded explanation, or a refusal naming the rings that do exist.
   */
  static explainRing(ringId) {
    const results = state.results;
    if (!results || results.rings.length === 0) {
      return { ok: false, reason: 'No ring has been found yet on this page. Call website_start_scan first.' };
    }
    const ring = results.rings.find((item) => item.ring_id === ringId);
    if (!ring) {
      return {
        ok: false,
        reason: `No ring with that id in this page's current results. The rings now are: ${results.rings
          .map((item) => item.desk_cycle_display)
          .join('; ')}.`,
      };
    }
    return {
      ok: true,
      ring_id: ring.ring_id,
      cycle: ring.desk_cycle_display,
      hops: ring.hop_count,
      bottleneck_overlap_minutes: ring.bottleneck_overlap_minutes,
      total_distance_km: ring.total_distance_km_display,
      shared_meetup_window: formatSlot(ring.shared_slot_overlap, hostOffsetMinutes()),
      already_recorded: Boolean(findCommitmentByRing(deskId, ring.ring_id, results.demo)),
      legs: ring.edges.map((edge) => ({
        from_desk: edge.from_desk,
        to_desk: edge.to_desk,
        title: edge.title,
        canonical_key: edge.canonical_key,
        condition_tier: edge.condition_tier,
        min_condition_required: edge.min_condition,
        overlap_minutes: edge.overlap_minutes,
        distance_km: edge.distance_km_display,
        meetup_window: formatSlot(edge.best_slot, hostOffsetMinutes()),
      })),
      // Trade-offs are about this ring relative to the others the same scan found, so the whole
      // result set goes in and the chosen ring is named first.
      // explainRing gives this ring's own trade-offs and honesty notes; explainTradeoffs compares
      // it with the other rings the same scan found. Both are the engine's words, not the model's.
      tradeoffs: DeskPage.safe(() => explainRingDetails(ring, {
        hostDeskId: deskId,
        hostOffsetMinutes: hostOffsetMinutes(),
        desksById: Object.fromEntries(state.desks.map((item) => [item.desk_id, item])),
      }).tradeoffs, []),
      honesty_notes: DeskPage.safe(() => explainRingDetails(ring, {}).honestyNotes, []),
      compared_with_other_rings: DeskPage.safe(() => explainTradeoffs(results.rings), null),
      rejected_legs_for_this_pairing: (results.evaluation.edgeDiagnostics || [])
        .filter((edge) => ring.desk_cycle.includes(edge.from_desk) && ring.desk_cycle.includes(edge.to_desk))
        .map((edge) => `${edge.from_desk} -> ${edge.to_desk} (${edge.title}): ${(edge.reasons || edge.failed_checks || []).join('; ')}`),
      deterministic_note: 'These numbers come from the published manifests and the rule engine, not from a model.',
    };
  }

  /**
   * Answer, without contacting anyone, whether a named item could ever reach this desk.
   *
   * Reads the published item graph that is already in this page and follows the gives that
   * would have to work, so a visitor's question about one item does not trigger a scan of
   * three other desks' sites. It checks only which desk holds what and which desk wants it:
   * the windows, distances and condition tiers are checked by the engine, so a chain that
   * closes here still has to be verified with website_explain_ring.
   *
   * :param string canonicalKey: The item's canonical key, as published.
   * :return: The holders, the chains and the missing link, or a refusal listing real keys.
   */
  static findRingForItem(canonicalKey) {
    const key = typeof canonicalKey === 'string' ? canonicalKey.trim() : '';
    if (!key) {
      return { ok: false, reason: 'No item key was given. Read website_get_desk_state and pass a canonical_key verbatim.' };
    }
    if (state.desks.length === 0) {
      return {
        ok: false,
        reason: 'This page has not read any desk yet, so the item graph is empty. Call website_run_ring_scan, which asks the visitor first.',
      };
    }
    const published = DeskPage.safe(() => DeskPage.itemGraph(), {});
    const keys = Object.keys(published).sort();
    if (!Object.hasOwn(published, key)) {
      return {
        ok: false,
        reason: `No desk this page knows about publishes "${key}". The keys in the published graph are: ${keys.join(', ') || 'none'}.`,
      };
    }
    const holders = published[key].holders;
    if (holders.length === 0) {
      return {
        ok: false,
        reason: `No desk this page knows about has "${key}" to give, so no ring can deliver it. Desks that want it: ${published[key].wanters.join(', ') || 'none'}.`,
      };
    }
    const maxHops = state.config ? state.config.limits.max_hops : 4;
    const chains = [];
    const missing = [];
    for (const holder of holders) {
      if (holder === deskId) {
        chains.push({ chain: [`${deskId} keeps ${key}`], closes: true, note: 'This desk already has the item, so no ring is needed.' });
        continue;
      }
      // Who must receive the item, and can the gives hand it back round to the holder?
      const path = DeskPage.safe(() => DeskPage.traceChain(holder, key, maxHops), null);
      if (!path) {
        missing.push(`${key} cannot travel from ${holder} back to ${deskId} through the published wants: ${DeskPage.deadEnd(holder, key)}`);
        continue;
      }
      chains.push({ chain: path, closes: true, note: 'The published wants allow a cycle. The rule engine still has to confirm each leg.' });
    }
    return {
      ok: true,
      canonical_key: key,
      holders,
      wanters: published[key].wanters,
      possible_rings: chains,
      no_ring_because: missing,
      checked_without_contact: true,
      note: 'This answer came from the item graph already in this page. No request was sent, no consent card appeared, and no window, distance or condition rule was applied.',
    };
  }

  /**
   * Build the published item graph: for each key, who has it and who wants it.
   *
   * :return: Object of canonical_key to {holders, wanters}.
   */
  static itemGraph() {
    const graph = {};
    for (const manifest of state.desks) {
      const who = manifest.desk_id;
      for (const have of manifest.haves || []) {
        const node = (graph[have.canonical_key] = graph[have.canonical_key] || { holders: [], wanters: [] });
        if (!node.holders.includes(who)) node.holders.push(who);
      }
      for (const want of manifest.wants || []) {
        const node = (graph[want.canonical_key] = graph[want.canonical_key] || { holders: [], wanters: [] });
        if (!node.wanters.includes(who)) node.wanters.push(who);
      }
    }
    return graph;
  }

  /**
   * Follow the published wants from one holder until the gives reach this desk and close.
   *
   * :param string holder: The desk that has the item.
   * :param string key: The canonical key being moved.
   * :param number maxHops: The configured hop ceiling.
   * :return: A list of readable legs, or null when no cycle closes.
   */
  static traceChain(holder, key, maxHops) {
    const graph = DeskPage.itemGraph();
    const gives = {};
    for (const manifest of state.desks) {
      for (const have of manifest.haves || []) {
        for (const want of graph[have.canonical_key].wanters) {
          if (want !== manifest.desk_id) continue;
          (gives[manifest.desk_id] = gives[manifest.desk_id] || []).push({ to: want, key: have.canonical_key });
        }
      }
    }
    const queue = [[{ from: holder, to: null, key }]];
    const seen = new Set([holder]);
    while (queue.length > 0) {
      const path = queue.shift();
      if (path.length > maxHops) continue;
      const last = path[path.length - 1];
      const from = last.to || holder;
      if (last.to === null && from !== holder) continue;
      for (const step of gives[from] || []) {
        const leg = { from, to: step.to, key: step.key };
        if (step.to === holder) return [...path.slice(0, path.length - 1), leg].map((x) => `${x.from} gives ${x.key} to ${x.to}`);
        if (seen.has(step.to) || path.length >= maxHops) continue;
        seen.add(step.to);
        queue.push([...path, leg]);
      }
    }
    return null;
  }

  /**
   * Name the link that stops a chain from closing, for the refusal text.
   *
   * :param string holder: The desk holding the item.
   * :param string key: The canonical key.
   * :return: A short reason.
   */
  static deadEnd(holder, key) {
    const graph = DeskPage.itemGraph();
    const wanters = (graph[key] && graph[key].wanters) || [];
    if (wanters.length === 0) return `no desk wants "${key}"`;
    if (!wanters.includes(deskId)) return `this desk (${deskId}) is not among the desks that want it`;
    return `no chain of published gives leads from ${holder} back to ${deskId}`;
  }

  /**
   * Ring ids available for a commitment right now, for argument enums and previews.
   *
   * :return: List of {ring_id, cycle, already_recorded}.
   */
  static ringOptions() {
    const results = state.results;
    if (!results) return [];
    return results.rings.map((ring) => ({
      ring_id: ring.ring_id,
      cycle: ring.desk_cycle_display,
      already_recorded: Boolean(findCommitmentByRing(deskId, ring.ring_id, results.demo)),
    }));
  }

  /**
   * Record a local commitment slip for a ring, with the page's own rules.
   *
   * :param {{ringId: string, expectedVersion: number}} args
   * :return: The slip receipt, or the site's refusal.
   */
  static async recordCommitment(args = {}) {
    const results = state.results;
    if (!results || results.rings.length === 0) {
      return { ok: false, reason: 'No ring has been found yet on this page. Call website_start_scan first.' };
    }
    if (
      Number.isFinite(args.expectedVersion)
      && args.expectedVersion !== state.version
    ) {
      return {
        ok: false,
        reason: `The page changed since you read it (version ${args.expectedVersion}, now ${state.version}). Read website_get_desk_state again before recording.`,
      };
    }
    const ring = results.rings.find((item) => item.ring_id === args.ringId);
    if (!ring) {
      return { ok: false, reason: 'That ring id is not in this page\u2019s current results. Read the state and use one of the listed ids.' };
    }
    const outcome = await recordCommitmentShared({
      ring,
      hostDeskId: deskId,
      hostOffsetMinutes: hostOffsetMinutes(),
      demo: results.demo,
      contactHint: state.config ? state.config.public_contact_hint : '',
    });
    if (!outcome.ok) return outcome;
    DeskPage.touch();
    renderCommitment(outcome.record);
    return {
      ok: true,
      slip_ref: outcome.record.slip_ref,
      cycle: ring.desk_cycle_display,
      offline_preview: outcome.record.demo,
      stored_in: outcome.record.demo ? 'this browser, demo log' : 'this browser, local commitment log',
      meaning: 'A local note of what this visitor intends to do. It is not a contract, not escrow, and not visible to any other desk.',
      version: state.version,
    };
  }

  /**
   * Erase this desk's local data, when the visitor has already confirmed it.
   *
   * :return: {ok: true} or a refusal.
   */
  static clearLocalData() {
    clearAllLocalData();
    DeskPage.touch();
    return {
      ok: true,
      version: state.version,
      note: 'Private limits and commitment slips for this desk are gone from this browser. Nothing was sent anywhere.',
    };
  }

  /**
   * Run a read-only helper without letting a throw break an agent turn.
   *
   * :param function fn: The call.
   * :param fallback: Value to return when it throws.
   * :return: The value, or fallback.
   */
  static safe(fn, fallback) {
    try {
      return fn();
    } catch {
      return fallback;
    }
  }
}

/** The page object the actions module and site.js import. */
export const App = { page: DeskPage };

