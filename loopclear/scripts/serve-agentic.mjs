// A local static server for sites/, with the same headers GitHub Pages will send.
//
//   node scripts/serve-agentic.mjs [--port 8080]
//
// The upstream scripts/serve_site.mjs adds a cross-origin read header by reading the manifest
// of ONE site folder. Ours publishes three desk sites under one root, and the header list lives
// in sites/_headers, which is what GitHub Pages will apply in production. Reading that file here
// means the local self-check exercises the headers the public site will actually send, instead of
// passing on a dev-only rule that disappears on deploy - or failing on one that never appears.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARGS = process.argv.slice(2);

/**
 * Read a "--name value" flag.
 *
 * :param string name: The flag, with its dashes.
 * :return: The value, or an empty string when absent.
 */
function flagValue(name) {
  const i = ARGS.indexOf(name);
  return i >= 0 && ARGS[i + 1] ? ARGS[i + 1] : '';
}

// --root serves a different folder, which is how a prefixed deployment gets tested for real. Pages
// publishing the repository root answers https://<user>.github.io/<repo>/loopclear/sites/desk-a/, and
// the _headers that applies there is the one at the root of what is published - not the copy beside
// the desks, which nothing reads once a folder sits above it.
const ROOT = path.resolve(flagValue('--root') || path.join(path.dirname(HERE), 'sites'));

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Parse a GitHub Pages _headers file into URL pattern to header rules.
 *
 * :return: List of {pattern, regex, headers}.
 */
function loadHeaders() {
  const file = path.join(ROOT, '_headers');
  if (!fs.existsSync(file)) return [];
  const rules = [];
  let current = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (/^\s/.test(line) && current) {
      const [name, ...rest] = line.trim().split(/:\s*/);
      if (name && rest.length) current.headers[name] = rest.join(':').trim();
      continue;
    }
    const pattern = line.trim();
    // GitHub Pages matches on path globs; only "*" is used here, translated conservatively.
    const regex = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    current = { pattern, regex, headers: {} };
    rules.push(current);
  }
  return rules;
}

const RULES = loadHeaders();

/**
 * Find the headers a path should be served with, merging every matching rule in file order.
 *
 * :param string urlPath: The request path, starting with "/".
 * :return: The header object.
 */
function headersFor(urlPath) {
  const out = {};
  for (const rule of RULES) {
    if (rule.regex.test(urlPath)) Object.assign(out, rule.headers);
  }
  return out;
}

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent((req.url || '/').split('?')[0]);
  let file = path.join(ROOT, path.normalize(rel === '/' ? '/index.html' : rel));
  if (!file.startsWith(ROOT)) {
    res.writeHead(403).end('Outside the published folder.');
    return;
  }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found: ' + rel);
    return;
  }
  const body = fs.readFileSync(file);
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'Content-Type': TYPES[ext] || 'application/octet-stream',
    'Referrer-Policy': 'no-referrer',
    ...headersFor(rel),
  });
  res.end(body);
});

const port = Number(flagValue('--port') || 8080);
server.listen(port, '0.0.0.0', () => {
  console.log(`Serving ${ROOT} on http://localhost:${port} with ${RULES.length} header rules`);
});
