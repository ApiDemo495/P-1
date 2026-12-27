/**
 * LoopClear — runtime browser-flow suite.
 *
 * These tests execute the real `shared-ui/*.js` modules against the real shipped
 * `desk-a/index.html` markup inside a minimal Node DOM harness, so the consent
 * flow, renderers, commitment modal, focus handling, print root and storage
 * namespacing are *run* instead of only pattern-matched.
 *
 * The harness additionally throws on the banned sinks (innerHTML, style
 * attributes, element.style), records every fetch with its exact RequestInit,
 * and throws when a renderer looks up an element id that the page does not
 * define — so a silently missing container becomes a test failure.
 *
 * It is NOT a browser: layout, CSS cascade, printing output, real CSP
 * enforcement and network behaviour remain manually verified.
 *
 * Run: node --test tests/browser-flow.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDom, install, jsonResponse, errorResponse } from './dom-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESKS = { 4101: 'desk-a', 4102: 'desk-b', 4103: 'desk-c' };
const HOST_BY_DESK = { 'desk-a': 4101, 'desk-b': 4102, 'desk-c': 4103 };

let bootCounter = 0;

function readJson(desk, file) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, desk, file), 'utf8'));
}

function htmlFor(desk) {
  return fs.readFileSync(path.join(ROOT, desk, 'index.html'), 'utf8');
}

/**
 * Boot a desk page as if it were served by scripts/dev-server.mjs: the served
 * desk.config.json has peer origins rewritten to the local harness ports.
 *
 * @param {object} options
 *   desk        desk folder to serve (default desk-a)
 *   query       extra URL query, e.g. '?demo=1' for Offline Preview
 *   mutateConfig / mutateManifest  tamper hooks (host desk only)
 *   failingPeers  array of desk ids whose manifest should fail
 *   confirmAnswers  answers for successive window.confirm() prompts
 *   reducedMotion   pretend prefers-reduced-motion: reduce
 *   printThrows   window.print() throws, as in a browser that blocks printing
 *   extraManifests  { 'host:port/path': deskFolder } to model repo-prefixed nodes
 */
