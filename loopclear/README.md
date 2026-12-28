# LoopClear

Zero-server, zero-fee, zero-payment discovery and verification of **closed multi-party
swap rings** (`A → B → C → A`) between independently hosted static GitHub Pages sites,
entirely inside the visitor's browser.

No backend. No database. No accounts. No payments. No build step to deploy a node.
Every desk is plain HTML + CSS + vanilla ES modules + JSON.

---

## Quick start

```bash
cd loopclear

# 0. Autostart: rebuild, serve both shapes, verify every desk over http, print the URLs
npm start                                  # also works from the repository root
npm start -- --probe                         # ask only whether the desks are being served as published
bash scripts/keep-up.sh &                    # then keep it that way (a watchdog, see AGENTIC.md)
#   serves sites/ the way GitHub Pages will (port 8080, applying the _headers rules),
#   serves the three-origin harness (4101/4102/4103), reads both back, and says what it checked.
#   npm start -- --once runs it, reports, and exits; -- --no-tests skips the background suite.

# 1. Run the automated suite (Node >= 20, zero dependencies, 146 tests)
npm test                                   # engine, edge cases, runtime UI, agent layer
npm run test:engine                        # pure engine + validator only (fast)
npm run test:browser                       # runtime UI suite
npm run test:agent                         # published agent networks, executed

# 2. Make every desk self-contained and regenerate each CSP from its config
node scripts/sync-vendor.mjs               # or: npm run sync

# 3. Start the three-origin local harness
node scripts/dev-server.mjs                # or: npm run dev
#   http://127.0.0.1:4101  ->  desk-a/   (North Hall Desk)
#   http://127.0.0.1:4102  ->  desk-b/   (Engineering Co-op Desk)
#   http://127.0.0.1:4103  ->  desk-c/   (Maker & Study Desk)

# 4. Open http://127.0.0.1:4101/ and click "Scan Allowed Swap Desks"

# 5. Build and serve the agent layer (each desk as an agent site)
npm run build:agentic                      # regenerate sites/ + run the network checks
npm run serve:sites -- --port 8080         # serve sites/ with the Pages headers
npm run self-check                           # the organizers' conformance checker, per desk
#   http://localhost:8080/desk-a/  ->  the same page with an agent assistant mounted

# 6. Publish it somewhere real: tell the build where each desk will be served
node scripts/build-agentic.mjs --base-url "https://<user>.github.io/<repo>/loopclear/sites/{desk}" \
  --headers-to .
#    (it moves the manifest site.url, the partner URLs and the _headers rules together, and writes the
#     header file where Pages will read it — the build prints a NOTE for whichever shape you publish)
```

`npm run check` runs sync + tests. `npm run sync:dev` writes the local-harness CSP into
each `index.html` instead of the production peer origins.

> **Local vs. published config.** The dev server rewrites `/desk.config.json` on the fly:
> every `allowed_peers[].origin` becomes `http://127.0.0.1:<port>` and every
> `manifest_path` becomes `/manifest.json` (each dev origin serves its desk at the root).
> If you reach the harness through a **port-prefixed proxy hostname** (for example
> `https://4101-abc.preview.test/`, as tunnel and sandbox preview tools do), the rewrite
> instead emits `https://4102-abc.preview.test` / `https://4103-abc.preview.test` and widens
> both the injected CSP `connect-src` and the CORS allowlist to exactly those three hosts.
> A live cross-origin scan therefore works through the preview too — and production origin
> rules (`https:` only) still apply, because the derived origins are genuine `https:` origins.
> The files on disk stay production-only, so there is nothing to remember to swap back
> before publishing — but `sync-vendor.mjs --dev` is the one exception: it writes dev
> origins into the CSP, so **always re-run plain `node scripts/sync-vendor.mjs` before
> deploying**.

---

## The demo ring

Strict **Giver → Receiver** edges everywhere: an edge `U → V` means *desk U gives one
offered item to desk V, satisfying one of desk V's wants*.

The shipped dataset contains **zero 1-to-1 (2-way) swaps** and exactly **one** valid
3-way ring:

```
desk-a --linear-alg-textbook-5e--> desk-b --sci-calc-fx991--> desk-c --arduino-uno-starter-kit--> desk-a
```

