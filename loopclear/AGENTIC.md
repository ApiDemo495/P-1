# The agent layer: turning three desk pages into agent sites

This folder's three desk pages publish an **agent network** each, in the format the Open Agentic
Web Challenge's [worldwide agentic web MVP spec](https://github.com/cognizant-ai-labs/agentic-web)
defines, and they are wired to each other: desk A's assistant can ask desk B's network, and desk B's
can be asked. Everything still runs with no server — a network is a published JSON file, and each
caller's own browser runs it on that caller's key, model and limits.

```
loopclear/
├── agentic/
│   ├── runtime/            the reference browser runtime, vendored unmodified (Apache 2.0,
│   │                       from nsdeploy commit 53a787c: see agentic/runtime/README.md)
│   ├── runtime-checksums.json  sha256 of all 60 vendored files; a test proves none was edited
│   ├── scripts/            build_network.mjs, serve_site.mjs, check_partner.mjs (from the skill)
│   ├── templates/          the skill's templates, kept as upstream wrote them
│   ├── src/                OURS: site actions, assistant mount, bridge reads, templates
│   └── sites.json          one entry per desk: network name, label, published base URL
├── DEMO.md             the under-two-minute demo script (own voice, no third-party marks)
├── SUBMISSION.md       entry checklist: what is done, what a human must still check
├── sites/                  the published agentified sites (built; committed, so Pages needs no build)
│   ├── desk-a/ … desk-c/   index.html, agent-manifest.json, <network>.hocon, <network>.network.json,
│   │                       links.json, site-actions.js, site.js, assistant.css, bridge/, runtime/,
│   │                       vendor/, .well-known/, agent-mcp.json
│   ├── _headers            GitHub Pages CORS rules for the three public files, and only those
│   └── index.html          landing page for the published root
├── engine/peer-fetch.js    the hardened peer fetch, now shared by the page and the bridge
└── scripts/build-agentic.mjs, scripts/serve-agentic.mjs
```

## Commands

```bash
node scripts/build-agentic.mjs --check      # regenerate sites/ and run the skill's network checks
node scripts/build-agentic.mjs \
  --base-url "https://<user>.github.io/<repo>/loopclear/sites/{desk}"   # publish under a path prefix
node scripts/serve-agentic.mjs --port 8080  # serve sites/ with the same headers Pages will send
node --test tests/agent-layer.test.mjs      # 26 tests that execute the actions, dialogs and bridge
npm run self-check                            # the organizers' conformance checker, per desk
```

`npm run self-check` starts the local static server, finds a checkout of `agentic-web` (or take
`--tool <path>`), runs the organizers' checker for every built desk, and fails on any FAIL. It uses a
Chrome/Chromium binary for the page check when one is on `PATH`; with none it runs files and structure
and prints, rather than hiding, that the page half did not run. Two ways it could report a clean site
it never looked at — a bad `--tool` falling back to another copy, and a run that produced no results —
are each caught by a test. Node 22 or newer.

```bash
npm run self-check                                # every desk in sites/
npm run self-check -- --tool /path/to/agentic-web/conformance
node conformance/check_site.mjs https://<your-host>/desk-a/    # the real gate, once deployed
```

Submit the URL of **one desk** (`/desk-a/`), not the repository root: the root is a plain landing
page with no manifest of its own, by design, because a root manifest would point at page state that
the root page does not have.

## Retargeting the deployment

`agentic/sites.json` holds one `base` per desk — where that desk page is really served, origin plus
path, no trailing slash. Everything public is derived from it: the manifest's `site.url`, the network
URL in `links.json`, the front agent's partner tools, `link_labels`, the page CSP's peer origins, and
the paths in `sites/_headers`. Change the **host** and the build refuses to run, because each desk's
own `desk.config.json` allowlist would then disagree with the published network — update
`allowed_peers[].origin` in the three configs too, and nothing else. Change only the **path** (a
project Pages site serves under `/<repo>/`) and one flag is enough:

```bash
node scripts/build-agentic.mjs --base-url "https://<user>.github.io/<repo>/loopclear/sites/{desk}"
```

