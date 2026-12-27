/**
 * LoopClear — strict runtime validator for untrusted peer data.
 *
 * No eval, no new Function, no regex backtracking. Unknown keys are stripped
 * with a warning; prototype-pollution keys are hard errors.
 */

import { parseHhmm, parseUtcOffset } from './cycle-clear.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DESK_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const ITEM_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CANONICAL_KEY_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
// C0/C1 controls plus the invisible formatting characters that make text spoofing
// possible: BOM/zero-width chars, joiners, and the bidi control set
// (LRE/RLE/PDF/LRO/RLE and the Unicode 6.3 isolates LRI/RLI/FSI/PDI).
// Stripping these keeps a peer's desk_id or item title from rendering as something
// other than what it is (Trojan Source / RTLO impersonation).
const CONTROL_CHARS_RE =
  /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u2028\u2029]/g;

// Subset used only for reporting: which characters triggered the warning above.
const INVISIBLE_FORMAT_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u2028\u2029]/;
const DAYS = new Set(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);

const CONFIG_KEYS = new Set([
  'schema_version',
  'desk_id',
  'display_name',
  'allowed_peers',
  'limits',
  'public_contact_hint',
]);
const PEER_KEYS = new Set(['desk_id', 'origin', 'manifest_path', 'label']);
const LIMIT_KEYS = new Set([
  'max_hops',
  'max_peers_per_run',
  'fetch_timeout_ms',
  'max_manifest_bytes',
  'min_overlap_minutes',
]);
const MANIFEST_KEYS = new Set([
  'schema_version',
  'desk_id',
  'display_name',
  'updated_at',
  'zone',
  'rules',
  'haves',
  'wants',
  'peer_hints',
]);
const ZONE_KEYS = new Set(['label', 'lat', 'lon', 'precision_note']);
const RULES_KEYS = new Set(['max_distance_km', 'min_overlap_minutes', 'max_hops', 'pickup_windows']);
const WINDOW_KEYS = new Set(['day', 'start', 'end', 'utc_offset']);
const HAVE_KEYS = new Set([
  'item_id',
  'canonical_key',
  'title',
  'item_type',
  'condition_tier',
  'condition_note',
  'quantity',
  'max_distance_km',
]);
const WANT_KEYS = new Set([
  'want_id',
  'canonical_key',
  'title',
  'item_type',
  'min_condition',
  'max_distance_km',
  'min_overlap_minutes',
  'notes',
]);
const HINT_KEYS = new Set(['desk_id', 'manifest_url']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isForbiddenKey(key) {
  return FORBIDDEN_KEYS.has(key) || /^__.*__$/.test(key);
}

function stripControlChars(value) {
  return String(value).replace(CONTROL_CHARS_RE, '');
}

function isLocalHostname(hostname) {
  return (
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

function makeCtx() {
  return { errors: [], warnings: [] };
}

function error(ctx, path, code, message) {
  ctx.errors.push({ path, code, message });
}

function warn(ctx, path, code, message) {
  ctx.warnings.push({ path, code, message });
}

function unknownKeys(ctx, obj, allowed, path) {
  for (const key of Object.keys(obj)) {
    if (isForbiddenKey(key)) {
      error(ctx, `${path}.${key}`, 'forbidden_key', `Forbidden key "${key}" rejected.`);
    } else if (!allowed.has(key)) {
      warn(ctx, `${path}.${key}`, 'unknown_key', `Unknown key "${key}" stripped.`);
    }
  }
}

function cleanCopy(obj) {
  const out = {};
  for (const key of Object.keys(obj)) {
    if (isForbiddenKey(key)) continue;
    out[key] = obj[key];
  }
  return out;
}

function text(ctx, obj, key, path, { min = 1, max = 60, required = true } = {}) {
  const raw = obj[key];
  if (raw === undefined || raw === null) {
    if (required) error(ctx, path, 'missing', `Missing required text field "${key}".`);
    return null;
  }
  if (typeof raw !== 'string') {
    error(ctx, path, 'type', `Field "${key}" must be a string.`);
    return null;
  }
  const cleaned = stripControlChars(raw).trim();
  // A peer can try to impersonate another desk by wrapping a name in invisible
  // formatting (RTLO, zero-width joiners, bidi isolates). The characters are removed
  // rather than rejected, but the visitor is told that the text was altered.
  if (INVISIBLE_FORMAT_RE.test(raw)) {
    warn(
      ctx,
      path,
      'invisible_characters',
      `Invisible formatting characters (bidi control or zero-width) were removed from "${key}".`,
    );
  }
  if (cleaned.length < min) {
    error(ctx, path, 'too_short', `Field "${key}" must be at least ${min} character(s).`);
    return null;
  }
  if (cleaned.length > max) {
    error(ctx, path, 'too_long', `Field "${key}" must be at most ${max} characters.`);
    return null;
  }
  return cleaned;
}

function finiteNumber(ctx, obj, key, path, { min, max, required = true } = {}) {
  const raw = obj[key];
  if (raw === undefined || raw === null) {
    if (required) error(ctx, path, 'missing', `Missing required number field "${key}".`);
    return null;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    error(ctx, path, 'type', `Field "${key}" must be a finite number.`);
    return null;
  }
  if (min !== undefined && raw < min) {
    error(ctx, path, 'out_of_range', `Field "${key}" must be >= ${min}.`);
    return null;
  }
  if (max !== undefined && raw > max) {
    error(ctx, path, 'out_of_range', `Field "${key}" must be <= ${max}.`);
    return null;
  }
  return raw;
}

function integer(ctx, obj, key, path, { min, max, required = true } = {}) {
  const value = finiteNumber(ctx, obj, key, path, { min, max, required });
  if (value === null) return null;
  if (!Number.isInteger(value)) {
    error(ctx, path, 'not_integer', `Field "${key}" must be an integer.`);
    return null;
  }
  return value;
}

function enumValue(ctx, obj, key, path, allowed, { required = true } = {}) {
  const raw = obj[key];
  if (raw === undefined || raw === null) {
    if (required) error(ctx, path, 'missing', `Missing required field "${key}".`);
    return null;
  }
  if (!allowed.has(raw)) {
    error(ctx, path, 'invalid_enum', `Field "${key}" must be one of ${[...allowed].join(', ')}.`);
    return null;
  }
  return raw;
}

function validateDeskId(ctx, value, path) {
  if (typeof value !== 'string') {
    error(ctx, path, 'type', 'desk_id must be a string.');
    return null;
  }
  const cleaned = stripControlChars(value).trim();
  if (INVISIBLE_FORMAT_RE.test(value)) {
    warn(
      ctx,
      path,
      'invisible_characters',
      'Invisible formatting characters were removed from desk_id; the desk is identified by its plain slug.',
    );
  }
  if (!DESK_ID_RE.test(cleaned)) {
    error(ctx, path, 'invalid_desk_id', 'desk_id must match /^[a-z0-9][a-z0-9-]{1,39}$/.');
    return null;
  }
  return cleaned;
}

function validateCanonicalKey(ctx, value, path) {
  if (typeof value !== 'string') {
    error(ctx, path, 'type', 'canonical_key must be a string.');
    return null;
  }
  const cleaned = stripControlChars(value).trim().toLowerCase();
  if (!CANONICAL_KEY_RE.test(cleaned)) {
    error(ctx, path, 'invalid_canonical_key', 'canonical_key must match /^[a-z0-9][a-z0-9-]{1,63}$/.');
    return null;
  }
  if (cleaned !== stripControlChars(value).trim()) {
    warn(ctx, path, 'normalized', 'canonical_key was normalized to lowercase.');
  }
  return cleaned;
}

/**
 * Validate an exact origin. https: always allowed; http: only for explicit
 * local dev hosts (127.0.0.1 / localhost) with an explicit port.
 */
/**
 * @param {string} value candidate origin
 * @param {{allowHttpLocal?: boolean, pageHost?: string}} [options]
 *   allowHttpLocal enables http: peers in local dev mode only. When enabled an
 *   http: peer must use an explicit port and be either a loopback host or the
 *   exact host the page itself was served from (multi-port dev harness on one
 *   machine). Production (https:) peers are always accepted.
 */
export function validateOrigin(value, { allowHttpLocal = false, pageHost = '' } = {}) {
  if (typeof value !== 'string') return { ok: false, reason: 'origin must be a string' };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'origin is not a valid URL' };
  }
  if (url.username || url.password) return { ok: false, reason: 'origin must not contain userinfo' };
  if (url.pathname !== '/' || url.search || url.hash) {
    return { ok: false, reason: 'origin must be exact (no path, query, or hash)' };
  }
  if (url.protocol === 'https:') {
    if (!url.hostname) return { ok: false, reason: 'origin missing host' };
    return { ok: true, origin: `${url.protocol}//${url.host}` };
  }
  if (url.protocol === 'http:') {
    if (!allowHttpLocal) return { ok: false, reason: 'http: origins are only allowed in local dev mode' };
    const sameHostAsPage = Boolean(pageHost) && url.hostname === pageHost;
    if (!isLocalHostname(url.hostname) && !sameHostAsPage) {
      return { ok: false, reason: 'http: origin must be 127.0.0.1, localhost, or the same host as the page' };
    }
    if (!/^\d+$/.test(url.port)) return { ok: false, reason: 'http: origin must include an explicit port' };
    return { ok: true, origin: `${url.protocol}//${url.host}` };
  }
  return { ok: false, reason: 'origin must use https: (or explicit local http: in dev mode)' };
}

/** Validate a same-origin manifest path. */
export function validateManifestPath(value, path, ctx) {
  if (typeof value !== 'string') {
    error(ctx, path, 'type', 'manifest_path must be a string.');
    return null;
  }
  const cleaned = stripControlChars(value).trim();
  if (!cleaned.startsWith('/') || cleaned.startsWith('//')) {
    error(ctx, path, 'invalid_path', 'manifest_path must start with a single "/".');
    return null;
  }
  if (cleaned.includes('..') || cleaned.includes('\\')) {
    error(ctx, path, 'path_traversal', 'manifest_path must not contain ".." or "\\".');
    return null;
  }
  if (cleaned.includes('?') || cleaned.includes('#')) {
    error(ctx, path, 'invalid_path', 'manifest_path must not contain a query string or hash.');
    return null;
  }
  if (!cleaned.endsWith('.json')) {
    error(ctx, path, 'invalid_path', 'manifest_path must end with ".json".');
    return null;
  }
  if (cleaned.length > 200) {
    error(ctx, path, 'too_long', 'manifest_path is too long.');
    return null;
  }
  return cleaned;
}

function validatePickupWindow(ctx, raw, path) {
  if (!isPlainObject(raw)) {
    error(ctx, path, 'type', 'pickup window must be a plain object.');
    return null;
  }
  unknownKeys(ctx, raw, WINDOW_KEYS, path);
  const src = cleanCopy(raw);
  const day = enumValue(ctx, src, 'day', `${path}.day`, DAYS);
  const startRaw = src.start;
  const endRaw = src.end;
  const start = parseHhmm(startRaw);
  const end = parseHhmm(endRaw);
  if (start === null) error(ctx, `${path}.start`, 'invalid_time', 'start must be a valid HH:MM time.');
  if (end === null) error(ctx, `${path}.end`, 'invalid_time', 'end must be a valid HH:MM time (24:00 allowed).');
  const offset = parseUtcOffset(src.utc_offset);
  if (offset === null) {
    error(ctx, `${path}.utc_offset`, 'invalid_offset', 'utc_offset must be a valid ±HH:MM value.');
  }
  if (start !== null && end !== null && start >= end) {
    error(ctx, path, 'invalid_window', 'start must be strictly earlier than end.');
  }
  if (start === null || end === null || offset === null || day === undefined || day === null) return null;
  return { day, start: startRaw, end: endRaw, utc_offset: src.utc_offset };
}

function validatePickupWindows(ctx, raw, path) {
  if (!Array.isArray(raw)) {
    error(ctx, path, 'type', 'pickup_windows must be an array.');
    return null;
  }
  if (raw.length === 0) {
    error(ctx, path, 'empty', 'pickup_windows must not be empty.');
    return null;
  }
  if (raw.length > 21) {
    error(ctx, path, 'too_many', 'pickup_windows must contain at most 21 entries.');
    return null;
  }
  const out = [];
  raw.forEach((item, index) => {
    const validated = validatePickupWindow(ctx, item, `${path}[${index}]`);
    if (validated) out.push(validated);
  });
  return out;
}

function validateHave(ctx, raw, path) {
  if (!isPlainObject(raw)) {
    error(ctx, path, 'type', 'have must be a plain object.');
    return null;
  }
  unknownKeys(ctx, raw, HAVE_KEYS, path);
  const src = cleanCopy(raw);
  const itemId = text(ctx, src, 'item_id', `${path}.item_id`, { min: 1, max: 64 });
  if (itemId && !ITEM_ID_RE.test(itemId)) {
    error(ctx, `${path}.item_id`, 'invalid_id', 'item_id must match /^[a-z0-9][a-z0-9-]{0,63}$/.');
    return null;
  }
  const canonicalKey = validateCanonicalKey(ctx, src.canonical_key, `${path}.canonical_key`);
  const title = text(ctx, src, 'title', `${path}.title`, { min: 1, max: 120 });
  const itemType = enumValue(ctx, src, 'item_type', `${path}.item_type`, new Set(['physical', 'time_slot']));
  const conditionTier = integer(ctx, src, 'condition_tier', `${path}.condition_tier`, { min: 1, max: 4 });
  const conditionNote = text(ctx, src, 'condition_note', `${path}.condition_note`, {
    min: 0,
    max: 200,
    required: false,
  });
  const quantity = integer(ctx, src, 'quantity', `${path}.quantity`, { min: 1, max: 10 });
  const maxDistance = finiteNumber(ctx, src, 'max_distance_km', `${path}.max_distance_km`, {
    min: 0.1,
    max: 100,
    required: false,
  });
  if (!itemId || !canonicalKey || !title || !itemType || !conditionTier || !quantity) return null;
  const out = {
    item_id: itemId,
    canonical_key: canonicalKey,
    title,
    item_type: itemType,
    condition_tier: conditionTier,
    quantity,
  };
  if (conditionNote) out.condition_note = conditionNote;
  if (maxDistance !== null) out.max_distance_km = maxDistance;
  return out;
}

function validateWant(ctx, raw, path) {
  if (!isPlainObject(raw)) {
    error(ctx, path, 'type', 'want must be a plain object.');
    return null;
  }
  unknownKeys(ctx, raw, WANT_KEYS, path);
  const src = cleanCopy(raw);
  const wantId = text(ctx, src, 'want_id', `${path}.want_id`, { min: 1, max: 64 });
  if (wantId && !ITEM_ID_RE.test(wantId)) {
    error(ctx, `${path}.want_id`, 'invalid_id', 'want_id must match /^[a-z0-9][a-z0-9-]{0,63}$/.');
    return null;
  }
  const canonicalKey = validateCanonicalKey(ctx, src.canonical_key, `${path}.canonical_key`);
  const title = text(ctx, src, 'title', `${path}.title`, { min: 1, max: 120 });
  const itemType = enumValue(ctx, src, 'item_type', `${path}.item_type`, new Set(['physical', 'time_slot']));
  const minCondition = integer(ctx, src, 'min_condition', `${path}.min_condition`, { min: 1, max: 4 });
  const maxDistance = finiteNumber(ctx, src, 'max_distance_km', `${path}.max_distance_km`, {
    min: 0.1,
    max: 100,
    required: false,
  });
  const minOverlap = finiteNumber(ctx, src, 'min_overlap_minutes', `${path}.min_overlap_minutes`, {
    min: 15,
    max: 720,
    required: false,
  });
  const notes = text(ctx, src, 'notes', `${path}.notes`, { min: 0, max: 300, required: false });
  if (!wantId || !canonicalKey || !title || !itemType || !minCondition) return null;
  const out = {
    want_id: wantId,
    canonical_key: canonicalKey,
    title,
    item_type: itemType,
    min_condition: minCondition,
  };
  if (maxDistance !== null) out.max_distance_km = maxDistance;
  if (minOverlap !== null) out.min_overlap_minutes = minOverlap;
  if (notes) out.notes = notes;
  return out;
}

function validatePeerHint(ctx, raw, path, allowHttpLocal, pageHost) {
  if (!isPlainObject(raw)) {
    error(ctx, path, 'type', 'peer_hint must be a plain object.');
    return null;
  }
  unknownKeys(ctx, raw, HINT_KEYS, path);
  const src = cleanCopy(raw);
  const deskId = validateDeskId(ctx, src.desk_id, `${path}.desk_id`);
  const manifestUrl = src.manifest_url;
  if (typeof manifestUrl !== 'string') {
    error(ctx, `${path}.manifest_url`, 'type', 'manifest_url must be a string.');
    return null;
  }
  let url;
  try {
    url = new URL(manifestUrl);
  } catch {
    error(ctx, `${path}.manifest_url`, 'invalid_url', 'manifest_url must be an absolute URL.');
    return null;
  }
  if (url.username || url.password) {
    error(ctx, `${path}.manifest_url`, 'invalid_url', 'manifest_url must not contain credentials.');
    return null;
  }
  const localHttp = allowHttpLocal
    && url.protocol === 'http:'
    && (isLocalHostname(url.hostname) || (pageHost && url.hostname === pageHost));
  if (url.protocol !== 'https:' && !localHttp) {
    error(ctx, `${path}.manifest_url`, 'invalid_url', 'manifest_url must use https:.');
    return null;
  }
  if (!url.pathname.endsWith('.json')) {
    error(ctx, `${path}.manifest_url`, 'invalid_url', 'manifest_url must point at a .json document.');
    return null;
  }
  if (!deskId) return null;
  warn(ctx, path, 'untrusted_hint', 'peer_hint is untrusted; it is never auto-fetched.');
  return { desk_id: deskId, manifest_url: stripControlChars(manifestUrl) };
}

/**
 * Validate a host desk.config.json.
 * @param {object} raw parsed JSON
 * @param {object} opts { hostname, dev }
 */
export function validateDeskConfig(raw, opts = {}) {
  const ctx = makeCtx();
  const hostname = typeof opts.hostname === 'string' ? opts.hostname : 'example.com';
  const allowHttpLocal = Boolean(opts.dev) || isLocalHostname(hostname) || opts.pageProtocol === 'http:';

  if (!isPlainObject(raw)) {
    error(ctx, '$', 'type', 'desk config must be a plain object.');
    return { ok: false, data: null, errors: ctx.errors, warnings: ctx.warnings };
  }
  unknownKeys(ctx, raw, CONFIG_KEYS, '$');
  const src = cleanCopy(raw);

  if (src.schema_version !== '1.0') {
    error(ctx, '$.schema_version', 'invalid_version', 'schema_version must be "1.0".');
  }
  const deskId = validateDeskId(ctx, src.desk_id, '$.desk_id');
  const displayName = text(ctx, src, 'display_name', '$.display_name', { min: 1, max: 60 });
  const contactHint = text(ctx, src, 'public_contact_hint', '$.public_contact_hint', {
    min: 0,
    max: 200,
    required: false,
  });

  const peersRaw = src.allowed_peers;
  const peers = [];
  if (!Array.isArray(peersRaw)) {
    error(ctx, '$.allowed_peers', 'type', 'allowed_peers must be an array.');
  } else if (peersRaw.length > 12) {
    error(ctx, '$.allowed_peers', 'too_many', 'allowed_peers must contain at most 12 entries.');
  } else {
    peersRaw.forEach((rawPeer, index) => {
      const path = `$.allowed_peers[${index}]`;
      if (!isPlainObject(rawPeer)) {
        error(ctx, path, 'type', 'allowed peer must be a plain object.');
        return;
      }
      unknownKeys(ctx, rawPeer, PEER_KEYS, path);
      const peer = cleanCopy(rawPeer);
      const peerDeskId = validateDeskId(ctx, peer.desk_id, `${path}.desk_id`);
      const originCheck = validateOrigin(peer.origin, { allowHttpLocal, pageHost: hostname });
      if (!originCheck.ok) {
        error(ctx, `${path}.origin`, 'invalid_origin', originCheck.reason);
      }
      const manifestPath = validateManifestPath(peer.manifest_path, `${path}.manifest_path`, ctx);
      const label = text(ctx, peer, 'label', `${path}.label`, { min: 1, max: 60 });
      if (peerDeskId && originCheck.ok && manifestPath && label) {
        peers.push({ desk_id: peerDeskId, origin: originCheck.origin, manifest_path: manifestPath, label });
      }
    });
  }

  const limitsRaw = src.limits;
  let limits = {
    max_hops: 4,
    max_peers_per_run: 8,
    fetch_timeout_ms: 5000,
    max_manifest_bytes: 65536,
    min_overlap_minutes: 30,
  };
  if (!isPlainObject(limitsRaw)) {
    error(ctx, '$.limits', 'type', 'limits must be a plain object.');
  } else {
    unknownKeys(ctx, limitsRaw, LIMIT_KEYS, '$.limits');
    const srcLimits = cleanCopy(limitsRaw);
    const clamp = (value, min, max, fallback) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
      return Math.max(min, Math.min(max, Math.round(value)));
    };
    if (srcLimits.max_hops !== undefined) {
      if (typeof srcLimits.max_hops !== 'number' || !Number.isFinite(srcLimits.max_hops)) {
        error(ctx, '$.limits.max_hops', 'type', 'max_hops must be a finite number.');
      } else limits.max_hops = clamp(srcLimits.max_hops, 2, 6, 4);
    }
    if (srcLimits.max_peers_per_run !== undefined) {
      if (typeof srcLimits.max_peers_per_run !== 'number' || !Number.isFinite(srcLimits.max_peers_per_run)) {
        error(ctx, '$.limits.max_peers_per_run', 'type', 'max_peers_per_run must be a finite number.');
      } else limits.max_peers_per_run = clamp(srcLimits.max_peers_per_run, 1, 12, 8);
    }
    if (srcLimits.fetch_timeout_ms !== undefined) {
      if (typeof srcLimits.fetch_timeout_ms !== 'number' || !Number.isFinite(srcLimits.fetch_timeout_ms)) {
        error(ctx, '$.limits.fetch_timeout_ms', 'type', 'fetch_timeout_ms must be a finite number.');
      } else limits.fetch_timeout_ms = clamp(srcLimits.fetch_timeout_ms, 1000, 30000, 5000);
    }
    if (srcLimits.max_manifest_bytes !== undefined) {
      if (typeof srcLimits.max_manifest_bytes !== 'number' || !Number.isFinite(srcLimits.max_manifest_bytes)) {
        error(ctx, '$.limits.max_manifest_bytes', 'type', 'max_manifest_bytes must be a finite number.');
      } else limits.max_manifest_bytes = clamp(srcLimits.max_manifest_bytes, 1024, 262144, 65536);
    }
    if (srcLimits.min_overlap_minutes !== undefined) {
      if (typeof srcLimits.min_overlap_minutes !== 'number' || !Number.isFinite(srcLimits.min_overlap_minutes)) {
        error(ctx, '$.limits.min_overlap_minutes', 'type', 'min_overlap_minutes must be a finite number.');
      } else limits.min_overlap_minutes = clamp(srcLimits.min_overlap_minutes, 15, 720, 30);
    }
  }

  const ok = ctx.errors.length === 0 && deskId && displayName && peers.length > 0;
  const data = ok
    ? {
        schema_version: '1.0',
        desk_id: deskId,
        display_name: displayName,
        allowed_peers: peers,
        limits,
        public_contact_hint: contactHint || '',
      }
    : null;
  return { ok, data, errors: ctx.errors, warnings: ctx.warnings };
}

