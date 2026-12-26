# LoopClear — Zero-Server Cashless Multi-Party Swap-Ring Network

LoopClear discovers and verifies **closed multi-party swap rings** (e.g. `A → B → C → A`)
across independently hosted static GitHub Pages sites — entirely inside the visitor's browser.
No server, no database, no analytics, no trackers, no payment rails, no build step.

**Edge convention (strict, everywhere):** a directed edge `U → V` means
*Desk U gives one offered item to Desk V, satisfying one of Desk V's wants.*

## Quick start

```bash
# 1. Run the automated test suite (Node ≥ 18, zero dependencies)
node --test

# 2. Point the demo desks at local origins and start the 3-origin dev harness
node scripts/sync-vendor.mjs --mode=development
node scripts/dev-server.mjs
#    → http://127.0.0.1:4101 (desk-a) · :4102 (desk-b) · :4103 (desk-c)

# 3. Open http://127.0.0.1:4101, click "Scan Allowed Swap Desks",
#    approve each Consent Card, and watch the ring desk-a → desk-b → desk-c → desk-a close.

# 4. Before deploying, restore production origins:
node scripts/sync-vendor.mjs
```

No `npm install` is needed — everything is vanilla ES modules and Node built-ins.

## Repository layout

```text
loopclear/
├── engine/
│   ├── cycle-clear.js           # Pure deterministic ring engine (zero I/O)
│   ├── schema-validator.js      # Strict runtime validator for untrusted peer data
│   └── explainer.js             # Deterministic tradeoff/diagnostic explainer
├── shared-ui/
│   ├── styles.css               # Accessible, responsive, print-ready (reduced-motion aware)
│   ├── ring-svg.js              # SVG ring graph renderer + snap-closed animation
│   ├── consent-flow.js          # Per-leg consent cards + hardened fetch + audit log
│   ├── commit-slip.js           # Confirmation modal + SHA-256 slip ref + print view
│   ├── demo-fixtures.js         # Offline Preview fixtures (generated, test-enforced)
│   └── app.js                   # Desk entry point (vendored into every node)
├── desk-a/  desk-b/  desk-c/    # Standalone GitHub Pages deployable roots
│   ├── index.html               # CSP <meta> generated from desk.config.json
│   ├── desk.config.json         # Host origin, allowed_peers, limits
│   ├── manifest.json            # Public Have / Want / Rules manifest
│   └── vendor/                  # Self-contained copy of engine/ + shared-ui/
├── template-node/               # Blank forkable node for hostels, co-ops, maker groups
│   ├── index.html
│   ├── desk.config.example.json
│   ├── manifest.example.json    # Includes a time_slot example
│   ├── PRIVACY_CHECKLIST.md
│   └── vendor/
├── scripts/
│   ├── sync-vendor.mjs          # Copies engine/ + shared-ui/ into nodes; generates CSP
│   └── dev-server.mjs           # 3 local origins (4101/4102/4103) with realistic CORS
├── tests/
│   └── cycle-clear.test.mjs     # node --test suite (39 tests)
└── README.md
```

## Demo dataset

Three desks, **zero 1-to-1 (2-way) swaps**, exactly **one valid 3-way closed ring**
(`desk-a → desk-b → desk-c → desk-a`):

| Leg | Item | Condition | Overlap (Sat) | Distance |
|---|---|---|---|---|
| `desk-a → desk-b` | Linear Algebra Textbook (5th Ed.) | 3 ≥ 2 ✓ | 180 min ✓ | ~1.0 km ✓ |
| `desk-b → desk-c` | Scientific Calculator (fx-991) | 3 ≥ 2 ✓ | 180 min ✓ | ~0.9 km ✓ |
| `desk-c → desk-a` | Uno Microcontroller Starter Kit | 3 ≥ 2 ✓ | 150 min ✓ | ~1.4 km ✓ |

