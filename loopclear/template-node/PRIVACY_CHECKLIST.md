# LoopClear — Pre-Publish Privacy & Safety Checklist

Work through every box before pushing a desk to GitHub Pages. Anything unchecked is a
reason not to publish.

## 1. Raw personal data — never publish

- [ ] No home address, hostel room number, floor, or building name in `manifest.json`.
- [ ] `zone.label` is a coarse public place name ("Central Library Steps"), not a doorway.
- [ ] `zone.lat` / `zone.lon` are rounded to **at most 2–3 decimal places** (~1 km / ~100 m).
      Four or more decimals can identify a single building; the validator warns above 4.
- [ ] No phone numbers, personal email addresses, student IDs, or government IDs.
- [ ] `public_contact_hint` points at a handle you intend to be public (campus board,
      club account), not a private DM inbox.
- [ ] Item titles and notes contain no "pickup at my flat" style location details.
- [ ] Photos are not embedded as data URIs with EXIF GPS intact (strip metadata first).

## 2. Config integrity

- [ ] `desk_id` in `desk.config.json` matches `desk_id` in `manifest.json` and the
      `<meta name="loopclear-desk-id">` tag in `index.html`.
- [ ] Every `allowed_peers[].origin` is an exact `https://` origin: no path, no query,
      no trailing slash, no credentials.
- [ ] Every `manifest_path` starts with `/`, contains no `..`, and ends in `.json`.
      Remember `manifest_path` includes the repository prefix
      (`/repo-name/desk-b/manifest.json`), so several desks may share one origin.
- [ ] No `http://127.0.0.1:*` or `http://localhost:*` peers remain from local testing.
- [ ] `limits` are inside the documented clamps (max_hops 2–6, max_peers_per_run ≤ 12,
      fetch_timeout_ms ≤ 15000, max_manifest_bytes ≤ 262144, min_overlap_minutes 15–720).
- [ ] No secrets, tokens, or API keys anywhere in the repository.

## 3. Vendored code

- [ ] Ran `node scripts/sync-vendor.mjs` after the last edit to `engine/` or `shared-ui/`.
- [ ] Ran `node --test tests/cycle-clear.test.mjs` — including the two guard tests that
      fail if a `vendor/` copy is stale or the CSP disagrees with `desk.config.json`.
- [ ] CSP `connect-src` in `index.html` lists only `'self'` plus the peer origins you
      actually intend to fetch. Re-run sync-vendor in **prod** mode before publishing
      (dev mode injects the local harness origins).
- [ ] No inline `<script>` or `<style>` blocks and no `style=` attributes were added —
      they would be blocked by the CSP.

## 4. Honest expectations

- [ ] You understand a static site cannot lock an item: **double-booking is possible**
      across independently hosted desks.
- [ ] `commit_swap_leg` is a local record + printable slip in *your* browser. It is not a
      reservation, not escrow, and not a contract. Clearing browser data erases it.
- [ ] Every leg will be confirmed out-of-band with the other host before anyone travels.
- [ ] Meetups happen in a well-lit public daytime location; no cash, no deposits.

## 5. Agent layer (optional — only if you publish `agent-manifest.json`)

A published agent network is a **second public surface**: other people's browsers fetch these files
and run them, so the rules above apply to them too. `loopclear/sites/` is built from a desk folder by
`npm run build:agentic`; details in `AGENTIC.md`.

- [ ] `agent-manifest.json`, `<network>.hocon`, `<network>.network.json`, `links.json` and the runtime
      folder all exist in the published folder (a test resolves every reference the page makes).
- [ ] The manifest's `site.url`, the HOCON's partner URLs, and the page's `allowed_peers` are one list
      generated from one source — not three lists that can drift apart.
- [ ] `actions.agentTools` lists only actions the module really registers, and no action that writes
      can be called by a partner: `bridge/bridge-actions.js` shares reads, and the page's own scan and
      commitment stay on the page.
- [ ] `sly_data` passes one named field, or nothing. A visitor's private limits, commitments, name,
      email and messages are never sent to a partner.
- [ ] No confirmation dialog or review screen claims "nothing is sent". Say what is sent, and where.
- [ ] `_headers` (or your host's CORS rules) opens a cross-origin read for **only** the files that are
      public by design: the manifest, the network file, and `links.json`. A wildcard origin is fine for
      exactly those, because they carry no personal data and the request sends no credentials — so
      never add `Credentials`, and never write a rule over a whole tree. If you publish a second desk
      under one host, give each desk its own rules.
- [ ] The `llm_router` in the manifest is the router visitors are told about in the settings panel,
      and `byok_router: true`. The published files must not contain a key — not in the manifest, the
      network, the prompts, the CSS, or a test fixture.
- [ ] Irreversible actions are marked `irreversible: true` and show a dialog built from the site's own
      read-only functions, so the visitor sees the real leg table before anything is written.
- [ ] The bridge answers a peer that fails to respond with a refusal, never with a partial answer that
      looks complete.
- [ ] If the desk is served under a path (a project Pages site is: `https://<user>.github.io/<repo>/…`),
      rebuild with `--base-url` so the `_headers` rules carry that path. A rule written for `/desk-a/…`
      never matches, and every partner read then fails as a CORS error that looks like a broken peer.
- [ ] Know which shape you are publishing. GitHub Pages applies `_headers` at the root of the folder it
      publishes: if you publish `loopclear/sites/` itself, the rules in `sites/_headers` apply; if you
      publish the repository root, they must also be at the repository root (`--headers-to .`), or the
      public files come back with no CORS header at all and every partner call looks like a broken peer.
- [ ] If all your desks share one host, note that a partner call is same-origin: no consent card from
      the runtime appears, and the self-check's `page.asks` result cannot pass. The build prints a
      `NOTE:` about this. Put one desk on a second host to test the boundary you are claiming.
- [ ] Run `node conformance/check_site.mjs <your url>` — the organizers' self-check, the same one the
      judges run. Without a browser it only checks files and structure, so run it somewhere with Chrome
      before you submit, not only in a sandbox.

## 6. Publish

- [ ] GitHub: `Settings → Pages → Build and deployment → Source: Deploy from a branch`,
      branch `main`, folder `/ (root)`.
- [ ] After the first deployment, visit the live URL and load once with **hard refresh**
      (GitHub Pages can cache for up to ~10 minutes; `Cache-Control` cannot be set on
      Pages, so stale manifests are a real possibility).
- [ ] Ask each peer host to add *your* origin to *their* `allowed_peers` — consent cards
      show `Untrusted peer_hint — BLOCKED` until they do.
- [ ] Re-run the privacy checklist after every manifest edit.
