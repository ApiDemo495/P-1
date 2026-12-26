// LoopClear — desk app entry point (vendored into every node).
// Loads ONLY the host desk's own config + manifest on startup.
// Zero cross-origin requests happen until the visitor clicks
// "Scan Allowed Swap Desks" and approves each Consent Card.

import { evaluateCandidateEdges, findSwapRings } from '../engine/cycle-clear.js';
import { validateDeskConfig, validateManifest, validatePrivateLimits } from '../engine/schema-validator.js';
import { explainRing, explainRejectedEdges, CONDITION_LABELS } from '../engine/explainer.js';
import { renderRingGraph } from './ring-svg.js';
import { runSequentialScan, isLocalDevMode } from './consent-flow.js';
import { openCommitModal, renderSlip, loadCommitLog, clearCommitLog, storageKey } from './commit-slip.js';
import { DEMO_FIXTURES } from './demo-fixtures.js';

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.setAttribute('class', className);
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function announce(container, message) {
  container.textContent = message;
}

const state = {
  config: null,
  hostManifest: null,
  hostUtcOffset: '+00:00',
  peerManifests: [],
  demoMode: false,
  localLimits: null,
  lastEvaluation: null,
  lastRings: null,
  auditEntries: [],
};

// ---------- private limits storage (namespaced by desk_id) ----------

function loadPrivateLimits(deskId) {
  const sessionRaw = safeGet(sessionStorage, storageKey(deskId, 'private-limits-session'));
  const localRaw = safeGet(localStorage, storageKey(deskId, 'private-limits-local'));
  const raw = localRaw || sessionRaw;
  if (!raw) return { limits: defaultLimits(), store: 'session' };
  try {
    const parsed = JSON.parse(raw);
    const v = validatePrivateLimits(parsed);
    if (v.ok) return { limits: v.value, store: localRaw ? 'local' : 'session' };
  } catch {
    /* fall through */
  }
  return { limits: defaultLimits(), store: 'session' };
}

function defaultLimits() {
  return {
    private_max_distance_km: null,
    private_min_condition_tier: null,
    private_min_overlap_minutes: null,
    blocked_desk_ids: [],
    excluded_canonical_keys: [],
  };
}

function savePrivateLimits(deskId, limits, store) {
  const key = storageKey(deskId, store === 'local' ? 'private-limits-local' : 'private-limits-session');
  try {
    (store === 'local' ? localStorage : sessionStorage).setItem(key, JSON.stringify(limits));
  } catch {
    /* storage unavailable — limits still apply for this session */
  }
}

function safeGet(store, key) {
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}

// ---------- bootstrap ----------

