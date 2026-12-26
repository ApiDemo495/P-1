#!/usr/bin/env node
// LoopClear — vendor sync + CSP generation.
// Copies engine/ + shared-ui/ into each deployable node (desk-a, desk-b, desk-c,
// template-node) so every desk folder works standalone on GitHub Pages.
// Also regenerates the CSP <meta> connect-src in each index.html from
// desk.config.json (single source of truth for peers).
//
// Usage:
//   node scripts/sync-vendor.mjs                 # production mode (default)
//   node scripts/sync-vendor.mjs --mode=development   # local dev origins (127.0.0.1:4101-4103)
//   node scripts/sync-vendor.mjs --check         # verify vendor freshness + CSP agreement (exit 1 on drift)

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NODES = ['desk-a', 'desk-b', 'desk-c', 'template-node'];
const DEV_PORTS = { 'desk-a': 4101, 'desk-b': 4102, 'desk-c': 4103, 'template-node': 4101 };
// Canonical production origins (GitHub Pages). ASSUMPTION: repo owner is
// "ApiDemo495", so project sites live at https://apidemo495.github.io/<repo>/.
// If you fork under a different username, change this ONE map and re-run sync.
const PRODUCTION_ORIGINS = {
  'desk-a': 'https://apidemo495.github.io',
  'desk-b': 'https://apidemo495.github.io',
  'desk-c': 'https://apidemo495.github.io',
};

const args = process.argv.slice(2);
const modeArg = args.includes('--mode=development') ? 'development' : 'production';
const checkOnly = args.includes('--check');

function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8'));
}

function cspForOrigins(origins) {
  const unique = [...new Set(origins)].sort();
  const connect = `'self'${unique.length ? ' ' + unique.join(' ') : ''}`;
  return `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src ${connect}; form-action 'none'; base-uri 'none'`;
}

function extractCsp(html) {
  const m = /<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]*)"/i.exec(html);
  return m ? m[1] : null;
}