Desk A also offers a cracked-lid calculator (`a-worn-calc`, condition tier 1).
The candidate edge `desk-a ⇢ desk-c` matches on key but is **rejected strictly on
`condition_tier` (1 < 2)** — the UI shows this as a real blocked edge with a
clickable reason badge, and it does not create a second cycle.

Zone coordinates are **illustrative rounded placeholders** (4 decimal places),
not real locations. `item_type: "time_slot"` (study hours, skill swaps, shift
trades) is supported with the same condition/reliability tier semantics — see
`template-node/manifest.example.json`.

## How it works

1. **Page load** fetches only the host desk's own `desk.config.json` + `manifest.json`
   (`'self'`). Zero cross-origin requests happen automatically.
2. **"Scan Allowed Swap Desks"** queues `allowed_peers` one at a time. Before each
   desk is contacted, a **Consent Card** shows the exact destination URL, allowlist
   source, and what is transmitted. Actions: *Allow & Fetch Once*, *Skip Desk*,
   *Abort Scan*. An **Offline Preview** toggle loads local fixtures instead
   (zero network requests; demo slips are watermarked "DEMO – NOT A REAL SWAP").
3. Fetched manifests pass through `schema-validator.js` (strict allowlist
   validation, `desk_id` consistency check, prototype-pollution rejection).
4. `cycle-clear.js` evaluates every ordered `(giver, receiver)` pair and every
   matching `(have, want)` pair, recording **all five hard checks** per edge
   (`item_match`, `condition_tier`, `pickup_window`, `distance`, `not_blocked`),
   then enumerates simple directed cycles with bounded DFS, canonicalized by
   rotating so the lexicographically smallest `desk_id` is first. Ring identity
   is the rotated **edge_id sequence**, so different item combinations over the
   same desks remain distinct rings.
5. Rings are ranked deterministically: fewest hops → largest bottleneck overlap →
   smallest total distance → lexicographic key. `maxRings` applies *after*
   ranking; a separate search-step ceiling sets `truncated: true` when reached.
6. **"Prepare Commitment Slip (`commit_swap_leg`)"** opens a focus-trapped modal
   requiring two checkboxes + typing `COMMIT`. It computes a SHA-256 Slip
   Reference Code (`LC-XXXX-XXXX`) over a canonical JSON snapshot + random nonce,
   stores the record in `localStorage` (namespaced by `desk_id`), and renders a
   printable meetup slip with paper check-off boxes.

### Constraint precedence

- **Distance:** smallest of all applicable limits wins.
- **Min overlap / min condition:** largest of all applicable minimums wins.
- **Ring length:** smallest `max_hops` among host config and every desk in the ring.
- Private distance/condition/overlap limits apply only to legs involving the
  host desk; blocked desks and excluded keys apply to the whole ring.

### Private local limits

The collapsible **My Private Deal Limits** panel (max distance, min condition,
min overlap, blocked desks, excluded keys) persists in `sessionStorage` by
default, with an explicit opt-in to `localStorage`, plus a "Clear Local Data"
button. *Zero bytes of these limits are ever sent over the network.*

## Security model

- **CSP `<meta>`** in every `index.html`:
  `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:;
  connect-src 'self' <EXACT_ALLOWED_PEER_ORIGINS>; form-action 'none'; base-uri 'none'`
  — no `unsafe-inline`/`unsafe-eval`, no `style` attributes. The `connect-src`
  list is **generated from `desk.config.json`** by `sync-vendor.mjs`; tests fail
  if CSP and config disagree or any `vendor/` copy is stale.
  Note: HTTP-only directives such as `frame-ancestors` cannot be enforced via
  `<meta>` on GitHub Pages — that is a platform limitation, documented here.
