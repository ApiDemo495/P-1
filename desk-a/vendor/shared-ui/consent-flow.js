// LoopClear — per-leg visitor consent flow + hardened peer fetch.
// Zero cross-origin requests happen without an explicit "Allow & Fetch Once".
// All DOM built with createElement/textContent. No raw-HTML injection.

import { validateManifest, parseManifestJson, validateOriginString } from '../engine/schema-validator.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.setAttribute('class', className);
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

/**
 * Detect local development mode from the page hostname.
 * @returns {boolean}
 */
export function isLocalDevMode() {
  const h = window.location.hostname;
  return h === '127.0.0.1' || h === 'localhost';
}

/**
 * Build a Consent Card for one peer. Returns a Promise resolving to
 * 'allow' | 'skip' | 'abort'. Focus moves to the card on render.
 * @param {object} peer {desk_id, origin, manifest_path, label}
 * @param {object} opts {source: 'allowed_peers'|'peer_hint'|'demo', demoMode: boolean}
 * @returns {{element: HTMLElement, promise: Promise<string>}}
 */
export function createConsentCard(peer, opts = {}) {
  const source = opts.source || 'allowed_peers';
  const demoMode = !!opts.demoMode;
  const url = `${peer.origin}${peer.manifest_path}`;

  const card = el('div', 'consent-card');
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', `Consent request for ${peer.label || peer.desk_id}`);

  const heading = el('h3', null, `Fetch consent: ${peer.label || peer.desk_id}`);
  card.appendChild(heading);

  const table = document.createElement('table');
  const rows = [
    ['Target desk', `${peer.label || peer.desk_id} (${peer.desk_id})`],
    ['Exact destination (GET)', url],
    ['Allowlist source', source === 'allowed_peers' ? 'Verified in host allowed_peers' : source === 'demo' ? 'Offline Preview fixture (zero network requests)' : 'Untrusted peer_hint — BLOCKED'],
    ['Data transmitted', 'None (read-only static JSON; standard IP/browser headers apply)'],
  ];
  for (const [k, v] of rows) {
    const tr = document.createElement('tr');
    const th = document.createElement('th');
    th.textContent = k;
    const td = document.createElement('td');
    td.textContent = v;
    tr.appendChild(th);
    tr.appendChild(td);
    table.appendChild(tr);
  }
  card.appendChild(table);

  const note = el(
    'p',
    'muted',
    'LoopClear sends zero form/personal data (credentials: omit, referrerPolicy: no-referrer). ' +
      'A standard browser GET still exposes normal network metadata (your IP address and browser user-agent) to the target static host.',
  );
  card.appendChild(note);

  if (source === 'peer_hint') {
    const blocked = el('p', 'badge badge-blocked', '⛔ Untrusted peer_hint — BLOCKED. This desk is not in your host allowlist and will never be fetched.');
    card.appendChild(blocked);
  }

  const actions = el('div', 'actions');
  let resolveFn;
  const promise = new Promise((res) => {
    resolveFn = res;
  });

  const allowBtn = el('button', null, demoMode ? 'Allow & Load Fixture Once' : 'Allow & Fetch Once');
  const skipBtn = el('button', 'secondary', 'Skip Desk');
  const abortBtn = el('button', 'danger', 'Abort Scan');
  if (source === 'peer_hint') allowBtn.disabled = true;

  allowBtn.addEventListener('click', () => resolveFn('allow'));
  skipBtn.addEventListener('click', () => resolveFn('skip'));
  abortBtn.addEventListener('click', () => resolveFn('abort'));
  actions.appendChild(allowBtn);
  actions.appendChild(skipBtn);
  actions.appendChild(abortBtn);
  card.appendChild(actions);

  // Focus the Allow button for keyboard users (Tab/Enter/Escape all work).
  window.setTimeout(() => allowBtn.focus(), 0);
  card.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') resolveFn('abort');
  });

  return { element: card, promise };
}

