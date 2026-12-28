/**
 * LoopClear — local single-port dev harness.
 *
 * Serves all three desks from a single port with path-based routing:
 *   http://127.0.0.1:8080/desk-a/  ->  desk-a/
 *   http://127.0.0.1:8080/desk-b/  ->  desk-b/
 *   http://127.0.0.1:8080/desk-c/  ->  desk-c/
 *
 * - Strict Content-Type headers.
 * - Path containment (no directory traversal).
 * - Access-Control-Allow-Origin for local dev origins.
 * - /desk.config.json is served with peer origins rewritten.
 * - HTML responses get a dev CSP injected.
 *
 * Run: node scripts/dev-server-single-port.mjs [--port 8080]
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCsp } from './sync-vendor.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGS = process.argv.slice(2);

function flagValue(name) {
  const i = ARGS.indexOf(name);
  return i >= 0 && ARGS[i + 1] ? ARGS[i + 1] : '';
}

const PORT = Number(flagValue('--port') || process.env.LOOPCLEAR_PORT || 8080);
const DESKS = ['desk-a', 'desk-b', 'desk-c'];

// Build a map of desk_id to desk directory
function buildDeskMap() {
  const map = {};
  for (const desk of DESKS) {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(ROOT, desk, 'desk.config.json'), 'utf8'));
      if (config && config.desk_id) map[config.desk_id] = desk;
    } catch {
      map[desk] = desk;
    }
  }
  return map;
}

const deskMap = buildDeskMap();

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

// Dev origins for CSP - use the single port for all
const DEV_ORIGINS = [
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
];

function getDevOrigins(hostHeader) {
  const origins = [...DEV_ORIGINS];
  const match = /^(\d+)-(.+)$/.exec(hostHeader || '');
  if (match) {
    origins.push(`https://${PORT}-${match[2]}`);
  }
  return origins;
}

function isAllowedRequestOrigin(origin, hostHeader) {
  if (!origin) return false;
  if (DEV_ORIGINS.includes(origin)) return true;
  return getDevOrigins(hostHeader).includes(origin);
}

function peerOriginFor(desk, hostHeader) {
  const match = /^(\d+)-(.+)$/.exec(hostHeader || '');
  if (match) return `https://${PORT}-${match[2]}`;
  return `http://127.0.0.1:${PORT}`;
}

function devConfigFor(deskDir, hostHeader) {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, deskDir, 'desk.config.json'), 'utf8'));
  
  // Map desk_id to path on the single port
  const peerOrigins = {};
  for (const [deskId, dir] of Object.entries(deskMap)) {
    if (dir !== deskDir) {
      peerOrigins[deskId] = peerOriginFor(dir, hostHeader);
    }
  }
  
  const rewritten = { ...config, 
    allowed_peers: (config.allowed_peers || []).map((peer) => {
      const origin = peerOrigins[peer.desk_id];
      return origin
        ? { ...peer, origin, manifest_path: `/${peer.desk_id}/manifest.json` }
        : peer;
    })
  };
  return JSON.stringify(rewritten, null, 2);
}

function injectDevCsp(html, hostHeader) {
  const devCsp = buildCsp(getDevOrigins(hostHeader));
  const pattern = /(<meta[^>]*http-equiv="Content-Security-Policy"[^>]*content=")[^"]*(")/i;
  return pattern.test(html) ? html.replace(pattern, `$1${devCsp}$2`) : html;
}

// Extract desk name from path
function getDeskFromPath(urlPath) {
  const match = urlPath.match(/^\/([a-zA-Z0-9-]+)\//);
  if (match && DESKS.includes(match[1])) {
    return match[1];
  }
  // Default to desk-a for root
  return 'desk-a';
}

function createHandler() {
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

    // Get desk from path
    const desk = getDeskFromPath(pathname);
    const deskDir = path.join(ROOT, desk);

    // Rewrite path to remove desk prefix
    let relativePath = pathname;
    if (pathname.startsWith(`/${desk}/`)) {
      relativePath = pathname.substring(`/${desk}`.length) || '/index.html';
    } else if (pathname === `/${desk}`) {
      relativePath = '/index.html';
    } else if (pathname === '/') {
      relativePath = '/index.html';
    }

    // Handle desk.config.json specially - serve from the desk directory
    // In single-port mode, checkDevHarness expects /desk.config.json at root
    // So we serve the current desk's config when requested from root
    if (relativePath === '/desk.config.json' || pathname === '/desk.config.json') {
      const body = devConfigFor(desk, req.headers.host);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    
    // Also handle /index.html at root for each desk
    if (pathname === '/' || pathname === `/${desk}` || pathname === `/${desk}/`) {
      relativePath = '/index.html';
    }

    const resolved = path.resolve(deskDir, `.${relativePath}`);
    if (resolved !== deskDir && !resolved.startsWith(deskDir + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      // Try without the leading dot
      const resolved2 = path.resolve(deskDir, relativePath);
      if (resolved2 !== deskDir && !resolved2.startsWith(deskDir + path.sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      if (fs.existsSync(resolved2) && fs.statSync(resolved2).isFile()) {
        const body = fs.readFileSync(resolved2);
        const ext = path.extname(resolved2).toLowerCase();
        const type = CONTENT_TYPES[ext] || 'application/octet-stream';
        const bodyToServe = type === 'text/html; charset=utf-8' 
          ? Buffer.from(injectDevCsp(body.toString('utf8'), req.headers.host), 'utf8') 
          : body;
        res.writeHead(200, {
          'Content-Type': type,
          'Content-Length': bodyToServe.length,
          'Cache-Control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : bodyToServe);
        return;
      }
    }

    // Handle directory
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      const indexPath = path.join(resolved, 'index.html');
      if (fs.existsSync(indexPath)) {
        const body = fs.readFileSync(indexPath);
        const bodyToServe = Buffer.from(injectDevCsp(body.toString('utf8'), req.headers.host), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': bodyToServe.length,
          'Cache-Control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : bodyToServe);
        return;
      }
    }

    // File not found
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  };
}

const server = http.createServer(createHandler());

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[dev-server] http://127.0.0.1:${PORT} serving all desks`);
  for (const desk of DESKS) {
    console.log(`[dev-server]   - ${desk}: http://127.0.0.1:${PORT}/${desk}/`);
  }
  console.log('[dev-server] Press Ctrl+C to stop.');
});

server.on('error', (err) => {
  console.error('[dev-server] failed to start:', err);
  process.exit(1);
});

const shutdown = () => {
  console.log('\n[dev-server] shutting down');
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
