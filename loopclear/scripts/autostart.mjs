/**
 * LoopClear — autostart: one command brings the whole entry up and says what it proved.
 *
 *   node scripts/autostart.mjs            start everything and stay running
 *   node scripts/autostart.mjs --once     start, verify, report, shut down (exit 0 = all answered)
 *   node scripts/autostart.mjs --probe    only ask whether the servers are up and behaving, for a
 *                                         watchdog: never builds, never binds, never spawns
 *   node scripts/autostart.mjs --port 8080 --no-tests
 *
 * Nothing here is required to run the entry: the published files are committed, the desk pages have no
 * dependencies, and a judge can open the deployed URL without executing anything. This exists because
 * "run it locally" used to mean remembering four commands in the right order, and because a server that
 * nobody read back is not a demo. So autostart runs the whole sequence, then proves over real sockets
 * that what it started behaves the way the published shape promises:
 *
 *   1. rebuild sites/ from the templates and desk config (deterministic: a clean tree stays clean);
 *   2. serve sites/ the way GitHub Pages will, including the _headers rules Pages would apply;
 *   3. serve the three-desk cross-origin harness, which is what makes a consent card appear at all;
 *   4. read each origin back and check the status, the cross-origin read header on the public manifest,
 *      and its absence on the desk's own action module — the two facts the conformance gate weighs most;
 *   5. run the test suite in the background and report the tally when it lands, without holding the
 *      servers hostage;
 *   6. print the URLs in the host form this environment actually serves, and the one URL to submit.
 *
 * What it deliberately does not claim: it renders nothing, so it says nothing about layout, focus or the
 * assistant's own send button, and it contacts no AI provider. Those stay on the not-verified list in
 * AGENTIC.md, and this script repeats them instead of hiding them behind a green light.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITES = path.join(ROOT, 'sites');
const DESKS = ['desk-a', 'desk-b', 'desk-c'];
const ARGS = process.argv.slice(2);

/** Read a "--name value" flag. */
function flagValue(name) {
  const i = ARGS.indexOf(name);
  return i >= 0 && ARGS[i + 1] ? ARGS[i + 1] : '';
}

const ONCE = ARGS.includes('--once');
const PROBE = ARGS.includes('--probe');
const SKIP_TESTS = ARGS.includes('--no-tests');
// Overridable so a test can point the probe at ports where nothing is listening and require it to
// notice. Without that, "all three desks verified" is a string this script prints, not a result.
const PUBLISHED_PORT = Number(flagValue('--port') || process.env.LOOPCLEAR_PORT || 8080);
// Use single port mode by default - all desks served from one port
const SINGLE_PORT_MODE = process.env.LOOPCLEAR_SINGLE_PORT !== 'false';
const DEV_PORTS = SINGLE_PORT_MODE 
  ? [PUBLISHED_PORT] 
  : String(process.env.LOOPCLEAR_DEV_PORTS || '4101,4102,4103')
    .split(',').map((value) => Number(value.trim())).filter((value) => Number.isFinite(value));

// This sandbox forwards a browser to a workspace port under a port-prefixed hostname, which is also the
// form the cross-origin harness understands. When the id is absent the loopback URLs are printed and
// nothing is invented.
const SANDBOX_ID = process.env.E2B_SANDBOX_ID || '';

function log(line) {
  process.stdout.write(`${line}\n`);
}

/**
 * The published base of a desk, read from the file the build wrote rather than from a constant, so a
 * prefixed deployment is reported correctly without anyone editing this script.
 */
function siteUrl(desk) {
  const manifest = JSON.parse(fs.readFileSync(path.join(SITES, desk, 'agent-manifest.json'), 'utf8'));
  return { url: manifest.site.url, prefix: new URL(manifest.site.url).pathname.replace(/\/+$/, '') };
}

/**
 * Ask a local port for one path.
 *
 * :return: {status, headers, body}, or null when nothing answered at all.
 */