async function fetchSelfJson(path) {
  const res = await fetch(path, { method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) throw new Error(`Unexpected Content-Type for ${path}: ${ct}`);
  return res.json();
}

async function loadHostDesk() {
  const mode = isLocalDevMode() ? 'development' : 'production';
  let configRaw;
  try {
    configRaw = await fetchSelfJson('desk.config.json');
  } catch {
    // template-node ships desk.config.example.json — fall back for standalone runs.
    configRaw = await fetchSelfJson('desk.config.example.json');
  }
  const configResult = validateDeskConfig(configRaw, { mode });
  if (!configResult.ok) throw new Error(`desk.config.json invalid: ${configResult.errors.join('; ')}`);
  state.config = configResult.value;

  let manifestRaw;
  try {
    manifestRaw = await fetchSelfJson('manifest.json');
  } catch {
    manifestRaw = await fetchSelfJson('manifest.example.json');
  }
  const manifestResult = validateManifest(manifestRaw, { expectedDeskId: state.config.desk_id });
  if (!manifestResult.ok) throw new Error(`manifest.json invalid: ${manifestResult.errors.join('; ')}`);
  state.hostManifest = manifestResult.value;
  const firstWindow = state.hostManifest.rules.pickup_windows[0];
  state.hostUtcOffset = firstWindow ? firstWindow.utc_offset : '+00:00';

  const loaded = loadPrivateLimits(state.config.desk_id);
  state.localLimits = loaded.limits;
  state.limitsStore = loaded.store;
}

function renderHostDesk() {
  const host = $('host-desk-card');
  host.textContent = '';
  const m = state.hostManifest;
  const card = el('div', 'card');
  const h = el('h3', null, `${m.display_name} (${m.desk_id})`);
  card.appendChild(h);
  card.appendChild(el('p', 'muted', `Zone: ${m.zone.label} · ${m.zone.precision_note}`));
  card.appendChild(el('p', 'muted', `Updated: ${m.updated_at}`));
  card.appendChild(el('p', 'muted', `Public contact hint: ${state.config.public_contact_hint}`));

  const haveTable = document.createElement('table');
  const ht = document.createElement('thead');
  const htr = document.createElement('tr');
  for (const htxt of ['Offers', 'Key', 'Type', 'Condition']) {
    const th = document.createElement('th');
    th.textContent = htxt;
    htr.appendChild(th);
  }
  ht.appendChild(htr);
  haveTable.appendChild(ht);
  const hb = document.createElement('tbody');
  for (const have of m.haves) {
    const tr = document.createElement('tr');
    for (const c of [have.title, have.canonical_key, have.item_type, `Tier ${have.condition_tier} (${CONDITION_LABELS[have.condition_tier]})`]) {
      const td = document.createElement('td');
      td.textContent = c;
      tr.appendChild(td);
    }
    hb.appendChild(tr);
  }
  haveTable.appendChild(hb);
  card.appendChild(haveTable);

  const wantTable = document.createElement('table');
  const wt = document.createElement('thead');
  const wtr = document.createElement('tr');
  for (const htxt of ['Wants', 'Key', 'Min Condition']) {
    const th = document.createElement('th');
    th.textContent = htxt;
    wtr.appendChild(th);
  }
  wt.appendChild(wtr);
  wantTable.appendChild(wt);
  const wb = document.createElement('tbody');
  for (const want of m.wants) {
    const tr = document.createElement('tr');
    for (const c of [want.title, want.canonical_key, `Tier ${want.min_condition}`]) {
      const td = document.createElement('td');
      td.textContent = c;
      tr.appendChild(td);
    }
    wb.appendChild(tr);
  }
  wantTable.appendChild(wb);
  card.appendChild(wantTable);
  host.appendChild(card);
}

function renderPrivateLimits() {
  const container = $('private-limits');
  container.textContent = '';
  const details = document.createElement('details');
  details.open = false;
  const summary = document.createElement('summary');
  summary.textContent = 'My Private Deal Limits (browser-only)';
  details.appendChild(summary);

  const note = el(
    'p',
    'warning-box',
    'Private limits stay strictly inside this browser tab. Zero bytes of these limits are sent when fetching peer desks. ' +
      'They are stored in sessionStorage by default (cleared when the tab closes). Opt in to localStorage to persist across sessions.',
  );
  details.appendChild(note);

  const form = document.createElement('form');
  form.setAttribute('aria-label', 'Private deal limits');

  const fields = [
    ['private_max_distance_km', 'Max distance (km, optional)', 'number'],
    ['private_min_condition_tier', 'Min condition tier (1–4, optional)', 'number'],
    ['private_min_overlap_minutes', 'Min overlap (minutes 15–240, optional)', 'number'],
  ];
  const inputs = {};
  for (const [key, labelText, type] of fields) {
    const label = document.createElement('label');
    label.textContent = labelText;
    const input = document.createElement('input');
    input.setAttribute('type', type);
    input.setAttribute('id', `limit-${key}`);
    if (state.localLimits[key] !== null && state.localLimits[key] !== undefined) {
      input.value = String(state.localLimits[key]);
    }
    label.appendChild(input);
    form.appendChild(label);
    inputs[key] = input;
  }

  const blockedLabel = document.createElement('label');
  blockedLabel.textContent = 'Blocked desk IDs (comma-separated slugs)';
  const blockedInput = document.createElement('input');
  blockedInput.setAttribute('type', 'text');
  blockedInput.setAttribute('id', 'limit-blocked');
  blockedInput.value = (state.localLimits.blocked_desk_ids || []).join(', ');
  blockedLabel.appendChild(blockedInput);
  form.appendChild(blockedLabel);

  const excludedLabel = document.createElement('label');
  excludedLabel.textContent = 'Excluded canonical keys (comma-separated)';
  const excludedInput = document.createElement('input');
  excludedInput.setAttribute('type', 'text');
  excludedInput.setAttribute('id', 'limit-excluded');
  excludedInput.value = (state.localLimits.excluded_canonical_keys || []).join(', ');
  excludedLabel.appendChild(excludedInput);
  form.appendChild(excludedLabel);

  const persistLabel = document.createElement('label');
  const persistCb = document.createElement('input');
  persistCb.setAttribute('type', 'checkbox');
  persistCb.checked = state.limitsStore === 'local';
  persistLabel.appendChild(persistCb);
  persistLabel.appendChild(document.createTextNode('Persist in localStorage (opt-in; default is sessionStorage)'));
  form.appendChild(persistLabel);

  const applyBtn = el('button', null, 'Apply Private Limits');
  applyBtn.setAttribute('type', 'submit');
  form.appendChild(applyBtn);

  const clearBtn = el('button', 'danger', 'Clear Local Data');
  clearBtn.setAttribute('type', 'button');
  form.appendChild(clearBtn);

  const status = el('p', 'muted', '');
  status.setAttribute('aria-live', 'polite');
  form.appendChild(status);

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const numOrNull = (v) => (v === '' || v === null ? null : Number(v));
    const candidate = {
      private_max_distance_km: numOrNull(inputs.private_max_distance_km.value),
      private_min_condition_tier: numOrNull(inputs.private_min_condition_tier.value),
      private_min_overlap_minutes: numOrNull(inputs.private_min_overlap_minutes.value),
      blocked_desk_ids: blockedInput.value.split(',').map((s) => s.trim()).filter(Boolean),
      excluded_canonical_keys: excludedInput.value.split(',').map((s) => s.trim()).filter(Boolean),
    };
    const v = validatePrivateLimits(candidate);
    if (!v.ok) {
      status.textContent = `Invalid limits: ${v.errors.join('; ')}`;
      return;
    }
    state.localLimits = v.value;
    state.limitsStore = persistCb.checked ? 'local' : 'session';
    savePrivateLimits(state.config.desk_id, state.localLimits, state.limitsStore);
    status.textContent = `Applied. Stored in ${state.limitsStore}Storage under a desk-namespaced key. Re-evaluating locally (no network).`;
    if (state.peerManifests.length > 0) evaluateAndRender();
  });

  clearBtn.addEventListener('click', () => {
    const ok = window.confirm(
      'Clear ALL local LoopClear data for this desk? This erases private limits AND the local commitment log (commit_swap_leg records). This cannot be undone.',
    );
    if (!ok) return;
    try {
      sessionStorage.removeItem(storageKey(state.config.desk_id, 'private-limits-session'));
      localStorage.removeItem(storageKey(state.config.desk_id, 'private-limits-local'));
    } catch {
      /* ignore */
    }
    clearCommitLog(state.config.desk_id);
    state.localLimits = defaultLimits();
    status.textContent = 'Local data cleared.';
    renderPrivateLimits();
    if (state.peerManifests.length > 0) evaluateAndRender();
  });

  details.appendChild(form);
  container.appendChild(details);
}

