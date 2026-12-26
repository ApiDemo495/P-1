#!/usr/bin/env node
// LoopClear — zero-dependency local dev harness.
// Serves 3 distinct origins simultaneously:
//   http://127.0.0.1:4101 → desk-a/
//   http://127.0.0.1:4102 → desk-b/
//   http://127.0.0.1:4103 → desk-c/
// Sends Access-Control-Allow-Origin only for these three dev origins
// (GitHub Pages serves Access-Control-Allow-Origin: * for public repos).
//
// Usage:
//   node scripts/sync-vendor.mjs --mode=development   # once, to point configs at 127.0.0.1
//   node scripts/dev-server.mjs
// Before deploying, restore production origins: node scripts/sync-vendor.mjs

import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVERS = [
  { port: 4101, dir: join(ROOT, 'desk-a') },
  { port: 4102, dir: join(ROOT, 'desk-b') },
  { port: 4103, dir: join(ROOT, 'desk-c') },
];
const DEV_ORIGINS = SERVERS.map((s) => `http://127.0.0.1:${s.port}`);

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

function serveFile(req, res, dir) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }
  if (urlPath === '/' || urlPath === '') urlPath = '/index.html';

  // Directory traversal protection: resolve and require containment in dir.
  const filePath = resolve(join(dir, '.' + urlPath));
  if (filePath !== resolve(dir) && !filePath.startsWith(resolve(dir) + sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const type = CONTENT_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(readFileSync(filePath));
}

for (const { port, dir } of SERVERS) {
  const server = createServer((req, res) => {
    // CORS: echo only the three local dev origins; never '*'.
    const origin = req.headers.origin;
    if (origin && DEV_ORIGINS.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end('Method not allowed');
      return;
    }
    serveFile(req, res, dir);
  });
  server.listen(port, '0.0.0.0', () => {
    console.log(`LoopClear dev origin: http://127.0.0.1:${port}  (serving ${dir.replace(ROOT + '/', '')}/)`);
  });
}
console.log('Serving 3 origins. Press Ctrl+C to stop.');