Use `--out <dir>` to build somewhere other than `sites/` when you want to look at the result first.

Two files still name the placeholder host and are **not** rewritten, because neither is fetched:
`shared-ui/demo-fixtures.js` (the Offline Preview data, which the page refuses to send anywhere) and
`agentic/runtime-checksums.json`'s `source` line. Fix the first by hand if you want the sample legs to
read true on camera; `node scripts/runtime-checksums.mjs` is a claim about upstream provenance, not a
URL your site uses.

## What each requirement is

| Requirement | Where it lives |
| --- | --- |
| Conforming JSON describing the agent network | `sites/desk-a/loopclear_desk_a.network.json`, authored as `<network>.hocon` |
| How to run it in a browser | `sites/desk-a/runtime/` (the reference runtime) + `agent-manifest.json` |
| Interface for users and agents | the assistant section in `index.html` (chat, agent panel, BYOK settings) and the published network for other agents |
| Configure the LLM / bring your own key | the runtime's settings panel; `llm_router` in the manifest names the default, `direct_byok: true` |
| Network interacts with the website | seven site actions in `site-actions.js`, registered through the page's own functions |
| Calls other agentic websites | the front agent's two partner tools, gated by a consent card per origin |
| Is called by other agentic websites | `bridge/action-bridge.html` + `bridge/bridge-actions.js`, with `_headers` CORS |
| `links.json` | `sites/desk-a/links.json`, symbolic names for the two partner networks |

## The design, in one paragraph

A desk's network has two agents. The front agent reads the page, can run the page's own
consent-gated scan, and can ask another desk's network. The second agent, `…_checker`, cannot see the
chat: it gets a ring id and the visitor's actual question, reads the ring back from the deterministic
rule engine, and returns a verdict of its own that the front agent must pass on even when it
disagrees. That is the part of the site where a model is most likely to be agreeable about a plan
that involves other people's belongings, so it is the part that got a second agent instead of a
longer prompt.

Seven actions, and the effect is chosen by what happens to the visitor:

| Action | Effect | Why |
| --- | --- | --- |
| `get_desk_state` | read | returns published facts, current scan, commitments, private limits, and a version |
| `find_ring_for_item` | read | answers "can this item reach me at all" from data already in the page: no request, no card |
| `explain_ring` | read | the engine's own legs, windows, distance, trade-offs, and refusal reasons |
| `run_ring_scan` | write | it contacts other desks' sites, so it must not be an invisible read |
| `set_private_limits` | write | browser-local filters, reversible on the page |
| `commit_ring` | irreversible | writes a slip the visitor may act on; refused if the ring is already recorded or the version moved |
| `clear_local_data` | irreversible | deletes the visitor's own records, which nothing else holds |

`commit_ring` and `clear_local_data` get this page's own confirmation dialog from `site.js`, built
from the site's own read-only functions — the dialog shows the real leg table, the meetup window and
"stored in this browser only", and it refuses before opening when the ring does not exist, the
version is stale, or the ring is already recorded. Nothing about a person passes through the model:
the slip is keyed by ring id, and the visitor types nothing.

What a partner may ask is deliberately smaller: `bridge/bridge-actions.js` shares two **reads** and
no writes. It imports the rule engine and the hardened peer fetch, never the page module, because a
frame has no page. It therefore cannot see, leak, or accidentally apply a visitor's private limits —
and a partner that asks for rings gets an answer computed under the desk's *published* rules,
labelled as such. If one allowed peer fails to answer, the bridge refuses instead of returning a
plausible ring derived from half the graph.

Private context is deny-by-default: the network names exactly one field, `swap_interest`, that may
cross a desk boundary. Ring ids, commitments, limits and blocked desks stop at this page.

## Why a campus, and why this is not a shop