function renderScanControls() {
  const container = $('scan-controls');
  container.textContent = '';

  const demoLabel = document.createElement('label');
  const demoCb = document.createElement('input');
  demoCb.setAttribute('type', 'checkbox');
  demoCb.setAttribute('id', 'demo-mode');
  demoLabel.appendChild(demoCb);
  demoLabel.appendChild(document.createTextNode(' Offline Preview (local fixture — zero network requests)'));
  container.appendChild(demoLabel);

  const scanBtn = el('button', null, 'Scan Allowed Swap Desks');
  scanBtn.setAttribute('id', 'scan-btn');
  container.appendChild(scanBtn);

  const status = el('p', 'muted', 'No cross-origin requests have been made. Scanning asks for your consent before contacting each allowed desk, one at a time.');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('id', 'scan-status');
  container.appendChild(status);

  scanBtn.addEventListener('click', async () => {
    scanBtn.disabled = true;
    state.demoMode = demoCb.checked;
    state.peerManifests = [];
    state.auditEntries = [];
    renderAuditLog();
    $('consent-area').textContent = '';
    announce(status, state.demoMode ? 'Offline Preview: loading local fixtures after consent.' : 'Scanning allowed desks. Consent required per desk.');
    const result = await runSequentialScan({
      peers: state.config.allowed_peers,
      config: state.config,
      demoMode: state.demoMode,
      fixtures: DEMO_FIXTURES,
      container: $('consent-area'),
      onAudit: (entry) => {
        state.auditEntries.push(entry);
        renderAuditLog();
      },
      onStatus: (msg) => announce(status, msg),
    });
    state.peerManifests = result.manifests;
    announce(status, result.aborted ? 'Scan aborted. Partial results shown.' : `Scan complete. ${result.manifests.length} desk(s) loaded.`);
    evaluateAndRender();
    scanBtn.disabled = false;
  });
}