- **Fetch hardening:** exact-origin allowlist check *before* the Consent Card and
  *again* before `fetch()`; `credentials: 'omit'`, `referrerPolicy: 'no-referrer'`,
  `redirect: 'error'`, `cache: 'no-store'`; timeout via `AbortController`; byte
  cap enforced by streaming the body (never trusting `Content-Length` alone);
  `Content-Type` must include `application/json` (no extension fallback);
  per-run fetch cap; deduplication by `desk_id` + full manifest URL (never by
  origin alone, since several desks may share one origin).
- **XSS safety:** no `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/
  `eval` anywhere (enforced by a repo-wide test). All UI is built with
  `createElement`/`createElementNS`/`textContent`/`setAttribute`.
- **Honest metadata disclosure:** every Consent Card states that while LoopClear
  sends zero form/personal data, a browser `GET` still exposes normal network
  metadata (IP address, user-agent) to the target static host.
- **Storage namespacing:** all browser storage keys are namespaced by `desk_id`.
  Desks sharing one origin can still read each other's storage — treat
  same-origin desks as mutually trusting.

## Honest limits (read before relying on LoopClear)

| Limitation | What it means |
|---|---|
| **No global locking** | A static GitHub Pages site cannot lock an item or prevent double-booking across hosts. `commit_swap_leg` is a **local commitment record + printable slip**, not escrow, not a contract, not a reservation. It can be erased by clearing browser data. |
| **Race conditions** | Two visitors can commit the same leg independently. Always confirm every leg **out-of-band** before traveling. |
| **IP exposure on fetch** | Consenting to a fetch reveals your IP/user-agent to that static host (e.g. GitHub Pages). |
| **Malicious peer data** | Peer manifests are untrusted: strict schema validation, no code execution from peer data, `desk_id` must match the allowlist entry. |
| **XSS defense** | CSP + no raw-HTML injection + `textContent`-only rendering. Still, treat all peer text as hostile. |
| **Out-of-band verification** | Inspect item condition at meetup; use the paper check-off boxes on the slip. |
| **Meetup safety** | Meet in a well-lit public daytime location, consider bringing a friend, exchange zero cash/deposits, pause if anyone withdraws, never share home addresses or ID numbers in manifests. |

## Deploying to GitHub Pages

Each desk folder is a standalone deployable root. For each desk:

1. Create a GitHub repository (e.g. `desk-a`) and push **only that desk's folder
   contents** (or push the whole repo and set the Pages source to the subfolder
   via a branch — simplest: one repo per desk).
2. In the repo: **Settings → Pages → Build and deployment → Source:
   "Deploy from a branch"**, branch `main`, folder `/ (root)`.
3. Before pushing, run `node scripts/sync-vendor.mjs` (production mode) so CSP
   and `vendor/` match your config.
4. Update `desk.config.json` `allowed_peers` origins to the real
   `https://<user>.github.io` origins of the other desks, then re-run
   `node scripts/sync-vendor.mjs` so the CSP `connect-src` follows.
   > **Assumption in this demo:** the GitHub username is `apidemo495`, so desks
   > live at `https://apidemo495.github.io/desk-a/` etc. (shared origin, repo
   > prefix in `manifest_path`). Change the `PRODUCTION_ORIGINS` map in
   > `scripts/sync-vendor.mjs` if you fork under a different username.
5. Run `node --test` and `node scripts/sync-vendor.mjs --check` — both must pass.

To start your own desk, copy `template-node/`, rename the `*.example.json`
files, fill in your manifest, and complete `template-node/PRIVACY_CHECKLIST.md`.

## Commands reference

| Command | Purpose |
|---|---|
| `node --test` | Run the full test suite (39 tests) |
| `node scripts/sync-vendor.mjs` | Sync `vendor/` + regenerate CSP (production) |
| `node scripts/sync-vendor.mjs --mode=development` | Point configs/CSP at `127.0.0.1:4101–4103` |
| `node scripts/sync-vendor.mjs --check` | Verify vendor freshness + CSP/config agreement |
| `node scripts/dev-server.mjs` | Serve desk-a/b/c on 4101/4102/4103 with dev CORS |