async function boot(options = {}) {
  const desk = options.desk || 'desk-a';
  const port = HOST_BY_DESK[desk];
  const url = `http://127.0.0.1:${port}/index.html${options.query || ''}`;
  const fetchLog = [];

  const fetchImpl = async (resolved, init) => {
    if (options.fetchImpl) return options.fetchImpl(resolved, init);
    const u = new URL(resolved);
    const hostPort = Number(u.port);
    const peerDesk = DESKS[hostPort];
    if (!peerDesk) return errorResponse(404);
    if (u.pathname === '/desk.config.json') {
      const config = structuredClone(readJson(peerDesk, 'desk.config.json'));
      config.allowed_peers = (config.allowed_peers || []).map((peer) => ({
        ...peer,
        origin: `http://127.0.0.1:${HOST_BY_DESK[peer.desk_id]}`,
        manifest_path: '/manifest.json',
      }));
      if (options.mutateConfig && peerDesk === desk) options.mutateConfig(config);
      return jsonResponse(config);
    }
    if (u.pathname === '/manifest.json' && !DESKS[hostPort] && options.hostManifestAt) {
      return jsonResponse(structuredClone(readJson(options.hostManifestAt, 'manifest.json')));
    }
    // Serve a desk manifest from an arbitrary host+path: models two nodes living in
    // ONE GitHub repository (same origin, different repo-prefixed manifest_path).
    if (options.extraManifests) {
      const route = `${u.host}${u.pathname}`;
      const served = options.extraManifests[route];
      if (served) {
        const clone = structuredClone(readJson(served, 'manifest.json'));
        if (options.mutatePeer && options.mutatePeer[clone.desk_id]) options.mutatePeer[clone.desk_id](clone);
        return jsonResponse(clone);
      }
    }
    if (options.delayPeers && options.delayPeers.includes(peerDesk)) {
      // Honour the AbortSignal the way a real fetch does: reject with AbortError.
      await new Promise((resolve, reject) => {
        const signal = init && init.signal;
        const timer = setTimeout(resolve, options.peerDelayMs || 250);
        if (signal) {
          const onAbort = () => {
            clearTimeout(timer);
            const err = new Error('The user aborted a request.');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }
    let manifest;
    try {
      manifest = structuredClone(readJson(peerDesk, 'manifest.json'));
    } catch {
      return errorResponse(404);
    }
    if (options.failingPeers && options.failingPeers.includes(peerDesk)) {
      return errorResponse(options.failingStatus || 503);
    }
    if (options.mutateManifest && peerDesk === desk) options.mutateManifest(manifest);
    if (options.mutatePeer && options.mutatePeer[peerDesk]) options.mutatePeer[peerDesk](manifest);
    if (options.rawBody && options.rawBody[peerDesk]) {
      return jsonResponse(options.rawBody[peerDesk], { contentType: options.rawContentType || 'text/html; charset=utf-8' });
    }
    return jsonResponse(manifest);
  };

  const dom = createDom({
    html: htmlFor(desk),
    url,
    fetchImpl: async (resolved, init, index) => {
      fetchLog.push({ resolved, init });
      return fetchImpl(resolved, init);
    },
    confirmAnswers: options.confirmAnswers,
    reducedMotion: options.reducedMotion,
    printThrows: options.printThrows,
  });

  const uninstall = install(dom);
  // Each boot needs a fresh module instance: consent-flow captures page identity
  // at import time, exactly as a browser page load would.
  bootCounter += 1;
  const app = await import(`../shared-ui/consent-flow.js?boot=${bootCounter}`);
  await dom.flush(30);

  const ctxIsIdle = () => app.state.scanning === false;

  return {
    dom,
    app,
    isIdle: ctxIsIdle,
    uninstall,
    calls: dom.calls,
    fetchLog: dom.fetchLog,
    crossOriginFetches: () =>
      dom.fetchLog.filter((entry) => new URL(entry.resolved).host !== `127.0.0.1:${port}`),
    buttonsIn(selector) {
      return dom.document.querySelectorAll(`${selector} button`);
    },
    /** Poll until predicate is true (real wall-clock, for in-flight fetches). */
    async waitFor(predicate, timeoutMs = 6000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (predicate()) return true;
        if (Date.now() > deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    currentCard() {
      return dom.document.getElementById('consent-area').firstChild || null;
    },
    async clickFirstConsentButton(action) {
      const buttons = this.buttonsIn('#consent-area');
      const wanted = { allow: 0, skip: 1, abort: 2 }[action];
      if (buttons.length === 0) return false;
      const card = this.currentCard();
      buttons[wanted].click();
      await dom.flush(10);
      // A fetch is in flight: wait for the next card, or for the scan to finish.
      await this.waitFor(() => this.currentCard() !== card || ctxIsIdle());
      return true;
    },
    async scanAll(action = 'allow') {
      if (this.buttonsIn('#consent-area').length === 0) {
        const scanBtn = dom.document.getElementById('scan-btn');
        if (scanBtn && !scanBtn.disabled) {
          scanBtn.click();
          await dom.flush(20);
        }
      }
      let guard = 0;
      while (guard < 8) {
        guard += 1;
        if (this.buttonsIn('#consent-area').length === 0) {
          if (ctxIsIdle()) break;
          await this.waitFor(() => ctxIsIdle());
          break;
        }
        await this.clickFirstConsentButton(action);
        if (ctxIsIdle()) break;
      }
      await this.waitFor(() => ctxIsIdle(), 6000);
      await dom.flush(25);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 0. harness self-check: prove the guards actually fire               */
/* ------------------------------------------------------------------ */

test('harness guards are live, so the no-style / no-innerHTML results are not vacuous', () => {
  const dom = createDom({ html: '<html><body><div id="box"></div></body></html>' });
  const doc = dom.document;

  assert.throws(() => doc.createElement('p').setAttribute('style', 'color:red'), /style attribute/);
  assert.throws(() => {
    const node = doc.createElement('p');
    node.style.color = 'red';
  }, /\.style used/);
  assert.throws(() => {
    const node = doc.createElement('p');
    node.innerHTML = '<b>x</b>';
  }, /innerHTML/);
  assert.throws(() => doc.createElement('p').insertAdjacentHTML('beforeend', 'x'), /insertAdjacentHTML/);
  assert.throws(() => doc.getElementById('not-in-the-page'), /no element with id/);

  // Universal + attribute selectors resolve, so "0 matches" assertions mean something.
  assert.ok(doc.querySelectorAll('*').length >= 2, 'universal selector works');
  assert.equal(doc.querySelectorAll('[style]').length, 0);

  // Disabled controls drop out of the focusable set, as :not([disabled]) does in CSS.
  const host = doc.getElementById('box');
  const live = doc.createElement('button');
  const dead = doc.createElement('button');
  dead.disabled = true;
  host.appendChild(live);
  host.appendChild(dead);
  const focusables = host.querySelectorAll('button:not([disabled])');
  assert.equal(focusables.length, 1);
  assert.equal(focusables[0], live);
  dead.disabled = false;
  assert.equal(host.querySelectorAll('button:not([disabled])').length, 2, 'removeAttribute resets the reflected property');

  // Events reach listeners registered by the shipped code paths.
  let seen = 0;
  live.addEventListener('click', () => { seen += 1; });
  live.click();
  assert.equal(seen, 1);
});

/* ------------------------------------------------------------------ */
/* 1. zero-network boot                                                */
/* ------------------------------------------------------------------ */

test('page load makes only same-origin requests and reports readiness', async () => {
  const ctx = await boot();
  try {
    assert.equal(ctx.fetchLog.length, 2, 'exactly two requests: own config + own manifest');
    for (const entry of ctx.fetchLog) {
      assert.match(entry.resolved, /^http:\/\/127\.0\.0\.1:4101\/(desk\.config|manifest)\.json$/);
      assert.equal(entry.init.mode, 'same-origin');
      assert.equal(entry.init.credentials, 'omit');
      assert.equal(entry.init.referrerPolicy, 'no-referrer');
      assert.equal(entry.init.cache, 'no-store');
    }
    assert.equal(ctx.crossOriginFetches().length, 0);
    assert.equal(ctx.app.state.desks.length, 0, 'no peer desks before a scan');
    assert.match(ctx.dom.dump('#scan-status'), /Zero cross-origin requests/);
    assert.match(ctx.dom.dump('#own-desk-summary'), /North Hall Desk/);
    assert.match(ctx.dom.dump('#own-desk-summary'), /Sat 10:00-14:00 UTC\+05:30/, 'windows shown in the host offset');
  } finally {
    ctx.uninstall();
  }
});

/* ------------------------------------------------------------------ */
/* 2. consent flow                                                     */
/* ------------------------------------------------------------------ */

test('consent cards appear one at a time and gate every cross-origin fetch', async () => {
  const ctx = await boot();
  try {
    ctx.dom.document.getElementById('scan-btn').click();
    await ctx.dom.flush(15);

    assert.equal(ctx.crossOriginFetches().length, 0, 'a queued consent card must not fetch on its own');
    const first = ctx.dom.dump('#consent-area');
    assert.match(first, /Contact Engineering Co-op Desk \(desk-b\)\?/);
    assert.match(first, /GET http:\/\/127\.0\.0\.1:4102\/manifest\.json/);
    assert.match(first, /Verified in host allowed_peers/);
    assert.match(first, /Data transmitted\s*None \(read-only static JSON; standard IP\/browser headers apply\)/);
    assert.match(first, /your IP address and browser user-agent/, 'honest metadata disclosure');
    assert.equal(ctx.buttonsIn('#consent-area').map((b) => b.textContent).join('|'), 'Allow & Fetch Once|Skip Desk|Abort Scan');
    assert.match(ctx.dom.dump('#scan-status'), /one consent card at a time/);

    await ctx.clickFirstConsentButton('allow');
    assert.equal(ctx.crossOriginFetches().length, 1, 'exactly one peer fetched after one Allow');
    assert.match(ctx.dom.dump('#consent-area'), /Maker & Study Desk \(desk-c\)/, 'next card queued');

    await ctx.clickFirstConsentButton('allow');
    assert.equal(ctx.crossOriginFetches().length, 2);

    const hardened = ctx.fetchLog[2].init;
    assert.equal(hardened.method, 'GET');
    assert.equal(hardened.mode, 'cors');
    assert.equal(hardened.credentials, 'omit');
    assert.equal(hardened.referrerPolicy, 'no-referrer');
    assert.equal(hardened.redirect, 'error', 'redirects must not silently widen the allowlist');
    assert.equal(hardened.cache, 'no-store');
    assert.ok(hardened.signal && typeof hardened.signal.aborted === 'boolean', 'AbortController signal attached');
    assert.ok(!('body' in hardened), 'peer fetches carry no request body');

    assert.match(ctx.dom.dump('#scan-status'), /Scan complete: 3 valid leg\(s\), 1 closed ring\(s\), 1 rejected leg\(s\)\./);
    const audit = ctx.dom.dump('#audit-log');
    assert.match(audit, /Allowed/);
    assert.match(audit, /desk-b — HTTP 200, \d+ bytes, schema valid\./);
    assert.match(audit, /desk-c — HTTP 200, \d+ bytes, schema valid\./);
    assert.equal(ctx.dom.document.querySelectorAll('#audit-log li').length, 2);
    assert.equal(ctx.dom.document.getElementById('consent-area').childNodes.length, 0, 'consent area cleaned after the scan');
  } finally {
    ctx.uninstall();
  }
});

test('Skip Desk makes no request; Abort Scan stops the queue', async () => {
  const ctx = await boot();
  try {
    ctx.dom.document.getElementById('scan-btn').click();
    await ctx.dom.flush(15);
    await ctx.clickFirstConsentButton('skip');
    assert.equal(ctx.crossOriginFetches().length, 0, 'a skipped desk must never be contacted');
    assert.match(ctx.dom.dump('#audit-log'), /Skipped[\s\S]*desk-b .* no request made/);

    await ctx.clickFirstConsentButton('abort');
    assert.equal(ctx.crossOriginFetches().length, 0);
    assert.match(ctx.dom.dump('#audit-log'), /Aborted[\s\S]*desk-c/);
    assert.match(ctx.dom.dump('#scan-status'), /Scan aborted before any peer was loaded/);
    assert.equal(ctx.dom.document.querySelectorAll('.ring-card').length, 0);
    assert.equal(ctx.dom.document.getElementById('scan-btn').disabled, false, 'scan button re-enabled');
  } finally {
    ctx.uninstall();
  }
});

test('a peer that is offline or returns HTML is blocked without breaking the run', async () => {
  const ctx = await boot({ failingPeers: ['desk-b'] });
  try {
    await ctx.scanAll('allow');
    assert.equal(ctx.crossOriginFetches().length, 2, 'the healthy peer is still fetched');
    assert.match(ctx.dom.dump('#audit-log'), /desk-b .* HTTP 503/);
    assert.match(ctx.dom.dump('#audit-log'), /desk-c/);
    // With desk-b missing, the ring cannot close.
    assert.match(ctx.dom.dump('#scan-status'), /0 closed ring\(s\)/);
    assert.equal(ctx.dom.document.querySelectorAll('.ring-card').length, 0);
    assert.match(ctx.dom.dump('#rings'), /No closed ring satisfied every hard constraint/);
  } finally {
    ctx.uninstall();
  }
});

/* ------------------------------------------------------------------ */
/* 3. results rendering                                                */
/* ------------------------------------------------------------------ */

test('verified ring, rejected edge and graph render with text status labels', async () => {
  const ctx = await boot();
  try {
    ctx.dom.document.getElementById('scan-btn').click();
    await ctx.dom.flush(15);
    await ctx.clickFirstConsentButton('allow');
    await ctx.clickFirstConsentButton('allow');
    await ctx.dom.flush(20);

    const stats = ctx.dom.dump('#summary-stats');
    assert.match(stats, /^3Desks loaded4Candidate legs evaluated3Valid legs1Rejected legs1Closed ringsNo2-way swaps exist$/, 'stats grid: 3 desks, 4 pairs, 3 valid, 1 rejected, 1 ring, no 2-way');
    assert.equal(ctx.dom.text('#summary-badge'), 'Deterministic Rule Summary');

    const card = ctx.dom.document.querySelector('.ring-card');
    assert.ok(card);
    const ringText = card.textContent;
    assert.match(ringText, /desk-a -> desk-b -> desk-c/);
    assert.match(ringText, /Bottleneck overlap150 minutes/);
    assert.match(ringText, /Total travel~3\.3 km/, 'distances displayed to 1 decimal');
    assert.match(ringText, /Involves your desk/);
    assert.match(ringText, /Item\s*Condition\s*Overlap window\s*Zone distance/, 'leg table headers');

    const rows = card.querySelectorAll('tbody tr').map((tr) => tr.textContent);
    assert.equal(rows.length, 3);
    assert.match(rows[0], /North Hall Desk → Engineering Co-op Desk/);
    assert.match(rows[0], /Like New \(3\) \(min 2\)/);
    assert.match(rows[0], /180 min — Sat 11:00-14:00 UTC\+05:30/, 'meetup window in host offset');
    assert.match(rows[2], /Maker & Study Desk → North Hall Desk/);
    assert.match(rows[2], /150 min — Sat 11:30-14:00 UTC\+05:30/);
    assert.match(rows[2], /1\.4 km/, 'desk-c -> desk-a reads 1.4 km');

    const diagnostics = ctx.dom.dump('#diagnostics');
    assert.match(diagnostics, /condition_tier — 1 leg\(s\)/);
    assert.match(diagnostics, /desk-a → desk-c: Backup Scientific Calculator \(cracked lid\) — Condition 1 < required 2/);

    // SVG graph: 3 desks, 3 ring arcs + 1 rejected dashed arc, keyboard nodes.
    assert.equal(ctx.dom.document.querySelectorAll('.ring-svg .node').length, 3);
    assert.equal(ctx.dom.document.querySelectorAll('.edge-rejected').length, 1);
    assert.equal(ctx.dom.document.querySelectorAll('.edge-ring').length, 3);
    assert.equal(ctx.dom.document.querySelectorAll('.ring-svg .node[tabindex="0"]').length, 3, 'graph nodes keyboard reachable');
    const nodeLabels = ctx.dom.document.querySelectorAll('.ring-svg .node').map((n) => n.getAttribute('aria-label'));
    assert.ok(nodeLabels.every((label) => /Verified legs given|Rejected candidate legs/.test(label)), 'nodes describe state in text, not colour');
    assert.equal(ctx.dom.document.querySelectorAll('.ring-svg [style]').length, 0);
    assert.equal(ctx.dom.document.querySelectorAll('.graph-legend li').length, 5);
    assert.match(ctx.dom.dump('#tradeoffs'), /shortest|hop/i);
    assert.match(ctx.dom.dump('#honesty-notes'), /does not reserve|not a reservation|double-booking/i);
  } finally {
    ctx.uninstall();
  }
});

test('prefers-reduced-motion yields an instant ring state instead of trace classes', async () => {
  const ctx = await boot({ reducedMotion: true });
  try {
    await ctx.scanAll('allow');
    const svg = ctx.dom.document.querySelector('.ring-svg');
    assert.ok(svg, 'graph still renders');
    assert.equal(svg.classList.contains('reduce-motion'), true, 'reduce-motion class applied');
    assert.equal(ctx.dom.document.querySelectorAll('.ring-svg .trace-1').length, 0, 'no staggered trace when motion is reduced');
  } finally {
    ctx.uninstall();
  }
});

/* ------------------------------------------------------------------ */
/* 4. private limits                                                   */
/* ------------------------------------------------------------------ */

test('private limits persist desk-namespaced, session by default and localStorage on opt-in', async () => {
  const ctx = await boot();
  try {
    const set = (id, value, event = 'input') => {
      const node = ctx.dom.document.getElementById(id);
      node.value = value;
      node.dispatchEvent(new ctx.dom.LCEvent(event));
    };
    set('pl-max-distance', '999');
    assert.match(ctx.dom.dump('#pl-status'), /must be <= 100/, 'out-of-range override rejected');
    assert.deepEqual(ctx.dom.sessionStorage.keys(), []);

    set('pl-max-distance', '0.4');
    assert.match(ctx.dom.dump('#pl-status'), /sessionStorage \(this tab only\)/);
    assert.deepEqual(ctx.dom.sessionStorage.keys(), ['loopclear:desk-a:private-limits']);
    assert.deepEqual(ctx.dom.localStorage.keys(), [], 'no localStorage writes before the opt-in');

    const toggle = ctx.dom.document.getElementById('pl-storage-toggle');
    toggle.checked = true;
    toggle.dispatchEvent(new ctx.dom.LCEvent('change'));
    assert.deepEqual(ctx.dom.localStorage.keys().sort(), ['loopclear:desk-a:limits-storage-mode', 'loopclear:desk-a:private-limits']);

    // A tightened distance kills every leg involving desk-a, so no ring closes.
    ctx.dom.document.getElementById('scan-btn').click();
    await ctx.dom.flush(15);
    await ctx.scanAll('allow');
    assert.match(ctx.dom.dump('#scan-status'), /0 closed ring\(s\)/);
    assert.match(ctx.dom.dump('#diagnostics'), /distance/, 'distance rejections surfaced as diagnostics');
  } finally {
    ctx.uninstall();
  }
});

test('Clear Local Data refuses silently-declined confirmation and erases both stores when accepted', async () => {
  const ctx = await boot({ confirmAnswers: [false, true] });
  try {
    const set = (id, value) => {
      const node = ctx.dom.document.getElementById(id);
      node.value = value;
      node.dispatchEvent(new ctx.dom.LCEvent('input'));
    };
    set('pl-max-distance', '3');
    set('pl-min-overlap', '180');
    const toggle = ctx.dom.document.getElementById('pl-storage-toggle');
    toggle.checked = true;
    toggle.dispatchEvent(new ctx.dom.LCEvent('change'));
    assert.ok(ctx.dom.localStorage.keys().length > 0);

    const clearBtn = ctx.dom.document.getElementById('pl-clear');
    clearBtn.dispatchEvent(new ctx.dom.LCEvent('click'));
    assert.match(ctx.calls.confirm[0], /commitment slip/i, 'warning names the commitment log separately');
    assert.ok(ctx.dom.localStorage.keys().length > 0, 'declined confirmation erases nothing');

    clearBtn.dispatchEvent(new ctx.dom.LCEvent('click'));
    assert.deepEqual(ctx.dom.localStorage.keys(), []);
    assert.deepEqual(ctx.dom.sessionStorage.keys(), []);
    assert.equal(ctx.dom.text('#pl-status'), 'Local data cleared.');
    assert.equal(ctx.dom.document.getElementById('pl-max-distance').value, '', 'form reset');
  } finally {
    ctx.uninstall();
  }
});

/* ------------------------------------------------------------------ */
/* 5. commitment modal + slip                                          */
/* ------------------------------------------------------------------ */

async function scanAndOpenModal(options = {}) {
  const ctx = await boot(options);
  ctx.dom.document.getElementById('scan-btn').click();
  await ctx.dom.flush(15);
  await ctx.scanAll('allow');
  const commitBtn = ctx.dom.document.querySelectorAll('#rings button').find((b) => /commit_swap_leg/.test(b.textContent));
  assert.ok(commitBtn, 'Prepare Commitment Slip button present');
  commitBtn.click();
  await ctx.dom.flush(10);
  return ctx;
}

test('commit modal gates on two checkboxes plus typed COMMIT, traps and escapes correctly', async () => {
  const ctx = await scanAndOpenModal();
  try {
    const modal = ctx.dom.document.querySelector('.modal');
    assert.ok(modal, 'modal mounted');
    assert.equal(modal.getAttribute('role'), 'dialog');
    assert.equal(modal.getAttribute('aria-modal'), 'true');
    assert.equal(ctx.dom.document.getElementById('commit-modal-title').textContent, 'Action: commit_swap_leg (Record Local Commitment)');
    assert.match(modal.textContent, /localStorage/, 'modal discloses the commitment log store');
    assert.equal(/irreversible/i.test(modal.textContent), false, 'never described as irreversible');
    assert.match(modal.textContent, /not a reservation/, 'honest scope stated');
    assert.match(modal.textContent, /Giver → Receiver[\s\S]*Overlap Window[\s\S]*Zone Distance/, 'exact directed leg table headers');
    assert.equal(modal.querySelectorAll('tbody tr').length, 3);

    const confirmBtn = modal.querySelectorAll('button').find((b) => /Record Local Commitment/.test(b.textContent));
    assert.equal(confirmBtn.disabled, true, 'button disabled before confirmations');
    assert.ok(ctx.dom.document.activeElement && ctx.dom.document.activeElement.id === 'commit-coord', 'focus moved into the modal');

    const boxes = modal.querySelectorAll('input[type="checkbox"]');
    assert.equal(boxes.length, 2);
    boxes[0].checked = true;
    boxes[0].dispatchEvent(new ctx.dom.LCEvent('change'));
    assert.equal(confirmBtn.disabled, true);
    boxes[1].checked = true;
    boxes[1].dispatchEvent(new ctx.dom.LCEvent('change'));
    assert.equal(confirmBtn.disabled, true, 'typed COMMIT still required');

    const typed = ctx.dom.document.getElementById('commit-typed');
    typed.value = 'commit';
    typed.dispatchEvent(new ctx.dom.LCEvent('input'));
    assert.equal(confirmBtn.disabled, true, 'lowercase commit rejected');
    assert.equal(typed.getAttribute('aria-invalid'), 'true', 'anything but the exact word is flagged invalid');
    typed.value = 'COMMIT';
    typed.dispatchEvent(new ctx.dom.LCEvent('input'));
    assert.equal(confirmBtn.disabled, false, 'all three confirmations satisfied');
    assert.equal(typed.getAttribute('aria-invalid'), 'false');

    // Tab wraps from the last focusable back to the first (focus trap).
    const focusables = modal.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])');
    const last = focusables[focusables.length - 1];
    ctx.dom.document.activeElement === last;
    last.focus();
    ctx.dom.document.dispatchEvent(new ctx.dom.LCEvent('keydown', { key: 'Tab' }));
    assert.equal(ctx.dom.document.activeElement, focusables[0], 'Tab at the end wraps to the first control');
    ctx.dom.document.dispatchEvent(new ctx.dom.LCEvent('keydown', { key: 'Tab', shiftKey: true }));
    assert.equal(ctx.dom.document.activeElement, focusables[focusables.length - 1], 'Shift+Tab at the start wraps to the last control');

    ctx.dom.document.dispatchEvent(new ctx.dom.LCEvent('keydown', { key: 'Escape' }));
    assert.equal(ctx.dom.document.querySelector('.modal'), null, 'Escape closes the modal');
  } finally {
    ctx.uninstall();
  }
});

test('committing writes a namespaced local record, guards re-commits and primes the print slip', async () => {
  const ctx = await scanAndOpenModal();
  try {
    const boxes = ctx.dom.document.querySelectorAll('.modal input[type="checkbox"]');
    boxes[0].checked = true;
    boxes[0].dispatchEvent(new ctx.dom.LCEvent('change'));
    boxes[1].checked = true;
    boxes[1].dispatchEvent(new ctx.dom.LCEvent('change'));
    const typed = ctx.dom.document.getElementById('commit-typed');
    typed.value = 'COMMIT';
    typed.dispatchEvent(new ctx.dom.LCEvent('input'));
    ctx.dom.document.querySelectorAll('.modal button').find((b) => /Record Local Commitment/.test(b.textContent)).click();
    await ctx.dom.flush(30);

    assert.equal(ctx.dom.document.querySelector('.modal'), null, 'modal closes on success');
    assert.deepEqual(ctx.dom.localStorage.keys(), ['loopclear:desk-a:commitments'], 'real log only, desk-namespaced');
    const records = JSON.parse(ctx.dom.localStorage.getItem('loopclear:desk-a:commitments'));
    assert.equal(records.length, 1);
    assert.match(records[0].slip_ref, /^LC-[0-9A-F]{4}-[0-9A-F]{4}$/, 'SHA-256 derived slip reference code');
    assert.equal(records[0].demo, false);
    assert.equal(records[0].snapshot.schema, 'loopclear-slip/1');
    assert.equal(records[0].ring.desk_cycle.join('>'), 'desk-a>desk-b>desk-c');
    assert.equal(records[0].nonce.length >= 16, true, 'random nonce included');

    // The list rebuilt: no stale empty-state text.
    const listText = ctx.dom.dump('#commitments-list');
    assert.match(listText, new RegExp(records[0].slip_ref));
    assert.equal(/No local commitment slips yet/.test(listText), false);

    // Re-committing the same ring is refused at the button and in the log.
    const guarded = ctx.dom.document.querySelectorAll('#rings button')[0];
    assert.equal(guarded.disabled, true, 'commit button disabled after committing');
    assert.match(guarded.textContent, new RegExp(`Already recorded locally as ${records[0].slip_ref}`));
    assert.equal(ctx.dom.document.querySelectorAll('.ring-card .badge--committed').length, 1, 'Committed Slip badge shown as text');

    // Print path.
    const printBtn = ctx.dom.document.querySelectorAll('#commitments-list button').find((b) => /Print meetup slip/.test(b.textContent));
    printBtn.click();
    await ctx.dom.flush(10);
    assert.equal(ctx.calls.print, 1, 'window.print() invoked once');
    const slip = ctx.dom.dump('#slip-print-root');
    assert.match(slip, new RegExp(records[0].slip_ref));
    assert.match(slip, /desk-a → desk-b|North Hall Desk → Engineering Co-op Desk/);
    assert.match(slip, /well-lit public/, 'meetup safety box');
    assert.match(slip, /zero payment, zero central server, not a legal contract/);
    assert.equal(/DEMO/.test(slip), false, 'a live slip carries no demo watermark');
    assert.equal(ctx.dom.document.querySelectorAll('.slip-print [style], .slip [style]').length, 0);
    assert.equal(ctx.dom.document.querySelectorAll('.slip .checkbox-box').length, 3, 'one paper check-off box per handoff');
    assert.match(slip, /Participant handoff check-off/);
  } finally {
    ctx.uninstall();
  }
});

/* ------------------------------------------------------------------ */
/* 6. offline preview isolation                                        */
/* ------------------------------------------------------------------ */

test('Offline Preview issues zero network requests and keeps demo slips out of the real log', async () => {
  const ctx = await boot({
    query: '?demo=1',
    // Any network attempt throws: proof that nothing is fetched.
    fetchImpl: async () => {
      throw new Error('Offline Preview must not touch the network');
    },
  });
  try {
    assert.equal(ctx.dom.document.getElementById('demo-toggle').checked, true);
    assert.equal(ctx.app.state.demo, true);
    assert.equal(ctx.fetchLog.length, 0, 'fixtures replace even the same-origin bootstrap');

    ctx.dom.document.getElementById('scan-btn').click();
    await ctx.dom.flush(15);
    assert.match(ctx.dom.dump('#scan-status'), /zero network requests/i);
    await ctx.scanAll('allow');

    assert.equal(ctx.fetchLog.length, 0, 'a full scan with zero fetches');
    assert.match(ctx.dom.dump('#scan-status'), /Scan complete: 3 valid leg\(s\), 1 closed ring\(s\), 1 rejected leg\(s\)\./, 'fixtures reproduce the live result');
    assert.equal(ctx.dom.document.querySelectorAll('.ring-card .badge--demo').length, 1);
    assert.match(ctx.dom.dump('#audit-log'), /offline fixture validated \(zero network requests, 0 bytes\)/);

    const commitBtn = ctx.dom.document.querySelectorAll('#rings button').find((b) => /commit_swap_leg/.test(b.textContent));
    commitBtn.click();
    await ctx.dom.flush(10);
    const boxes = ctx.dom.document.querySelectorAll('.modal input[type="checkbox"]');
    boxes[0].checked = true;
    boxes[0].dispatchEvent(new ctx.dom.LCEvent('change'));
    boxes[1].checked = true;
    boxes[1].dispatchEvent(new ctx.dom.LCEvent('change'));
    const typed = ctx.dom.document.getElementById('commit-typed');
    typed.value = 'COMMIT';
    typed.dispatchEvent(new ctx.dom.LCEvent('input'));
    ctx.dom.document.querySelectorAll('.modal button').find((b) => /Record Local Commitment/.test(b.textContent)).click();
    await ctx.dom.flush(30);

    assert.deepEqual(ctx.dom.localStorage.keys(), ['loopclear:desk-a:demo-commitments'], 'demo slips land in the demo log only');
    assert.equal(ctx.dom.localStorage.getItem('loopclear:desk-a:commitments'), null, 'real commitment log untouched');
    assert.match(ctx.dom.dump('#slip-print-root'), /DEMO – NOT A REAL SWAP/, 'watermark printed on the demo slip');
    assert.match(ctx.dom.dump('#commitments-list'), /Demo – not a real swap/);
  } finally {
    ctx.uninstall();
  }
});

/* ------------------------------------------------------------------ */
/* 7. untrusted hints + storage isolation                              */
/* ------------------------------------------------------------------ */

test('a peer_hint outside the allowlist is reported as blocked and never fetched', async () => {
  let injected = false;
  const ctx = await boot({
    mutateManifest(manifest) {
      manifest.peer_hints.push({ desk_id: 'desk-x', manifest_url: 'https://evil.example/manifest.json' });
      manifest.display_name = 'North Hall Desk';
      injected = true;
    },
  });
  try {
    assert.ok(injected);
    const summary = ctx.dom.dump('#own-desk-summary');
    assert.match(summary, /Blocked untrusted peer_hints \(never auto-fetched\): desk-x/);
    await ctx.scanAll('allow');
    assert.equal(ctx.fetchLog.filter((entry) => /evil\.example/.test(entry.resolved)).length, 0, 'hinted desk never contacted');
    assert.equal(ctx.dom.dump('#consent-area').includes('desk-x'), false, 'no consent card for an unlisted hint');
    assert.equal(ctx.dom.document.querySelectorAll('.ring-card').length, 1, 'ring result unaffected by the hint');
  } finally {
    ctx.uninstall();
  }
});

test('two desks sharing one origin keep separate storage namespaces', async () => {
  // Simulate two desks hosted on the same GitHub Pages origin: boot desk-a, then
  // desk-b against the SAME storage object, and prove neither reads the other.
  const sharedStorage = { local: null, session: null };
  const ctxA = await boot({ desk: 'desk-a' });
  try {
    await ctxA.scanAll('allow');
    const commitBtn = ctxA.dom.document.querySelectorAll('#rings button').find((b) => /commit_swap_leg/.test(b.textContent));
    commitBtn.click();
    await ctxA.dom.flush(10);
    const boxes = ctxA.dom.document.querySelectorAll('.modal input[type="checkbox"]');
    boxes[0].checked = true;
    boxes[0].dispatchEvent(new ctxA.dom.LCEvent('change'));
    boxes[1].checked = true;
    boxes[1].dispatchEvent(new ctxA.dom.LCEvent('change'));
    ctxA.dom.document.getElementById('commit-typed').value = 'COMMIT';
    ctxA.dom.document.getElementById('commit-typed').dispatchEvent(new ctxA.dom.LCEvent('input'));
    ctxA.dom.document.querySelectorAll('.modal button').find((b) => /Record Local Commitment/.test(b.textContent)).click();
    await ctxA.dom.flush(30);
    sharedStorage.local = ctxA.dom.localStorage;
    assert.deepEqual(ctxA.dom.localStorage.keys(), ['loopclear:desk-a:commitments']);
  } finally {
    ctxA.uninstall();
  }

  const ctxB = await boot({ desk: 'desk-b' });
  try {
    // Same origin -> same storage object in a browser. Copy desk-a's namespace in.
    for (const [k, v] of sharedStorage.local.map.entries()) ctxB.dom.localStorage.setItem(k, v);
    assert.equal(ctxB.dom.localStorage.keys().length, 1);
    assert.equal(ctxB.app.state.config.desk_id, 'desk-b');
    assert.match(ctxB.dom.dump('#commitments-list'), /No local commitment slips yet/, 'desk-b sees its own empty log');
    const bRecords = JSON.parse(ctxB.dom.localStorage.getItem('loopclear:desk-b:commitments') || '[]');
    assert.equal(bRecords.length, 0, 'desk-a records are not visible under desk-b keys');
    await ctxB.scanAll('allow');
    assert.match(ctxB.dom.dump('#scan-status'), /1 closed ring\(s\)/, 'desk-b sees the same ring from its own anchor');
    // desk-b never wrote a key of its own: the only entry is desk-a's namespace,
    // which is invisible to desk-b's loadCommitments('desk-b') call above.
    assert.deepEqual(ctxB.dom.localStorage.keys(), ['loopclear:desk-a:commitments']);
  } finally {
    ctxB.uninstall();
  }
});

/* ------------------------------------------------------------------ */
/* 8. banned sinks during execution                                    */
/* ------------------------------------------------------------------ */

test('executing every render path never touches an XSS sink or a style attribute', async () => {
  const ctx = await boot();
  try {
    const before = ctx.dom.root.querySelectorAll('*').length;
    ctx.dom.document.getElementById('scan-btn').click();
    await ctx.dom.flush(15);
    await ctx.scanAll('allow');
    const afterScan = ctx.dom.root.querySelectorAll('*').length;

    const commitBtn = ctx.dom.document.querySelectorAll('#rings button').find((b) => /commit_swap_leg/.test(b.textContent));
    commitBtn.click();
    await ctx.dom.flush(10);
    const afterModal = ctx.dom.root.querySelectorAll('*').length;
    ctx.dom.document.dispatchEvent(new ctx.dom.LCEvent('keydown', { key: 'Escape' }));

    // Rendering really happened: the scan and the modal each added nodes.
    assert.ok(afterScan - before > 100, `scan added ${afterScan - before} elements (expected >100)`);
    assert.ok(afterModal > afterScan, `modal added ${afterModal - afterScan} elements`);
    assert.ok(ctx.dom.document.querySelectorAll('#audit-log li').length >= 1);
    assert.ok(ctx.dom.document.querySelectorAll('svg, .ring-svg').length >= 1, 'SVG built through createElementNS');

    // Guards: zero style attributes anywhere in the live tree, and the harness
    // would have thrown on any innerHTML / .style touch while rendering.
    assert.equal(ctx.dom.root.querySelectorAll('[style]').length, 0);
    assert.equal(ctx.dom.root.querySelectorAll('script[style], style').length, 0, 'no injected style element');

    // Every anchor href is a fragment, https:, or a local dev origin.
    const links = ctx.dom.root.querySelectorAll('a[href]');
    assert.ok(links.length >= 1);
    for (const link of links) {
      const href = link.getAttribute('href');
      assert.ok(
        href.startsWith('#') || href.startsWith('https://') || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(href),
        `unexpected href ${href}`,
      );
    }
    // getElementById throws on an unknown id, so a clean scan proves no renderer
    // ever wrote into a container the markup does not define.
    assert.equal(typeof ctx.dom.document.getElementById('consent-area'), 'object');
  } finally {
    ctx.uninstall();
  }
});

/* ------------------------------------------------------------------ */
/* 9. hostile peer responses                                           */
/* ------------------------------------------------------------------ */

test('a peer manifest whose desk_id does not match the allowlist is blocked', async () => {
  const ctx = await boot({ mutatePeer: { 'desk-b': (manifest) => { manifest.desk_id = 'desk-evil'; } } });
  try {
    await ctx.scanAll('allow');
    const audit = ctx.dom.dump('#audit-log');
    assert.match(audit, /Blocked/, 'mismatch reported');
    assert.match(audit, /desk-b/);
    assert.match(ctx.dom.dump('#scan-status'), /0 closed ring\(s\)/, 'ring cannot close using a mismatched desk');
    assert.equal(ctx.dom.document.querySelectorAll('.ring-card').length, 0);
  } finally {
    ctx.uninstall();
  }
});

test('a peer that answers with HTML is rejected: no .json extension fallback', async () => {
  const ctx = await boot({
    mutatePeer: {},
    rawBody: { 'desk-c': '{"desk_id":"desk-c","haves":[]}' },
    rawContentType: 'text/html; charset=utf-8',
  });
  try {
    await ctx.scanAll('allow');
    assert.match(ctx.dom.dump('#audit-log'), /desk-c[\s\S]*application\/json/);
    assert.match(ctx.dom.dump('#scan-status'), /0 closed ring\(s\)/);
  } finally {
    ctx.uninstall();
  }
});

test('prototype-pollution keys inside a peer manifest never reach the rendered DOM', async () => {
  const ctx = await boot({
    mutatePeer: {
      'desk-b': (manifest) => {
        manifest.__proto__ = { polluted: true };
        manifest.display_name = 'Legit Name';
        manifest.haves[0].title = 'Normal title';
        manifest.unexpected_field = { nested: 'dropped' };
        try {
          manifest.haves[0].title = 'x'.repeat(400);
        } catch {
          /* ignore */
        }
      },
    },
  });
  try {
    await ctx.scanAll('allow');
    assert.equal({}.polluted, undefined, 'Object.prototype must be untouched');
    assert.equal(Object.prototype.polluted, undefined);
    const audit = ctx.dom.dump('#audit-log');
    assert.match(audit, /desk-b/, 'desk-b row present in the audit log');
    // Either rejected outright, or sanitised — but never rendered as a live object.
    const rendered = ctx.dom.dump('#rings') + ctx.dom.dump('#own-desk-summary');
    assert.equal(/\[object Object\]/.test(rendered), false, 'no stringified object leaked into the UI');
    assert.equal(rendered.includes('unexpected_field'), false);
  } finally {
    ctx.uninstall();
  }
});

test('an oversized peer payload is aborted by the byte cap', async () => {
  const ctx = await boot({
    mutateConfig: (config) => { config.limits.max_manifest_bytes = 512; },
  });
  try {
    await ctx.scanAll('allow');
    const audit = ctx.dom.dump('#audit-log');
    assert.match(audit, /desk-b[\s\S]*cap|desk-b[\s\S]*exceeds/i, 'byte cap reported');
    assert.match(ctx.dom.dump('#scan-status'), /0 closed ring\(s\)/);
  } finally {
    ctx.uninstall();
  }
});

test('a hung peer is cut off by the clamped fetch timeout instead of wedging the UI', async () => {
  // desk.config.json asks for 1 ms; the validator clamps it to its 1000 ms safety
  // floor, so a 1300 ms peer must still be aborted and reported.
  const ctx = await boot({
    mutateConfig: (config) => { config.limits.fetch_timeout_ms = 1; },
    delayPeers: ['desk-b'],
    peerDelayMs: 1300,
  });
  try {
    assert.equal(ctx.app.state.config.limits.fetch_timeout_ms, 1000, 'timeout clamped to the safe floor');
    await ctx.scanAll('allow');
    const audit = ctx.dom.dump('#audit-log');
    assert.match(audit, /desk-b[\s\S]*Timed out after 1000 ms/, 'timeout recorded against the right desk');
    // desk-c was still offered a consent card after the failure.
    assert.match(ctx.dom.dump('#scan-status'), /0 closed ring\(s\)/);
    assert.equal(ctx.dom.document.getElementById('scan-btn').disabled, false, 'UI never wedged');
  } finally {
    ctx.uninstall();
  }
});

/* ------------------------------------------------------------------ */
/* 10. harness expressiveness self-check (guards off by default)       */
/* ------------------------------------------------------------------ */

test('the [style] selector actually resolves in the harness, so zero-count checks are meaningful', () => {
  const dom = createDom({ html: '<html><body><p id="a">x</p><p id="b" style="color:red">y</p></body></html>' });
  assert.equal(dom.root.querySelectorAll('*').length, 3, 'one <html> only: body + two paragraphs descend from it');
  assert.equal(dom.root.querySelectorAll('p').length, 2);
  assert.equal(dom.document.getElementById('b').getAttribute('style'), 'color:red', 'pre-existing style attributes are readable');
  assert.equal(dom.root.querySelectorAll('[style]').length, 1, 'attribute selector matches only the styled node');
});

/* ------------------------------------------------------------------ */
/* 11. per-run caps                                                    */
/* ------------------------------------------------------------------ */

test('max_peers_per_run caps how many desks are ever offered', async () => {
  const ctx = await boot({ mutateConfig: (config) => { config.limits.max_peers_per_run = 1; } });
  try {
    assert.equal(ctx.app.state.config.limits.max_peers_per_run, 1);
    ctx.dom.document.getElementById('scan-btn').click();
    await ctx.dom.flush(20);
    assert.equal(ctx.dom.document.querySelectorAll('#consent-area .consent-card').length, 1, 'one card at a time regardless');
    await ctx.scanAll('allow');
    assert.equal(ctx.crossOriginFetches().length, 1, 'only the first peer was fetched');
    assert.match(ctx.dom.dump('#audit-log'), /desk-b/);
    assert.equal(ctx.dom.dump('#audit-log').includes('desk-c'), false, 'second peer never contacted');
    assert.match(ctx.dom.dump('#scan-status'), /1 valid leg\(s\)/);
  } finally {
    ctx.uninstall();
  }
});

/* ------------------------------------------------------------------ */
/* 12. hostile peer content rendered through the real UI               */
/* ------------------------------------------------------------------ */

const ATTACK_TITLE = '<img src=x onerror=alert(1)>';
const ATTACK_NAME = '<svg/onload=alert(2)>Co-op';

test('a hostile peer manifest renders as inert text and creates no live elements', async () => {
  const ctx = await boot({
    mutatePeer: {
      'desk-b': (manifest) => {
        manifest.display_name = ATTACK_NAME.slice(0, 60);
        manifest.haves[0].title = ATTACK_TITLE;
        manifest.wants[0].notes = 'javascript:alert(3)';
        manifest.zone.label = '<iframe src=//evil>';
      },
      'desk-c': (manifest) => {
        manifest.haves[0].title = '</title><scr' + 'ipt>alert(4)</scr' + 'ipt>';
      },
    },
  });
  try {
    await ctx.scanAll('allow');
    const root = ctx.dom.root;
    assert.equal(root.querySelectorAll('img, iframe, object, embed, video, audio, source').length, 0,
      'no media or embedded elements may exist in the rendered page');
    assert.equal(root.querySelectorAll('script').length, 1, 'only the static module script from the markup');
    assert.equal(root.querySelectorAll('style').length, 0, 'no injected style element');
    assert.equal(root.querySelectorAll('[onerror], [onclick], [onload]').length, 0, 'no inline event handlers');
    assert.equal(root.querySelectorAll('[style]').length, 0, 'no style attributes');

    const rendered = ctx.dom.dump('#rings') + ctx.dom.dump('#diagnostics') + ctx.dom.dump('#own-desk-summary');
    assert.ok(rendered.length > 200, 'content was rendered');
    assert.equal(root.querySelectorAll('img').length, 0, 'the img tag never became an element');

    const svgTexts = ctx.dom.document.querySelectorAll('.ring-svg text').map((node) => node.textContent);
    assert.ok(svgTexts.length > 0, 'svg labels present');
    for (const value of svgTexts) {
      assert.equal(/[\x00-\x1F\x7F-\x9F]/.test(value), false, 'no control characters reach the DOM');
      assert.equal(value.includes('\u202E'), false, 'no bidi override reaches the DOM');
    }
    assert.match(ctx.dom.dump('#audit-log'), /desk-b \u2014 HTTP 200, \d+ bytes, schema valid/);
  } finally {
    ctx.uninstall();
  }
});

test('hostile content cannot forge a link into the printable slip', async () => {
  const ctx = await boot({
    mutateConfig: (config) => {
      config.public_contact_hint = '<a href="javascript:alert(1)">click me</a>';
    },
  });
  try {
    await ctx.scanAll('allow');
    const commitBtn = ctx.dom.document.querySelectorAll('#rings button').find((b) => /commit_swap_leg/.test(b.textContent));
    commitBtn.click();
    await ctx.dom.flush(10);
    const boxes = ctx.dom.document.querySelectorAll('.modal input[type="checkbox"]');
    boxes[0].checked = true;
    boxes[0].dispatchEvent(new ctx.dom.LCEvent('change'));
    boxes[1].checked = true;
    boxes[1].dispatchEvent(new ctx.dom.LCEvent('change'));
    const typed = ctx.dom.document.getElementById('commit-typed');
    typed.value = 'COMMIT';
    typed.dispatchEvent(new ctx.dom.LCEvent('input'));
    ctx.dom.document.querySelectorAll('.modal button').find((b) => /Record Local Commitment/.test(b.textContent)).click();
    await ctx.dom.flush(30);

    const slip = ctx.dom.document.getElementById('slip-print-root');
    assert.ok(slip, 'print root populated');
    assert.equal(slip.querySelectorAll('a, img, script, iframe, button').length, 0, 'the slip is text and check-off boxes only');
    assert.match(slip.textContent, /click me/, 'the hint is present as literal text');
    assert.match(slip.textContent, /not a legal contract/);
  } finally {
    ctx.uninstall();
  }
});

test('a missing Web Crypto context disables commitment instead of failing on submit', async () => {
  const ctx = await boot();
  const savedDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    // Browsers expose no crypto.subtle outside a secure context; emulate that shape.
    Object.defineProperty(globalThis, 'crypto', {
      value: { getRandomValues: undefined, subtle: undefined },
      configurable: true,
      writable: true,
    });

    await ctx.scanAll('allow');
    const commitBtn = ctx.dom.document.querySelectorAll('#rings button').find((b) => /commit_swap_leg/.test(b.textContent));
    commitBtn.click();
    await ctx.dom.flush(10);

    const blocker = ctx.dom.document.querySelector('[data-crypto-block]');
    assert.ok(blocker, 'the modal states why a slip is impossible');
    assert.match(blocker.textContent, /secure context/i);
    assert.match(blocker.textContent, /Nothing has been recorded/);
    const confirm = ctx.dom.document.querySelectorAll('.modal button').find((b) => b.textContent.trim() === 'Record Local Commitment');
    assert.ok(confirm, 'the confirm button is still rendered');
    assert.equal(confirm.disabled, true, 'no half-written slip can be triggered');
    assert.equal(ctx.dom.document.getElementById('commit-coord').disabled, true, 'inputs disabled too');
    assert.deepEqual(ctx.dom.localStorage.keys(), [], 'commitment log untouched');
  } finally {
    if (savedDescriptor) Object.defineProperty(globalThis, 'crypto', savedDescriptor);
    ctx.uninstall();
  }
});

test('a duplicate desk_id from a second manifest URL is blocked and cannot forge an edge', async () => {
  const ctx = await boot({
    mutateConfig: (config) => {
      // Same desk_id, second manifest URL: §13 keeps both as distinct peers,
      // but desk_id is the engine's node identity, so one must be ignored.
      config.allowed_peers.push({
        desk_id: 'desk-b',
        origin: 'http://127.0.0.1:4102',
        manifest_path: '/mirror/manifest.json',
        label: 'desk-b mirror',
      });
    },
  });
  try {
    await ctx.scanAll('allow');
    const audit = ctx.dom.dump('#audit-log');
    assert.match(audit, /Blocked[\s\S]*desk_id "desk-b" was already loaded/, 'the conflict is reported');
    const ids = ctx.app.state.desks.map((d) => d.desk_id);
    assert.equal(ids.filter((id) => id === 'desk-b').length, 1, 'only one desk-b node participates');
    assert.match(ctx.dom.dump('#scan-status'), /1 closed ring\(s\)/, 'the honest ring still closes');
  } finally {
    ctx.uninstall();
  }
});

test('a truncated search states that results are partial, from the real render path', async () => {
  const ctx = await boot();
  try {
    await ctx.scanAll('allow');
    // Lower the ceilings the shipped code reads, then re-analyse the same loaded desks.
    ctx.app.state.search.maxSteps = 3;
    ctx.app.analyze(ctx.app.state.desks, false);
    const notice = ctx.dom.document.getElementById('search-truncated-notice');
    assert.ok(notice, 'search truncation notice rendered');
    assert.match(notice.textContent, /Partial results: ring discovery stopped early/);
    assert.match(notice.textContent, /leg examinations/);
    assert.match(notice.textContent, /More rings may exist/);
    assert.match(notice.className, /notice--warn/);
  } finally {
    ctx.uninstall();
  }
});

test('the candidate-leg ceiling is reported as its own notice', async () => {
  const ctx = await boot();
  try {
    await ctx.scanAll('allow');
    ctx.app.state.search.maxCandidateEdges = 1;
    ctx.app.state.search.maxSteps = 200000;
    ctx.app.analyze(ctx.app.state.desks, false);
    const notice = ctx.dom.document.getElementById('edge-cap-notice');
    assert.ok(notice, 'edge ceiling notice rendered');
    assert.match(notice.textContent, /Partial results: the candidate-leg ceiling \(1 legs\)/);
    assert.match(ctx.dom.dump('#summary-stats'), /Valid legs/);
  } finally {
    ctx.uninstall();
  }
});

test('result notices are replaced, not stacked, when the scan runs twice', async () => {
  const ctx = await boot();
  try {
    await ctx.scanAll('allow');
    ctx.app.state.search.maxSteps = 3;
    ctx.app.analyze(ctx.app.state.desks, false);
    ctx.app.analyze(ctx.app.state.desks, false);
    ctx.app.analyze(ctx.app.state.desks, false);
    const nodes = ctx.dom.root.querySelectorAll('#search-truncated-notice');
    assert.equal(nodes.length, 1, `expected one notice, found ${nodes.length}`);
    const statsRoot = ctx.dom.document.getElementById('summary-stats');
    const siblings = statsRoot.parentNode.children.filter((c) => c.id === 'search-truncated-notice');
    assert.equal(siblings.length, 1, 'no duplicates in the live DOM either');
  } finally {
    ctx.uninstall();
  }
});
test('a render failure releases the scanner instead of stranding it on "Scanning…"', async () => {
  const ctx = await boot();
  try {
    // Destroy the results mount point: a cloned/degraded template is a realistic fault,
    // and the old code left state.scanning true with a disabled button forever.
    ctx.dom.document.getElementById('summary-stats').remove();
    await ctx.scanAll('allow');

    assert.equal(ctx.app.state.scanning, false, 'scan state released');
    assert.equal(ctx.dom.document.getElementById('scan-btn').disabled, false, 'scan can be retried');
    const notice = ctx.dom.document.querySelector('#scan-error-notice');
    assert.ok(notice, 'the failure is shown to the user');
    assert.match(notice.textContent, /Could not finish showing results/);
    assert.match(notice.className, /notice--danger/, 'class-driven, no inline style');
    assert.ok(!/style/i.test(notice.getAttribute('style') || ''), 'no style attribute set');
    assert.match(ctx.dom.dump('#scan-status'), /results could not be displayed/);
    assert.match(ctx.dom.dump('#audit-log'), /Result rendering failed/);
    assert.match(ctx.dom.dump('#audit-log'), /No data left this browser/);
  } finally {
    ctx.uninstall();
  }
});

const LIMITS_KEY = 'loopclear:desk-a:private-limits';

test('unusable stored private limits are announced instead of failing open silently', async () => {
  const ctx = await boot();
  try {
    await ctx.scanAll('allow');
    const before = ctx.dom.root.querySelectorAll('.ring-card').length;
    assert.equal(before, 1, 'demo ring found with no limits');

    // Truncated / hand-edited storage: JSON.parse throws inside readPrivateLimits().
    ctx.dom.sessionStorage.setItem(LIMITS_KEY, '{"private_min_condition_tier": 3, "blocked_desk_id');
    ctx.app.analyze(ctx.app.state.desks, false);
    const notice = ctx.dom.document.querySelector('#limits-problem-notice');
    assert.ok(notice, 'the dropped limits are announced');
    assert.match(notice.textContent, /Private limits are not in effect/);
    assert.match(notice.textContent, /not readable data/);
    assert.match(notice.textContent, /applied no private limits/);
    // Fail-open is allowed only because it is visible: results are still shown.
    assert.equal(ctx.dom.root.querySelectorAll('.ring-card').length, 1);

    // Well-formed but out-of-range values are reported with the validator's codes.
    ctx.dom.sessionStorage.setItem(LIMITS_KEY, JSON.stringify({ private_min_overlap_minutes: 9999 }));
    ctx.app.analyze(ctx.app.state.desks, false);
    const again = ctx.dom.document.querySelector('#limits-problem-notice');
    assert.match(again.textContent, /rejected \(out_of_range\)/);
    assert.match(again.textContent, /are NOT in effect/);

    // Once the stored value is valid the warning disappears (not stacked).
    ctx.dom.sessionStorage.setItem(
      LIMITS_KEY,
      JSON.stringify({ private_min_condition_tier: 3, blocked_desk_ids: [], excluded_canonical_keys: [] }),
    );
    ctx.app.analyze(ctx.app.state.desks, false);
    assert.equal(ctx.dom.root.querySelectorAll('#limits-problem-notice').length, 0, 'notice cleared after fix');
  } finally {
    ctx.uninstall();
  }
});

test('private limits that match nothing say so, and a real block actually removes the ring', async () => {
  const ctx = await boot();
  try {
    await ctx.scanAll('allow');
    ctx.dom.sessionStorage.setItem(
      LIMITS_KEY,
      JSON.stringify({
        private_max_distance_km: null,
        private_min_condition_tier: null,
        private_min_overlap_minutes: null,
        blocked_desk_ids: ['desk-zz'],
        excluded_canonical_keys: ['k-nope'],
      }),
    );
    ctx.app.analyze(ctx.app.state.desks, false);
    const noop = ctx.dom.document.querySelector('#limits-noop-notice');
    assert.ok(noop, 'ineffective limits are reported');
    assert.match(noop.textContent, /Private limits that matched nothing/);
    assert.match(noop.textContent, /"desk-zz"/);
    assert.match(noop.textContent, /"k-nope"/);
    assert.match(noop.textContent, /hid no legs this run/);
    assert.equal(ctx.dom.root.querySelectorAll('.ring-card').length, 1, 'they changed nothing');

    // Same path with a desk that exists: no "matched nothing" warning, and the ring is gone.
    ctx.dom.sessionStorage.setItem(
      LIMITS_KEY,
      JSON.stringify({ blocked_desk_ids: ['desk-b'], excluded_canonical_keys: [] }),
    );
    ctx.app.analyze(ctx.app.state.desks, false);
    assert.equal(ctx.dom.root.querySelectorAll('#limits-noop-notice').length, 0, 'real block is not flagged');
    assert.equal(ctx.dom.root.querySelectorAll('.ring-card').length, 0, 'breaking a leg breaks the ring');
    assert.match(ctx.dom.dump('#summary-stats'), /Closed rings/);
  } finally {
    ctx.uninstall();
  }
});

test('two nodes served from one origin (one repo, two paths) are both trusted and the ring holds', async () => {
  const ctx = await boot({
    mutateConfig: (config) => {
      // desk-b and desk-c live in the same GitHub repository: identical origin,
      // different manifest_path. §13 dedupes on desk_id + full URL, not origin alone.
      config.allowed_peers = [
        { desk_id: 'desk-b', origin: 'http://127.0.0.1:4102', manifest_path: '/manifest.json', label: 'repo /desk-b' },
        { desk_id: 'desk-c', origin: 'http://127.0.0.1:4102', manifest_path: '/repo/desk-c/manifest.json', label: 'repo /desk-c' },
      ];
    },
    // key is url.host + pathname, exactly as the stub composes it
    extraManifests: { '127.0.0.1:4102/repo/desk-c/manifest.json': 'desk-c' },
  });
  try {
    await ctx.scanAll('allow');
    const peerFetches = ctx.crossOriginFetches();
    assert.equal(peerFetches.length, 2, 'both manifests fetched despite sharing one origin');
    assert.equal(new Set(peerFetches.map((f) => new URL(f.resolved).host)).size, 1, 'one origin, two paths');
    assert.deepEqual(
      peerFetches.map((f) => new URL(f.resolved).pathname).sort(),
      ['/manifest.json', '/repo/desk-c/manifest.json'],
    );

    // Both peers validated as distinct desks: no identity conflict, three nodes in play.
    assert.equal(ctx.dom.root.querySelectorAll('#duplicate-desk-notice').length, 0, 'no false duplicate warning');
    assert.match(ctx.dom.dump('#audit-log'), /Allowed\s*desk-b/);
    assert.match(ctx.dom.dump('#audit-log'), /Allowed\s*desk-c/);
    assert.match(ctx.dom.dump('#scan-status'), /Scan complete: 3 valid leg\(s\), 1 closed ring\(s\)/);
    assert.equal(ctx.dom.root.querySelectorAll('.ring-card').length, 1, 'ring still found across shared hosting');
    assert.deepEqual(
      ctx.app.state.desks.map((d) => d.desk_id),
      ['desk-a', 'desk-b', 'desk-c'],
    );

    // Host-only private limit still bites when the host is one of the two shared-origin desks.
    ctx.dom.sessionStorage.setItem(
      'loopclear:desk-a:private-limits',
      JSON.stringify({ blocked_desk_ids: ['desk-c'], excluded_canonical_keys: [] }),
    );
    ctx.app.analyze(ctx.app.state.desks, false);
    assert.equal(ctx.dom.root.querySelectorAll('.ring-card').length, 0, 'blocking the co-hosted desk breaks the ring');
    assert.equal(ctx.dom.root.querySelectorAll('#limits-noop-notice').length, 0, 'that block really matched');
  } finally {
    ctx.uninstall();
  }
});

/* ------------------------------------------------------------------ */
/* 12. print-path fault tolerance                                      */
/* ------------------------------------------------------------------ */

async function commitFirstRing(ctx) {
  const commitBtn = ctx.dom.document.querySelectorAll('#rings button')[0];
  commitBtn.click();
  await ctx.dom.flush(10);
  const boxes = ctx.dom.document.querySelectorAll('.modal input[type="checkbox"]');
  for (const box of boxes) {
    box.checked = true;
    box.dispatchEvent(new ctx.dom.LCEvent('change'));
  }
  const typed = ctx.dom.document.getElementById('commit-typed');
  typed.value = 'COMMIT';
  typed.dispatchEvent(new ctx.dom.LCEvent('input'));
  ctx.dom.document.querySelectorAll('.modal button').find((b) => /Record Local Commitment/.test(b.textContent)).click();
  await ctx.dom.flush(30);
  return JSON.parse(ctx.dom.localStorage.getItem('loopclear:desk-a:commitments'))[0];
}

test('a blocked printer or a missing print area is reported instead of throwing', async () => {
  const ctx = await boot({ printThrows: true });
  try {
    await ctx.scanAll('allow');
    // The commitment itself must survive a broken print pipeline.
    const record = await commitFirstRing(ctx);
    assert.match(record.slip_ref, /^LC-[0-9A-F]{4}-[0-9A-F]{4}$/);
    // Recording a commitment never depends on the printer being reachable.
    assert.equal(ctx.dom.document.querySelector('.modal'), null, 'modal closed on success');
    assert.equal(ctx.calls.print, 0, 'committing does not print by itself');
    assert.match(ctx.dom.dump('#commitments-list'), new RegExp(record.slip_ref));

    // First print attempt hits the blocked printer: stated failure, no stale slip.
    const printBtn = ctx.dom.document.querySelectorAll('#commitments-list button').find((b) => /Print meetup slip/.test(b.textContent));
    assert.ok(printBtn, 'print button present on the stored slip');
    printBtn.click();
    await ctx.dom.flush(6);
    assert.match(ctx.dom.dump('#scan-status'), /Printing failed \(Printing is blocked by this browser\)/);
    assert.match(ctx.dom.dump('#scan-status'), /still stored locally/);
    assert.equal(ctx.dom.document.querySelectorAll('#slip-print-root .slip').length, 0, 'print area cleaned up');
    assert.match(ctx.dom.dump('#commitments-list'), new RegExp(record.slip_ref), 'slip still listed');

    // Missing print area (a forked template that dropped the node): graceful message.
    ctx.dom.document.getElementById('slip-print-root').remove();
    printBtn.click();
    await ctx.dom.flush(6);
    assert.match(ctx.dom.dump('#scan-status'), /has no print area/);
    assert.match(ctx.dom.dump('#scan-status'), /still stored locally/);
    assert.equal(ctx.dom.root.querySelectorAll('.commitment').length, 1, 'commitment list survives');
  } finally {
    ctx.uninstall();
  }
});