function replaceCsp(html, csp) {
  return html.replace(
    /(<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content=")[^"]*(")/i,
    `$1${csp}$2`,
  );
}

/** Regenerate shared-ui/demo-fixtures.js from desk-b/desk-c manifests (drift-proof). */
function regenerateFixtures() {
  const b = readJson(join(ROOT, 'desk-b', 'manifest.json'));
  const c = readJson(join(ROOT, 'desk-c', 'manifest.json'));
  const entry = (m, path) =>
    JSON.stringify(
      { desk_id: m.desk_id, display_name: m.display_name, origin: 'https://apidemo495.github.io', manifest_path: path, source: 'demo-fixture', manifest: m },
      null,
      2,
    );
  const content =
    `// LoopClear — offline demo fixtures (zero network requests).\n` +
    `// These manifests MUST deep-equal desk-b/manifest.json and desk-c/manifest.json.\n` +
    `// tests/cycle-clear.test.mjs enforces this; regenerate with: node scripts/sync-vendor.mjs\n\n` +
    `export const DEMO_FIXTURES = [\n  ${entry(b, '/desk-b/manifest.json').replace(/\n/g, '\n  ')},\n  ${entry(c, '/desk-c/manifest.json').replace(/\n/g, '\n  ')}\n];\n`;
  const p = join(ROOT, 'shared-ui', 'demo-fixtures.js');
  if (!existsSync(p) || readFileSync(p, 'utf8') !== content) {
    writeFileSync(p, content);
    console.log('  regenerated shared-ui/demo-fixtures.js');
  }
}

function configPathFor(node) {
  if (node === 'template-node') return join(ROOT, node, 'desk.config.example.json');
  return join(ROOT, node, 'desk.config.json');
}

function devOriginFor(peerDeskId) {
  const port = DEV_PORTS[peerDeskId] || 4101;
  return `http://127.0.0.1:${port}`;
}

let failures = 0;

function syncNode(node) {
  const nodeDir = join(ROOT, node);
  const cfgPath = configPathFor(node);
  const cfg = readJson(cfgPath);

  // 1. Copy engine/ + shared-ui/ into vendor/
  const copies = [];
  for (const f of readdirSync(join(ROOT, 'engine'))) {
    if (f.endsWith('.js')) copies.push(['engine', f]);
  }
  for (const f of readdirSync(join(ROOT, 'shared-ui'))) {
    if (f.endsWith('.js') || f.endsWith('.css')) copies.push(['shared-ui', f]);
  }
  for (const [dir, f] of copies) {
    const src = readFileSync(join(ROOT, dir, f), 'utf8');
    const destDir = join(nodeDir, 'vendor', dir);
    mkdirSync(destDir, { recursive: true });
    const dest = join(destDir, f);
    if (checkOnly) {
      if (!existsSync(dest) || readFileSync(dest, 'utf8') !== src) {
        console.error(`  STALE: ${node}/vendor/${dir}/${f}`);
        failures++;
      }
    } else {
      writeFileSync(dest, src);
    }
  }

  // 2. Origins per mode. Production mode restores canonical https origins
  // (undoing any earlier --mode=development rewrite); development mode
  // rewrites to 127.0.0.1 so local runs work.
  let origins;
  let effectiveCfg = cfg;
  if (modeArg === 'development' && node !== 'template-node') {
    effectiveCfg = {
      ...cfg,
      allowed_peers: cfg.allowed_peers.map((p) => ({ ...p, origin: devOriginFor(p.desk_id) })),
    };
    origins = effectiveCfg.allowed_peers.map((p) => p.origin);
  } else if (modeArg === 'production' && node !== 'template-node') {
    effectiveCfg = {
      ...cfg,
      allowed_peers: cfg.allowed_peers.map((p) => ({ ...p, origin: PRODUCTION_ORIGINS[p.desk_id] || p.origin })),
    };
    origins = effectiveCfg.allowed_peers.map((p) => p.origin);
  } else {
    origins = cfg.allowed_peers.map((p) => p.origin);
  }

  // 3. CSP in index.html
  const htmlPath = join(nodeDir, 'index.html');
  const html = readFileSync(htmlPath, 'utf8');
  const expectedCsp = cspForOrigins(origins);
  const currentCsp = extractCsp(html);
  if (checkOnly) {
    if (currentCsp !== expectedCsp) {
      console.error(`  CSP MISMATCH in ${node}/index.html\n    expected: ${expectedCsp}\n    actual:   ${currentCsp}`);
      failures++;
    }
    // In production check mode, config origins must match CSP too.
    if (modeArg === 'production') {
      const cfgOrigins = cfg.allowed_peers.map((p) => p.origin);
      if (cspForOrigins(cfgOrigins) !== currentCsp) {
        console.error(`  CSP/CONFIG DISAGREE in ${node}`);
        failures++;
      }
    }
  } else {
    if (currentCsp !== expectedCsp) {
      writeFileSync(htmlPath, replaceCsp(html, expectedCsp));
      console.log(`  ${node}: CSP regenerated (${modeArg})`);
    }
    // Both modes rewrite desk.config.json origins so the file always matches
    // the CSP in index.html (production restores https, development uses 127.0.0.1).
    if (node !== 'template-node' && JSON.stringify(effectiveCfg) !== JSON.stringify(cfg)) {
      writeFileSync(cfgPath, JSON.stringify(effectiveCfg, null, 2) + '\n');
      console.log(`  ${node}: desk.config.json origins rewritten (${modeArg})`);
    }
  }
}

if (!checkOnly) regenerateFixtures();
for (const node of NODES) {
  console.log(`sync ${node} (${modeArg}${checkOnly ? ', check' : ''})…`);
  syncNode(node);
}

if (checkOnly) {
  if (failures > 0) {
    console.error(`\n${failures} consistency failure(s). Run: node scripts/sync-vendor.mjs`);
    process.exit(1);
  }
  console.log('\nAll vendor copies fresh; CSP agrees with desk.config.json.');
} else {
  console.log('\nDone. For local dev: node scripts/sync-vendor.mjs --mode=development && node scripts/dev-server.mjs');
  console.log('Before deploying: node scripts/sync-vendor.mjs  (production mode)');
}