/**
 * Validate a public manifest.json.
 * @param {object} raw parsed JSON
 * @param {object} opts { expectedDeskId, hostname, dev }
 */
export function validateManifest(raw, opts = {}) {
  const ctx = makeCtx();
  const hostname = typeof opts.hostname === 'string' ? opts.hostname : 'example.com';
  const allowHttpLocal = Boolean(opts.dev) || isLocalHostname(hostname) || opts.pageProtocol === 'http:';

  if (!isPlainObject(raw)) {
    error(ctx, '$', 'type', 'manifest must be a plain object.');
    return { ok: false, data: null, errors: ctx.errors, warnings: ctx.warnings };
  }
  unknownKeys(ctx, raw, MANIFEST_KEYS, '$');
  const src = cleanCopy(raw);

  if (src.schema_version !== '1.0') {
    error(ctx, '$.schema_version', 'invalid_version', 'schema_version must be "1.0".');
  }
  const deskId = validateDeskId(ctx, src.desk_id, '$.desk_id');
  if (deskId && opts.expectedDeskId && deskId !== opts.expectedDeskId) {
    error(ctx, '$.desk_id', 'desk_id_mismatch', `manifest desk_id "${deskId}" does not match allowlist desk_id "${opts.expectedDeskId}".`);
  }
  const displayName = text(ctx, src, 'display_name', '$.display_name', { min: 1, max: 60 });

  let updatedAt = null;
  if (typeof src.updated_at !== 'string' || !ISO_RE.test(src.updated_at)) {
    error(ctx, '$.updated_at', 'invalid_timestamp', 'updated_at must be an ISO-8601 timestamp string.');
  } else {
    updatedAt = src.updated_at;
  }

  let zone = null;
  if (!isPlainObject(src.zone)) {
    error(ctx, '$.zone', 'type', 'zone must be a plain object.');
  } else {
    unknownKeys(ctx, src.zone, ZONE_KEYS, '$.zone');
    const z = cleanCopy(src.zone);
    const label = text(ctx, z, 'label', '$.zone.label', { min: 1, max: 60 });
    const lat = finiteNumber(ctx, z, 'lat', '$.zone.lat', { min: -90, max: 90 });
    const lon = finiteNumber(ctx, z, 'lon', '$.zone.lon', { min: -180, max: 180 });
    const precisionNote = text(ctx, z, 'precision_note', '$.zone.precision_note', { min: 1, max: 200 });
    if (lat !== null) {
      const decimals = String(z.lat).includes('.') ? String(z.lat).split('.')[1].length : 0;
      if (decimals > 4) {
        warn(ctx, '$.zone.lat', 'excessive_precision', 'Zone coordinate looks excessively precise; publish coarse rounded coordinates only.');
      }
    }
    if (lon !== null) {
      const decimals = String(z.lon).includes('.') ? String(z.lon).split('.')[1].length : 0;
      if (decimals > 4) {
        warn(ctx, '$.zone.lon', 'excessive_precision', 'Zone coordinate looks excessively precise; publish coarse rounded coordinates only.');
      }
    }
    if (label && lat !== null && lon !== null && precisionNote) {
      zone = { label, lat, lon, precision_note: precisionNote };
    }
  }

  let rules = null;
  if (!isPlainObject(src.rules)) {
    error(ctx, '$.rules', 'type', 'rules must be a plain object.');
  } else {
    unknownKeys(ctx, src.rules, RULES_KEYS, '$.rules');
    const r = cleanCopy(src.rules);
    const maxDistance = finiteNumber(ctx, r, 'max_distance_km', '$.rules.max_distance_km', { min: 0.1, max: 100 });
    const minOverlap = finiteNumber(ctx, r, 'min_overlap_minutes', '$.rules.min_overlap_minutes', { min: 15, max: 720 });
    const maxHops = integer(ctx, r, 'max_hops', '$.rules.max_hops', { min: 2, max: 6 });
    const windows = validatePickupWindows(ctx, r.pickup_windows, '$.rules.pickup_windows');
    if (maxDistance !== null && minOverlap !== null && maxHops !== null && windows) {
      rules = { max_distance_km: maxDistance, min_overlap_minutes: minOverlap, max_hops: maxHops, pickup_windows: windows };
    }
  }

  let haves = [];
  if (!Array.isArray(src.haves)) {
    error(ctx, '$.haves', 'type', 'haves must be an array.');
  } else if (src.haves.length > 25) {
    error(ctx, '$.haves', 'too_many', 'haves must contain at most 25 items.');
  } else {
    const seen = new Set();
    src.haves.forEach((rawHave, index) => {
      const validated = validateHave(ctx, rawHave, `$.haves[${index}]`);
      if (!validated) return;
      if (seen.has(validated.item_id)) {
        error(ctx, `$.haves[${index}].item_id`, 'duplicate_id', `Duplicate item_id "${validated.item_id}".`);
        return;
      }
      seen.add(validated.item_id);
      haves.push(validated);
    });
  }

  let wants = [];
  if (!Array.isArray(src.wants)) {
    error(ctx, '$.wants', 'type', 'wants must be an array.');
  } else if (src.wants.length > 25) {
    error(ctx, '$.wants', 'too_many', 'wants must contain at most 25 items.');
  } else {
    const seen = new Set();
    src.wants.forEach((rawWant, index) => {
      const validated = validateWant(ctx, rawWant, `$.wants[${index}]`);
      if (!validated) return;
      if (seen.has(validated.want_id)) {
        error(ctx, `$.wants[${index}].want_id`, 'duplicate_id', `Duplicate want_id "${validated.want_id}".`);
        return;
      }
      seen.add(validated.want_id);
      wants.push(validated);
    });
  }

  let peerHints = [];
  if (src.peer_hints !== undefined) {
    if (!Array.isArray(src.peer_hints)) {
      error(ctx, '$.peer_hints', 'type', 'peer_hints must be an array.');
    } else if (src.peer_hints.length > 12) {
      error(ctx, '$.peer_hints', 'too_many', 'peer_hints must contain at most 12 entries.');
    } else {
      src.peer_hints.forEach((rawHint, index) => {
        const validated = validatePeerHint(ctx, rawHint, `$.peer_hints[${index}]`, allowHttpLocal, hostname);
        if (validated) peerHints.push(validated);
      });
    }
  }

  const ok =
    ctx.errors.length === 0 &&
    deskId &&
    displayName &&
    updatedAt &&
    zone &&
    rules &&
    Array.isArray(haves) &&
    Array.isArray(wants);
  const data = ok
    ? {
        schema_version: '1.0',
        desk_id: deskId,
        display_name: displayName,
        updated_at: updatedAt,
        zone,
        rules,
        haves,
        wants,
        peer_hints: peerHints,
      }
    : null;
  return { ok, data, errors: ctx.errors, warnings: ctx.warnings };
}

