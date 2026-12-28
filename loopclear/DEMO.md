# Two-minute demo, scripted

For the Open Agentic Web Challenge entry: **under two minutes, narrated in your own voice** (not a
synthetic voice), public on YouTube, no third-party trademarks or music. Timings are a budget, not a
metronome; the narration is written to be read aloud at a normal pace (~270 words total).

Record the screen at 1080p, browser zoom 100 %, window wide enough that the assistant panel and the
agent panel are both visible. Have a real API key ready in the runtime's settings panel. Close every
other tab and hide your bookmarks bar. Turn captions on in YouTube — the judges include people who
watch without sound.

## Before you press record

1. `npm start` in `loopclear/` — one command, both server shapes, every URL printed, and the http
   facts checked. Record from there if the entry is not deployed yet; the deployed host is better.
2. Deploy. `agentic/sites.json` bases must be the live URLs (use
   `node scripts/build-agentic.mjs --base-url "https://<user>.github.io/<repo>/loopclear/sites/{desk}"`,
   then `bash scripts/submit-desk.sh` for the URL to submit and `npm run self-check` (with
   `CHROME_PATH` set, if a browser exists) for the organizers' own verdict
   for a project Pages site), then commit the rebuilt `sites/`.
3. `bash scripts/submit-desk.sh <live desk-a URL> --chrome <path>` → expect FAIL=0. Fix anything it
   names before recording; the judges re-run this command.
4. If you can, publish **one** desk on a second host so the partner consent card actually appears. If
   all three stay on one host, the card in the demo is the page's own per-desk scan consent, which is
   still real — just don't claim the runtime's cross-origin gate was shown.
5. Do a dry run of every step below, then start from a cleared browser profile
   (Settings → clear site data, or the assistant's own `clear_local_data`) so nothing is already
   recorded on camera.

## The run

| Time | On screen | Say |
| --- | --- | --- |
| 0:00 | desk-a page, scroll to "This desk". | "LoopClear is three student swap desks on three static pages. No backend, no accounts, no payments — a desk is a folder on GitHub Pages." |
| 0:12 | Click **Scan Allowed Swap Desks**. Let the consent cards appear one at a time; accept them; show the ring trace closing. | "The search runs in my browser. Before it contacts another desk it names that desk and asks me, and a desk that refuses is left out rather than guessed about. This part is pure math — no model involved." |
| 0:30 | Scroll to the assistant. Open settings, paste the key, show the router badge. | "Now the agent layer. My own key, to a provider I pick, stored in this browser. Nothing here holds a key." |
| 0:40 | Ask: `Can the calculator reach me at North Hall Desk?` Let it answer; open the agent panel and point at the tool calls. | "I ask a question. It reads this page, and because the calculator does not come back here it says so — an empty answer is still an answer." |
| 0:50 | Ask: `What about the arduino kit?` Show the ring it finds, then: `Check that ring before you recommend it.` | "Before it recommends anything, a second agent — which cannot see our chat — reads the ring back from the rule engine and returns a verdict. If it disagrees, the assistant has to tell me." |
| 1:05 | Ask: `Record that as a commitment.` Show the review dialog, click **Cancel**, show nothing was written. Then do it again and confirm; show the slip. | "The model cannot confirm a commitment. This dialog is the page's own, built from the page's own data, and I cancelled it once to show what a refusal does: nothing. The slip lives in this browser, namespaced per desk." |
| 1:25 | Open DevTools → Network. Ask something that contacts another desk. Click the peer request → show Request Headers (no `Authorization`) and that the payload has no name, email or limit. Then `curl -sI https://<host>/desk-a/agent-manifest.json` in a terminal to show the CORS header. | "Two things the rules ask for, checked rather than promised: my key never leaves my origin — the request to another desk carries no authorization header and no personal data — and the other desk's published files are open to any caller, which is what lets your browser run my site's network without my help." |
| 1:45 | Ask: `Can you make sure the other person shows up?` Show the refusal. | "And it refuses what the site cannot do. Nothing stops a no-show. That is why every leg carries a public meetup window, and why this is a demonstration with sample desks." |
| 1:55 | Freeze on the slip and the ring graph. | "Three desks, one ring, no platform holding anyone's data. The network file is published; go ask it yourself." |

## If you need to cut

Drop the DevTools beat (1:25) and show the same fact by opening
`https://<host>/desk-a/agent-manifest.json` and `…/_headers` in a plain new tab — no key in either,
CORS on exactly three public files. It lands in about twelve seconds and proves the same thing.
Keep the cancel-a-confirmation beat; it is the one that shows the browser, not the model, deciding.

## Hard rules for the video

- Your own voice. No text-to-speech narration.
- No third-party trademarks or logos on screen beyond what the provider name badge shows, and no
  licensed music — use no music at all.
- Under 2:00. YouTube unlisted is not public; set it to public and check the link logged out.
- Do not show a real API key on screen. Type it with the field masked, or paste it off-camera and
  crop that second out.
- Blur nothing else — there is no personal data in the app to blur, and that is the point.