function renderAuditLog() {
  const container = $('audit-log');
  container.textContent = '';
  if (state.auditEntries.length === 0) {
    container.appendChild(el('p', 'muted', 'No scan activity yet.'));
    return;
  }
  const table = document.createElement('table');
  table.setAttribute('class', 'audit-table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const h of ['Time', 'Desk', 'Origin', 'Decision', 'HTTP', 'Bytes', 'Result']) {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  }
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const a of state.auditEntries) {
    const tr = document.createElement('tr');
    const cells = [
      a.timestamp,
      a.desk_id,
      a.origin,
      a.decision,
      a.http_status === null ? '—' : String(a.http_status),
      String(a.bytes),
      a.reason,
    ];
    for (const c of cells) {
      const td = document.createElement('td');
      td.textContent = c;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}

function evaluateAndRender() {
  const desks = [state.hostManifest, ...state.peerManifests];
  const ev = evaluateCandidateEdges(desks, {
    hostDeskId: state.config.desk_id,
    localLimits: state.localLimits,
  });
  state.lastEvaluation = ev;

  // Ring length: smallest max_hops among host config and every desk in the ring.
  const deskMaxHops = Object.fromEntries(desks.map((d) => [d.desk_id, d.rules.max_hops]));
  const effectiveMaxHops = Math.min(state.config.limits.max_hops, ...desks.map((d) => d.rules.max_hops));
  const res = findSwapRings(ev.validEdges, {
    minHops: 2,
    maxHops: effectiveMaxHops,
    maxRings: 25,
    anchorDeskId: state.config.desk_id,
    deskMaxHops,
    stats: ev.stats,
  });
  state.lastRings = res;

  renderGraph(desks, ev, res);
  renderRings(res, ev);
}

function renderGraph(desks, ev, res) {
  const container = $('graph-area');
  const selected = res.rings.length ? res.rings[0] : null;
  renderRingGraph(container, {
    desks,
    validEdges: ev.validEdges,
    rejectedEdges: ev.rejectedEdges,
    hostDeskId: state.config.desk_id,
    selectedRing: selected,
    hostUtcOffset: state.hostUtcOffset,
    onRejectedClick: (edge) => {
      const failed = edge.checks.filter((c) => !c.pass).map((c) => `${c.id}: ${c.detail}`).join('; ');
      announce(container, `Rejected edge ${edge.from_desk} to ${edge.to_desk} (${edge.title}): ${failed}`);
    },
  });
  announce(container, `Graph updated: ${ev.validEdges.length} verified leg(s), ${ev.rejectedEdges.length} rejected, ${res.rings.length} closed ring(s).`);
}

function renderRings(res, ev) {
  const container = $('rings-area');
  container.textContent = '';

  const stats = el(
    'p',
    'muted',
    `Evaluated ${res.stats.evaluatedPairs} ordered desk pair(s): ${res.stats.validEdges} valid edge(s), ${res.stats.rejectedEdges} rejected. ` +
      `Two-way swap exists: ${res.twoWayExists ? 'yes' : 'no'}. Search truncated: ${res.stats.truncated ? 'yes' : 'no'}.`,
  );
  container.appendChild(stats);

  if (res.rings.length === 0) {
    container.appendChild(el('p', null, 'No closed swap ring found with the currently loaded desks and your private limits. Try scanning more desks or relaxing private limits.'));
  }

  const desksById = new Map([state.hostManifest, ...state.peerManifests].map((d) => [d.desk_id, d]));

  res.rings.forEach((ring, idx) => {
    const card = el('div', 'card');
    const badge = el('span', 'badge badge-verified', '✓ Verified Closed Ring');
    card.appendChild(badge);
    card.appendChild(el('h3', null, `Ring ${idx + 1}: ${ring.desks.join(' → ')} → ${ring.desks[0]}`));

    const ex = explainRing(ring, { hostUtcOffset: state.hostUtcOffset });
    const det = document.createElement('details');
    const detSummary = document.createElement('summary');
    detSummary.textContent = ex.title;
    det.appendChild(detSummary);
    const ul = document.createElement('ul');
    for (const line of ex.lines) {
      const li = document.createElement('li');
      li.textContent = line;
      ul.appendChild(li);
    }
    det.appendChild(ul);
    const tradeUl = document.createElement('ul');
    for (const t of ex.tradeoffs) {
      const li = document.createElement('li');
      li.textContent = t;
      tradeUl.appendChild(li);
    }
    det.appendChild(tradeUl);
    card.appendChild(det);

    const commitBtn = el('button', null, 'Prepare Commitment Slip (commit_swap_leg)');
    commitBtn.addEventListener('click', async () => {
      const record = await openCommitModal({
        ring,
        hostDesk: state.hostManifest,
        desksById,
        hostUtcOffset: state.hostUtcOffset,
        isDemo: state.demoMode,
        deskId: state.config.desk_id,
      });
      if (record) {
        const slipArea = el('div', null, null);
        const committedBadge = el('span', 'badge badge-committed', '🔒 Committed Slip');
        slipArea.appendChild(committedBadge);
        renderSlip(slipArea, record, state.hostUtcOffset);
        card.appendChild(slipArea);
        announce(container, `Local commitment recorded. Slip reference ${record.slip_ref}.`);
      }
    });
    card.appendChild(commitBtn);
    container.appendChild(card);
  });

  // Rejected-edge diagnostics.
  if (ev.rejectedEdges.length > 0) {
    const det = document.createElement('details');
    const s = document.createElement('summary');
    s.textContent = `Rejected candidate edges (${ev.rejectedEdges.length}) — why each failed`;
    det.appendChild(s);
    const ul = document.createElement('ul');
    for (const line of explainRejectedEdges(ev.rejectedEdges)) {
      const li = document.createElement('li');
      li.textContent = line;
      ul.appendChild(li);
    }
    det.appendChild(ul);
    container.appendChild(det);
  }

  // Existing local commitment log (read-only display).
  const log = loadCommitLog(state.config.desk_id);
  if (log.length > 0) {
    const det = document.createElement('details');
    const s = document.createElement('summary');
    s.textContent = `Local commitment log (${log.length} record(s) — stored in this browser only)`;
    det.appendChild(s);
    for (const record of log) {
      const slipArea = el('div', null, null);
      renderSlip(slipArea, record, state.hostUtcOffset);
      det.appendChild(slipArea);
    }
    container.appendChild(det);
  }
}

async function init() {
  try {
    await loadHostDesk();
    renderHostDesk();
    renderPrivateLimits();
    renderScanControls();
    renderAuditLog();
    renderRingGraph($('graph-area'), {
      desks: [state.hostManifest],
      validEdges: [],
      rejectedEdges: [],
      hostDeskId: state.config.desk_id,
      selectedRing: null,
      hostUtcOffset: state.hostUtcOffset,
    });
    $('rings-area').appendChild(el('p', 'muted', 'Run a scan to discover verified closed rings.'));
  } catch (e) {
    const err = el('p', 'warning-box', `Failed to load this desk: ${e.message}. Check desk.config.json / manifest.json and reload.`);
    $('host-desk-card').appendChild(err);
  }
}

init();
