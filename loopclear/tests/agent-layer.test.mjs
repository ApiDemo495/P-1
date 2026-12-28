/**
 * LoopClear - the agent layer, executed.
 *
 * These tests boot the *built* desk page (sites/desk-a) inside the same Node DOM harness the
 * browser-flow suite uses, register its published site actions with the reference runtime's real
 * ActionRegistry, and then call those actions the way an agent turn would. Nothing here mocks the
 * engine: an action that reports a ring is proving that the deterministic rule engine ran, and an
 * action that refuses is proving the page refused, not the test.
 *
 * What this covers, and what it does not:
 * - covered: action effects and schemas, consent gating of the agent scan path, stale-version and
 *   duplicate refusals, the confirmation dialog's contents, bridge reads with no page present,
 *   manifest and network parity, published CSP and CORS headers, and the absence of secrets.
 * - not covered: real Chrome behaviour, CSS layout, and a live model. The runtime here is the
 *   upstream reference runtime, unmodified (agentic/runtime/, checked by the checksum test).
 *
 * Run: node --test tests/agent-layer.test.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import httpModule from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';

// Maps https://loopclear.github.io/... onto sites/... so the runtime's own dynamic import of the
// published actions module can execute here. Harmless when unused; only desk URLs are intercepted.
register('./https-esm-loader.mjs', import.meta.url);

import { createDom, install, jsonResponse, errorResponse, setBannedWritePolicy, bannedWrites, resetBannedWrites } from './dom-harness.mjs';
import { ActionRegistry, Engine, TraceBus } from '../agentic/runtime/index.js';
import { AgentNetwork, validateNetwork } from '../agentic/runtime/kernel.js';
import { buildToolTable } from '../agentic/runtime/runner.js';
import { parseHocon } from '../agentic/runtime/hocon.js';
import { safeName } from '../agentic/runtime/runner.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITES = path.join(ROOT, 'sites');
const HOST = 'https://loopclear.github.io';

// The published page tests install a harness that replaces the global fetch with a recorded spy, and
// they leave it installed, because a booted page is meant to be offline. Any test here that must reach
// a REAL socket has to hold the original function; otherwise it is talking to the spy and every local
// server looks like a 404 from nowhere.
const REAL_FETCH = globalThis.fetch;

/**
 * Start scripts/serve-agentic.mjs on a port this test can trust.
 *
 * An ephemeral port from the OS is not good enough here: something else in this sandbox answers on
 * high ports with an empty 404, so the request would never reach the server under test. Instead the
 * server is started and then PROBED for its own signature - a 404 whose body names the path it could
 * not find - before the port is accepted. If the probe does not answer like our server, the next port
 * is tried, and the test fails with a clear message rather than a misleading 404.
 *
 * :param string hostDir: The folder to serve as the site root.
 * :return: Promise of {port, child}.
 */
async function startSiteServer(hostDir) {
  const tried = [];
  for (let port = 8310; port < 8320; port += 1) {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'serve-agentic.mjs'), '--root', hostDir, '--port', String(port)],
      { cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'] });
    let signature = '';
    try {
      await waitUntil(async () => {
        try {
          const probe = await REAL_FETCH(`http://127.0.0.1:${port}/definitely-not-a-file.txt`);
          signature = await probe.text();
          return signature.includes('Not found:');
        } catch {
          return false;
        }
      }, 3000, '');
    } catch {
      child.kill('SIGTERM');
      tried.push(`${port} (${signature.slice(0, 24) || 'no answer'})`);
      continue;
    }
    return { port, child };
  }
  throw new Error(`No usable local port between 8310 and 8319: ${tried.join(', ')}`);
}

async function waitUntil(test, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await test()) return;
    await new Promise((done) => setTimeout(done, 60));
  }
  throw new Error(message);
}
// The built page is served from its own folder, so the desk's published base is that path.
const BASES = { 'desk-a': '/desk-a', 'desk-b': '/desk-b', 'desk-c': '/desk-c' };

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
}

/**
 * Serve the published files, mapping the production URLs back onto this repository.
 *
 * A desk's published config names loopclear.github.io as the peer origin, which is exactly what a
 * judge's browser will fetch. Here that same URL is answered from the repo folder, so a test run
 * exercises the shipped origins and paths instead of a local rewrite of them.
 */