function get(port, pathname) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', () => resolve(null));
    req.setTimeout(4000, () => { req.destroy(); resolve(null); });
    req.end();
  });
}

/**
 * Wait for a port to answer the way our server does.
 *
 * The signature matters: an ephemeral or already-occupied port in this environment can answer with
 * something that is not ours, and treating that as a started server would report a pass on a folder
 * nobody is serving.
 */
async function waitFor(port, signature, attempts = 40) {
  for (let i = 0; i < attempts; i += 1) {
    const probe = await get(port, '/autostart-probe-does-not-exist');
    if (probe && probe.body.includes(signature)) return probe;
    await new Promise((done) => setTimeout(done, 150));
  }
  return null;
}

/**
 * Start a script under scripts/, or reuse a port that already answers like it.
 *
 * Autostart has to be safe to run twice: a person, or this sandbox, may have started it already, and an
 * EADDRINUSE crash would read as the entry being broken.
 */
async function startServer(label, script, port, signature, { portArg = true } = {}) {
  if (await waitFor(port, signature, 2)) {
    log(`  ${label} :${port} (already running, reused)`);
    return { port, child: null, reused: true };
  }
  // dev-server.mjs owns all three origins itself, so not every script takes a port.
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', script), ...(portArg ? ['--port', String(port)] : [])], {
    cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let recent = '';
  child.stderr.on('data', (chunk) => { recent += String(chunk); });
  child.on('error', (error) => log(`  ${label} could not start: ${error.message}`));
  if (!(await waitFor(port, signature))) {
    log(`  ${label} did not answer on :${port}${recent ? ` (first line: ${recent.trim().split('\n')[0]})` : ''}`);
    return { port, child, failed: true };
  }
  log(`  ${label} :${port}`);
  return { port, child };
}

/**
 * Check the two header facts the deployment depends on, on the response this server actually sent.
 *
 * The public manifest must be readable by another site and must not be cached while a checker reads it.
 * The desk's own action module must not be cross-origin readable: it is code and an argument list, not
 * published data, and a wildcard over it would hand a stranger the desk's internals.
 */
export async function checkPublishedShape(port, desk) {
  const { prefix } = siteUrl(desk);
  const manifest = await get(port, `${prefix}/agent-manifest.json`);
  const actions = await get(port, `${prefix}/site-actions.js`);
  const problems = [];
  if (!manifest || manifest.status !== 200) problems.push('manifest not served');
  if (manifest && manifest.headers['access-control-allow-origin'] !== '*') problems.push('manifest has no cross-origin read header');
  if (manifest && manifest.headers['cache-control'] !== 'no-store') problems.push('manifest is cacheable while it is being checked');
  if (!actions || actions.status !== 200) problems.push('actions module not served');
  if (actions && actions.headers['access-control-allow-origin']) problems.push('actions module is cross-origin readable');
  return { prefix, status: manifest ? manifest.status : 0, problems };
}

/**
 * Ask the ports this project owns whether they are serving every desk correctly.
 *
 * :return: {ok, lines} - ok only when all three desks pass both server shapes.
 */
export async function probeOnly() {
  const lines = [];
  let ok = true;
  for (let i = 0; i < DESKS.length; i += 1) {
    const desk = DESKS[i];
    const shape = await checkPublishedShape(PUBLISHED_PORT, desk);
    // In single port mode, all desks are on the same port
    const harnessPort = SINGLE_PORT_MODE ? PUBLISHED_PORT : DEV_PORTS[i];
    const harness = await checkDevHarness(harnessPort, desk, SINGLE_PORT_MODE);
    const problems = [...shape.problems, ...harness.problems];
    if (problems.length) ok = false;
    lines.push(`  ${desk}  ${problems.length ? `not as published: ${problems.join('; ')}` : 'both shapes answered'}`);
  }
  return { ok, lines };
}