/**
 * Hardened fetch of one peer manifest.
 * - Exact origin re-check against the allowlist immediately before fetch.
 * - Timeout via AbortController; byte cap enforced via streaming reader.
 * - Content-Type must include application/json (no .json fallback).
 * - Parsed JSON passes through schema-validator with desk_id consistency check.
 * @param {object} peer {desk_id, origin, manifest_path}
 * @param {object} config validated desk.config.json
 * @param {object} [opts] {mode, signal}
 * @returns {Promise<{ok:boolean, manifest:object|null, status:number|null, bytes:number, error:string|null}>}
 */
export async function fetchPeerManifest(peer, config, opts = {}) {
  const mode = opts.mode || (isLocalDevMode() ? 'development' : 'production');
  const limits = config.limits;

  // Re-verify exact origin against the allowlist right before fetching.
  const allowed = (config.allowed_peers || []).some(
    (p) => p.desk_id === peer.desk_id && p.origin === peer.origin && p.manifest_path === peer.manifest_path,
  );
  if (!allowed) {
    return { ok: false, manifest: null, status: null, bytes: 0, error: 'Origin not in host allowed_peers — blocked' };
  }
  const originCheck = validateOriginString(peer.origin, mode);
  if (!originCheck.ok) {
    return { ok: false, manifest: null, status: null, bytes: 0, error: `Origin validation failed: ${originCheck.error}` };
  }

  const url = `${peer.origin}${peer.manifest_path}`;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), limits.fetch_timeout_ms);
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch (e) {
    window.clearTimeout(timeout);
    const msg = e && e.name === 'AbortError' ? 'Timed out or aborted' : `Network error: ${e && e.message ? e.message : String(e)}`;
    return { ok: false, manifest: null, status: null, bytes: 0, error: msg };
  }
  window.clearTimeout(timeout);

  if (!response.ok) {
    return { ok: false, manifest: null, status: response.status, bytes: 0, error: `HTTP ${response.status}` };
  }

  // Require application/json — no extension-based fallback.
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return { ok: false, manifest: null, status: response.status, bytes: 0, error: `Unexpected Content-Type: ${contentType || '(none)'} — application/json required` };
  }

  // Enforce byte cap by streaming; do not trust Content-Length alone.
  let bytes = 0;
  const chunks = [];
  try {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limits.max_manifest_bytes) {
        await reader.cancel();
        return { ok: false, manifest: null, status: response.status, bytes, error: `Manifest exceeded byte cap (${limits.max_manifest_bytes} bytes)` };
      }
      chunks.push(value);
    }
  } catch (e) {
    return { ok: false, manifest: null, status: response.status, bytes, error: `Read error: ${e && e.message ? e.message : String(e)}` };
  }

  const text = new TextDecoder().decode(mergeChunks(chunks));
  let parsed;
  try {
    parsed = parseManifestJson(text);
  } catch (e) {
    return { ok: false, manifest: null, status: response.status, bytes, error: e.message };
  }

  const validation = validateManifest(parsed, { expectedDeskId: peer.desk_id });
  if (!validation.ok) {
    return { ok: false, manifest: null, status: response.status, bytes, error: `Schema validation failed: ${validation.errors.join('; ')}` };
  }
  return { ok: true, manifest: validation.value, status: response.status, bytes, error: null, warnings: validation.warnings };
}