function siteFetch(route) {
  const url = new URL(route);
  // In Node, new URL("../manifest.json", import.meta.url) is a file: URL, because there is no
  // HTTP origin to resolve against. A browser resolves the same expression to the published
  // origin, so the test answers the file: form with the file the published site would serve.
  if (url.protocol === 'file:') {
    const local = decodeURIComponent(url.pathname);
    const marker = '/sites/';
    const at = local.indexOf(marker);
    if (at < 0) return null;
    return serve(local.slice(at + marker.length));
  }
  if (url.origin !== HOST) return null;
  return serve(url.pathname.replace(/^\//, ''));
}

/**
 * Answer one published path from the folder that holds it.
 *
 * :param string rel: A path like "desk-a/manifest.json".
 * :return: {json} for JSON files, {local} for anything else, or {missing: true}.
 */
function serve(rel) {
  const desk = Object.keys(BASES).find((name) => rel === name || rel.startsWith(`${name}/`));
  if (!desk) return null;
  const source = fs.existsSync(path.join(SITES, desk)) ? path.join(SITES, desk) : path.join(ROOT, desk);
  const file = rel.slice(desk.length).replace(/^\//, '') || 'index.html';
  const local = path.join(source, file);
  if (!fs.existsSync(local)) return { missing: true };
  if (file.endsWith('.json')) return { json: JSON.parse(fs.readFileSync(local, 'utf8')), local };
  return { local };
}

/**
 * Boot one built desk page with its site actions registered.
 *
 * :param string desk: The desk folder inside sites/.
 * :return: Promise of the page context, with call(), approveAllow() and state helpers.
 */
async function bootSite(desk = 'desk-a', options = {}) {
  const page = `${HOST}${BASES[desk]}/index.html`;
  const fetchLog = [];
  const dom = createDom({
    html: fs.readFileSync(path.join(SITES, desk, 'index.html'), 'utf8'),
    url: page,
    fetchImpl: async (resolved, init) => {
      fetchLog.push({ resolved, init });
      // A test that scripts the AI provider answers here first, so the page itself still loads from
      // the published folder and nothing about the harness changes for the other tests.
      if (options.intercept) {
        const answer = await options.intercept(resolved, init, fetchLog.length - 1);
        if (answer) return answer;
      }
      const served = siteFetch(resolved);
      if (!served || served.missing) return errorResponse(404);
      if (served.json) {
        // desk.config.json is JSON, and the page expects its own files by content type.
        return jsonResponse(served.json);
      }
      return errorResponse(404);
    },
  });
  const uninstall = install(dom);

  const app = await import(`../sites/${desk}/vendor/shared-ui/consent-flow.js`);
  const actions = await import(`../sites/${desk}/site-actions.js`);
  const assistant = await import(`../sites/${desk}/site.js`);
  await dom.flush(30);

  const scope = { base: `${HOST}${BASES[desk]}`, network: readJson(path.join('sites', desk, 'agent-manifest.json')).networks[0].name };
  const registry = new ActionRegistry();
  await actions.registerActions({ register: registry.register.bind(registry, scope) });

  const ctx = {
    desk,
    dom,
    app,
    assistant,
    registry,
    scope,
    fetchLog,
    uninstall,
    network: readJson(path.join('sites', desk, `${scope.network}.network.json`)),
    manifest: readJson(path.join('sites', desk, 'agent-manifest.json')),

    /**
     * The published reference of one action, as the runtime would resolve it.
     *
     * :param string name: The action name, without the website_ prefix.
     * :return: The registry reference.
     */
    ref(name) {
      const entry = this.registry.catalog(this.scope).find((item) => item.name === name);
      if (!entry) throw new Error(`No published action named ${name}.`);
      return entry.ref;
    },

    /**
     * Look up one published action's definition.
     *
     * :param string name: The action name.
     * :return: The definition, including its effect and input schema.
     */
    definition(name) {
      // The registry keeps one entry per action; catalog() is its published view, which is
      // where the effect and the input schema live.
      const entry = this.registry.catalog(this.scope).find((item) => item.name === name);
      if (!entry) throw new Error(`No published action named ${name}.`);
      return entry;
    },

    /**
     * Run one action through the registry, as a tool call would.
     *
     * :param string name: The action name.
     * :param object args: The arguments the model passed.
     * :param function confirm: Answers the confirmation prompt, when there is one.
     * :return: Promise of the single receipt.
     */
    async call(name, args = {}, confirm = async () => true) {
      const plan = this.registry.prepare({ kind: 'action', action: this.ref(name), arguments: args });
      // The registry returns null when the confirmation prompt is refused: nothing ran, and
      // there is no receipt to report.
      const receipts = await this.registry.execute(plan, confirm, `test-${name}`);
      return receipts ? receipts[0] : null;
    },

    /**
     * Answer every consent card the scan queues, one at a time.
     *
     * :param string answer: "allow", "skip" or "abort".
     */
    async answerCards(answer = 'allow') {
      for (let guard = 0; guard < 8; guard += 1) {
        const buttons = this.dom.document.querySelectorAll('#consent-area button');
        if (!buttons || buttons.length === 0) return;
        const wanted = answer === 'allow' ? /Allow/ : answer === 'skip' ? /Skip/ : /Abort/;
        const button = buttons.find((item) => wanted.test(item.textContent));
        if (!button) return;
        button.click();
        await this.dom.flush(12);
      }
    },
  };
  return ctx;
}

const page = await bootSite('desk-a');

test.after(() => page.uninstall());

/* ------------------------------------------------------------------ */
/* the published artifacts agree with each other                       */
/* ------------------------------------------------------------------ */

test('every desk publishes a network the reference runtime validates', () => {
  for (const desk of Object.keys(BASES)) {
    const manifest = readJson(path.join('sites', desk, 'agent-manifest.json'));
    assert.equal(manifest.networks.length, 1, `${desk} publishes exactly one network`);
    const entry = manifest.networks[0];
    const config = readJson(path.join('sites', desk, `${entry.name}.network.json`));
    const checked = validateNetwork(new AgentNetwork(config, entry.name));
    assert.deepEqual(checked.errors, [], `${desk}: runtime validation of the published network`);
    assert.equal(entry.front_man, config.tools[0].name, `${desk}: front_man is the network's front agent`);
    // The build expands each published action into a toolbox entry, which carries the action
    // reference rather than a prompt. Only the authored agents are checked for instructions.
    const authored = config.tools.filter((agent) => !agent.toolbox);
    assert.ok(authored.length >= 2, `${desk}: a front agent and a checker agent are authored`);
    for (const agent of authored) {
      assert.ok(typeof agent.instructions === 'string' && agent.instructions.length > 200, `${desk}/${agent.name}: instructions published`);
    }
    const toolbox = config.tools.filter((agent) => agent.toolbox);
    assert.equal(toolbox.length, manifest.actions.agentTools.length, `${desk}: every published action has a toolbox agent`);
  }
});

test('every website_ tool in a network is a registered action named in the manifest', () => {
  const listed = page.manifest.actions.agentTools;
  const registered = page.registry.catalog(page.scope).map((entry) => entry.name).sort();
  assert.deepEqual(registered, [...listed].sort(), 'the manifest lists exactly the actions the module registers');

  for (const agent of page.network.tools) {
    for (const tool of agent.tools || []) {
      if (!tool.startsWith('website_')) continue;
      assert.ok(listed.includes(tool.slice(8)), `${agent.name} lists ${tool}, which the manifest does not publish`);
    }
  }
});

test('partner network URLs, link labels and manifest peers are one list, not three', () => {
  const config = readJson(path.join('sites', 'desk-a', 'desk.config.json'));
  const hocon = parseHocon(fs.readFileSync(path.join(SITES, 'desk-a', 'loopclear_desk_a.hocon'), 'utf8'));
  const labels = hocon.link_labels;
  const tools = hocon.tools[0].tools.filter((tool) => /^https?:\/\//.test(tool));
  assert.equal(tools.length, config.allowed_peers.length, 'every allowed peer is offered as a partner tool');
  for (const url of tools) {
    assert.ok(labels[url], `${url} has a consent-card label`);
    assert.ok(!url.endsWith('/'), `${url} ends in the network name, as the spec requires`);
    const peer = config.allowed_peers.find((entry) => url.startsWith(`${entry.origin}/`));
    assert.ok(peer, `${url} is on an origin this desk's own allowlist lists`);
    // The tool name the model sees is the runtime's own derivation of the URL path.
    const toolName = safeName(new URL(url).pathname.replace(/^\//, ''));
    assert.ok(hocon.tools[0].instructions.includes(toolName), `instructions say when to call ${toolName}`);
  }
  const origins = new Set(page.manifest.allowed_peers);
  assert.deepEqual([...origins].sort(), [...new Set(config.allowed_peers.map((peer) => peer.origin))].sort(),
    'the manifest repeats the page allowlist exactly');
});

test('the build is reproducible and nothing vendored has been edited', () => {
  const sums = readJson(path.join('agentic', 'runtime-checksums.json'));
  const folders = new Set(Object.keys(sums.files).map((file) => file.split(path.sep)[0]));
  assert.deepEqual([...folders].sort(), ['runtime', 'scripts', 'templates'],
    'the record covers the runtime, the build script and the templates');
  for (const [file, digest] of Object.entries(sums.files)) {
    const local = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'agentic', file))).digest('hex');
    assert.equal(local, digest, `agentic/${file} differs from the file that was vendored`);
  }
});

test('no published file holds a key, and none still holds a template hole', () => {
  const secrets = [/sk-[A-Za-z0-9]{10,}/, /Bearer\s+[A-Za-z0-9_-]{20,}/, /api[_-]?key"\s*:\s*"[^"$]{12,}/i];
  const holes = /<[a-z]+(?:_[a-z]+)+>|\bTODO\b/;
  let seen = 0;
  for (const desk of Object.keys(BASES)) {
    const network = readJson(path.join('sites', desk, 'agent-manifest.json')).networks[0].name;
    for (const file of ['index.html', 'agent-manifest.json', 'links.json', `${network}.network.json`,
      `${network}.hocon`, 'site-actions.js', 'site.js', 'bridge/bridge-actions.js']) {
      const text = fs.readFileSync(path.join(SITES, desk, file), 'utf8');
      seen += 1;
      for (const pattern of secrets) assert.ok(!pattern.test(text), `${desk}/${file} looks like it holds a credential`);
      if (file.endsWith('.js')) continue;
      assert.ok(!holes.test(text), `${desk}/${file} still has an unfilled placeholder`);
    }
  }
  assert.equal(seen, 24, 'eight published files for each of three desks');
});

test('GitHub Pages is told to publish exactly the three public files cross-origin', () => {
  const headers = fs.readFileSync(path.join(SITES, '_headers'), 'utf8');
  const rules = new Set(headers.split('\n').filter((line) => line.startsWith('/')).map((line) => line.trim()));
  for (const desk of Object.keys(BASES)) {
    const network = readJson(path.join('sites', desk, 'agent-manifest.json')).networks[0].name;
    // Rules are keyed by the published path, so a desk served under /<repo>/loopclear/sites/desk-a/
    // gets rules that match where it is actually served, not a bare /desk-a/ that never matches.
    const manifest = readJson(path.join('sites', desk, 'agent-manifest.json'));
    const published = new URL(manifest.site.url).pathname.replace(/\/$/, '');
    assert.ok(published.endsWith(`/${desk}`), `${desk}: ${manifest.site.url} is not served from the desk folder`);
    for (const file of ['agent-manifest.json', 'links.json', `${network}.network.json`]) {
      const rule = `${published}/${file}`;
      assert.ok(rules.has(rule), `${desk}/${file} has no CORS rule at ${rule}`);
      assert.ok(headers.includes(`${rule}\n  Access-Control-Allow-Origin: *`), `${rule} opens no cross-origin read`);
    }
  }
  // Exactly nine rules: three files, three desks. Anything broader is a mistake, and the action
  // bridge is same-origin so it needs none.
  assert.equal(rules.size, 9, 'a header rule beyond the three public files per desk opens too much');
  // The action bridge is same-origin, and no rule may open the whole tree.
  assert.ok(!/^\/\*$/m.test(headers), 'a wildcard header rule would publish every file cross-origin');
});

test("the built page CSP lets the assistant work without loosening the page", () => {
  const html = fs.readFileSync(path.join(SITES, 'desk-a', 'index.html'), 'utf8');
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  assert.ok(!/unsafe-(eval|inline)/.test(csp), 'the runtime is loaded as modules, so no eval escape is needed');
  assert.match(csp, /script-src 'self'/, 'only this site scripts run');
  assert.match(csp, /worker-src 'self'/, 'the runtime sandbox worker loads from this origin');
  const frameSrc = /frame-src([^;]*)/.exec(csp)[1];
  assert.ok(frameSrc.includes(HOST), 'a partner action bridge is loaded in a frame, so its origin is listed');
  const connect = /connect-src([^;]*)/.exec(csp)[1];
  for (const origin of ['https://api.otari.ai', 'https://openrouter.ai']) {
    assert.ok(connect.includes(origin), `${origin} must be reachable for bring-your-own-key`);
  }
  assert.equal(connect.split('https://loopclear.github.io').length - 1, 1, 'the peer origin is listed once');
});

/* ------------------------------------------------------------------ */
/* an agent turn, executed against the real page                       */
/* ------------------------------------------------------------------ */

test("get_desk_state is a read that reports what the page actually knows", () => {
  const definition = page.definition('get_desk_state');
  assert.equal(definition.effect, 'read', 'reading the page must not be classed as a change');
  const state = page.app.App.page.getState();
  assert.equal(state.ok, true);
  assert.equal(state.desk_id, 'desk-a');
  assert.equal(state.scan.done, false, 'no scan has run on a fresh page');
  assert.deepEqual(state.published.haves.map((item) => item.canonical_key).sort(),
    readJson(path.join('desk-a', 'manifest.json')).haves.map((item) => item.canonical_key).sort(),
    'the action reports the desk published manifest, not a second copy of it');
  assert.ok(Number.isInteger(state.version), 'state is versioned for stale-write checks');
  assert.ok(state.not_supported.some((line) => /payment|escrow/i.test(line)),
    'the read tells an agent what the site cannot do, so the assistant says it too');
});

test("an agent's scan goes through the same consent cards as the button", async () => {
  const before = page.fetchLog.length;
  const run = page.call('run_ring_scan');
  await page.dom.flush(10);
  const cards = page.dom.document.querySelectorAll('#consent-area button');
  assert.ok(cards.length > 0, 'the scan queued a consent card before contacting any desk');
  const fetchedEarly = page.fetchLog.slice(before).filter((entry) => entry.resolved.includes('/manifest.json'));
  assert.equal(fetchedEarly.length, 0, 'no peer is fetched while its card is unanswered');
  await page.answerCards('allow');
  const receipt = await run;
  assert.equal(receipt.status, 'succeeded');
  assert.equal(receipt.result.ok, true, receipt.result.reason);
  assert.ok(receipt.result.rings.length >= 1, 'the sample graph has a ring to find');
  const peers = page.fetchLog.slice(before).filter((entry) => entry.resolved.includes('/manifest.json'));
  assert.equal(peers.length, 2, 'both allowed peers were fetched, once each, after their cards');
  assert.match(page.dom.dump('#scan-status'), /Scan complete/, 'the page itself shows the result');
});

test("explain_ring refuses an invented id and lists the real ones", () => {
  const state = page.app.App.page.getState();
  const real = state.scan.rings[0];
  const madeUp = page.app.App.page.explainRing('ring-0000000000ff');
  assert.equal(madeUp.ok, false, 'a ring the engine did not find does not exist');
  assert.ok(madeUp.reason.includes(real.cycle), 'the refusal names the rings that do exist');
  const found = page.app.App.page.explainRing(real.ring_id);
  assert.equal(found.ok, true);
  assert.equal(found.legs.length, real.hop_count, 'one leg per hop, each with an item and a window');
  for (const leg of found.legs) {
    assert.ok(leg.from_desk && leg.to_desk && leg.title && leg.meetup_window, `leg is complete: ${JSON.stringify(leg)}`);
  }
  assert.ok(Array.isArray(found.tradeoffs) && found.tradeoffs.length > 0, 'the deterministic trade-offs are published too');
});

test("find_ring_for_item answers from the page without contacting anybody", () => {
  const before = page.fetchLog.length;
  const hit = page.app.App.page.findRingForItem('arduino-uno-starter-kit');
  assert.equal(hit.ok, true, hit.reason);
  assert.equal(hit.checked_without_contact, true);
  assert.equal(page.fetchLog.length, before, 'a question settled from loaded data sends no request');
  const miss = page.app.App.page.findRingForItem('espresso-machine-pro');
  assert.equal(miss.ok, false, 'an unpublished key is refused, not guessed about');
  assert.ok(miss.reason.includes('arduino-uno-starter-kit'), 'the refusal lists the keys that exist');
});

test("set_private_limits refuses a bad value and re-runs the page's own search", () => {
  const bad = page.app.App.page.setPrivateLimits({ max_distance_km: 5000 });
  assert.equal(bad.ok, false, 'an out-of-range distance is refused by the desk validator');
  assert.match(bad.reason, /distance/i);
  assert.equal(page.app.App.page.getState().private_limits_in_effect, null, 'a refused write stored nothing');
  const good = page.app.App.page.setPrivateLimits({ max_distance_km: 0.4 });
  assert.equal(good.ok, true, good.reason);
  assert.equal(good.applied.private_max_distance_km, 0.4);
  assert.ok(good.rings_now <= page.app.App.page.getState().scan.rings.length,
    'a tighter limit cannot create rings');
  page.app.App.page.setPrivateLimits({ max_distance_km: null });
});

test("a published ring id fits the argument schema, so an agent can actually use it", () => {
  const longest = Math.max(...page.app.App.page.getState().scan.rings.map((ring) => ring.ring_id.length));
  for (const name of ['explain_ring', 'commit_ring']) {
    const schema = page.definition(name).inputSchema.properties.ringId;
    assert.ok(schema.maxLength >= longest, `${name} maxLength ${schema.maxLength} rejects a real ${longest}-character ring id`);
  }
  const keys = page.app.App.page.getState().published.haves.map((item) => item.canonical_key.length);
  assert.ok(page.definition('find_ring_for_item').inputSchema.properties.canonicalKey.maxLength >= Math.max(...keys));
});

test("commit_ring is irreversible, needs a yes, and writes only when confirmed", async () => {
  const definition = page.definition('commit_ring');
  assert.equal(definition.effect, 'irreversible', 'a commitment cannot be undone from the assistant');
  const state = page.app.App.page.getState();
  const ring = state.scan.rings.find((item) => !item.already_recorded) || state.scan.rings[0];
  assert.ok(ring, 'the scan left a ring to record');
  const asked = page.app.App.page.getState().commitments.real.length;

  const declined = await page.call('commit_ring', { ringId: ring.ring_id, expectedVersion: state.version }, async () => false);
  assert.equal(declined, null, 'a refused confirmation runs nothing at all: the runtime decides, not the model');
  assert.equal(page.app.App.page.getState().commitments.real.length, asked, 'a declined confirmation wrote nothing');

  const stale = await page.call('commit_ring', { ringId: ring.ring_id, expectedVersion: state.version - 1 });
  assert.equal(stale.result.ok, false, 'a stale version is refused before anything is stored');
  assert.match(stale.result.reason, /changed since you read it/);

  const ok = await page.call('commit_ring', { ringId: ring.ring_id, expectedVersion: state.version });
  assert.equal(ok.status, 'succeeded');
  assert.equal(ok.result.ok, true, ok.result.reason);
  assert.match(ok.result.slip_ref, /^LC-[0-9A-F]{4}-[0-9A-F]{4}$/i, 'the slip is the same hash reference the button prints');
  const after = page.app.App.page.getState();
  assert.equal(after.commitments.real.length, asked + 1);
  assert.notEqual(after.version, state.version, 'recording bumped the page version');

  const again = await page.call('commit_ring', { ringId: ring.ring_id, expectedVersion: after.version });
  assert.equal(again.result.ok, false, 'the same ring is not recorded twice');
});

test("the confirmation the visitor sees is this page's own dialog, with the ring in it", () => {
  // Tests share this one page, as tabs do not, and a commitment recorded by an earlier test would
  // legitimately make the dialog refuse. Start from the state a fresh visitor would see.
  page.app.App.page.clearLocalData();
  const state = page.app.App.page.getState();
  const ring = state.scan.rings[0];
  const mount = page.assistant.AssistantMount;
  const content = mount.dialogContent({ action: 'commit_ring', origin: new URL(page.scope.base).origin, effect: 'irreversible', arguments: { ringId: ring.ring_id, expectedVersion: state.version } });
  assert.equal(content.refusal, undefined, 'a valid ring gets a dialog rather than a silent refusal');
  assert.match(content.title, /browser/i, 'the heading says where this is written');
  assert.match(content.sentence, /not told|only in this browser|browser only/i, 'the sentence says nobody else is told');
  assert.ok(content.details['Desks in the ring'], 'the dialog shows the real cycle, not just the id');
  assert.ok(String(content.details['Legs']).includes('gives'), 'the dialog shows each directed leg');
  assert.notEqual(content.confirm, content.decline, 'the two buttons say different things');
  const bogus = mount.dialogContent({ action: 'commit_ring', origin: new URL(page.scope.base).origin, effect: 'irreversible', arguments: { ringId: 'no-such-ring', expectedVersion: state.version } });
  assert.match(bogus.refusal, /Nothing was written/, 'a ring that does not exist is refused before any dialog');
  const stale = mount.dialogContent({ action: 'commit_ring', origin: new URL(page.scope.base).origin, effect: 'irreversible', arguments: { ringId: ring.ring_id, expectedVersion: 0 } });
  assert.match(stale.refusal, /page changed/, 'a stale version is refused before any dialog');
});

test("the assistant's own words name the two irreversible actions and never promise secrecy", () => {
  const mount = page.assistant.AssistantMount;
  const irreversible = page.registry.catalog(page.scope).filter((entry) => entry.effect === 'irreversible').map((entry) => entry.name).sort();
  assert.deepEqual(Object.keys(mount.DIALOGS).sort(), irreversible, 'every irreversible action has dialog words, and no others do');
  for (const [name, words] of Object.entries(mount.DIALOGS)) {
    for (const key of ['title', 'sentence', 'confirm', 'decline']) {
      assert.ok(words[key] && !words[key].includes('TODO'), `${name}.${key} is filled in`);
    }
  }
  assert.ok(!mount.GREETING.includes('nothing is sent') && !mount.GREETING.includes('never leaves'),
    'the greeting must not claim no data leaves the page, because a model call does leave it');
  const section = page.dom.document.querySelectorAll('#assistant');
  assert.equal(section.length, 1, 'exactly one assistant section is mounted');
  assert.match(page.dom.dump('#assistant'), /Your prompts go to the model provider/, 'the page states where prompts go');
});

test("clear_local_data is irreversible and leaves the published desk alone", async () => {
  const definition = page.definition('clear_local_data');
  assert.equal(definition.effect, 'irreversible', 'deleting a visitor records is not a reversible write');
  const receipt = await page.call('clear_local_data');
  assert.equal(receipt.status, 'succeeded');
  assert.equal(receipt.result.ok, true);
  const state = page.app.App.page.getState();
  assert.equal(state.commitments.real.length, 0, 'the slip is gone');
  assert.equal(state.desk_id, 'desk-a');
  assert.ok(state.published.haves.length > 0, 'a local erase cannot remove published facts');
});

/* ------------------------------------------------------------------ */
/* being called by another desk's assistant                            */
/* ------------------------------------------------------------------ */

/**
 * Boot this desk's action bridge, which a partner loads in a hidden frame.
 *
 * The frame has no desk page: no consent area, no rings, no visitor limits, no localStorage
 * contents that belong to whoever is reading the site. So this is the closest thing to a
 * stranger's agent calling us that runs in Node, and it is where a leaked private field would
 * show up as a difference in the answer.
 *
 * :param string[] silent: desk ids whose manifest will not answer.
 * :return: Promise of the bridge context with a call() helper.
 */
async function bootBridge(silent = []) {
  const fetchLog = [];
  const dom = createDom({
    html: '<!doctype html><html lang="en"><head><title>action bridge</title></head><body></body></html>',
    url: `${HOST}${BASES['desk-a']}/bridge/action-bridge.html`,
    fetchImpl: async (resolved, init) => {
      fetchLog.push({ resolved, init });
      const peer = ['desk-a', 'desk-b', 'desk-c'].find((name) => resolved.includes(`${BASES[name]}/manifest.json`)
        || resolved.includes(`${BASES[name]}/desk.config.json`));
      if (peer && silent.includes(peer)) return errorResponse(503);
      const served = siteFetch(resolved);
      if (!served || served.missing) return errorResponse(404);
      if (served.json) return jsonResponse(served.json);
      return errorResponse(404);
    },
  });
  const uninstall = install(dom);
  const bridge = await import(`../sites/desk-a/bridge/bridge-actions.js?frame=${fetchLog.length}${silent.join('')}`);
  const registry = new ActionRegistry();
  await bridge.registerActions({ register: registry.register.bind(registry, { base: `${HOST}/desk-a`, network: 'loopclear_desk_a' }) });
  return {
    dom,
    registry,
    fetchLog,
    uninstall,
    async call(name, args = {}) {
      const entry = registry.catalog({ base: `${HOST}/desk-a`, network: 'loopclear_desk_a' }).find((item) => item.name === name);
      const plan = registry.prepare({ kind: 'action', action: entry.ref, arguments: args });
      const receipts = await registry.execute(plan, async () => true, 'bridge-test');
      return receipts ? { entry, receipt: receipts[0] } : null;
    },
  };
}

test("the bridge shares reads only, and never imports the page's own module", () => {
  const text = fs.readFileSync(path.join(SITES, 'desk-a', 'bridge', 'bridge-actions.js'), 'utf8');
  assert.ok(!/^\s*import[^\n]*consent-flow/m.test(text),
    'a frame that imported the page script would boot a desk page nobody is looking at');
  assert.match(text, /vendor\/engine\/peer-fetch/, 'the bridge uses the same hardened peer fetch as the page');
});

test("a partner's call gets published facts and nothing that belongs to a visitor", async () => {
  const frame = await bootBridge();
  try {
    const shared = await frame.call('get_desk_state');
    assert.equal(shared.receipt.status, 'succeeded');
    const state = shared.receipt.result;
    assert.equal(state.ok, true);
    assert.equal(state.desk_id, 'desk-a');
    assert.ok(state.haves.length > 0 && state.pickup_windows.length > 0, 'published facts do come back');
    assert.equal(state.commitments, undefined, 'a commitment slip is one visitor local note');
    assert.equal(state.private_limits_in_effect, undefined, 'private deal limits are not published');
    assert.match(String(state.page_url), /\/desk-a\/index\.html$/,
      'a partner is pointed at this desk page, which is what its own rules tell it to link');
    assert.ok(Array.isArray(state.not_shared) && state.not_shared.some((line) => /limits/i.test(line)),
      'the answer states what it withheld, so the partner agent can say so');
    const effects = frame.registry.catalog({ base: `${HOST}/desk-a`, network: 'loopclear_desk_a' })
      .map((entry) => entry.effect);
    assert.deepEqual([...new Set(effects)], ['read'], 'no write and nothing irreversible is shared with a partner');
  } finally {
    frame.uninstall();
  }
});

test("a partner can ask for rings, and this desk computes them with its own engine", async () => {
  const frame = await bootBridge();
  try {
    // The sample graph is a three-way cycle: desk-a gives the textbook to desk-b, desk-b the
    // calculator to desk-c, and desk-c the arduino kit back to desk-a. So only the kit arrives here.
    const answer = await frame.call('find_rings_for_item', { canonicalKey: 'arduino-uno-starter-kit' });
    assert.equal(answer.receipt.status, 'succeeded');
    const result = answer.receipt.result;
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.computed_here, true);
    assert.match(result.rules_applied, /published rules only/, 'the answer says which rules were used');
    const delivered = result.rings.filter((ring) => ring.legs.some((leg) => leg.canonical_key === 'arduino-uno-starter-kit'));
    assert.ok(delivered.length >= 1, 'the sample graph has a ring that brings a calculator to this desk');
    // The engine ran, so every published peer was read from this origin, once each.
    const peers = frame.fetchLog
      .map((entry) => entry.resolved)
      .filter((url) => /\/desk-[bc]\/manifest\.json$/.test(url))
      .sort();
    assert.deepEqual(peers, [`${HOST}/desk-b/manifest.json`, `${HOST}/desk-c/manifest.json`],
      'each allowed peer was read once, from its own published origin');
    const wrong = await frame.call('find_rings_for_item', { canonicalKey: 'sci-calc-fx991' });
    assert.equal(wrong.receipt.result.ok, true, 'the calculator does reach a desk, just not this one');
    assert.equal(wrong.receipt.result.rings.length, 0, 'and the answer to this desk is honestly empty');
    const none = await frame.call('find_rings_for_item', { canonicalKey: 'projector-hdmi-adapter' });
    assert.equal(none.receipt.result.ok, true, 'an item nobody publishes is an answer, not an error');
    assert.equal(none.receipt.result.rings.length, 0);
    assert.match(none.receipt.result.note, /answer, not a failure/, 'an empty search is stated as an answer');
    assert.equal(none.receipt.result.other_rings_found, 1, 'it still reports the ring that does exist');
  } finally {
    frame.uninstall();
  }
});

test("a partner gets a refusal, not a confident half answer, when a desk does not answer", async () => {
  const frame = await bootBridge(['desk-c']);
  try {
    const answer = await frame.call('find_rings_for_item', { canonicalKey: 'arduino-uno-starter-kit' });
    const result = answer.receipt.result;
    assert.equal(result.ok, false, 'a ring computed from part of the graph would look complete and be wrong');
    assert.match(result.reason, /desk-c did not answer/);
    assert.ok(result.desks_that_did_not_answer.length === 1);
  } finally {
    frame.uninstall();
  }
});

test("sites/ on disk is what the build produces, so the published folder cannot drift", () => {
  const watched = [];
  for (const desk of Object.keys(BASES)) {
    for (const file of ['index.html', 'agent-manifest.json', 'links.json', 'site-actions.js', 'site.js', 'assistant.css',
      'bridge/bridge-actions.js', `${readJson(path.join('sites', desk, 'agent-manifest.json')).networks[0].name}.network.json`]) {
      watched.push([desk, file]);
    }
  }
  const before = watched.map(([desk, file]) => crypto.createHash('sha256')
    .update(fs.readFileSync(path.join(SITES, desk, file))).digest('hex'));
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-agentic.mjs')], { encoding: 'utf8' });
  const after = watched.map(([desk, file]) => crypto.createHash('sha256')
    .update(fs.readFileSync(path.join(SITES, desk, file))).digest('hex'));
  assert.deepEqual(after, before, 'run node scripts/build-agentic.mjs and commit the result');
});

test("every module, stylesheet and script the built page loads exists in the published folder", () => {
  // A deployed page fails silently when one import 404s: the assistant section just never
  // appears. This resolves every reference the page and its modules make, without a browser.
  for (const desk of Object.keys(BASES)) {
    const root = path.join(SITES, desk);
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const refs = new Set();
    for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) refs.add(m[1]);
    const queue = [...refs];
    const seen = new Set();
    while (queue.length > 0) {
      const ref = queue.shift();
      if (/^(https?:|data:|#|mailto:)/.test(ref) || ref.startsWith('//')) continue;
      const local = path.resolve(root, ref.split('?')[0]);
      if (!fs.existsSync(local)) {
        assert.fail(`${desk}: index.html references ${ref}, which is not in the published folder`);
      }
      assert.ok(local.startsWith(root), `${desk}: ${ref} escapes the published folder`);
      if (!/\.(js|mjs)$/.test(local) || seen.has(local)) continue;
      seen.add(local);
      const text = fs.readFileSync(local, 'utf8');
      for (const m of text.matchAll(/(?:^|[^A-Za-z])(?:import|export)[^'"]*['"](\.[^'"]+)['"]/gm)) {
        queue.push(path.relative(root, path.resolve(path.dirname(local), m[1])));
      }
      for (const m of text.matchAll(/new URL\(\s*['"](\.[^'"]+)['"]/g)) {
        queue.push(path.relative(root, path.resolve(path.dirname(local), m[1])));
      }
    }
    // The published network and manifest point at files too: the runtime loads these by name.
    const manifest = readJson(path.join('sites', desk, 'agent-manifest.json'));
    const hocon = parseHocon(fs.readFileSync(path.join(root, `${manifest.networks[0].name}.hocon`), 'utf8'));
    for (const rel of [manifest.networks[0].hocon, manifest.actions.module, manifest.actions.bridge, './links.json']) {
      assert.ok(fs.existsSync(path.resolve(root, rel.split('?')[0])), `${desk}: ${rel} is published but missing`);
    }
    for (const url of Object.keys(hocon.link_labels)) {
      const target = new URL(url);
      assert.ok(target.pathname.includes(`/${desk}/`) || Object.keys(BASES).some((name) => target.pathname.startsWith(BASES[name])),
        `${desk}: partner URL ${url} does not look like a desk folder`);
    }
  }
});

test("a desk published under a path prefix stays consistent, headers included", () => {
  // GitHub Pages for a project repository serves the site under /<repo>/, so the published path is
  // not the folder name. A CORS rule written as /desk-a/... never matches there, and every partner
  // read fails with an error that looks like a broken peer instead of a missing rule. Build once
  // with a prefix into a scratch folder and check that every published path moved together.
  const prefix = '/a-project-repo/loopclear/sites';
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'loopclear-sites-'));
  try {
    execFileSync(process.execPath, [
      path.join(ROOT, 'scripts', 'build-agentic.mjs'),
      '--out', out,
      '--base-url', `https://loopclear.github.io${prefix}/{desk}`,
      'desk-a',
    ], { encoding: 'utf8', cwd: ROOT });
    const headers = fs.readFileSync(path.join(out, '_headers'), 'utf8');
    const network = readJson(path.join('sites', 'desk-a', 'agent-manifest.json')).networks[0].name;
    for (const file of ['agent-manifest.json', 'links.json', `${network}.network.json`]) {
      assert.ok(headers.includes(`${prefix}/desk-a/${file}\n`), `no CORS rule at ${prefix}/desk-a/${file}`);
      assert.ok(!headers.includes(`\n/desk-a/${file}\n`), `the unprefixed rule for ${file} is still there`);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'desk-a', 'agent-manifest.json'), 'utf8'));
    assert.equal(manifest.site.url, `https://loopclear.github.io${prefix}/desk-a`,
      'the manifest says where the desk is really served');
    const links = JSON.parse(fs.readFileSync(path.join(out, 'desk-a', 'links.json'), 'utf8'));
    for (const url of Object.values(links.networks[manifest.networks[0].name])) {
      assert.ok(url.startsWith(`https://loopclear.github.io${prefix}/desk-`), `${url} lost the prefix`);
      assert.ok(url.split('/').pop().startsWith('loopclear_desk_'), `${url} does not end in a network name`);
    }
    // The CSP is written in origins, so a prefix must not leak into it: 'https://host/path' is not a
    // valid CSP source and a page whose CSP fails to parse blocks its own partner frames.
    const csp = /Content-Security-Policy" content="([^"]+)"/.exec(fs.readFileSync(path.join(out, 'desk-a', 'index.html'), 'utf8'))[1];
    for (const part of csp.split(';')) {
      for (const source of part.trim().split(/\s+/).slice(1)) {
        assert.ok(!source.includes('/', 8) || source === 'data:', `${source} is not a CSP origin`);
      }
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('the mounted assistant exposes the layout the organizers\' page check drives', () => {
  // check_site.mjs types a message and presses send without touching your code. It finds those
  // controls either by data-agent-check marks or by the reference runtime's layout (#ns-input,
  // #ns-send, #ns-key, #ns-apply). The runtime builds that layout only inside the slots the page
  // offers, so a missing slot means the checker reports page.runs as a failure with no chat at all.
  const slots = ['header', 'chat', 'agents', 'settings'];
  for (const desk of Object.keys(BASES)) {
    const html = fs.readFileSync(path.join(SITES, desk, 'index.html'), 'utf8');
    for (const slot of slots) {
      assert.ok(html.includes(`data-ns-slot="${slot}"`), `${desk}: no ${slot} slot for the runtime to render into`);
    }
    const ui = fs.readFileSync(path.join(SITES, desk, 'runtime', 'ui.js'), 'utf8');
    for (const id of ['ns-input', 'ns-send', 'ns-key', 'ns-apply', 'ns-inputbar', 'ns-consent']) {
      assert.ok(ui.includes(id), `${desk}: the shipped runtime no longer defines ${id}, so the page check cannot drive it`);
    }
    // And the module the page boots is the one that renders it, not a stale copy elsewhere.
    assert.match(html, /src="\.\/site\.js"/, `${desk}: the page does not load the assistant module`);
  }
});

test('the one-command self-check fails loudly instead of reporting a clean site it never checked', () => {
  // npm run self-check is what a person runs before believing the site conforms. Two ways it can lie:
  // a bad --tool silently falling back to some other copy, and a checker run that reports nothing
  // counting as zero failures. Both are asserted here against a scratch folder.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'loopclear-checker-'));
  try {
    const missing = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'self-check.mjs'), '--tool', empty],
      { encoding: 'utf8', cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.fail(`an empty --tool folder should not succeed, got: ${missing.slice(0, 120)}`);
  } catch (error) {
    assert.equal(error.status, 2, `a missing checker must exit 2, not ${error.status}`);
    assert.match(`${error.stdout}${error.stderr}`, /No check_site.mjs/, 'it should say what it could not find');
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
  // Against a stub that exits without results, the run is reported as failed, not as 3/3 clean.
  const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'loopclear-stub-'));
  try {
    fs.writeFileSync(path.join(stub, 'check_site.mjs'), 'process.exit(0);\n');
    const run = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'self-check.mjs'), '--tool', stub],
      { encoding: 'utf8', cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.fail(`a checker that reported nothing should fail, got: ${run.slice(0, 200)}`);
  } catch (error) {
    assert.equal(error.status, 1, `no results must exit 1, not ${error.status}`);
    assert.match(`${error.stdout}${error.stderr}`, /NO RESULTS/);
  } finally {
    fs.rmSync(stub, { recursive: true, force: true });
  }
});

test('the vendored runtime boots into the assistant mount and renders the controls the checker drives', async () => {
  // Until this test existed, "the assistant mounts" was only checked by reading the section's copy:
  // the harness threw inside the runtime's first import, site.js caught it exactly as it is written to
  // do, and every assertion about the mounted assistant passed with no assistant mounted at all.
  //
  // So: open the runtime-only exemption, import a fresh copy of the published site.js (the module
  // mounts itself on import, and Node has already cached the instance the earlier tests used, so a
  // cache-busting query is the only way to watch a real boot happen), and require the controls that
  // the organizers' page check types into to actually appear in the document.
  const page = await bootSite('desk-a');
  const errors = [];
  const original = console.error;
  console.error = (...args) => { errors.push(args.map((a) => (a && a.stack ? a.stack : String(a))).join(' ')); };
  setBannedWritePolicy(['/sites/desk-a/runtime/', '/agentic/runtime/']);
  try {
    // A cache-busting query gives a second instance of the published module, whose import-time
    // mount is the one this test watches: the instance the earlier tests used already booted, and
    // it did so without the exemption (which is what the page's own failure notice was written for).
    await import(`../sites/${page.desk}/site.js?mounted-by-test=1`);
    await page.dom.flush(80);
    assert.match(page.dom.dump('#assistant-status'), /AI provider key/,
      `the assistant did not boot: ${page.dom.dump('#assistant-status')} | ${errors.join(' | ')}`);
    const ids = new Set(page.dom.ids());
    for (const id of ['ns-input', 'ns-send', 'ns-key', 'ns-apply']) {
      assert.ok(ids.has(id), `the runtime rendered no #${id}, so the page check would find nothing to drive`);
    }
    // The exemption must be exactly that: narrow, used, and never reachable from our own modules.
    const exempt = bannedWrites();
    assert.ok(exempt.length > 0, 'the exemption was never used, so this proved nothing about the runtime');
    for (const write of exempt) {
      assert.match(write.frame, /\/runtime\/[A-Za-z0-9._-]+\.js/, `exempted ${write.kind} came from ${write.frame}`);
    }
    assert.ok(exempt.some((write) => write.frame.includes('/runtime/ui.js')),
      'none of the exempted writes came from the interface code, so the mount was not what used them');
    assert.ok(page.dom.document.head.children.some((node) => node.localName === 'style'),
      'the runtime never injected its stylesheet');
    // The chat box the checker types into must be reachable and editable, not merely present.
    const input = page.dom.document.getElementById('ns-input');
    input.value = 'Can the arduino kit reach me?';
    await page.dom.flush(4);
    assert.equal(input.value, 'Can the arduino kit reach me?', 'the message box is not a real input');

    // And with no key configured, sending must stop with a setup message, not invent an answer.
    // Spec 4 is explicit that a missing key is a clear setup error; this is that path, executed.
    const send = page.dom.document.getElementById('ns-send');
    const transcript = page.dom.document.getElementById('ns-msgs');
    assert.match(page.dom.dump(transcript), /AI provider key|connect an AI provider|API key/i,
      'the empty assistant never says what it needs a key for');
    send.click();
    await page.dom.flush(30);
    assert.equal(input.value, 'Can the arduino kit reach me?',
      'the box was emptied, so a turn ran without a key');
    assert.doesNotMatch(page.dom.dump(transcript), /desk-a -> desk-b|loopclear_desk_a->/,
      'the assistant answered from nothing: no key, no model, and no refusal said so');
    assert.equal(transcript.querySelector('.ns-turn-status'), null,
      'a turn started even though no key or model is configured');
  } finally {
    console.error = original;
    setBannedWritePolicy([]);
    page.uninstall();
  }
});

test('a prefixed deployment serves its public files with CORS and nothing else, over real http', async () => {
  // The assertion above only compares text in _headers. This one runs the thing: build under a path
  // prefix, write the Pages header file at the root that would publish it, serve that root, and read
  // two URLs. A rule written for /desk-a/ matches nothing here, which is exactly how a prefixed deploy
  // fails in production - with a CORS error that reads like a broken peer.
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'loopclear-host-'));
  const prefix = '/loopclear/sites';
  let child = null;
  try {
    execFileSync(process.execPath, [
      path.join(ROOT, 'scripts', 'build-agentic.mjs'),
      '--out', path.join(host, 'loopclear', 'sites'),
      '--base-url', `https://loopclear.github.io${prefix}/{desk}`,
      '--headers-to', host,
      'desk-a',
    ], { encoding: 'utf8', cwd: ROOT });
    assert.ok(fs.existsSync(path.join(host, '_headers')), 'the header file was not written at the publish root');
    const served = await startSiteServer(host);
    const PORT = served.port;
    child = served.child;
    const manifestUrl = `http://127.0.0.1:${PORT}${prefix}/desk-a/agent-manifest.json`;
    const open = await REAL_FETCH(manifestUrl);
    assert.equal(open.status, 200, `${manifestUrl} -> ${open.status} (server on port ${PORT})`);
    assert.equal(open.headers.get('access-control-allow-origin'), '*',
      'another desk\'s browser cannot read the manifest at its published path');
    assert.equal(open.headers.get('cache-control'), 'no-store', 'a stale manifest would publish an old allowlist');
    const closed = await REAL_FETCH(`http://127.0.0.1:${PORT}${prefix}/desk-a/site-actions.js`);
    assert.equal(closed.status, 200, 'the file exists; it is simply not opened cross-origin');
    assert.equal(closed.headers.get('access-control-allow-origin'), null,
      'an action module is not a public file and must not be readable cross-origin');
  } finally {
    if (child) child.kill('SIGTERM');
    fs.rmSync(host, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* a full model turn, against a scripted provider                       */
/* ------------------------------------------------------------------ */

const PROVIDER = 'https://api.otari.ai/api/v1';
const PROVIDER_MODEL = 'alibaba/qwen3.8-flash';

function kindsOf(events) {
  return events.map((event) => `${event.kind || event.type}:${String(event.status || '')}`).join(', ');
}

function sseBody(chunks) {
  return `${chunks.map((obj) => `data: ${JSON.stringify(obj)}`).join('\n\n')}\n\n`;
}

function streamToolCall(name) {
  return sseBody([
    { model: PROVIDER_MODEL, choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: '' } }] } }] },
    // Only the arguments arrive the second time: the client concatenates the name across chunks, as it
    // does with a real provider that streams a call in pieces.
    { model: PROVIDER_MODEL, choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { arguments: '{}' } }] } }] },
    { model: PROVIDER_MODEL, choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);
}

