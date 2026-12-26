// LoopClear — strict runtime validator for untrusted peer manifests & configs.
// Pure ES module: no DOM, no fetch, no dynamic code execution, no regex backtracking.
// Unknown keys are stripped with a warning; dangerous keys are rejected outright.

export const SCHEMA_VERSION = '1.0';

const DESK_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const CANONICAL_KEY_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const ITEM_TYPES = ['physical', 'time_slot'];
const CONDITION_TIERS = [1, 2, 3, 4];
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const MAX_TEXT = 500;
const MAX_TITLE = 120;
const MAX_NOTE = 500;

export function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Recursively scan for prototype-pollution keys. Returns list of paths. */
export function findDangerousKeys(value, path = '$', out = []) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => findDangerousKeys(v, `${path}[${i}]`, out));
  } else if (isPlainObject(value)) {
    for (const k of Object.keys(value)) {
      if (DANGEROUS_KEYS.has(k)) out.push(`${path}.${k}`);
      findDangerousKeys(value[k], `${path}.${k}`, out);
    }
  }
  return out;
}

/** Strip control characters (C0 + DEL) from a string. */
export function stripControlChars(s) {
  return s.replace(/[\u0000-\u001F\u007F]/g, '');
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function decimalPlaces(n) {
  const s = String(n);
  if (s.includes('e') || s.includes('E')) return 99; // scientific notation: treat as precise
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

/**
 * Validate an exact origin string (no path/query/hash/userinfo).
 * Production: https only. Development: https, or http on 127.0.0.1/localhost only.
 * @returns {{ok:boolean, origin:string|null, error:string|null}}
 */
export function validateOriginString(origin, mode = 'production') {
  if (typeof origin !== 'string' || origin.length === 0 || origin.length > 300) {
    return { ok: false, origin: null, error: 'origin must be a non-empty string' };
  }
  if (/[\s\\]/.test(origin)) return { ok: false, origin: null, error: 'origin contains whitespace or backslash' };
  let url;
  try {
    url = new URL(origin);
  } catch {
    return { ok: false, origin: null, error: 'origin is not a valid URL' };
  }
  if (url.username || url.password) return { ok: false, origin: null, error: 'origin must not contain userinfo' };
  if (url.search || url.hash) return { ok: false, origin: null, error: 'origin must not contain query or hash' };
  if (url.pathname !== '/' && url.pathname !== '') {
    return { ok: false, origin: null, error: 'origin must not contain a path' };
  }
  if (url.protocol === 'https:') {
    return { ok: true, origin: url.origin, error: null };
  }
  if (url.protocol === 'http:' && mode === 'development') {
    const host = url.hostname;
    if (host === '127.0.0.1' || host === 'localhost') {
      return { ok: true, origin: url.origin, error: null };
    }
    return { ok: false, origin: null, error: 'http: origins only allowed for 127.0.0.1/localhost in development mode' };
  }
  return { ok: false, origin: null, error: 'origin must use https: (http: only for local development)' };
}

/** Validate a same-origin manifest path. */
export function validateManifestPath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 300) {
    return { ok: false, error: 'manifest_path must be a non-empty string' };
  }
  if (!p.startsWith('/')) return { ok: false, error: 'manifest_path must start with /' };
  if (p.includes('..') || p.includes('\\') || p.includes('?') || p.includes('#')) {
    return { ok: false, error: 'manifest_path must not contain .., backslash, query, or hash' };
  }
  if (!p.endsWith('.json')) return { ok: false, error: 'manifest_path must end with .json' };
  return { ok: true, error: null };
}

export function isValidDeskId(s) {
  return typeof s === 'string' && DESK_ID_RE.test(s);
}

export function isValidCanonicalKey(s) {
  return typeof s === 'string' && CANONICAL_KEY_RE.test(s);
}

function checkText(value, { min = 1, max = MAX_TEXT, field = 'field' } = {}) {
  if (typeof value !== 'string') return { ok: false, error: `${field} must be a string` };
  const cleaned = stripControlChars(value);
  if (cleaned.length < min || cleaned.length > max) {
    return { ok: false, error: `${field} must be ${min}..${max} chars (got ${cleaned.length})` };
  }
  return { ok: true, value: cleaned, error: null };
}

function stripUnknown(obj, allowed, path, warnings) {
  const out = {};
  for (const k of Object.keys(obj)) {
    if (allowed.includes(k)) out[k] = obj[k];
    else warnings.push(`Unknown key stripped at ${path}.${k}`);
  }
  return out;
}

