// Run the organizers' own self-check against the built agent sites, locally, in one command.
//
//   node scripts/self-check.mjs                 # every desk in sites/
//   node scripts/self-check.mjs desk-a          # one desk
//   node scripts/self-check.mjs --tool /path/to/agentic-web      # where the checker lives
//
// Why this exists: the submission gate is `node conformance/check_site.mjs <url>`, and it is easy to
// convince yourself a site is fine by only ever reading its files. This starts the local static
// server (the one whose headers match GitHub Pages, unlike `python -m http.server`), points the
// checker at each desk, and fails if anything FAILs. If a Chrome/Chromium binary is on PATH it runs
// the real page check too — the part that types a message into the assistant — and otherwise it runs
// the file and structure checks and says plainly which half ran, so a clean run here is never
// mistaken for a clean run there.
//
// The checker itself is NOT vendored into this repository on purpose: the copy the judges run comes
// from upstream, and a pinned local copy would quietly drift from it. Point --tool (or the
// LOOPCLEAR_CONFORMANCE environment variable) at a checkout:
//
//   git clone --depth 1 https://github.com/cognizant-ai-labs/agentic-web /tmp/agentic-web
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SITES = path.join(ROOT, 'sites');

function flagValue(name, argv) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : '';
}

/**
 * Find the conformance checker, in the places a person is likely to have it.
 *
 * :param string wanted: An explicit --tool path, or empty.
 * :return: Directory holding check_site.mjs, or empty when absent.
 */
function findChecker(wanted) {
  // An explicit path is a request, not a hint: if it is wrong, say so instead of quietly checking the
  // site against some other copy of the tool that happens to be lying around.
  if (wanted) {
    const dir = path.resolve(wanted);
    if (fs.existsSync(path.join(dir, 'check_site.mjs'))) return dir;
    if (fs.existsSync(path.join(dir, 'conformance', 'check_site.mjs'))) return path.join(dir, 'conformance');
    return '';
  }
  const candidates = [
    process.env.LOOPCLEAR_CONFORMANCE || '',
    path.join(ROOT, 'conformance'),
    path.join(ROOT, '..', 'conformance'),
    '/tmp/agentic-web-main/conformance',
  ].filter(Boolean);
  for (const candidate of candidates) {
    const dir = fs.existsSync(path.join(candidate, 'check_site.mjs')) ? candidate
      : (fs.existsSync(path.join(candidate, 'conformance', 'check_site.mjs')) ? path.join(candidate, 'conformance') : '');
    if (dir) return path.resolve(dir);
  }
  return '';
}

function findChrome() {
  const env = process.env.CHROME_PATH || '';
  if (env && fs.existsSync(env)) return env;
  for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'chrome', 'headless_shell']) {
    const found = spawnSync('which', [name], { encoding: 'utf8' }).stdout.trim();
    if (found) return found;
  }
  return '';
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(port, child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`the local server exited early (code ${child.exitCode})`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      if (response.status < 500) return;
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 150));
  }
  throw new Error('the local server did not answer within 15 s');
}

function desks(filter) {
  const all = fs.readdirSync(SITES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(SITES, entry.name, 'agent-manifest.json')))
    .map((entry) => entry.name);
  return filter.length > 0 ? all.filter((desk) => filter.includes(desk)) : all;
}

function summarize(output) {
  const lines = output.split('\n');
  const count = (prefix) => lines.filter((line) => line.startsWith(prefix)).length;
  return { pass: count('PASS'), fail: count('FAIL'), warn: count('WARN') };
}