function streamText(text) {
  return sseBody([
    { model: PROVIDER_MODEL, choices: [{ delta: { content: text } }] },
    { model: PROVIDER_MODEL, choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]);
}

// A peer's model turns look the same as the caller's; what tells them apart is the tool list, because
// a peer network is given only the tools the caller published for it.
function hostOfPeer(body) {
  const names = (body.tools || []).map((tool) => tool.function.name);
  return names.some((name) => name.startsWith('desk_c_')) || !names.some((name) => name === 'website_commit_ring');
}

test('a visitor key drives the published network through a real tool loop, and the key stays home', async () => {
  // Everything above executes an action when this test asks for it, or boots the runtime far enough to
  // render. What had never been run is the loop in the middle: a model that sees the published tool
  // list, asks for one of this page's actions, gets the page's real answer back, and finishes with a
  // sentence grounded in it. That is interop checks 2, 3 and 5 of spec 6 — "run the network with the
  // visitor's key", "a capability grounded in site data", "show the peer never gets the key" — and
  // until now all three were argued from the code rather than demonstrated.
  //
  // The provider is scripted, not real: no key is spent and no third party is contacted. What is real
  // is everything between the page and the request — the runtime's OpenAI-compatible client, its SSE
  // parser, its tool loop, its registry, and this page's own action implementations.
  const KEY = 'sk-test-4f9c2b7e1d8a3056b';
  const provider = [];
  // The page mounts its own assistant when site.js is imported, which is the path a visitor's browser
  // takes, so the runtime-only DOM exemption has to be open while that happens. Otherwise the page
  // reports "The assistant could not load" and this test would be driving nothing. The status line is
  // asserted below and every exempted write is checked at the end, so the mount is proven, not assumed.
  const page = await bootSite('desk-a', {
    intercept: async (resolved, init) => {
      if (!resolved.startsWith(PROVIDER)) return null;
      const body = JSON.parse(init.body);
      provider.push({ resolved, init, body, headers: init.headers || {} });
      // Ask for one of this page's actions on the first turn; answer with a sentence on the second.
      const answered = body.messages.some((message) => message.role === 'tool');
      const reply = answered
        ? streamText('The arduino kit reaches this desk on one closed ring: desk-c gives it to desk-a, and every leg has an overlapping public window.')
        : streamToolCall('website_get_desk_state');
      return jsonResponse(reply, { contentType: 'text/event-stream' });
    },
  });
  // This engine is started by the test, rooted at the desk's published folder - not the page's own
  // mount, which is what the boot test above checks. The difference matters for honesty: what is
  // exercised here is the runtime reading the published manifest, importing the published
  // actions.module by its https URL, and calling this page's live module state. The chat interface's
  // own send path is a browser's job.
  const trace = new TraceBus();
  const engine = new Engine({ originUrl: `${HOST}${BASES['desk-a']}/`, byokKey: KEY, trace });
  try {
    const manifest = page.manifest;
    assert.equal(manifest.llm_router.byok_router, PROVIDER, 'the manifest is expected to name the scripted provider');
    await engine.loadTop(manifest.networks[0].name);
    const scope = { base: engine.top.base, network: engine.top.network.name };
    // No manual registration here on purpose: loading the published manifest made the runtime import
    // actions.module itself, which is the discovery path a visitor's browser takes. The catalog is the
    // proof of that, so asserting on it asserts the real thing.
    const catalog = engine.actions.catalog(scope).map((entry) => entry.name);
    for (const name of ['get_desk_state', 'run_ring_scan', 'find_ring_for_item', 'explain_ring', 'set_private_limits', 'commit_ring', 'clear_local_data']) {
      assert.ok(catalog.includes(name), `${name} is not connected to the running engine`);
    }
    const events = [];
    for await (const event of engine.streamTurn('Can the arduino kit reach me at this desk?')) events.push(event);
    assert.equal(provider.length, 2, `the model was asked ${provider.length} times, expected a tool call and then an answer`);
    assert.equal(provider[0].body.messages.filter((m) => m.role === 'user').length, 1, 'the visitor message was repeated');
    const toolNames = (provider[0].body.tools || []).map((tool) => tool.function.name);
    for (const name of ['website_get_desk_state', 'website_explain_ring', 'website_commit_ring']) {
      assert.ok(toolNames.includes(name), `the published tool list omitted ${name}`);
    }
    // The other desks' tools are offered too, which is what makes the key question sharp: they are
    // reachable from this turn, and they must not be reachable with the visitor's credential.
    for (const name of ['desk_b_loopclear_desk_b', 'desk_c_loopclear_desk_c']) {
      assert.ok(toolNames.includes(name), `the published network did not offer its partner tool ${name}`);
    }
    // The page answered the tool call, not the model: its real state, with the version counter in it.
    const toolMessage = provider[1].body.messages.find((message) => message.role === 'tool');
    assert.ok(toolMessage, 'no tool result went back to the model');
    assert.ok(toolMessage.content.startsWith('{'), `the tool result was not data: ${String(toolMessage.content).slice(0, 160)}`);
    const answered = JSON.parse(toolMessage.content);
    assert.match(JSON.stringify(answered), /desk-a/, 'the tool result is not this desk');
    assert.match(JSON.stringify(answered), /version|items|slots/, 'the result carries no page facts');
    // And the key went exactly one place.
    assert.match(provider[0].headers.Authorization || '', new RegExp(`Bearer ${KEY}$`), 'the BYOK header is missing');
    const leaked = page.fetchLog.filter((entry) => !entry.resolved.startsWith(PROVIDER)
      && JSON.stringify([entry.init?.headers, entry.init?.body]).includes(KEY));
    assert.deepEqual(leaked.map((entry) => entry.resolved), [], 'the visitor key was sent somewhere other than the provider');
    // Spec 6 check 5, executed: the key went to exactly one place. The peer fetches are the ones this
    // page made for its own published files, and none of them carries a credential.
    const peer = page.fetchLog.filter((entry) => /\/desk-[bc]\//.test(entry.resolved));
    for (const entry of peer) {
      assert.ok(!((entry.init?.headers || {}).Authorization), `a peer request carried an Authorization header: ${entry.resolved}`);
      assert.ok(!JSON.stringify(entry.init || {}).includes(KEY), `the visitor key appears in a request: ${entry.resolved}`);
    }
    assert.ok(provider.every((call) => call.resolved.startsWith(PROVIDER)),
      'a request left for some other provider - the peer changed the router');
    // The turn finished with the model's sentence, and the trace says which router was used.
    const deltas = events.filter((event) => (event.kind || event.type) === 'agent.output.delta');
    const text = deltas.map((event) => event.text || event.delta || event.content || '').join('');
    // The tool call is in the trace too, and it names the page's own action, which is the whole point:
    // the model asked, this site answered.
    const toolEvent = events.find((event) => (event.kind || event.type) === 'tool.completed');
    assert.ok(toolEvent, 'no tool event reached the stream');
    assert.match(JSON.stringify(toolEvent), /get_desk_state/, "the completed tool was not this page's read");
    assert.match(text, /closed ring/, `the stream said: ${text.slice(0, 160) || JSON.stringify(kindsOf(events))}`);
    // Two things the spec asks for by name, read off the engine rather than inferred: the visitor's key
    // upgraded this site's declared router (so no publisher-funded call was made), and the trace records
    // a real exchange rather than a mock.
    assert.equal(engine.userRouter.baseUrl, PROVIDER, "the turn did not run on the visitor's router");
    assert.equal(engine.userRouter.mock, false, 'the runtime thinks it talked to a mock');
    const modelSpans = [...trace.spans.values()].filter((span) => span.kind === 'model_call');
    assert.ok(modelSpans.length >= 2, `the trace holds ${modelSpans.length} model calls, expected two`);
    assert.ok(modelSpans.every((span) => span.mock === false && span.verifiedReal !== false),
      "the trace does not record a real, verified model exchange");
    assert.ok(modelSpans.every((span) => !JSON.stringify(span).includes(KEY)), "the trace kept the visitor key");
  } finally {
    page.uninstall();
  }
});

test('the URL to submit is read from the build, and the checker is called the way it must be called', async () => {
  // Submitting the wrong folder is the one way to fail this challenge after everything else passes: the
  // organizers reject a repository root, and their checker refuses --local-site with --files-only, takes
  // --chrome rather than --tool, and treats --local-site as a flag rather than a path. So this test runs
  // the wrapper for real, against a server on loopback that is serving the built folder.
  const script = path.join(ROOT, 'scripts', 'submit-desk.sh');
  assert.ok(fs.existsSync(script), 'scripts/submit-desk.sh is missing, so the documented step cannot be run');
  const listed = execFileSync('bash', [script], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  const urls = listed.split('\n').map((line) => line.trim()).filter((line) => /^https?:\/\//.test(line));
  assert.deepEqual(urls, Object.keys(BASES).map((desk) => `${HOST}${BASES[desk]}`),
    'the script must print exactly the site.url of each built desk');
  const wrong = spawnSync('bash', [script, 'https://example.com/'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(wrong.status, 2, 'a URL this build does not publish should be refused');
  assert.match(wrong.stderr, /not one this build publishes/);
  const relative = spawnSync('bash', [script, '--chrome', 'chrome'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(relative.status, 2, 'a browser path has to be absolute or the check silently lies');
  const server = await startSiteServer(path.join(ROOT, 'sites'));
  try {
    const desk = 'desk-a';
    // The loopback URL keeps the published path, because that path is what the manifest promises.
    const url = `http://127.0.0.1:${server.port}${BASES[desk]}`;
    const run = spawnSync('bash', [script, url], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
    assert.equal(run.status, 0, `the checker rejected a served desk: ${run.stdout}${run.stderr}`.slice(0, 500));
    assert.match(run.stdout, /FILES OK|Result: PASS|checking http:/);
    assert.match(run.stdout, /--chrome/, 'the script never says how to get the page part checked');
    assert.doesNotMatch(run.stdout, /--tool/, '--tool is not an option of the organizers checker');
  } finally {
    server.child.kill('SIGTERM');
  }
});

/* ------------------------------------------------------------------ */
/* autostart: the one command, and the checks it claims to have made    */
/* ------------------------------------------------------------------ */

test('one command starts the entry, and its verdict is read from what it actually served', async () => {
  // "Run it locally" should not be four commands in the right order, and an autostart script that prints
  // a green light it never measured would be worse than no script at all. So this runs the real command,
  // then hands its two verifiers a server that is deliberately wrong, to show the verdict moves.
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, '..', 'package.json'), 'utf8'));
  assert.equal(rootPkg.scripts.start, 'node loopclear/scripts/autostart.mjs',
    'npm start from the repository root must be the autostart command');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.start, 'node scripts/autostart.mjs', 'npm start in loopclear/ must be the autostart command');

  const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'autostart.mjs'), '--once', '--no-tests'], {
    cwd: ROOT, encoding: 'utf8', timeout: 240000,
  });
  assert.equal(run.status, 0, `autostart --once failed: ${run.stdout}${run.stderr}`.slice(0, 800));
  const out = run.stdout;
  assert.match(out, /verified over http/);
  for (const desk of ['desk-a', 'desk-b', 'desk-c']) {
    assert.ok(out.split('\n').some((line) => line.includes(desk) && line.includes('readable cross-origin')),
      `autostart never verified ${desk}`);
  }
  assert.doesNotMatch(out, /FAIL:/, 'autostart reported a problem and still exited 0');
  assert.ok(out.split('\n').some((line) => line.includes('URL to submit') && line.includes(`${HOST}${BASES['desk-a']}`)),
    'autostart does not print the URL the manifests publish');
  assert.match(out, /Still a browser/, 'autostart does not say what it did not prove');

  // Now the negative control: a server that answers 200 everywhere but publishes the wrong headers.
  const { checkPublishedShape, checkDevHarness } = await import('../scripts/autostart.mjs');
  const http = httpModule;
  let port = 0;
  for (let candidate = 8330; candidate < 8340 && !port; candidate += 1) {
    const srv = http.createServer(() => {});
    try {
      await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(candidate, '127.0.0.1', resolve); });
      // Closed and *settled*: binding again before the socket is released would throw in the listener.
      await new Promise((resolve) => srv.close(resolve));
      port = candidate;
    } catch { /* taken by something else in this sandbox */ }
  }
  assert.ok(port, 'no free port between 8330 and 8339 to host the negative control on');
  const wrong = http.createServer((req, res) => {
    if (req.url.endsWith('/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>desk</title>'); // no CSP injected
      return;
    }
    if (req.url.endsWith('/desk.config.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ allowed_peers: [{ origin: `http://127.0.0.1:${port}` }] })); // same origin
      return;
    }
    if (req.url.endsWith('/site-actions.js')) {
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Access-Control-Allow-Origin': '*' }); // too open
      res.end('export class DeskSiteActions {}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=600' }); // cacheable, no CORS
    res.end('{}');
  });
  await new Promise((resolve, reject) => { wrong.once('error', reject); wrong.listen(port, '127.0.0.1', resolve); });
  try {
    const shape = await checkPublishedShape(port, 'desk-a');
    assert.ok(shape.problems.some((p) => p.includes('no cross-origin read header')),
      `the manifest check passed a response without CORS: ${shape.problems.join('; ')}`);
    assert.ok(shape.problems.some((p) => p.includes('cacheable')),
      `the manifest check passed a cached response: ${shape.problems.join('; ')}`);
    assert.ok(shape.problems.some((p) => p.includes('actions module is cross-origin readable')),
      'the private-module check passed a wildcard over the desk code');
    const harness = await checkDevHarness(port, 'desk-a');
    assert.ok(harness.problems.some((p) => p.includes('no dev CSP')), 'the harness check passed a page with no CSP');
    assert.ok(harness.problems.some((p) => p.includes('same origin')),
      'the harness check passed a peer that needs no consent at all');
  } finally {
    wrong.close();
    wrong.closeAllConnections();
  }
});

test("the deploy script's decisions come from the API's answers, not from wishful defaults", async () => {
  // Deploying is the one part of this entry that no sandbox in its development could do, and the way a
  // script cheats is to print success because it never looked. So all three outcomes a real GitHub can
  // give are simulated here - a credential that cannot manage Pages, a build that needs one more poll,
  // and a published site whose _headers never took effect - and each must produce a different answer.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopclear-deploy-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const state = path.join(dir, 'polls');
  fs.writeFileSync(state, '0');

  const gh = `#!/usr/bin/env bash
set -u
args="$*"
case "$args" in
  *"repo view"*) echo 'StubOwner/stub-repo' ;;
  *pages/builds/latest*)
    n=$(cat ${state}); n=$((n + 1)); echo $n > ${state}
    if [[ "$SCENARIO" == "pending" && $n -lt 2 ]]; then echo queued; exit 0; fi
    if [[ "$SCENARIO" == "buildfailed" ]]; then echo errored; exit 0; fi
    echo built
    ;;
  *"-X POST"*)
    if [[ "$SCENARIO" == "refused" ]]; then echo 'HTTP 403: Resource not accessible by integration' >&2; exit 1; fi
    echo '{"status":"pending"}'
    ;;
  *"/pages"*)
    if [[ "$SCENARIO" == "already" || "$SCENARIO" != "refused" ]]; then exit 1; fi   # not enabled yet
    exit 1
    ;;
  *) echo '{}' ;;
esac
`;
  // A live site whose CORS header is missing is the failure mode that matters most: it means the
  // _headers file was written where nothing reads it, and the desk's agent files stop being callable.
  const curl = `#!/usr/bin/env bash
url=""; headers=0
for a in "$@"; do case "$a" in -D) headers=1 ;; http*) url="$a" ;; esac; done
case "$url" in
  *site-actions.js*)
    [[ "$SCENARIO" == "corsall" ]] && printf 'access-control-allow-origin: *\\r\\n'
    printf 'content-type: text/javascript\\r\\n'
    ;;
  *agent-manifest.json*)
    [[ "$SCENARIO" != "corsnone" ]] && printf 'access-control-allow-origin: *\\r\\n'
    [[ "$SCENARIO" == "cacheyes" ]] || printf 'cache-control: no-store\\r\\n'
    printf 'content-type: application/json\\r\\n'
    ;;
esac
exit 0
`;
  fs.writeFileSync(path.join(bin, 'gh'), gh, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), curl, { mode: 0o755 });

  const run = (scenario) => spawnSync('bash', [path.join(ROOT, 'scripts', 'deploy-pages.sh'), '--skip-build', '--branch', 'deploy-test'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SCENARIO: scenario, POLL_SLEEP: '0.05' },
  });

  const refused = run('refused');
  assert.equal(refused.status, 3, `a credential that cannot manage Pages must not report success: ${refused.stdout}${refused.stderr}`);
  assert.match(refused.stdout, /Settings/);
  assert.match(refused.stdout, /\/loopclear\/sites/);

  const ok = run('pending');
  assert.equal(ok.status, 0, `a published, correctly headed site should pass: ${ok.stdout}${ok.stderr}`);
  assert.match(ok.stdout, /queued|waiting for the Pages build/, 'the script never polled the build');
  assert.match(ok.stdout, /cross-origin readable: yes/);
  assert.match(ok.stdout, /not cross-origin readable: correct/);
  assert.ok(fs.readFileSync(state, 'utf8').trim() !== '0', 'no build poll happened at all');
  const submitLine = ok.stdout.split('\n').find((line) => /Submit this URL/.test(line));
  assert.ok(submitLine, 'the script never printed the URL to submit');
  assert.match(ok.stdout, /https:\/\/stubowner\.github\.io\/stub-repo\/desk-a/,
    'the submit URL must be lowercased, because that is the host GitHub serves');

  const nocors = run('corsnone');
  assert.equal(nocors.status, 1, 'a live manifest without the read header must fail the deploy');
  assert.match(nocors.stderr + nocors.stdout, /_headers is not being applied/);

  const tooopen = run('corsall');
  assert.equal(tooopen.status, 1, 'a private module readable cross-origin must fail the deploy');
  assert.match(tooopen.stderr + tooopen.stdout, /desk's own code is exposed/);

  const brokenBuild = run('buildfailed');
  assert.equal(brokenBuild.status, 1, 'an errored Pages build must not be reported as published');
  assert.match(brokenBuild.stdout + brokenBuild.stderr, /build failed|no error message/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("the watchdog is the difference between 'it started' and 'it stays started'", async () => {
  // An autostart that works on the first boot and not after a resume is the same broken promise as no
  // autostart: whoever is watching from a phone cannot tell the difference. So the watchdog is part of
  // the claim, and each of its three behaviours has to be observable here - including the one where it
  // is wrong, which is what makes the other two mean anything.
  const autostart = path.join(ROOT, 'scripts', 'autostart.mjs');
  const keepUp = path.join(ROOT, 'scripts', 'keep-up.sh');
  assert.ok(fs.existsSync(keepUp), 'scripts/keep-up.sh is missing, so nothing keeps the demo up');

  // 1. The probe reads only. If it built or bound anything it would be a second autostart, and a
  //    watchdog calling it every twenty seconds would then be starting the demo over and over.
  const probe = spawnSync(process.execPath, [autostart, '--probe'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  assert.doesNotMatch(probe.stdout, /rebuilt from templates|^\s*serving\b|verified over http/m,
    `the probe did more than read: ${probe.stdout.slice(0, 200)}`);
  assert.match(probe.stdout, /desk-a|desk-b|desk-c/);

  // 2. Its exit code must agree with an independent measurement, whatever the machine happens to be
  //    doing - this is the assertion that stops a passing test from meaning "the script ran".
  const reachable = await REAL_FETCH('http://127.0.0.1:8080/desk-a/agent-manifest.json')
    .then((response) => response.status === 200, () => false);
  assert.equal(probe.status === 0, reachable,
    `the probe reported ${probe.status === 0 ? 'served' : 'not served'} while 8080 answered ${reachable}`);

  // 3. Dead ports: the probe has to fail, and the watchdog has to notice, report, and give up rather
  //    than spawning a doomed server every interval forever.
  const env = (extra) => ({ ...process.env, LOOPCLEAR_PORT: '8399', LOOPCLEAR_DEV_PORTS: '8399,8398,8397', ...extra });
  const deadProbe = spawnSync(process.execPath, [autostart, '--probe'], { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: env({}) });
  assert.equal(deadProbe.status, 1, 'the probe passed a port range where nothing listens');
  assert.match(deadProbe.stdout, /manifest not served/);

  const deadLog = path.join(os.tmpdir(), `loopclear-ku-dead-${Date.now()}.log`);
  const deadWatch = spawnSync('bash', [keepUp], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000,
    env: env({ KEEP_UP_ONCE: '1', KEEP_UP_MAX_RESTARTS: '0', KEEP_UP_LOG: deadLog }),
  });
  assert.equal(deadWatch.status, 1, 'the watchdog accepted a dead port range');
  assert.match(fs.readFileSync(deadLog, 'utf8'), /probe failed|giving up after 0 restart attempts/);

  // 4. Live ports: one pass, clean exit, and it says which pass it finished.
  const liveLog = path.join(os.tmpdir(), `loopclear-ku-live-${Date.now()}.log`);
  const liveWatch = spawnSync('bash', [keepUp], {
    cwd: ROOT, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, KEEP_UP_ONCE: '1', KEEP_UP_LOG: liveLog },
  });
  assert.equal(liveWatch.status, 0, `the watchdog failed while the demo is running: ${fs.readFileSync(liveLog, 'utf8')}`);
  assert.match(fs.readFileSync(liveLog, 'utf8'), /watchdog started/);
  assert.match(fs.readFileSync(liveLog, 'utf8'), /both shapes answered|single pass complete/);

  // 5. The codespace hook must run the watchdog, not a one-shot start, or the resume case is unfixed.
  const devJson = fs.readFileSync(path.join(ROOT, '..', '.devcontainer', 'devcontainer.json'), 'utf8')
    .split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  const config = JSON.parse(devJson);
  assert.match(config.postStartCommand, /keep-up\.sh/, 'the codespace starts the demo once instead of keeping it up');
  assert.deepEqual(config.forwardPorts, [8080, 4101, 4102, 4103]);

  fs.rmSync(deadLog, { force: true });
  fs.rmSync(liveLog, { force: true });
});