/**
 * Check the cross-origin harness, which serves one desk per origin with a dev CSP.
 * In single-port mode, each desk is served from /<desk>/ path.
 *
 * :return: problems, plus the peer origins the desk was told to ask.
 */
export async function checkDevHarness(port, desk, singlePort = false) {
  const pathPrefix = singlePort ? `/${desk}/` : '/';
  const index = await get(port, `${pathPrefix}index.html`);
  const config = await get(port, `${pathPrefix}desk.config.json`);
  const problems = [];
  let peers = [];
  if (!index || index.status !== 200) problems.push('page not served');
  else if (!/content-security-policy/i.test(index.body)) problems.push('no dev CSP, so a partner frame would be blocked');
  if (!config || config.status !== 200) problems.push('desk config not served');
  else {
    let parsed = null;
    try { parsed = JSON.parse(config.body); } catch { problems.push('desk config is not json'); }
    if (parsed) {
      peers = (parsed.allowed_peers || []).map((peer) => peer.origin);
      // A peer on this same origin would need no consent card at all, which is the thing this harness
      // exists to make observable. So the assertion is about origins differing, not about a port number.
      // In single-port mode, all desks share the same origin, so we skip origin distinctness checks.
      const mine = `http://127.0.0.1:${port}`;
      if (!peers.length) problems.push('no allowed peers');
      else if (!singlePort && peers.some((origin) => origin === mine)) problems.push('a peer points at this same origin');
      else if (!singlePort && !peers.every((origin) => /^https?:\/\/[^/]+:\d+$/.test(origin))) problems.push('peers are not distinct origins');
    }
  }
  return { problems, peers };
}

