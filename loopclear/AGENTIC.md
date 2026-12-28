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
└── scripts/  build-agentic.mjs, serve-agentic.mjs, autostart.mjs, submit-desk.sh,
                        keep-up.sh, deploy-pages.sh, self-check.mjs
```

## Commands

```bash
node scripts/build-agentic.mjs --check      # regenerate sites/ and run the skill's network checks
node scripts/build-agentic.mjs \
  --base-url "https://<user>.github.io/<repo>/loopclear/sites/{desk}"   # publish under a path prefix
node scripts/serve-agentic.mjs --port 8080  # serve sites/ with the same headers Pages will send
node --test tests/agent-layer.test.mjs      # 33 tests: actions, dialogs, bridge, a
#                                       whole model turn against a scripted provider
npm run self-check                            # the organizers' conformance checker, per desk
npm start                                     # rebuild, serve both shapes, verify, print the URLs
```

`npm run self-check` starts the local static server, finds a checkout of `agentic-web` (or take
`--tool <path>`), runs the organizers' checker for every built desk, and fails on any FAIL. It uses a
Chrome/Chromium binary for the page check when one is on `PATH` or `CHROME_PATH` points at it; with
neither it runs files and structure
and prints, rather than hiding, that the page half did not run. Two ways it could report a clean site
it never looked at — a bad `--tool` falling back to another copy, and a run that produced no results —
are each caught by a test. Node 22 or newer.

Autostart is the same sequence, one command, and it reports what it saw:

```bash
npm start                    # or: npm start -- --once   (check, report, exit)
```

It rebuilds `sites/` from the templates and desk config, serves that folder the way GitHub Pages will
(applying `sites/_headers`), serves the three-origin harness so a consent card can appear at all, then
reads **both** back over real sockets and asserts the two facts the deployment hangs on: the published
manifest answers 200 with `access-control-allow-origin: *` and `cache-control: no-store`, and the desk's
own `site-actions.js` answers 200 *without* a cross-origin read header. It prints the URLs in the host
form the sandbox serves them under, prints the one URL to submit, runs the suite in the background, and
exits non-zero if any desk did not behave. `--probe` is the same reading without the starting: it
builds nothing, binds nothing and spawns nothing, so `scripts/keep-up.sh` can call it every twenty
seconds and, when a desk has stopped answering as published, start autostart again — which is what makes
"it autostarts" survive a machine that sleeps, restarts or loses a process. Both watchdog behaviours are
executed in the suite, including the failure paths. Re-running it is safe: a port already answering with this
server's own signature is reused, not fought over. What it proves stops at the bytes on the wire — it
renders nothing, so layout, focus and the assistant's send button stay browser-side.

```bash
npm run self-check                                # every desk in sites/
npm run self-check -- --tool /path/to/agentic-web/conformance
node conformance/check_site.mjs https://<your-host>/desk-a/    # the real gate, once deployed
```

Submit the URL of **one desk** (`/desk-a/`), not the repository root: the root is a plain landing
page with no manifest of its own, by design, because a root manifest would point at page state that
the root page does not have. That URL is not a free choice either — it has to be the folder the
manifest's own `site.url` names, so the build prints it:

```bash
bash scripts/submit-desk.sh                     # the desk URLs this build publishes
bash scripts/submit-desk.sh <url>               # files and structure, through the organizers' checker
bash scripts/submit-desk.sh <url> --chrome <absolute path to chrome>   # and the page half
bash scripts/submit-desk.sh --chrome <absolute path to chrome>        # every desk, served on loopback
```

The wrapper reads each `site.url`, refuses a URL it does not publish, and calls the checker the way that
checker actually works: `--chrome` for the binary, `--local-site` only for a loopback URL, and never
together with `--files-only` (the checker rejects that pair). `--files-only` always exits non-zero,
because it deliberately did not read the page, so the script decides on the reported checks instead of
the status code — and a run that reported nothing is a failure, not a pass. A URL that is not published
yet fails, and says so: nothing in a checkout can make an unpublished host answer.

## Retargeting the deployment

`agentic/sites.json` holds one `base` per desk — where that desk page is really served, origin plus
path, no trailing slash. Everything public is derived from it: the manifest's `site.url`, the network
URL in `links.json`, the front agent's partner tools, `link_labels`, the page CSP's peer origins, and
the paths in `sites/_headers`. Change the **host** and the build refuses to run, because each desk's
own `desk.config.json` allowlist would then disagree with the published network — update
`allowed_peers[].origin` in the three configs too, and nothing else. Change only the **path** (a
project Pages site serves under `/<repo>/`) and one flag is enough:

```bash
# Shape 1 - publish loopclear/sites/ itself as the Pages folder (URLs .../<repo>/desk-a/):
node scripts/build-agentic.mjs --base-url "https://<user>.github.io/<repo>/{desk}"