The reference examples for agentified sites are shops and booking sites: they have a server, a catalogue
and a payment, so the agent's job is to fill a form. LoopClear has no backend by construction — the
whole point is that three student desks with nothing but a GitHub Pages folder can coordinate without
a platform taking a cut or holding their data. That makes it the harder and more honest case for an
agent network: the coordination *is* the cross-site problem, there is no authoritative server to
resolve it, and the only thing a desk can do about another desk is ask its published network. The
interesting question is not "can an agent book a room" but "can an agent find a 3-cycle between three
sites owned by three people, tell the user honestly that it cannot stop a no-show, and refuse to send
one user's data to another site". The answer here is yes, and the answer to the second part is that it
refuses on purpose.

## Verified, and not verified

Verified by `tests/agent-layer.test.mjs`, executed rather than asserted from text:

- the published network validates in the reference runtime, and `front_man` is its front agent;
- every `website_*` tool in the network is an action the module registers and the manifest lists;
- partner URLs, `link_labels`, and the page's own `allowed_peers` are one list, not three;
- the CSP the build writes lets the assistant work (peer frames, workers, BYOK origins) without
  `unsafe-eval` or `unsafe-inline`;
- `_headers` opens cross-origin reads for exactly the three public files per desk — manifest, network,
  `links.json` — and nothing else: there is no rule over a whole tree, no credentials, and no file that
  could ever hold personal data;
- an agent's scan queues the same consent cards as the button, fetches no peer before its card is
  answered, and one request per allowed desk after it;
- `commit_ring` refuses a stale version and a duplicate, writes nothing when the visitor declines,
  and produces the same `LC-xxxx-xxxx` reference as the button;
- the bridge answers published facts with no commitments and no private limits, computes rings with
  this desk's own engine, and fails closed when a peer does not answer;
- the mounted assistant offers the four slots the runtime renders into, and the shipped runtime still
  defines the controls the organizers' page check drives (`#ns-input`, `#ns-send`, `#ns-key`,
  `#ns-apply`) — so the check has something to type into;
- a desk published under a path prefix keeps every published path together: the manifest's
  `site.url`, the partner URLs in `links.json`, the `_headers` rules and the page's CSP (which names
  origins only — a CSP source with a path in it is invalid and would block the page's own frames);
- no published file contains a key or an unfilled placeholder; `sites/` on disk equals what the build
  produces; and `agentic/runtime`, `agentic/scripts` and `agentic/templates` each still match the
  checksums recorded when they were vendored, so the demo runs the organizers' own code.

**Not verified here, and still to be checked by a human or by the organizers' page check:**

- The full page check (`check_site.mjs` without `--files-only`) needs a Chrome/Chromium binary. This
  sandbox has Node 22 and no browser, so `page.runs`, `page.model`, `page.grounded`, `page.asks` and
  `page.key` have not been executed. Run it once after deploying; it is one command.
- Real cross-origin behaviour: the sample desks are published under one GitHub Pages origin, so a
  partner call is same-origin in the demo and gets no consent card from the runtime (the page's own
  scan cards still do), which also means the checker's `page.asks` result cannot pass there. The build
  says so on every run — look for the `NOTE:` line. Deploying any desk to a second host — a different
  `<user>.github.io`, a Netlify or Cloudflare Pages site — exercises that boundary for real. The local
  three-port dev server (`npm run dev`) does too, since a port is part of an origin.
- CSS and layout at 360 px, 768 px and desktop widths inside the assistant panels; paper output of a
  printed slip; focus rings; the visual effect of `prefers-reduced-motion`.
- A live model. The BYOK path is wired and its refusal without a key is the runtime's, but no call to
  a provider has been made from this sandbox.
- The item pool is three desks and three items, by design: the sample graph is small enough to check
  by hand. A real campus needs a canonical-key registry, which does not exist here.

## Limits inherited from the reference runtime

These come from the upstream skill's own list of known limits, restated because they apply to this
site and a judge will hit them:

- A `write` action runs without a dialog, which the spec says should not happen for a change the
  visitor did not confirm. `run_ring_scan` is a write, so the runtime shows no dialog for it — the
  consent cards it triggers per peer origin are the page's own, and they do appear.
- At most four partner calls per visitor message, and one per partner network.
- On a loopback origin the runtime stores the visitor key in a cookie that any local site can read.
  Use https for anything real, which is also what the checker requires.