/** Validate private local deal limits (never sent over the network). */
export function validatePrivateLimits(raw) {
  const ctx = makeCtx();
  const src = isPlainObject(raw) ? cleanCopy(raw) : {};
  const allowed = new Set([
    'private_max_distance_km',
    'private_min_condition_tier',
    'private_min_overlap_minutes',
    'blocked_desk_ids',
    'excluded_canonical_keys',
  ]);
  unknownKeys(ctx, src, allowed, '$');

  const out = {
    private_max_distance_km: null,
    private_min_condition_tier: null,
    private_min_overlap_minutes: null,
    blocked_desk_ids: [],
    excluded_canonical_keys: [],
  };

  // Every private limit is optional (§5.3): an explicit null (empty form field)
  // means "no override", never "missing required field".
  if (src.private_max_distance_km !== undefined && src.private_max_distance_km !== null) {
    const v = finiteNumber(ctx, src, 'private_max_distance_km', '$.private_max_distance_km', { min: 0.1, max: 100 });
    if (v !== null) out.private_max_distance_km = v;
  }
  if (src.private_min_condition_tier !== undefined && src.private_min_condition_tier !== null) {
    const v = integer(ctx, src, 'private_min_condition_tier', '$.private_min_condition_tier', { min: 1, max: 4 });
    if (v !== null) out.private_min_condition_tier = v;
  }
  if (src.private_min_overlap_minutes !== undefined && src.private_min_overlap_minutes !== null) {
    const v = finiteNumber(ctx, src, 'private_min_overlap_minutes', '$.private_min_overlap_minutes', { min: 15, max: 240 });
    if (v !== null) out.private_min_overlap_minutes = v;
  }
  if (src.blocked_desk_ids !== undefined && src.blocked_desk_ids !== null) {
    if (!Array.isArray(src.blocked_desk_ids)) {
      error(ctx, '$.blocked_desk_ids', 'type', 'blocked_desk_ids must be an array.');
    } else if (src.blocked_desk_ids.length > 12) {
      error(ctx, '$.blocked_desk_ids', 'too_many', 'blocked_desk_ids must contain at most 12 entries.');
    } else {
      for (const id of src.blocked_desk_ids) {
        const cleaned = validateDeskId(ctx, id, '$.blocked_desk_ids');
        if (cleaned) out.blocked_desk_ids.push(cleaned);
      }
    }
  }
  if (src.excluded_canonical_keys !== undefined && src.excluded_canonical_keys !== null) {
    if (!Array.isArray(src.excluded_canonical_keys)) {
      error(ctx, '$.excluded_canonical_keys', 'type', 'excluded_canonical_keys must be an array.');
    } else if (src.excluded_canonical_keys.length > 25) {
      error(ctx, '$.excluded_canonical_keys', 'too_many', 'excluded_canonical_keys must contain at most 25 entries.');
    } else {
      for (const key of src.excluded_canonical_keys) {
        const cleaned = validateCanonicalKey(ctx, key, '$.excluded_canonical_keys');
        if (cleaned) out.excluded_canonical_keys.push(cleaned);
      }
    }
  }

  return { ok: ctx.errors.length === 0, data: out, errors: ctx.errors, warnings: ctx.warnings };
}

/**
 * Parse a peer JSON payload strictly. Returns a plain object or a clean error.
 */
export function parsePeerJson(text, { maxBytes = 262144 } = {}) {
  if (typeof text !== 'string') return { ok: false, error: 'payload is not text' };
  if (text.length > maxBytes) return { ok: false, error: 'payload exceeds byte cap' };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `invalid JSON: ${err && err.message ? err.message : 'parse error'}` };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: 'payload is not a JSON object' };
  return { ok: true, data: parsed };
}