| Leg | Item | Condition | Overlap (host offset) | Distance |
| --- | --- | --- | --- | --- |
| desk-a → desk-b | Linear Algebra Textbook (5e) | 3 ≥ 2 | Sat 11:00–14:00 (+05:30) = 180 min | ~1.0 km (exact 0.983) |
| desk-b → desk-c | Scientific Calculator (fx-991) | 3 ≥ 2 | Sat 11:30–14:30 (+05:30) = 180 min | ~0.9 km (exact 0.900) |
| desk-c → desk-a | Uno Microcontroller Starter Kit | 3 ≥ 2 | Sat 11:30–14:00 (+05:30) = 150 min | ~1.4 km (exact 1.372) |

One deliberately rejected candidate edge is also shown, dashed amber, with a reason badge:

* `desk-a ⇢ desk-c` via `a-worn-calc` (`sci-calc-fx991`) matches on `canonical_key` and
  item type, then fails **`condition_tier` (1 < 2)**. It cannot form a second cycle because
  the return leg `desk-c → desk-a` on `sci-calc-fx991` does not exist (desk A wants the
  Arduino kit, not a calculator).

Constraint precedence (these overrides are what the engine implements):

* **Distance** — the *smallest* of all applicable limits wins (giver rule, receiver rule,
  receiver want, and the visitor's private override).
* **Condition and minimum overlap** — the *largest* of all applicable minimums wins.
* **Ring length** — the *smallest* `max_hops` among the host config and every desk in the
  ring wins.
* Private distance / condition / overlap overrides apply **only to legs involving the host
  desk**; blocked desks and excluded canonical keys apply to the **whole ring**.

---

## Repository layout

```
loopclear/
├── engine/
│   ├── cycle-clear.js        pure deterministic ring engine (zero DOM, fetch, random, Date)
│   ├── schema-validator.js   strict allowlist validation of untrusted peer JSON
│   └── explainer.js          deterministic tradeoff/diagnostic summary (no LLM, by design)
├── shared-ui/
│   ├── styles.css            accessible, responsive, print-ready, prefers-reduced-motion aware
│   ├── ring-svg.js           SVG ring graph + sequential "snap closed" trace animation
│   ├── consent-flow.js       per-leg consent cards, hardened fetch, audit log, app controller
│   ├── commit-slip.js        confirmation modal, SHA-256 slip ref, printable slip, local log
│   └── demo-fixtures.js      Offline Preview fixtures (never fetched over the network)
├── desk-a/  desk-b/  desk-c/  standalone deployable roots (index.html, desk.config.json,
│                              manifest.json, vendor/ = self-contained copy of engine+shared-ui)
├── template-node/            blank forkable node (index.html, desk.config.example.json,
│                             manifest.example.json, PRIVACY_CHECKLIST.md, vendor/)
├── scripts/
│   ├── sync-vendor.mjs       copies engine/+shared-ui/ into every node, generates CSP
│   ├── dev-server.mjs        3 local origins (4101/4102/4103) with realistic CORS
│   ├── build-agentic.mjs     publishes each desk's agent site into sites/ (templates + HOCON)
│   ├── serve-agentic.mjs     serves sites/ with the same headers GitHub Pages will send
│   ├── runtime-checksums.mjs records the hash of every vendored upstream file
│   └── self-check.mjs        runs the organizers' conformance checker against sites/
├── tests/
│   ├── cycle-clear.test.mjs         engine, validator, contract + CSP/vendor guards (59)
│   ├── engine-edge-cases.test.mjs   time_slot, truncation, ranking, week wraparound,
│   │                                property-based invariants, dense-graph bounds (20)
│   ├── browser-flow.test.mjs        runtime UI suite against the real pages (34)
│   ├── agent-layer.test.mjs         the published agent networks, executed (33)
│   └── dom-harness.mjs              test-only DOM/Window/fetch stub (never shipped)
├── agentic/                         the agent layer: vendored runtime, our templates and site
│                                    actions, sites.json (network name + published base URL)
├── sites/                           BUILT agent sites — desk-a|b|c each with its manifest,
│                                    HOCON network, links.json, assistant mount and action bridge
└── README.md
```

`AGENTIC.md` explains the agent layer and its verified / not-verified split; `DEMO.md` is the
two-minute demo script and `SUBMISSION.md` the entry checklist, both for the Open Agentic Web
Challenge.

The `sites/` tree is generated from the desk folders; the desk folders remain the source of truth
for the visitor's page. `npm run build:agentic` regenerates it and refuses to finish if anything is
left unfilled. See [AGENTIC.md](AGENTIC.md) for what each published file is for and what has not been
verified.

Every node carries its own `vendor/` copy, so pushing **just** `desk-a/` to a repository
gives a working GitHub Pages site with no path surprises.

---

## Deploying a node to GitHub Pages

1. Copy `template-node/` into a new repository (rename it to your desk name).
2. Rename `desk.config.example.json` → `desk.config.json` and
   `manifest.example.json` → `manifest.json`.
3. Set `desk_id`, `display_name`, `zone`, `rules`, `haves`, `wants` (see
   `template-node/PRIVACY_CHECKLIST.md` first — this is the step that leaks addresses).
4. List the desks you will scan under `allowed_peers` using exact `https:` origins.
   `manifest_path` includes the repository prefix, e.g.
   `{"origin": "https://peer.github.io", "manifest_path": "/peer-repo/manifest.json"}`.
   Several desks may share one origin; peers are identified by `desk_id` **plus the full
   manifest URL**, never by origin alone.
5. `node scripts/sync-vendor.mjs` from the `loopclear/` directory (or copy the freshly
   synced `vendor/` into your repo) so the CSP matches the config.
6. Push, then **Settings → Pages → Source: Deploy from a branch → `main` / `/ (root)`**.
7. Ask each peer to add your origin to their own `allowed_peers`. Peer hints are treated
   as untrusted until then.

---

## How a scan works

1. **Page load.** Only `./desk.config.json` and `./manifest.json` are fetched
   (same-origin, `credentials: 'omit'`, `no-referrer`, `cache: 'no-store'`,
   `application/json` required). **Zero cross-origin requests happen automatically.**
2. **"Scan Allowed Swap Desks"** queues discovered peers **one at a time** — no parallel
   background fetching. Each peer gets a **Consent Card** showing display name, `desk_id`,
   the exact `GET` URL, the allowlist source (`Verified in host allowed_peers` vs
   `Untrusted peer_hint — BLOCKED`), what is transmitted, and the honest metadata note:
   LoopClear sends no form or personal data, but a plain browser `GET` still exposes your
   **IP address and user-agent** to the target host.
   Actions: **Allow & Fetch Once** · **Skip Desk** · **Abort Scan**.
3. **Per response:** exact-origin re-check immediately before `fetch()`, `redirect: 'error'`,
   `AbortController` timeout, **incremental byte-cap** via `response.body.getReader()`
   (Content-Length is never trusted alone), strict `Content-Type: application/json`
   requirement (there is **no `.json` extension fallback**), strict `JSON.parse`, then full
   schema validation. A peer manifest whose `desk_id` differs from the allowlist entry is
   rejected outright.
4. **Audit log** records timestamp, destination origin, decision (`Allowed` / `Skipped` /
   `Blocked`), HTTP status, byte size, validation result, and error reason.
5. **Engine** evaluates every ordered desk pair and every key-matched
   `(have, want)` pair, recording *all* pass/fail checks (not just the first failure), then
   enumerates simple directed cycles deterministically.
6. **Offline Preview** (checkbox, or `?demo` in the URL) swaps steps 1–3 for
   `shared-ui/demo-fixtures.js` and issues **zero network requests**. Slips created this
   way are watermarked **"DEMO – NOT A REAL SWAP"** and stored in a separate log
   (`loopclear:<desk_id>:demo-commitments`), never the real commitment log.

### Ring semantics

* **Edge id** = `giver>receiver:item_id>want_id@canonical_key`.
* **Ring identity = the rotated sequence of `edge_id`s**, not just desk ids, so the same
  four desks trading two different item combinations produce two distinct rings.
  Canonicalization rotates the edge sequence to its lexicographically smallest form, which
  also deduplicates `A→B→C→A` and `B→C→A→B`.
* Candidates are sorted deterministically; **`maxRings` is applied only after ranking**.
  Two independent ceilings keep a pathological graph from exhausting the browser:
  * `maxCandidateEdges` (default 20 000) caps the leg graph itself and is enforced **per
    candidate leg**, so `stats.candidateEdgesTruncated` means "not every pair was examined";
  * `maxSteps` (default 200 000) counts **edge examinations**, i.e. the real unit of work —
    counting popped DFS states instead let each visit rescan thousands of outgoing legs.
  A tracked-ring ceiling (5 000 distinct rings) stops enumeration before memory blows up.
  Each ceiling sets `stats.truncated: true` plus `stats.truncationReason`
  (`max_steps` | `ring_cap`), and the page renders it as a visible
  `#edge-cap-notice` / `#search-truncated-notice` warning, so a partial result is never
  presented as a complete one. The ceilings live on `state.search` so they can be lowered
  in a console (and in the UI suite) to exercise the partial-results path for real.
* Several nodes may live in **one** GitHub Pages site (`https://user.github.io/repo-A/`
  and `…/repo-B/`). They share an origin but are separate peers: consent, fetching and
  deduplication key on the full manifest URL, and the generated CSP lists that origin once.
* Desk identity is `desk_id`: if two loaded manifests claim the same `desk_id`, the engine
  keeps the first, reports it in `stats.duplicateDeskIds`, and the UI warns. Without this a
  mirror could forge ring membership.
* Ranking: fewest hops → largest bottleneck overlap → smallest total distance → canonical
  key.
* `sharedSlotOverlap` reports the **simultaneous** free window across *all* legs of the
  ring (metadata, useful for "can everyone actually meet at once?"), which is deliberately
  distinct from the pairwise leg overlap that is the hard requirement.
* Weekly window math runs on a canonical 10 080-minute modulo ring. UTC-offset conversion
  is what pushes a window across the week boundary — that wraparound case is tested, as is
  a `24:00` end time. Local windows must have `start < end`.
* Private deal limits are read back defensively. Unparseable, truncated, hand-edited or
  out-of-range stored values are **never** applied silently: the scan proceeds with no
  private limits and the page says so (`#limits-problem-notice`). Limits that had nothing to
  match are listed too (`#limits-noop-notice`), because a blocked `desk_id` typed with the
  wrong case or a key nobody lists is otherwise indistinguishable from a limit that worked.
* All meetup times are displayed in the **host desk's UTC offset with the offset shown**
  (e.g. `Sat 11:30–14:00 UTC+05:30`), never as visitor-local or UTC-only.

---

## Privacy and storage

* **Private Deal Limits** (distance, condition, overlap, blocked desks, excluded keys)
  live in `sessionStorage` by default, with an explicit opt-in for `localStorage`, and are
  **never sent over the network** — the fetch is a bare read-only `GET` with no query
  string, body, or credentials.
* **All browser storage keys are namespaced by `desk_id`**:
  `loopclear:<desk_id>:private-limits`, `:commitments`, `:demo-commitments`.
  Because they share one origin, the `:commitments` key is what keeps two desks hosted at
  `user.github.io/desk-b/` and `/desk-c/` from reading each other's slips.
  **Caveat:** storage is *not* a security boundary. Two desks on the same origin can read
  each other's `localStorage`/`sessionStorage` (the origin is the boundary, not the path),
  and any script running on that origin can too. Sensitive data does not belong in a desk's
  storage — LoopClear keeps only voluntary limit overrides and local commitment records.
* **"Clear Local Data"** erases limits and commitment logs. Commitment slips live in
  `localStorage` — disclosed in the confirmation modal — and the clear action asks for
  explicit confirmation that the local commitment log will also be erased. Clearing
  browser data is the way to undo a commitment; that is exactly why the action is *not*
  called irreversible.

## `commit_swap_leg` — honest scope

Labelled **`Action: commit_swap_leg (Record Local Commitment)`**. It writes a local record
and a printable meetup slip in this browser. It does **not** reserve an item on a remote
GitHub Pages site, does **not** prevent double-booking, is **not** atomic escrow, and is
**not** a contract.

Confirmation requires the leg table, the honesty warning, two explicit checkboxes
(out-of-band coordination plan, physical meetup safety checklist) **and** typing `COMMIT`.
On confirm it builds a canonical JSON snapshot, adds a local ISO timestamp plus a
`crypto.getRandomValues` nonce, hashes it with `crypto.subtle.digest('SHA-256', …)` and
truncates to a slip reference such as **`LC-8F2A-91C4`**. Nothing is transmitted.
Re-committing the same ring is refused until local data is cleared.

`crypto.subtle` only exists in a secure context, so serving a node over plain `http` on a
LAN address (not `localhost`/`127.0.0.1`) would otherwise throw on submit. The modal checks
`cryptoAvailability()` first: it disables the inputs and the confirm button, renames Cancel to
"Close", and explains that a commitment cannot be recorded without a secure context. Nothing
is half-written and no stack trace is shown.

The printable slip renders one page: reference code, creation timestamp, every directed leg
with item title, condition tier and best overlapping window in the host offset, public
coordination hints only, a check-off box per handoff, the meetup safety box, the demo
watermark when applicable, and *"Printed from local static client — zero payment, zero
central server, not a legal contract."*

---

## Threat model and limits

| # | Threat | Mitigation | Residual risk |
|---| --- | --- | --- |
| T1 | **Double-booking / race** — two visitors commit the same item | Honest modal copy, out-of-band confirmation requirement, per-handoff check-off boxes, "pause if anyone withdraws" | **Not solved and unsolvable statically.** No server, so no global lock. Always confirm before travelling. |
| T2 | **XSS via malicious peer manifest** (titles, notes, labels) | No `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval`/`new Function` anywhere; every node built with `createElement`/`createElementNS` + `textContent`; attribute allowlist; `javascript:` URLs rejected; CSP `script-src 'self'`; tests assert the ban | DOM-property (`__proto__`) pollution blocked by the validator's plain-object + reserved-key checks |
| T3 | **Prototype pollution from untrusted JSON** | Allowlist validation rejects `__proto__`, `constructor`, `prototype`, unknown keys (stripped + warned); `JSON.parse` never merged into live objects; deep `cleanCopy` | — |
| T4 | **Data exfiltration via peer hints** | Hints shown `Untrusted peer_hint — BLOCKED` unless the exact origin is in `allowed_peers`; origin re-checked immediately before `fetch()`; `credentials: 'omit'`; `redirect: 'error'`; `no-referrer`; per-run peer cap; dedupe by `desk_id` + full manifest URL so circular hints cannot loop | A `GET` still leaks IP + user-agent to hosts you approve — stated on each consent card |
| T5 | **Oversized / slow peer responses (DoS on the visitor)** | Incremental stream byte cap with abort, `AbortController` timeout, capped `max_peers_per_run`, three bounded search ceilings (`maxCandidateEdges`, `maxSteps`, ring cap) each reported as a visible partial-results notice | A pathological host can still stall one leg until the timeout |
| T11 | **Privacy controls silently failing open** (corrupt, truncated or out-of-range stored private limits; blocks/exclusions that match nothing) | `readPrivateLimits()` records why it dropped stored values and `#limits-problem-notice` prints it above the results; `#limits-noop-notice` lists blocked desk_ids and excluded keys that matched no loaded desk or item; notices are swept when their condition no longer holds | We cannot invent limits the visitor never wrote, so the fallback is "no private limits" — but it is always announced, never silent |
| T10 | **Desk-identity spoofing / display spoofing** | Duplicate `desk_id` from a second manifest URL is dropped and audited (`acceptPeerManifest`), and the engine de-duplicates by `desk_id` as a second line of defence; bidi (U+202E), zero-width and other invisible format characters are stripped from every string, with an `invisible_characters` warning | Zone labels and titles are still human-authored claims; verify in person |
| T6 | **PII leakage in your own manifest** | Coarse zone labels, rounded coordinates, validator warning above 4 decimal places, `PRIVACY_CHECKLIST.md`, no address fields in the schema | Publishing is a human act; the checklist is the control |
| T7 | **Stale vendored code / CSP drift** | `sync-vendor.mjs` regenerates `connect-src` from each config; `node --test` **fails** if any `vendor/` copy differs from source or the CSP matches neither config nor dev origins | GitHub Pages caches aggressively; re-deploy after edits |
| T8 | **Precision loss in distance** | Exact float comparison for thresholds, separate rounded *display* value | Haversine on rounded zone coordinates is approximate by design |
| T9 | **Static-hosting limits** | `Cache-Control` cannot be set on GitHub Pages, and HTTP-only directives (`frame-ancestors`, `X-Content-Type-Options`) cannot be enforced from a `<meta>` CSP | Serve behind your own host if you need those headers |

**Design decisions that differ from the original brief (Section 13 overrides):** peers are
identified by `desk_id` + full manifest URL rather than origin alone; the optional
LLM/BYOK explainer adapter was **removed entirely** — `explainer.js` is deterministic only
and every summary is badged *"Deterministic Rule Summary"*; `application/json` is required
with no `.json` fallback; `style` attributes are never used (CSS classes and CSSOM
animation only); `commit_swap_leg` is described as a *local record*, never as irreversible.

---

## Accessibility & UX notes

* Status is never colour-only: every badge pairs a hue with text (`Verified Leg`,
  `Blocked: Condition 1 < 2`, `Pending Consent`, `Committed Slip`).
* The ring graph is keyboard reachable (`tabindex="0"`, `role="img"`, descriptive
  `aria-label` per node/edge) and the leg tables carry the same information in text.
* `@media (prefers-reduced-motion: reduce)` and a manual "reduce motion" toggle replace the
  sequential `A → B → C → A` stroke trace with an instant final state.
* Layout is verified by CSS down to 360 px (fluid grids, no fixed-width overflow, no
  horizontal scroll); the print stylesheet hides chrome and emits one page.

---

## Verification status

### Executed automatically (146 tests, `npm test`)

| Area | What is actually run |
| --- | --- |
| Engine | Demo dataset (0 two-way, 1 canonical ring, `desk-a ⇢ desk-c` rejected on `condition_tier` only), 4-way discovery + rotation dedupe, ring identity by `edge_id` sequence, ranking order, `maxRings` applied **after** ranking, `maxSteps` → `truncated: true`, self-loops, distance/overlap/condition precedence, host-only private limits, whole-ring blocks/exclusions, `time_slot` items, `effectiveMaxHops` clamp, shuffle-invariance, duplicate-`desk_id` de-duplication |
| Property-based | 200 seeded desk universes (deterministic LCG, no `Math.random`) checked for: unique `edge_id`s, no self-loops, key/type/condition/overlap/distance actually holding for every accepted leg, unique `ring_id`s, no repeated desk, closed forward walk, canonical rotation to the smallest desk id, ranking order, permutation invariance; plus overlap symmetry over 300 seeded window pairs and haversine symmetry/bounds |
| Resource bounds | 12 desks at the schema item maxima (13 728 legs) finishes in ~250 ms / 26 MB, `maxCandidateEdges` stops at exactly the requested count, `maxSteps` bounds edge examinations, a dense multigraph hits the ring ceiling instead of OOM (this replaced a reproducible heap exhaustion) |
| Cross-node agreement | the ring discovered from `desk-a`, `desk-b` and `desk-c` yields one identical `ring_id`, cycle, bottleneck and total distance; a reversed trading direction is a different ring identity |
| Window math | `24:00` end, cross-midnight and week-boundary intervals, previous-week and next-week wrap intersections (`+14:00` vs `+00:00`, `-05:00` vs `+00:00`), overlap produced purely by UTC-offset conversion (`+05:30`, `-03:30`, `-11:00`, `+14:00`) with no negative day indices, the week-edge slot rendering as `24:00`, interval split preserving duration, host-offset display strings |
| Validator | `__proto__`/`constructor`, `javascript:` URLs, `http:` in production, exact-origin violations, `desk_id` mismatch, `../` traversal, oversized strings/arrays, `start >= end`, malformed offsets, duplicate ids, `NaN`/`Infinity`, control-character stripping, bidi/zero-width stripping (`invisible_characters`), non-JSON payloads, optional-by-null private limits |
| Hardened fetch | `application/json` required (no `.json` fallback), incremental byte cap aborting mid-stream, allowlist rejection **before** `fetch` is called |
| Co-hosted nodes | two nodes served from **one** origin with different repo-prefixed `manifest_path`s: both peers fetched (dedupe is `desk_id` + full URL, never origin alone), both validated, the ring still found, and blocking the co-hosted desk still breaks it |
| CSP / vendor | origin normalization (`https://User.GitHub.IO/`, `:443`, trailing slash collapse to what `URL.origin` will request; no double-listing), `connect-src` vs `desk.config.json` for every node, no `unsafe-inline`/`unsafe-eval`, required directives, byte-for-byte `vendor/` freshness, and that every `engine/`+`shared-ui/` file is in `VENDOR_FILES` and present in all four nodes (guards verified to fail on deliberate drift) |
| Runtime UI | Boots the real `desk-a/index.html` in a DOM stub: same-origin-only load, one-consent-card-at-a-time, honest metadata disclosure text, exact `RequestInit` on every peer fetch, Skip/Abort paths, offline peer + HTML reply + mismatched `desk_id` + oversized body + timeout clamp, hostile manifest text rendered inert (no `img`/`iframe`/`on*` attributes, SVG labels survive escaping), results/stats/diagnostics text, keyboard-focusable SVG nodes, reduced-motion, commitment modal gating (`COMMIT`, two boxes, focus trap, Escape), missing-Web-Crypto state (no `crypto.subtle` → disabled form, explanatory notice, no half-written slip), slip reference format, re-commit guard, print root, demo isolation into `:demo-commitments`, storage namespacing between two desks on one origin, duplicate-`desk_id` peer blocked, visible partial-results notices, notices replaced not stacked on re-scan, and recovery when rendering throws (`state.scanning` released, button re-enabled, `#scan-error-notice`),
  and print fault tolerance (`window.print()` throwing leaves no stale slip and reports the failure
  while the stored commitment stays listed; a template missing `#slip-print-root` says so instead of
  throwing inside the click handler) |

The DOM harness deliberately **throws** on `innerHTML`, `insertAdjacentHTML`,
`style` attributes and `.style` writes, and on `getElementById` for an id the page
does not define — so those guarantees are enforced while the code runs, not just
grep-checked. A self-check test proves the guards and the `[style]` selector are
live, so the zero counts are not vacuous.

The agent layer adds its own suite (`npm run test:agent`): it loads the built `agent-manifest.json`,
HOCON network and `links.json`, runs every published action through the reference runtime's registry,
boots each desk page with the assistant mounted to answer them, drives the consent cards and the
confirmation dialogs, and boots the partner-facing bridge frame in a second harness to check what a
caller is and is not given.

### Not verified by automation — check manually

1. **Real browser rendering.** `npm run dev`, open `http://127.0.0.1:4101/`, and look
   at the layout at 360 px, 768 px and desktop width.
2. **Printing.** After recording a slip, use the browser print dialog: expect one page,
   no buttons/nav, visible check-off boxes. (The click handler, slip contents and the
   blocked-printer/missing-print-area failure paths are executed in tests; only the actual
   rendered page on paper is manual.)
3. **Keyboard navigation.** Tab through consent cards → graph nodes → limits form →
   modal; verify visible focus rings and Escape behaviour.
4. **`prefers-reduced-motion`.** Enable it in DevTools emulation; the ring should snap
   without the stroke trace.
5. **Live GitHub Pages deployment.** Push three desks, set real origins, and re-run the
   scan across genuinely different origins.
6. **CSP enforcement.** DevTools console: attempt `fetch('https://example.com')` from the
   page and confirm the browser blocks it (the stub cannot emulate enforcement).
7. **The organizers' page check.** `node conformance/check_site.mjs <url>` needs a Chrome/Chromium
   binary, which the sandbox here does not have (browser downloads are not reachable), so this is
   the one gate that has never been executed for this project. The file and structure checks pass (`--files-only`:
   21 PASS, 0 FAIL per desk); `page.runs`, `page.model`, `page.grounded`, `page.asks` and `page.key`
   have never been executed. This is the one command to run before submitting. See AGENTIC.md.
8. **Non-secure-context serving.** Open the node over `http://<LAN-IP>:4101/` and confirm the
   commitment form shows the secure-context notice with everything disabled, rather than
   failing silently. (The disabled path is executed in tests; only the real browser rendering
   of it is manual.)

### Known limits

* The DOM harness is a stub, not a browser: no layout, no CSS cascade, no real network.
* GitHub Pages caches aggressively; `Cache-Control` cannot be set on Pages, so a peer may
  serve a stale manifest for several minutes after you edit it.
* `<meta>` CSP cannot carry HTTP-only directives (`frame-ancestors`, `Report-To`), and a
  strict CSP delivered by `<meta>` cannot send violation reports to a collector.