function validatePickupWindow(w, path, errors) {
  if (!isPlainObject(w)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  const warnings = [];
  const o = stripUnknown(w, ['day', 'start', 'end', 'utc_offset'], path, warnings);
  warnings.forEach((x) => errors.push(x)); // surfaced as warnings via caller merge
  const out = {};
  if (!DAYS.includes(o.day)) errors.push(`${path}.day must be one of ${DAYS.join('|')}`);
  else out.day = o.day;

  const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  const endRe = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
  if (typeof o.start !== 'string' || !timeRe.test(o.start)) errors.push(`${path}.start must be HH:MM`);
  else out.start = o.start;
  if (typeof o.end !== 'string' || !endRe.test(o.end)) errors.push(`${path}.end must be HH:MM (24:00 allowed)`);
  else out.end = o.end;
  if (out.start && out.end) {
    const s = Number(out.start.slice(0, 2)) * 60 + Number(out.start.slice(3));
    const e = out.end === '24:00' ? 1440 : Number(out.end.slice(0, 2)) * 60 + Number(out.end.slice(3));
    if (s >= e) errors.push(`${path}: start must be < end`);
  }
  if (typeof o.utc_offset !== 'string' || !/^[+-](0\d|1[0-4]):[0-5]\d$/.test(o.utc_offset)) {
    errors.push(`${path}.utc_offset must be ±HH:MM`);
  } else {
    const hh = Number(o.utc_offset.slice(1, 3));
    const mm = Number(o.utc_offset.slice(4, 6));
    if (hh > 14 || (hh === 14 && mm !== 0)) errors.push(`${path}.utc_offset out of range`);
    else out.utc_offset = o.utc_offset;
  }
  return out;
}

function validateRules(rules, path, errors, warnings) {
  if (!isPlainObject(rules)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  const o = stripUnknown(rules, ['max_distance_km', 'min_overlap_minutes', 'max_hops', 'pickup_windows'], path, warnings);
  const out = {};
  if (!isFiniteNumber(o.max_distance_km) || o.max_distance_km < 0.1 || o.max_distance_km > 100) {
    errors.push(`${path}.max_distance_km must be a number 0.1..100`);
  } else out.max_distance_km = o.max_distance_km;
  if (!isFiniteNumber(o.min_overlap_minutes) || o.min_overlap_minutes < 15 || o.min_overlap_minutes > 720) {
    errors.push(`${path}.min_overlap_minutes must be a number 15..720`);
  } else out.min_overlap_minutes = o.min_overlap_minutes;
  if (!Number.isInteger(o.max_hops) || o.max_hops < 2 || o.max_hops > 6) {
    errors.push(`${path}.max_hops must be an integer 2..6`);
  } else out.max_hops = o.max_hops;
  if (!Array.isArray(o.pickup_windows) || o.pickup_windows.length === 0 || o.pickup_windows.length > 14) {
    errors.push(`${path}.pickup_windows must be an array of 1..14 windows`);
  } else {
    out.pickup_windows = [];
    o.pickup_windows.forEach((w, i) => {
      const v = validatePickupWindow(w, `${path}.pickup_windows[${i}]`, errors);
      if (v && v.day && v.start && v.end && v.utc_offset) out.pickup_windows.push(v);
    });
  }
  return out;
}

function validateZone(zone, path, errors, warnings) {
  if (!isPlainObject(zone)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  const o = stripUnknown(zone, ['label', 'lat', 'lon', 'precision_note'], path, warnings);
  const out = {};
  const label = checkText(o.label, { min: 1, max: 60, field: `${path}.label` });
  if (!label.ok) errors.push(label.error);
  else out.label = label.value;
  if (!isFiniteNumber(o.lat) || o.lat < -90 || o.lat > 90) errors.push(`${path}.lat must be -90..90`);
  else {
    out.lat = o.lat;
    if (decimalPlaces(o.lat) > 4) warnings.push(`${path}.lat has more than 4 decimal places — coordinates look excessively precise; publish only coarse zone coordinates`);
  }
  if (!isFiniteNumber(o.lon) || o.lon < -180 || o.lon > 180) errors.push(`${path}.lon must be -180..180`);
  else {
    out.lon = o.lon;
    if (decimalPlaces(o.lon) > 4) warnings.push(`${path}.lon has more than 4 decimal places — coordinates look excessively precise; publish only coarse zone coordinates`);
  }
  const note = checkText(o.precision_note, { min: 1, max: MAX_TEXT, field: `${path}.precision_note` });
  if (!note.ok) errors.push(note.error);
  else out.precision_note = note.value;
  return out;
}

function validateHave(h, path, errors, warnings) {
  if (!isPlainObject(h)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  const o = stripUnknown(
    h,
    ['item_id', 'canonical_key', 'title', 'item_type', 'condition_tier', 'condition_note', 'quantity', 'max_distance_km'],
    path,
    warnings,
  );
  const out = {};
  const id = checkText(o.item_id, { min: 1, max: 64, field: `${path}.item_id` });
  if (!id.ok) errors.push(id.error);
  else out.item_id = id.value;
  if (!isValidCanonicalKey(o.canonical_key)) errors.push(`${path}.canonical_key must match /^[a-z0-9][a-z0-9-]{1,63}$/`);
  else out.canonical_key = o.canonical_key;
  const title = checkText(o.title, { min: 1, max: MAX_TITLE, field: `${path}.title` });
  if (!title.ok) errors.push(title.error);
  else out.title = title.value;
  if (!ITEM_TYPES.includes(o.item_type)) errors.push(`${path}.item_type must be physical|time_slot`);
  else out.item_type = o.item_type;
  if (!CONDITION_TIERS.includes(o.condition_tier)) errors.push(`${path}.condition_tier must be 1|2|3|4`);
  else out.condition_tier = o.condition_tier;
  const note = checkText(o.condition_note, { min: 0, max: MAX_NOTE, field: `${path}.condition_note` });
  if (!note.ok) errors.push(note.error);
  else out.condition_note = note.value;
  if (!Number.isInteger(o.quantity) || o.quantity < 1 || o.quantity > 10) {
    errors.push(`${path}.quantity must be an integer 1..10`);
  } else out.quantity = o.quantity;
  if (o.max_distance_km !== undefined) {
    if (!isFiniteNumber(o.max_distance_km) || o.max_distance_km < 0.1 || o.max_distance_km > 100) {
      errors.push(`${path}.max_distance_km must be 0.1..100`);
    } else out.max_distance_km = o.max_distance_km;
  }
  return out;
}

function validateWant(w, path, errors, warnings) {
  if (!isPlainObject(w)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  const o = stripUnknown(
    w,
    ['want_id', 'canonical_key', 'title', 'item_type', 'min_condition', 'max_distance_km', 'min_overlap_minutes', 'notes'],
    path,
    warnings,
  );
  const out = {};
  const id = checkText(o.want_id, { min: 1, max: 64, field: `${path}.want_id` });
  if (!id.ok) errors.push(id.error);
  else out.want_id = id.value;
  if (!isValidCanonicalKey(o.canonical_key)) errors.push(`${path}.canonical_key must match /^[a-z0-9][a-z0-9-]{1,63}$/`);
  else out.canonical_key = o.canonical_key;
  const title = checkText(o.title, { min: 1, max: MAX_TITLE, field: `${path}.title` });
  if (!title.ok) errors.push(title.error);
  else out.title = title.value;
  if (!ITEM_TYPES.includes(o.item_type)) errors.push(`${path}.item_type must be physical|time_slot`);
  else out.item_type = o.item_type;
  if (!CONDITION_TIERS.includes(o.min_condition)) errors.push(`${path}.min_condition must be 1|2|3|4`);
  else out.min_condition = o.min_condition;
  if (o.max_distance_km !== undefined) {
    if (!isFiniteNumber(o.max_distance_km) || o.max_distance_km < 0.1 || o.max_distance_km > 100) {
      errors.push(`${path}.max_distance_km must be 0.1..100`);
    } else out.max_distance_km = o.max_distance_km;
  }
  if (o.min_overlap_minutes !== undefined) {
    if (!isFiniteNumber(o.min_overlap_minutes) || o.min_overlap_minutes < 15 || o.min_overlap_minutes > 720) {
      errors.push(`${path}.min_overlap_minutes must be 15..720`);
    } else out.min_overlap_minutes = o.min_overlap_minutes;
  }
  if (o.notes !== undefined) {
    const notes = checkText(o.notes, { min: 0, max: MAX_NOTE, field: `${path}.notes` });
    if (!notes.ok) errors.push(notes.error);
    else out.notes = notes.value;
  }
  return out;
}

/**
 * Validate a desk.config.json object.
 * @param {*} raw parsed JSON (untrusted)
 * @param {object} [opts] {mode: 'production'|'development'}
 * @returns {{ok:boolean, value:object|null, errors:string[], warnings:string[]}}
 */
export function validateDeskConfig(raw, opts = {}) {
  const mode = opts.mode === 'development' ? 'development' : 'production';
  const errors = [];
  const warnings = [];
  if (!isPlainObject(raw)) return { ok: false, value: null, errors: ['config must be a plain object'], warnings };
  const dangerous = findDangerousKeys(raw);
  if (dangerous.length) return { ok: false, value: null, errors: [`Dangerous keys rejected: ${dangerous.join(', ')}`], warnings };

  const o = stripUnknown(raw, ['schema_version', 'desk_id', 'display_name', 'allowed_peers', 'limits', 'public_contact_hint'], '$', warnings);
  const out = {};
  if (o.schema_version !== SCHEMA_VERSION) errors.push(`schema_version must be "${SCHEMA_VERSION}"`);
  else out.schema_version = o.schema_version;
  if (!isValidDeskId(o.desk_id)) errors.push('desk_id must match /^[a-z0-9][a-z0-9-]{1,39}$/');
  else out.desk_id = o.desk_id;
  const name = checkText(o.display_name, { min: 1, max: 60, field: 'display_name' });
  if (!name.ok) errors.push(name.error);
  else out.display_name = name.value;

  if (!Array.isArray(o.allowed_peers) || o.allowed_peers.length > 12) {
    errors.push('allowed_peers must be an array of at most 12 entries');
  } else {
    out.allowed_peers = [];
    const seen = new Set();
    o.allowed_peers.forEach((p, i) => {
      const path = `allowed_peers[${i}]`;
      if (!isPlainObject(p)) {
        errors.push(`${path} must be an object`);
        return;
      }
      const po = stripUnknown(p, ['desk_id', 'origin', 'manifest_path', 'label'], path, warnings);
      const peer = {};
      if (!isValidDeskId(po.desk_id)) errors.push(`${path}.desk_id invalid`);
      else peer.desk_id = po.desk_id;
      const origin = validateOriginString(po.origin, mode);
      if (!origin.ok) errors.push(`${path}.origin: ${origin.error}`);
      else peer.origin = origin.origin;
      const mp = validateManifestPath(po.manifest_path);
      if (!mp.ok) errors.push(`${path}.manifest_path: ${mp.error}`);
      else peer.manifest_path = po.manifest_path;
      const label = checkText(po.label, { min: 1, max: 60, field: `${path}.label` });
      if (!label.ok) errors.push(label.error);
      else peer.label = label.value;
      if (peer.desk_id && peer.origin && peer.manifest_path) {
        const key = `${peer.desk_id}|${peer.origin}${peer.manifest_path}`;
        if (seen.has(key)) warnings.push(`Duplicate allowed_peers entry ignored: ${key}`);
        else {
          seen.add(key);
          out.allowed_peers.push(peer);
        }
      }
    });
  }

  if (!isPlainObject(o.limits)) {
    errors.push('limits must be an object');
  } else {
    const lo = stripUnknown(o.limits, ['max_hops', 'max_peers_per_run', 'fetch_timeout_ms', 'max_manifest_bytes', 'min_overlap_minutes'], 'limits', warnings);
    const clamp = (v, min, max, fallback) => {
      if (!isFiniteNumber(v)) return fallback;
      return Math.min(max, Math.max(min, v));
    };
    out.limits = {
      max_hops: Math.round(clamp(lo.max_hops, 2, 6, 4)),
      max_peers_per_run: Math.round(clamp(lo.max_peers_per_run, 1, 12, 8)),
      fetch_timeout_ms: Math.round(clamp(lo.fetch_timeout_ms, 1000, 15000, 5000)),
      max_manifest_bytes: Math.round(clamp(lo.max_manifest_bytes, 1024, 262144, 65536)),
      min_overlap_minutes: Math.round(clamp(lo.min_overlap_minutes, 15, 720, 30)),
    };
  }

  const hint = checkText(o.public_contact_hint, { min: 1, max: MAX_TEXT, field: 'public_contact_hint' });
  if (!hint.ok) errors.push(hint.error);
  else out.public_contact_hint = hint.value;

  return { ok: errors.length === 0, value: errors.length === 0 ? out : null, errors, warnings };
}

/**
 * Validate a manifest.json object against an expected desk_id (allowlist match).
 * @param {*} raw parsed JSON (untrusted)
 * @param {object} [opts] {expectedDeskId: string|null}
 * @returns {{ok:boolean, value:object|null, errors:string[], warnings:string[]}}
 */
export function validateManifest(raw, opts = {}) {
  const expectedDeskId = opts.expectedDeskId ?? null;
  const errors = [];
  const warnings = [];
  if (!isPlainObject(raw)) return { ok: false, value: null, errors: ['manifest must be a plain object'], warnings };
  const dangerous = findDangerousKeys(raw);
  if (dangerous.length) return { ok: false, value: null, errors: [`Dangerous keys rejected: ${dangerous.join(', ')}`], warnings };

  const o = stripUnknown(
    raw,
    ['schema_version', 'desk_id', 'display_name', 'updated_at', 'zone', 'rules', 'haves', 'wants', 'peer_hints'],
    '$',
    warnings,
  );
  const out = {};
  if (o.schema_version !== SCHEMA_VERSION) errors.push(`schema_version must be "${SCHEMA_VERSION}"`);
  else out.schema_version = o.schema_version;
  if (!isValidDeskId(o.desk_id)) errors.push('desk_id must match /^[a-z0-9][a-z0-9-]{1,39}$/');
  else out.desk_id = o.desk_id;
  if (expectedDeskId !== null && out.desk_id && out.desk_id !== expectedDeskId) {
    errors.push(`desk_id mismatch: manifest "${out.desk_id}" does not match allowlist entry "${expectedDeskId}"`);
  }
  const name = checkText(o.display_name, { min: 1, max: 60, field: 'display_name' });
  if (!name.ok) errors.push(name.error);
  else out.display_name = name.value;
  if (typeof o.updated_at !== 'string' || Number.isNaN(Date.parse(o.updated_at)) || !/^\d{4}-\d{2}-\d{2}T/.test(o.updated_at)) {
    errors.push('updated_at must be an ISO-8601 timestamp string');
  } else out.updated_at = o.updated_at;

  out.zone = validateZone(o.zone, 'zone', errors, warnings);
  out.rules = validateRules(o.rules, 'rules', errors, warnings);

  if (!Array.isArray(o.haves) || o.haves.length > 25) {
    errors.push('haves must be an array of at most 25 items');
  } else {
    out.haves = [];
    const seen = new Set();
    o.haves.forEach((h, i) => {
      const v = validateHave(h, `haves[${i}]`, errors, warnings);
      if (v && v.item_id) {
        if (seen.has(v.item_id)) errors.push(`Duplicate item_id "${v.item_id}"`);
        else {
          seen.add(v.item_id);
          out.haves.push(v);
        }
      }
    });
  }

  if (!Array.isArray(o.wants) || o.wants.length > 25) {
    errors.push('wants must be an array of at most 25 items');
  } else {
    out.wants = [];
    const seen = new Set();
    o.wants.forEach((w, i) => {
      const v = validateWant(w, `wants[${i}]`, errors, warnings);
      if (v && v.want_id) {
        if (seen.has(v.want_id)) errors.push(`Duplicate want_id "${v.want_id}"`);
        else {
          seen.add(v.want_id);
          out.wants.push(v);
        }
      }
    });
  }

  if (o.peer_hints !== undefined) {
    if (!Array.isArray(o.peer_hints) || o.peer_hints.length > 12) {
      errors.push('peer_hints must be an array of at most 12 entries');
    } else {
      out.peer_hints = [];
      o.peer_hints.forEach((p, i) => {
        const path = `peer_hints[${i}]`;
        if (!isPlainObject(p)) {
          errors.push(`${path} must be an object`);
          return;
        }
        const po = stripUnknown(p, ['desk_id', 'manifest_url'], path, warnings);
        const hint = {};
        if (!isValidDeskId(po.desk_id)) errors.push(`${path}.desk_id invalid`);
        else hint.desk_id = po.desk_id;
        // peer_hints are UNTRUSTED: validate shape only, never auto-fetch.
        if (typeof po.manifest_url !== 'string' || po.manifest_url.length > 500) {
          errors.push(`${path}.manifest_url must be a string`);
        } else {
          let u;
          try {
            u = new URL(po.manifest_url);
          } catch {
            errors.push(`${path}.manifest_url is not a valid URL`);
            return;
          }
          if (u.protocol !== 'https:' && u.protocol !== 'http:') {
            errors.push(`${path}.manifest_url must use https: (or http: for local dev)`);
          } else if (u.protocol === 'javascript:' || u.protocol === 'data:') {
            errors.push(`${path}.manifest_url scheme rejected`);
          } else hint.manifest_url = po.manifest_url;
        }
        if (hint.desk_id && hint.manifest_url) out.peer_hints.push(hint);
      });
    }
  }

  return { ok: errors.length === 0, value: errors.length === 0 ? out : null, errors, warnings };
}

/**
 * Strictly parse a manifest response body. Throws on non-JSON.
 * @param {string} text
 * @returns {object} parsed JSON
 */
export function parseManifestJson(text) {
  if (typeof text !== 'string') throw new TypeError('manifest body must be a string');
  if (text.length > 262144) throw new RangeError('manifest body exceeds hard ceiling');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new SyntaxError(`Manifest is not valid JSON: ${e.message}`);
  }
  if (!isPlainObject(parsed)) throw new TypeError('Manifest JSON must be an object');
  return parsed;
}

/**
 * Validate private local limits (browser-only; never sent over the network).
 * @returns {{ok:boolean, value:object|null, errors:string[]}}
 */
export function validatePrivateLimits(raw) {
  const errors = [];
  if (!isPlainObject(raw)) return { ok: false, value: null, errors: ['private limits must be an object'] };
  const dangerous = findDangerousKeys(raw);
  if (dangerous.length) return { ok: false, value: null, errors: [`Dangerous keys rejected: ${dangerous.join(', ')}`] };
  const warnings = [];
  const o = stripUnknown(
    raw,
    ['private_max_distance_km', 'private_min_condition_tier', 'private_min_overlap_minutes', 'blocked_desk_ids', 'excluded_canonical_keys'],
    '$',
    warnings,
  );
  const out = {
    private_max_distance_km: null,
    private_min_condition_tier: null,
    private_min_overlap_minutes: null,
    blocked_desk_ids: [],
    excluded_canonical_keys: [],
  };
  if (o.private_max_distance_km !== undefined && o.private_max_distance_km !== null) {
    if (!isFiniteNumber(o.private_max_distance_km) || o.private_max_distance_km < 0.1 || o.private_max_distance_km > 100) {
      errors.push('private_max_distance_km must be 0.1..100 or null');
    } else out.private_max_distance_km = o.private_max_distance_km;
  }
  if (o.private_min_condition_tier !== undefined && o.private_min_condition_tier !== null) {
    if (!CONDITION_TIERS.includes(o.private_min_condition_tier)) errors.push('private_min_condition_tier must be 1..4 or null');
    else out.private_min_condition_tier = o.private_min_condition_tier;
  }
  if (o.private_min_overlap_minutes !== undefined && o.private_min_overlap_minutes !== null) {
    if (!isFiniteNumber(o.private_min_overlap_minutes) || o.private_min_overlap_minutes < 15 || o.private_min_overlap_minutes > 240) {
      errors.push('private_min_overlap_minutes must be 15..240 or null');
    } else out.private_min_overlap_minutes = o.private_min_overlap_minutes;
  }
  if (o.blocked_desk_ids !== undefined) {
    if (!Array.isArray(o.blocked_desk_ids) || o.blocked_desk_ids.length > 50) errors.push('blocked_desk_ids must be an array of at most 50 slugs');
    else {
      for (const id of o.blocked_desk_ids) {
        if (!isValidDeskId(id)) errors.push(`blocked_desk_ids entry invalid: ${JSON.stringify(id)}`);
        else out.blocked_desk_ids.push(id);
      }
    }
  }
  if (o.excluded_canonical_keys !== undefined) {
    if (!Array.isArray(o.excluded_canonical_keys) || o.excluded_canonical_keys.length > 50) errors.push('excluded_canonical_keys must be an array of at most 50 keys');
    else {
      for (const k of o.excluded_canonical_keys) {
        if (!isValidCanonicalKey(k)) errors.push(`excluded_canonical_keys entry invalid: ${JSON.stringify(k)}`);
        else out.excluded_canonical_keys.push(k);
      }
    }
  }
  return { ok: errors.length === 0, value: errors.length === 0 ? out : null, errors };
}
