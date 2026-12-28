# LoopClear

Cashless discovery of **closed multi-party swap rings** (`A → B → C → A`) between independently
hosted static sites, entirely in the visitor's browser — an entry for the Open Agentic Web
Challenge, where each desk is also an agent site other desks can call.

No backend. No database. No accounts. No payments. No dependencies to install. No build step to
deploy a node. Every desk is plain HTML + CSS + vanilla ES modules + JSON.

> **This repository root is a wrapper.** The project — and everything worth reading — lives in
> **[loopclear/](loopclear/)**. The root exists so `npm start` works from where you land.

---

## See it running

```bash
npm start
```

That one command rebuilds the published files from their templates, starts two server shapes, reads
both back over real sockets, and prints what it checked plus the URLs to open. It needs Node 20 or
newer and installs nothing.

| URL | What it is |
|---|---|
| `http://127.0.0.1:8080/desk-a/` | the desk **as it will be deployed**: one origin holds all three desks, `sites/_headers` applied exactly as GitHub Pages applies it |
| `http://127.0.0.1:4101/` | the same desk on **its own origin**, with `4102` and `4103` as the other two — the only shape where a cross-origin consent card appears without deploying |

Then click **Scan Allowed Swap Desks**, propose a swap, and watch the assistant refuse to record
anything before the card is answered. `loopclear/DEMO.md` is the two-minute script.

`npm start` is safe to run twice and from a bare clone: a port already answering with this project's
own signature is reused rather than fought over.

`bash loopclear/scripts/keep-up.sh` then keeps it up: every 20 seconds it probes the three desks over
real sockets (`npm start -- --probe`, which builds nothing, binds nothing and spawns nothing), and if a
desk has stopped answering as published it starts autostart again. In a GitHub Codespace that loop runs
by itself on every resume and the ports are forwarded for you
([`.devcontainer/devcontainer.json`](.devcontainer/devcontainer.json) → 8080, 4101, 4102, 4103; check
the **Ports** tab). Tested, including the failure paths: a dead port range makes the probe exit 1 and
the watchdog log its restart and give up after its limit rather than spawning a doomed server forever.

## Read it

| Document | Contents |
|---|---|
| [loopclear/README.md](loopclear/README.md) | the project: architecture, the ring rules, how to run every check |
| [loopclear/AGENTIC.md](loopclear/AGENTIC.md) | the agent layer, conformance, the two deployment shapes, and an explicit **verified / not verified** split |
| [loopclear/SUBMISSION.md](loopclear/SUBMISSION.md) | what to submit, the entry description, the human-check list |
| [loopclear/DEMO.md](loopclear/DEMO.md) | the scripted two-minute demo |

## Prove it

```bash
cd loopclear
npm test          # 145 tests, zero dependencies
npm run self-check    # the organizers' conformance checker, per desk
bash scripts/submit-desk.sh    # the one URL to submit, read from the build
```

## Publish it

```bash
cd loopclear
bash scripts/deploy-pages.sh --dry-run     # prints the repository, branch, folder and URL it derives
bash scripts/deploy-pages.sh               # rebuilds for that host, enables Pages, waits, checks live headers
```

If the credential cannot manage Pages, the script says so and prints the exact Settings values to use
instead — and everything after that, including the live `_headers` check, is automated.

**What has not been verified here, said plainly:** no real browser was available in the development
sandbox, so page rendering, layout, focus and the assistant's own send button are unchecked; no AI
provider was ever contacted, so the tool loop is proven against a scripted provider only; and the
site is not yet published, so `agentic/sites.json` still names a placeholder host. `loopclear/AGENTIC.md`
lists the same gaps and what would close each one.
