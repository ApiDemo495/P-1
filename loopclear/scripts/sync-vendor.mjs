/**
 * LoopClear — vendor sync + CSP generator.
 *
 * Copies engine/ and shared-ui/ into every deployable desk so each desk is
 * fully self-contained, and regenerates each index.html Content-Security-
 * Policy from that desk's desk.config.json.
 *
 * Modes:
 *   prod (default)  connect-src = 'self' + exact allowed_peers origins
 *   dev  (--dev)     connect-src = 'self' + the local dev harness origins
 *
 * Run: node scripts/sync-vendor.mjs [--dev]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DESKS = ['desk-a', 'desk-b', 'desk-c', 'template-node'];

export const DEV_ORIGINS = [
  'http://127.0.0.1:4101',
  'http://127.0.0.1:4102',
  'http://127.0.0.1:4103',
  'http://localhost:4101',
  'http://localhost:4102',
  'http://localhost:4103',
];

export const VENDOR_FILES = [
  'engine/cycle-clear.js',
  'engine/peer-fetch.js',
  'engine/schema-validator.js',
  'engine/explainer.js',
  'shared-ui/styles.css',
  'shared-ui/ring-svg.js',
  'shared-ui/consent-flow.js',
  'shared-ui/commit-slip.js',
  'shared-ui/demo-fixtures.js',
];

export function configPathForDesk(desk) {
  const plain = path.join(ROOT, desk, 'desk.config.json');
  if (fs.existsSync(plain)) return plain;
  return path.join(ROOT, desk, 'desk.config.example.json');
}

export function readDeskConfig(desk) {
  const raw = fs.readFileSync(configPathForDesk(desk), 'utf8');
  return JSON.parse(raw);
}

/** Unique, sorted, exact peer origins from a desk config. */
export function collectOrigins(config) {
  const origins = new Set();
  for (const peer of config.allowed_peers || []) {
    if (!peer || typeof peer.origin !== 'string') continue;
    // Normalize exactly like the runtime does (schema-validator + URL.origin), so the
    // generated CSP can never list an origin the page will not actually request.
    try {
      origins.add(new URL(peer.origin).origin);
    } catch {
      origins.add(peer.origin);
    }
  }
  return [...origins].sort();
}

export function buildConnectSrc(origins) {
  const list = ["'self'", ...origins];
  return list.join(' ');
}

export function buildCsp(origins) {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    `connect-src ${buildConnectSrc(origins)}`,
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
}

/** Extract the connect-src origins from an index.html CSP meta. */
export function readCspOrigins(html) {
  const match = /<meta[^>]*http-equiv="Content-Security-Policy"[^>]*content="([^"]*)"/i.exec(html);
  if (!match) return null;
  const directive = match[1]
    .split(';')
    .map((part) => part.trim())
    .find((part) => /^connect-src\b/i.test(part));
  if (!directive) return null;
  const tokens = directive.split(/\s+/).slice(1);
  return {
    hasSelf: tokens.includes("'self'"),
    origins: tokens.filter((token) => token.startsWith('http:') || token.startsWith('https:')).sort(),
  };
}

function replaceCsp(html, csp) {
  const pattern = /(<meta[^>]*http-equiv="Content-Security-Policy"[^>]*content=")[^"]*(")/i;
  if (!pattern.test(html)) return html;
  return html.replace(pattern, `$1${csp}$2`);
}

function copyVendorFiles(desk) {
  const destRoot = path.join(ROOT, desk, 'vendor');
  fs.mkdirSync(destRoot, { recursive: true });
  const copied = [];
  for (const file of VENDOR_FILES) {
    const src = path.join(ROOT, file);
    const dest = path.join(destRoot, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    copied.push(file);
  }
  return copied;
}

/**
 * Sync every desk. Returns a report.
 * @param {{mode?: 'prod'|'dev'}} options
 */
export function syncAll(options = {}) {
  const mode = options.mode === 'dev' ? 'dev' : 'prod';
  const report = { mode, desks: [] };
  for (const desk of DESKS) {
    const config = readDeskConfig(desk);
    const origins = mode === 'dev' ? [...DEV_ORIGINS] : collectOrigins(config);
    const csp = buildCsp(origins);
    const indexPath = path.join(ROOT, desk, 'index.html');
    const html = fs.readFileSync(indexPath, 'utf8');
    fs.writeFileSync(indexPath, replaceCsp(html, csp));
    const copied = copyVendorFiles(desk);
    report.desks.push({ desk, mode, origins, csp, copied: copied.length });
  }
  return report;
}

/** Return a list of stale or missing vendor copies. */
export function findStaleVendorFiles() {
  const stale = [];
  for (const desk of DESKS) {
    for (const file of VENDOR_FILES) {
      const src = path.join(ROOT, file);
      const dest = path.join(ROOT, desk, 'vendor', file);
      if (!fs.existsSync(dest)) {
        stale.push({ desk, file, reason: 'missing' });
        continue;
      }
      if (fs.readFileSync(src, 'utf8') !== fs.readFileSync(dest, 'utf8')) {
        stale.push({ desk, file, reason: 'content-mismatch' });
      }
    }
  }
  return stale;
}

/**
 * Return a list of CSP/config disagreements. A CSP is accepted when it matches
 * either the production config origins or the explicit local dev origins.
 */
export function cspDisagreements() {
  const problems = [];
  for (const desk of DESKS) {
    const html = fs.readFileSync(path.join(ROOT, desk, 'index.html'), 'utf8');
    const actual = readCspOrigins(html);
    if (!actual) {
      problems.push({ desk, reason: 'missing or unreadable connect-src' });
      continue;
    }
    if (!actual.hasSelf) {
      problems.push({ desk, reason: "connect-src missing 'self'" });
    }
    const config = readDeskConfig(desk);
    const prod = collectOrigins(config).sort();
    const dev = [...DEV_ORIGINS].sort();
    const same = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
    if (!same(actual.origins, prod) && !same(actual.origins, dev)) {
      problems.push({
        desk,
        reason: 'connect-src origins match neither desk.config.json nor the dev origins',
        actual: actual.origins,
        expectedProd: prod,
        expectedDev: dev,
      });
    }
  }
  return problems;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const mode = process.argv.includes('--dev') ? 'dev' : 'prod';
  const report = syncAll({ mode });
  for (const entry of report.desks) {
    console.log(`[sync-vendor] ${entry.desk}: ${entry.mode} CSP connect-src -> ${entry.origins.join(' ') || '(self only)'}`);
  }
  const stale = findStaleVendorFiles();
  if (stale.length > 0) {
    console.error(`[sync-vendor] WARNING: ${stale.length} stale vendor file(s).`);
    process.exitCode = 1;
  }
}