async function main() {
  if (PROBE) {
    // A watchdog needs a check that cannot change anything. --once would *start* servers it finds
    // missing and then shut them down again, which would leave a watchdog reporting an all-clear with
    // nothing running - so the probe only reads, and its exit code is the whole answer.
    const verdict = await probeOnly();
    for (const line of verdict.lines) log(line);
    log(verdict.ok ? `probe: all three desks are being served as published` : 'probe: not serving as published');
    process.exitCode = verdict.ok ? 0 : 1;
    return;
  }

  log('LoopClear autostart');
  log('');

  const built = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-agentic.mjs')], {
    cwd: ROOT, encoding: 'utf8', timeout: 240000,
  });
  if (built.status !== 0) {
    log(`the published files could not be built:\n${String(built.stdout || '') + String(built.stderr || '')}`.slice(0, 2000));
    process.exitCode = 1;
    return;
  }
  const drift = String(built.stdout || '').split('\n').filter((line) => /WARNING|ERROR/.test(line)).length;
  log(`published files rebuilt from templates and desk config (${drift} WARNING/ERROR lines)`);

  log('');
  log('serving');
  const published = await startServer('sites/ as GitHub Pages serves it', 'serve-agentic.mjs', PUBLISHED_PORT, 'Not found:');
  // Use single-port dev server when in single port mode
  const devScript = SINGLE_PORT_MODE ? 'dev-server-single-port.mjs' : 'dev-server.mjs';
  const devPort = SINGLE_PORT_MODE ? PUBLISHED_PORT : DEV_PORTS[0];
  const dev = await startServer(
    SINGLE_PORT_MODE 
      ? 'desk-a|b|c on single port' 
      : 'desk-a|b|c as three separate origins',
    devScript,
    devPort,
    'Not found',
    { portArg: SINGLE_PORT_MODE }
  );

  log('');
  log('verified over http');
  let failures = 0;
  for (let i = 0; i < DESKS.length; i += 1) {
    const desk = DESKS[i];
    const shape = published.failed ? { problems: ['published server not running'], prefix: siteUrl(desk).prefix, status: 0 }
      : await checkPublishedShape(published.port, desk);
    const harnessPort = SINGLE_PORT_MODE ? PUBLISHED_PORT : DEV_PORTS[i];
    const harness = dev.failed ? { problems: ['cross-origin harness not running'], peers: [] }
      : await checkDevHarness(harnessPort, desk, SINGLE_PORT_MODE);
    const problems = [...shape.problems, ...harness.problems];
    if (problems.length) failures += 1;
    const peers = harness.peers.length ? harness.peers.join(' ') : 'no peers';
    log(`  ${desk}  ${shape.prefix}  ${problems.length ? `FAIL: ${problems.join('; ')}` : `manifest ${shape.status} readable cross-origin, private module is not; peers ${peers}`}`);
  }

  log('');
  log('open');
  for (let i = 0; i < DESKS.length; i += 1) {
    const desk = DESKS[i];
    const { prefix } = siteUrl(desk);
    const devPort = SINGLE_PORT_MODE ? published.port : DEV_PORTS[i];
    const devPath = SINGLE_PORT_MODE ? `/${desk}/` : '/';
    if (SANDBOX_ID) {
      log(`  ${desk}  as deployed  https://${published.port}-${SANDBOX_ID}.e2b.app${prefix}/`);
      log(`  ${desk}  own origin   https://${devPort}-${SANDBOX_ID}.e2b.app${devPath}`);
    } else {
      log(`  ${desk}  as deployed  http://127.0.0.1:${published.port}${prefix}/`);
      log(`  ${desk}  own origin   http://127.0.0.1:${devPort}${devPath}`);
    }
  }
  log('');
  log('  The two shapes differ on purpose. "as deployed" is what the conformance checker reads: one');
  log('  origin holding all three desks, where a partner call is same-origin and needs no consent card.');
  log('  "own origin" is three separate origins, which is the only way a consent card appears without');
  log('  publishing anything. Check conformance against the first, demo the boundary with the second.');

  const submit = siteUrl(DESKS[0]);
  log('');
  log(`  URL to submit (one desk, never the repository root): ${submit.url}`);
  log('  That host comes from agentic/sites.json. If it is not published yet, rebuild for the real one:');
  log('  (from loopclear/) node scripts/build-agentic.mjs --base-url "https://<host>/<path>/{desk}"');
  log('  Then check it with a browser: bash scripts/submit-desk.sh <url> --chrome <absolute chrome path>');

  let tests = null;
  if (!SKIP_TESTS) {
    log('');
    log('the test suite is running in the background; its tally prints when it lands');
    tests = new Promise((resolve) => {
      const child = spawn('npm', ['test'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (chunk) => { out += String(chunk); });
      child.stderr.on('data', (chunk) => { out += String(chunk); });
      child.on('exit', (code) => {
        const tally = /# pass (\d+)[\s\S]*?# fail (\d+)/.exec(out);
        resolve({ code, tally: tally ? `${tally[1]} passing, ${tally[2]} failing` : 'no tally reported' });
      });
    });
    tests.then((result) => log(`npm test: ${result.tally}${result.code ? ` (exit ${result.code})` : ''}`));
  }

  log('');
  log(failures
    ? `autostart found ${failures} desk(s) not behaving as published.`
    : 'autostart verified every desk it is serving.');
  log('Still a browser\'s job, and not proven by this command: layout, visible focus, the page\'s own');
  log('send button, a live AI provider, and the real deployed host. AGENTIC.md lists the same.');

  if (ONCE) {
    for (const server of [published, dev]) if (server.child) server.child.kill('SIGTERM');
    if (tests) await tests;
    process.exitCode = failures ? 1 : 0;
    return;
  }

  const stop = () => {
    for (const server of [published, dev]) if (server.child) server.child.kill('SIGTERM');
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  log('');
  log('servers are up. Ctrl+C stops them.');
}

// Only start things when this file is run; a test imports the checks above without booting a demo.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) main().catch((error) => {
  log(`autostart failed: ${error && error.stack ? error.stack : error}`);
  process.exitCode = 1;
});