function mergeChunks(chunks) {
  const total = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Sequential scan runner: one Consent Card at a time, never parallel fetches.
 * Deduplicates by desk_id + full manifest URL (never by origin alone) so
 * circular peer_hints cannot loop. Hard-caps fetches per run.
 * @param {object} args
 * @param {Array} args.peers allowlist peers (from desk.config.json)
 * @param {object} args.config validated host config
 * @param {boolean} args.demoMode use fixtures instead of network
 * @param {Array} args.fixtures demo fixtures (when demoMode)
 * @param {HTMLElement} args.container where consent cards render
 * @param {Function} args.onAudit callback(auditEntry)
 * @param {Function} args.onStatus callback(message) for aria-live announcements
 * @returns {Promise<{manifests:Array, audit:Array, aborted:boolean}>}
 */
export async function runSequentialScan(args) {
  const { peers, config, demoMode, fixtures, container, onAudit, onStatus } = args;
  const audit = [];
  const manifests = [];
  const visited = new Set();
  const queue = [];
  for (const p of peers) {
    const key = `${p.desk_id}|${p.origin}${p.manifest_path}`;
    if (visited.has(key)) continue;
    visited.add(key);
    queue.push(p);
  }

  let fetches = 0;
  for (const peer of queue) {
    if (fetches >= config.limits.max_peers_per_run) {
      const entry = makeAudit(peer, 'Blocked', null, 0, `Per-run cap reached (${config.limits.max_peers_per_run})`);
      audit.push(entry);
      onAudit(entry);
      continue;
    }
    if (onStatus) onStatus(`Consent requested for ${peer.label || peer.desk_id} (${fetches + 1} of ${queue.length})`);
    const { element, promise } = createConsentCard(peer, { source: demoMode ? 'demo' : 'allowed_peers', demoMode });
    container.appendChild(element);
    const decision = await promise;
    element.remove();

    if (decision === 'abort') {
      const entry = makeAudit(peer, 'Aborted', null, 0, 'Visitor aborted scan');
      audit.push(entry);
      onAudit(entry);
      if (onStatus) onStatus('Scan aborted by visitor.');
      return { manifests, audit, aborted: true };
    }
    if (decision === 'skip') {
      const entry = makeAudit(peer, 'Skipped', null, 0, 'Visitor skipped');
      audit.push(entry);
      onAudit(entry);
      continue;
    }

    // decision === 'allow'
    fetches++;
    if (demoMode) {
      const fixture = (fixtures || []).find((f) => f.desk_id === peer.desk_id);
      if (!fixture) {
        const entry = makeAudit(peer, 'Blocked', null, 0, 'No demo fixture for this desk');
        audit.push(entry);
        onAudit(entry);
        continue;
      }
      const validation = validateManifest(fixture.manifest, { expectedDeskId: peer.desk_id });
      if (!validation.ok) {
        const entry = makeAudit(peer, 'Blocked', null, 0, `Fixture validation failed: ${validation.errors.join('; ')}`);
        audit.push(entry);
        onAudit(entry);
        continue;
      }
      const bytes = new TextEncoder().encode(JSON.stringify(fixture.manifest)).byteLength;
      manifests.push(validation.value);
      const entry = makeAudit(peer, 'Allowed (demo fixture)', 200, bytes, 'Offline Preview — zero network requests');
      audit.push(entry);
      onAudit(entry);
      if (onStatus) onStatus(`Loaded demo fixture for ${peer.label || peer.desk_id}.`);
    } else {
      const result = await fetchPeerManifest(peer, config, {});
      if (result.ok) {
        manifests.push(result.manifest);
        const entry = makeAudit(peer, 'Allowed', result.status, result.bytes, 'Schema validation passed');
        audit.push(entry);
        onAudit(entry);
        if (onStatus) onStatus(`Fetched ${peer.label || peer.desk_id}: schema validation passed.`);
      } else {
        const entry = makeAudit(peer, 'Allowed (failed)', result.status, result.bytes, result.error);
        audit.push(entry);
        onAudit(entry);
        if (onStatus) onStatus(`Fetch for ${peer.label || peer.desk_id} failed: ${result.error}`);
      }
    }
  }
  return { manifests, audit, aborted: false };
}

function makeAudit(peer, decision, status, bytes, reason) {
  return {
    timestamp: new Date().toISOString(),
    desk_id: peer.desk_id,
    origin: peer.origin,
    url: `${peer.origin}${peer.manifest_path}`,
    decision,
    http_status: status,
    bytes,
    reason,
  };
}