async function main() {
  const argv = process.argv.slice(2);
  const only = argv.filter((arg, i) => !arg.startsWith('--') && !['--tool'].includes(argv[i - 1]));
  if (process.versions.node.split('.')[0] < 22) {
    process.stdout.write(`WARNING: the checker asks for Node 22 or newer; this is ${process.versions.node}.\n`);
  }
  const checker = findChecker(flagValue('--tool', argv));
  if (!checker) {
    process.stdout.write(flagValue('--tool', argv)
      ? `No check_site.mjs under ${flagValue('--tool', argv)}. Pass the folder that holds it, `
        + 'or the repository root that holds a conformance/ folder.\n'
      : 'The conformance checker is not installed here, so this self-check could not run.\n'
        + 'This repository deliberately does not vendor it - the copy the judges run comes from '
        + 'upstream, and a pinned local copy drifts from it silently. Get it once:\n'
        + '  git clone --depth 1 https://github.com/cognizant-ai-labs/agentic-web /tmp/agentic-web\n'
        + '  node scripts/self-check.mjs --tool /tmp/agentic-web/conformance\n');
    process.stdout.write(
      'Against a deployed site the checker needs no local path at all:\n'
      + '  node conformance/check_site.mjs https://<host>/<path>/desk-a\n');
    process.exitCode = 2;
    return;
  }
  const targets = desks(only);
  if (targets.length === 0) {
    process.stdout.write(`Nothing built in ${path.relative(ROOT, SITES)}. Run: node scripts/build-agentic.mjs\n`);
    process.exitCode = 1;
    return;
  }
  const port = await freePort();
  const server = spawn(process.execPath, [path.join(ROOT, 'scripts', 'serve-agentic.mjs'), '--port', String(port)],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let failed = 0;
  let checked = 0;
  try {
    await waitForServer(port, server);
    const chrome = findChrome();
    const mode = chrome ? 'files, structure and the live page' : 'files and structure only';
    process.stdout.write(`Serving ${path.relative(ROOT, SITES)} on http://127.0.0.1:${port}\n`
      + `Checker ${checker}\nBrowser ${chrome || 'none found - the page check cannot run here'}\n`
      + `Checking: ${mode}\n\n`);
    for (const desk of targets) {
      const published = new URL(JSON.parse(fs.readFileSync(path.join(SITES, desk, 'agent-manifest.json'), 'utf8')).site.url).pathname;
      // --local-site only means something to the page check, and the checker refuses the pair, so
      // it is passed for a browser run and not for a files-only run.
      const args = [path.join(checker, 'check_site.mjs'), `http://127.0.0.1:${port}${published}`];
      if (chrome) args.push('--local-site', '--chrome', chrome);
      else args.push('--files-only');
      const run = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 240000, cwd: ROOT });
      const output = `${run.stdout || ''}${run.stderr || ''}`;
      const tally = summarize(output);
      checked += 1;
      // A run that reported nothing is not a clean run. Without this guard a rejected flag combination
      // or a server that died mid-check reads as "3/3 desks clean".
      if (tally.pass + tally.fail + tally.warn === 0) {
        process.stdout.write(`${desk}: NO RESULTS (exit ${run.status})\n    `
          + `${output.trim().split('\\n').slice(0, 3).join('\\n    ') || 'the checker printed nothing'}\n`);
        failed += 1;
        continue;
      }
      if (tally.fail > 0 || run.status === null) failed += 1;
      const status = tally.fail > 0 ? 'FAIL' : (chrome ? 'PAGE CHECK RAN' : 'FILES OK');
      process.stdout.write(`${desk}: ${status}  ${tally.pass} pass, ${tally.warn} warn, ${tally.fail} fail\n`);
      for (const line of output.split('\n')) {
        if (line.startsWith('FAIL') || (chrome && line.startsWith('WARN'))) process.stdout.write(`    ${line.trim()}\n`);
      }
      if (run.error) process.stdout.write(`    ${run.error.message}\n`);
    }
    process.stdout.write(`\n${checked - failed}/${checked} desks clean. `
      + (chrome
        ? 'The page check ran, so this is the same gate the judges run.\n'
        : 'Files and structure only: page.runs, page.model, page.grounded, page.asks and page.key need a '
          + 'browser. (npm test boots the runtime into the mount, checks those controls exist, and runs a '
          + 'full tool loop against a scripted provider; a live provider, layout and the page\'s own send '
          + 'button still need Chrome.)\n')
      + 'Against a deployed site: node conformance/check_site.mjs https://<host><path>\n');
    process.exitCode = failed > 0 ? 1 : 0;
  } finally {
    server.kill('SIGTERM');
  }
}

main().catch((error) => {
  process.stdout.write(`self-check failed: ${error.message}\n`);
  process.exitCode = 1;
});