# Shape 2 - publish the repository root (URLs .../<repo>/loopclear/sites/desk-a/), and tell the build
# where Pages reads its header file, because nothing reads a _headers buried below the publish root:
node scripts/build-agentic.mjs --base-url "https://<user>.github.io/<repo>/loopclear/sites/{desk}" \
  --headers-to .
```

The build prints a `NOTE:` naming the shape it thinks you are in, and refuses to stay quiet about
shape 2 without `--headers-to`. `scripts/serve-agentic.mjs --root <dir>` serves either shape locally,
and a test runs shape 2 over real http to confirm the manifest arrives with
`Access-Control-Allow-Origin: *` while `site-actions.js` does not.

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
- **the vendored runtime really boots into the mount**: the test imports the published `site.js` with the
  runtime-only DOM exemption open, waits for the mount, and requires `#ns-input`, `#ns-send`, `#ns-key`
  and `#ns-apply` to exist, the message box to take text, the runtime's stylesheet to reach
  `document.head`, and the status line to ask for a provider key instead of pretending it is connected.
  Before that test, the harness was throwing inside the runtime's first import and `site.js` was catching
  it as designed — so every earlier assertion about "the mounted assistant" passed with nothing mounted;
  It goes on to press send with no key configured and requires that nothing ran: the text stays in the
  box, no turn indicator appears, and no invented answer shows up in the transcript (spec §4 wants a
  missing key to stop with a clear setup error). Deleting that gate from the published runtime makes this
  test fail, which is how it was checked that the assertions are not vacuous;
