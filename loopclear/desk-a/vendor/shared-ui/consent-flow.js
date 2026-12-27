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
import { buildRunSummary } from '../engine/explainer.js';
import { renderRingGraph, renderGraphLegend } from './ring-svg.js';
import {
  openCommitModal,
  createSlipElement,
  loadCommitments,
  clearCommitments,
  findCommitmentByRing,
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
/* hardened peer fetch                                                 */
/* ------------------------------------------------------------------ */

function concatChunks(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Fetch a peer manifest with strict hardening:
 * exact-origin allowlist re-check, CORS, no credentials, no referrer,
 * redirect:'error', no-store, AbortController timeout, incremental byte cap,
 * application/json content-type, strict JSON parse.
 */
export async function fetchPeerManifest(url, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000;
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : 65536;
  const allowedOrigins = Array.isArray(options.allowedOrigins) ? options.allowedOrigins : [];
  const expectedOrigin = typeof options.expectedOrigin === 'string' ? options.expectedOrigin : null;
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : (typeof fetch === 'function' ? fetch : null);
  const baseUrl = typeof options.baseUrl === 'string'
    ? options.baseUrl
    : (typeof window !== 'undefined' && window.location ? window.location.href : undefined);

  let parsedUrl;
  try {
    parsedUrl = new URL(url, baseUrl);
  } catch {
    return { ok: false, error: 'Invalid peer URL.' };
  }
  // Allowlist check #2: immediately before fetch().
  if (expectedOrigin && parsedUrl.origin !== expectedOrigin) {
    return { ok: false, error: `Origin mismatch: ${parsedUrl.origin} !== ${expectedOrigin}` };
  }
  if (allowedOrigins.length > 0 && !allowedOrigins.includes(parsedUrl.origin)) {
    return { ok: false, error: `Origin ${parsedUrl.origin} is not in the host allowlist.` };
  }
  if (!fetchImpl) {
    return { ok: false, error: 'No fetch implementation available.' };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}`, status: response.status };
    }
    const contentType = response.headers.get('content-type') || '';
    if (!/application\/json/i.test(contentType)) {
      return { ok: false, error: `Content-Type "${contentType}" is not application/json.`, status: response.status };
    }

    let text;
    let bytes = 0;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          return { ok: false, error: `Payload exceeds the ${maxBytes}-byte cap.`, status: response.status, bytes };
        }
        chunks.push(value);
      }
      text = decoder.decode(concatChunks(chunks));
    } else {
      text = await response.text();
      bytes = new TextEncoder().encode(text).length;
      if (bytes > maxBytes) {
        return { ok: false, error: `Payload exceeds the ${maxBytes}-byte cap.`, status: response.status, bytes };
      }
    }

    const parsedJson = parsePeerJson(text, { maxBytes });
    if (!parsedJson.ok) return { ok: false, error: parsedJson.error, status: response.status, bytes };
    return { ok: true, data: parsedJson.data, bytes, status: response.status };
  } catch (err) {
    if (timedOut) return { ok: false, error: `Timed out after ${timeoutMs} ms.` };
    if (err && err.name === 'AbortError') return { ok: false, error: 'Fetch aborted.' };
    return { ok: false, error: err && err.message ? err.message : 'Network error.' };
  } finally {
    clearTimeout(timer);
  }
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

  const saveOnInput = () => saveLimitsFromForm();
  for (const id of ['pl-max-distance', 'pl-min-condition', 'pl-min-overlap', 'pl-blocked', 'pl-excluded']) {
    document.getElementById(id).addEventListener('input', saveOnInput);
    document.getElementById(id).addEventListener('change', saveOnInput);
  }
  document.getElementById('pl-storage-toggle').addEventListener('change', () => {
    saveLimitsFromForm();
  });
  document.getElementById('pl-clear').addEventListener('click', clearAllLocalData);
  document.getElementById('scan-btn').addEventListener('click', runScan);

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
