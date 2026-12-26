/**
 * LoopClear — local multi-origin dev harness (zero dependencies).
 *
 * Serves three distinct local origins:
 *   http://127.0.0.1:4101  ->  desk-a/
 *   http://127.0.0.1:4102  ->  desk-b/
 *   http://127.0.0.1:4103  ->  desk-c/
 *
 * - Strict Content-Type headers.
 * - Path containment (no directory traversal).
 * - Access-Control-Allow-Origin only for the three local dev origins.
 * - /desk.config.json is served with peer origins rewritten to the local
 *   ports and manifest paths flattened to /manifest.json (each dev origin
 *   serves its desk at the root).
 * - HTML responses get a dev CSP injected so the local harness works without
 *   running sync-vendor --dev first.
 *
 * Run: node scripts/dev-server.mjs
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEV_ORIGINS, buildCsp } from './sync-vendor.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PORTS = [4101, 4102, 4103];
export const DESK_DIRS = { 4101: 'desk-a', 4102: 'desk-b', 4103: 'desk-c' };

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

/**
 * Peer origin for a desk port, given the Host header of the incoming request.
 * - Loopback harness (Host: 127.0.0.1:4101)  -> http://127.0.0.1:<port>
 * - Preview proxy   (Host: 4101-abc.e2b.app)  -> https://<port>-abc.e2b.app
 * The proxy form lets a live multi-origin scan work when the harness is reached
 * through a port-prefixed hostname instead of localhost.
 */
export function peerOriginFor(port, hostHeader) {
  const match = /^(\d+)-(.+)$/.exec(hostHeader || '');
  if (match) return `https://${port}-${match[2]}`;
  return `http://127.0.0.1:${port}`;
}

/** Extra connect-src origins needed for the current request host. */
export function devOriginsForHost(hostHeader) {
  const origins = [...DEV_ORIGINS];
  const match = /^(\d+)-(.+)$/.exec(hostHeader || '');
  if (match) {
    for (const port of PORTS) origins.push(`https://${port}-${match[2]}`);
  }
  return origins;
}

/** True when the request Origin may be granted CORS by this harness. */
export function isAllowedRequestOrigin(origin, hostHeader) {
  if (!origin) return false;
  if (DEV_ORIGINS.includes(origin)) return true;
  return devOriginsForHost(hostHeader).includes(origin);
}

function buildPortByDeskId() {
  const map = {};
  const desks = Object.values(DESK_DIRS).sort();
  desks.forEach((desk, index) => {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(ROOT, desk, 'desk.config.json'), 'utf8'));
      if (config && config.desk_id) map[config.desk_id] = PORTS[index];
    } catch {
      map[desk] = PORTS[index];
    }
  });
  return map;
}

const portByDeskId = buildPortByDeskId();

function devConfigFor(deskDir, hostHeader) {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, deskDir, 'desk.config.json'), 'utf8'));
  const rewritten = { ...config, allowed_peers: (config.allowed_peers || []).map((peer) => {
    const port = portByDeskId[peer.desk_id];
    return port
      ? { ...peer, origin: peerOriginFor(port, hostHeader), manifest_path: '/manifest.json' }
      : peer;
  }) };
  return JSON.stringify(rewritten, null, 2);
}

function injectDevCsp(html, hostHeader) {
  const devCsp = buildCsp(devOriginsForHost(hostHeader));
  const pattern = /(<meta[^>]*http-equiv="Content-Security-Policy"[^>]*content=")[^"]*(")/i;
  return pattern.test(html) ? html.replace(pattern, `$1${devCsp}$2`) : html;
}

function createHandler(port) {
  const deskDir = path.join(ROOT, DESK_DIRS[port]);
  return (req, res) => {
    const requestOrigin = req.headers.origin;
    if (requestOrigin && isAllowedRequestOrigin(requestOrigin, req.headers.host)) {
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Max-Age': '600' });
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method not allowed');
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }
    if (pathname.includes('\\') || pathname.split('/').includes('..')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    if (pathname === '/') pathname = '/index.html';

    if (pathname === '/desk.config.json') {
      const body = devConfigFor(DESK_DIRS[port], req.headers.host);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }

    const resolved = path.resolve(deskDir, `.${pathname}`);
    if (resolved !== deskDir && !resolved.startsWith(deskDir + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const body = fs.readFileSync(resolved);
    const type = CONTENT_TYPES[path.extname(resolved).toLowerCase()] || 'application/octet-stream';
    const bodyToServe = type === 'text/html; charset=utf-8' ? Buffer.from(injectDevCsp(body.toString('utf8'), req.headers.host), 'utf8') : body;
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': bodyToServe.length,
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : bodyToServe);
  };
}

export function startDevServers() {
  const servers = PORTS.map((port) => {
    const server = http.createServer(createHandler(port));
    return new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(port, '0.0.0.0', () => resolve({ port, server }));
    });
  });
  return Promise.all(servers);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  startDevServers()
    .then((started) => {
      for (const entry of started) {
        console.log(`[dev-server] http://127.0.0.1:${entry.port} serving ${DESK_DIRS[entry.port]}/`);
      }
      console.log('[dev-server] Press Ctrl+C to stop.');
    })
    .catch((err) => {
      console.error('[dev-server] failed to start:', err);
      process.exit(1);
    });

  const shutdown = () => {
    console.log('\n[dev-server] shutting down');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