- **a complete model turn, against a scripted provider**: the runtime reads the published manifest,
  imports the published `actions.module` by its https URL (a test-only resolve hook maps that origin onto
  `sites/`, because `node --test` cannot import an https module), is sent the published tool list, answers
  with a streamed `tool_calls` chunk, runs `website_get_desk_state` against the live page module, feeds the
  page's own JSON back to the model, and closes with the provider's sentence — which arrives in the event
  stream and in the trace as two real, non-mock model calls. Asserted on the way out: the tool list carries
  this page's seven actions *and* both partner tools, `userRouter` is the visitor's router with `mock:
  false`, every model request went to that one base URL, no `Authorization` header and no key appear in any
  request to a desk origin, and the trace holds no key. That is spec §6 interop check 5 ("the peer never
  gets the key") and the grounded-answer half of check 3, executed. What this test does **not** do is run a
  partner's network: the partner leg is fetched and executed by the real-http tests above (a served folder,
  a real socket, the manifest's CORS shape) and by the bridge tests, but a model turn that ends inside
  another desk's network has not been executed anywhere, and a real provider has never been called;
- a desk published under a path prefix keeps every published path together: the manifest's
  `site.url`, the partner URLs in `links.json`, the `_headers` rules and the page's CSP (which names
  origins only — a CSP source with a path in it is invalid and would block the page's own frames);
- no published file contains a key or an unfilled placeholder; `sites/` on disk equals what the build
  produces; and `agentic/runtime`, `agentic/scripts` and `agentic/templates` each still match the
  checksums recorded when they were vendored, so the demo runs the organizers' own code.

**Not verified here, and still to be checked by a human or by the organizers' page check:**

- The full page check (`check_site.mjs` without `--files-only`) needs a Chrome/Chromium binary, which
  no browser download in this sandbox can supply. What *is* now executed instead of assumed is the part
  that check mostly measures: the runtime boots, renders the chat box, the send button, the key field
  and the settings panel, and asks for a key when there is none; and a full tool loop against a
  scripted provider, with the published actions and the visitor's router, has been executed. What a
  browser still has to settle is rendering and interaction — layout, visible focus, the page's own
  send button, `page.asks` for a genuinely cross-origin partner — plus whatever the checker decides
  about the live page. Run `npm run self-check` where Chrome exists, and against the deployed URL
  once it is live.
- Real cross-origin behaviour: the sample desks are published under one GitHub Pages origin, so a
  partner call is same-origin in the demo and gets no consent card from the runtime (the page's own
  scan cards still do), which also means the checker's `page.asks` result cannot pass there. The build
  says so on every run — look for the `NOTE:` line. Deploying any desk to a second host — a different
  `<user>.github.io`, a Netlify or Cloudflare Pages site — exercises that boundary for real. The local
  three-port dev server (`npm run dev`) does too, since a port is part of an origin.
- CSS and layout at 360 px, 768 px and desktop widths inside the assistant panels; paper output of a
  printed slip; focus rings; the visual effect of `prefers-reduced-motion`.
- A live provider. A turn has been run against a scripted OpenAI-compatible endpoint — SSE in, tool
  loop, grounded answer, key isolation — which exercises the runtime, the published network and
  this page together. No request ever left this sandbox to a real provider, so a live provider's
  error shapes, rate limits, and its acceptance of the model named in the manifest remain untested.
- The item pool is three desks and three items, by design: the sample graph is small enough to check
  by hand. A real campus needs a canonical-key registry, which does not exist here.

The harness grew exactly what the runtime needed and nothing more: `document.URL` (the published folder the
page derives its asset paths from), `element.parentElement`, and `scrollTop` / `scrollHeight` /
`getBoundingClientRect` — the last group deliberately reporting **zeros**, because this harness lays nothing
out and inventing sizes would be worse than admitting it. That is also why layout stays on the not-verified
list: a page can be proven to *work* here and still be wrong on a phone.

One of the fixes that took was in our own code: `site.js` now takes the published folder from the page's
address instead of from `import.meta.url`. In a browser those are the same folder, and only the page's
address is right in general — the runtime refuses to load an actions module that does not belong to the
manifest's origin, which is the check that caught the difference.

### How the runtime may touch the DOM in tests, and nothing else may

The harness bans `innerHTML`, `outerHTML`, `insertAdjacentHTML` and `.style`, because this project's own
code must not need them. The vendored runtime does need them, and it is checked by checksum rather than
by our style rules. So a test may open an exemption — granted **per call site, read off the stack**: only
a file under `sites/<desk>/runtime/` or `agentic/runtime/` passes, every exempted write is recorded, and
the test asserts the record is non-empty (an unused exemption would prove nothing) and that nothing in it
came from our modules. Reaching that point meant bringing the harness up to the DOM the runtime actually
uses: bare `location`, `history`, `navigator`, `requestAnimationFrame` and `getComputedStyle`, a lazily
created `document.head`, `append`/`prepend`/`replaceChildren`, `element.dataset` reflected to `data-*`,
`Response.json()`, and real parsing of an exempted `innerHTML` write — the runtime builds its interface
from a template string and then reaches back for `#ns-input`, so storing the string without building
nodes is not a mount.

## Limits inherited from the reference runtime

These come from the upstream skill's own list of known limits, restated because they apply to this
site and a judge will hit them:

- A `write` action runs without a dialog, which the spec says should not happen for a change the
  visitor did not confirm. `run_ring_scan` is a write, so the runtime shows no dialog for it — the
  consent cards it triggers per peer origin are the page's own, and they do appear.
- At most four partner calls per visitor message, and one per partner network.
- On a loopback origin the runtime stores the visitor key in a cookie that any local site can read.
  Use https for anything real, which is also what the checker requires.
