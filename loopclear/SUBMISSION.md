# Submission notes

Everything here is for the entrant to review, correct and file. Placeholders are marked
**[you]**; nothing in this file should be pasted into the entry form until those are filled in.

## What must be submitted

| Required by the rules | Status |
| --- | --- |
| A conforming `.json` describing an agent network and its capabilities | Built: `sites/desk-{a,b,c}/<network>.network.json`, authored as HOCON |
| A runtime file that runs the network in the browser | Vendored reference runtime inside every desk folder |
| An interface for users or agents | The assistant section on each desk page, plus the published network for callers |
| Optional LLM / key configuration interface | The runtime's settings panel; BYOK, `direct_byok: true` in the manifest |
| Interacts with the website; calls / is called by other agentic websites | Seven page actions; two partner tools out; two shared reads in, through the bridge |
| Text description | Draft below |
| Public YouTube demo, under 2 min, own voice | Scripted in [DEMO.md](DEMO.md); **[you] record it** |
| Screenshots | List below; **[you] capture them** — this sandbox has no browser |
| Otari account email + one problem faced, if used | **[you]** — see the candidates below |

**Submit one desk's URL, not the repository root** — `bash scripts/submit-desk.sh` prints the URL the
build publishes and checks it through the organizers' checker. The root of `sites/` is a plain landing page with
no manifest of its own, on purpose: a root manifest would describe page state the root page does not
have. Submit `https://<host>/<path>/desk-a/`.

## Entry description (draft, ~150 words)

> LoopClear is a campus tool for circular swaps between independently hosted student desks — A gives
> to B, B to C, C back to A — with no backend, no accounts and no payments. Each desk is a folder of
> static files. Rather than route everyone through a platform, each desk publishes an agent network:
> a manifest, a HOCON network definition and `links.json`, and a browser runtime that lets a visitor
> run *another* desk's published network with their own key and their own limits. Seven site actions
> wrap the deterministic ring engine, so the assistant's numbers come from the site's rules and not
> from a model's memory. Two of them are irreversible and get the page's own review dialog, because
> the runtime, not the model, owns confirmation. A second agent that cannot see the chat verifies
> every ring before it is recommended. Inbound, a desk shares two reads and no writes, and refuses
> rather than answer from a partial view of the graph. Nothing stops a no-show, and the assistant
> says so.

## Screenshots to capture

1. Three desks open side by side, one ring highlighted on each — the "no backend" claim made visible.
2. A consent card naming the peer origin, before any request goes out.
3. The closed-ring graph with the meetup window and the trade-off panel.
4. The assistant answering with the agent panel open: tool names, the peer origin, the router.
5. The `commit_ring` review dialog, including "stored in this browser only" and the two checkboxes.
6. The printed or previewed slip with its `LC-xxxx-xxxx` reference.
7. The refusal when asked to guarantee a no-show, or asked for a payment.
8. `node conformance/check_site.mjs <url>` output, showing FAIL=0.

## The one problem faced (candidates, if Otari is used)

Pick whichever is true once you have actually run it, and shorten to your own words. These are the
three that cost real time in this conversion — none of them is about the model being wrong:

- **Consent cannot be exercised on one host.** With all three desks published under one GitHub Pages
  origin, a partner call is same-origin, so the runtime's approval gate never fires. Detected by
  reading the checker's own source; the build now prints a `NOTE:` saying so. The fix is a deployment
  choice — one desk on a second host — not a code change.
- **The instruction budget is measured after expansion.** The router's instructions must stay under
  5,000 characters once the runtime substitutes its rule blocks, and the partner tool names are
  derived from the published URL path — so moving to a path-prefixed Pages URL (`/<repo>/…`) pushed it
  over the limit without a single word of my instructions changing. Fixed by shortening the site's own
  instruction blocks and proving it with a build at a prefixed base.
- **A placeholder that no build step noticed.** The bridge template used `__CALLER_ORIGINS__`, which
  the leftover-token scan did not detect (it only matched `<snake_case>`), so the published bridge
  shipped a bare identifier and threw on import. The scan now rejects any `__[A-Z_]+__` token as well.

## Before you submit — human checks

- [ ] `agentic/sites.json` holds the real deployed URLs, and `sites/` was rebuilt and committed.
- [ ] `node conformance/check_site.mjs <live desk URL> --chrome <path>` run with a real browser: FAIL=0,
      and the page results (`page.runs`, `page.model`, `page.grounded`, `page.asks`, `page.key`) recorded.
      This has **not** been run anywhere yet — no browser was available in the development sandbox, and the
      Pages host is unreachable from it. `bash scripts/submit-desk.sh` prints the URL to check and refuses
      any other; `npm run self-check` uses `CHROME_PATH` (or a Chrome on `PATH`) for the page half.
- [ ] Know which of those two results comes from a live provider: the tool loop itself is executed by
      `npm test` against a scripted OpenAI-compatible endpoint (SSE in, this page's action run, grounded
      answer out, key confined to the one router), so what a browser adds is a real provider's answer and
      the rendering around it. See the not-verified list in `AGENTIC.md`.
- [ ] `npm start` brings the entry up by itself and prints what it verified: `sites/` served the way
      Pages will serve it, the three-origin harness, the public manifest readable cross-origin with
      `no-store`, and the desk's private module **not** readable cross-origin. It exits non-zero if any
      of that is untrue, and `npm start -- --once` checks without staying up. It renders nothing, so it
      proves no layout and no page behaviour — those still need a browser.
- [ ] `npm test` → 146 passing, `node scripts/build-agentic.mjs --check` → no WARNING/ERROR, and
      `npm run self-check` → 3/3 desks clean (files and structure; the page half needs Chrome).
- [ ] `bash scripts/deploy-pages.sh --dry-run` (in `loopclear/`) shows the repository, branch, folder
      and desk base URL it derives; running it without `--dry-run` rebuilds `sites/` for that host,
      enables Pages for `loopclear/sites` as the site root, waits for the build, then curls the live
      desk URL and fails if `_headers` did not take effect. It cannot be run to completion in the
      development sandbox: the token there has no Pages permission (`POST repos/ApiDemo495/P-1/pages`
      → 403 "Resource not accessible by integration", `GET` the same path → 404 meaning Pages is simply
      not enabled yet), and `*.github.io` is unreachable from it. Its five outcomes — refused credential,
      build still queued, build errored, header missing, private file exposed — are each executed in
      `npm test` against a stubbed API.
- [ ] Decided which Pages shape you are publishing, and `_headers` written where Pages reads it: a
      project site published from the repository root does **not** read `loopclear/sites/_headers`.
      Verified on the live host with `curl -I` for one public file (header present) and one private
      file (header absent).
- [ ] Layout at 360 px, 768 px and desktop; keyboard-only walk-through; printed slip on paper.
- [ ] YouTube video public, under 2:00, your own voice, tested in an incognito window.
- [ ] Repository README, `AGENTIC.md` (design + limits) and this file reviewed for claims you do not
      want to be held to.
