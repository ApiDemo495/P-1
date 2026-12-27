#!/usr/bin/env bash
# Which URL to submit for this entry, and how to prove it passes before submitting.
#
# The organizers reject the repo root and any URL whose published folder is not the desk folder named by
# the manifest's site.url — so the URL is not free choice, and this script reads it from the build rather
# than asking someone to remember it.
#
#   scripts/submit-desk.sh                          print the three desk URLs
#   scripts/submit-desk.sh <url>                    check a URL (a browser is needed for the page part)
#   scripts/submit-desk.sh --tool <chrome-path>     check every desk copy in sites/ with that browser
set -euo pipefail
cd "$(dirname "$0")/.."

# Where the organizers' checker lives. Vendored copy first, then a clone of the organizers' repo.
CONFORMANCE="${CONFORMANCE:-agentic/conformance}"
[[ -f "$CONFORMANCE/check_site.mjs" ]] || CONFORMANCE="/tmp/agentic-web-main/conformance"
if [[ ! -f "$CONFORMANCE/check_site.mjs" ]]; then
  echo "checker not found: set CONFORMANCE to the directory holding check_site.mjs" >&2
  exit 2
fi

# The published folder of each desk, taken from site.url so a prefixed deploy is printed correctly.
desk_hint() {
  node -e '
    const fs = require("fs");
    const manifest = JSON.parse(fs.readFileSync(`sites/${process.argv[1]}/agent-manifest.json`, "utf8"));
    process.stdout.write(new URL(manifest.site.url).pathname.replace(/\/+$/, ""));
  ' "$1"
}

desk_url() {
  node -e '
    const fs = require("fs");
    const manifest = JSON.parse(fs.readFileSync(`sites/${process.argv[1]}/agent-manifest.json`, "utf8"));
    process.stdout.write(manifest.site.url.replace(/\/+$/, ""));
  ' "$1"
}

if [[ ${1:-} == "--chrome" ]]; then
  CHROME="${2:?--chrome needs an absolute path to a Chrome or Chromium binary}"
  case "$CHROME" in /*) ;; *) echo "the browser path must be absolute: $CHROME" >&2; exit 2 ;; esac
  # --local-site tells the checker the URL is on loopback, and the checker refuses it together with
  # --files-only, so a browser run passes one pair and a browser-less run the other.
  PORT=8099
  node scripts/serve-agentic.mjs --port "$PORT" >/tmp/submit-desk-serve.log 2>&1 &
  SERVE=$!
  trap 'kill $SERVE 2>/dev/null || true' EXIT
  for _ in $(seq 1 60); do
    curl -sf "http://127.0.0.1:${PORT}/desk-a/agent-manifest.json" >/dev/null 2>&1 && break
    sleep 0.25
  done
  status=0
  for desk in desk-a desk-b desk-c; do
    hint=$(desk_hint "$desk")
    echo "=== ${desk} at http://127.0.0.1:${PORT}${hint} ==="
    node "$CONFORMANCE/check_site.mjs" "http://127.0.0.1:${PORT}${hint}" --local-site --chrome "$CHROME" || status=1
  done
  exit $status
fi

if [[ $# -eq 0 ]]; then
  echo "Submit one desk URL, never the repository root and never a bare group root:"
  for desk in desk-a desk-b desk-c; do
    printf '  %s\n' "$(desk_url "$desk")"
  done
  echo
  echo "The path suffix comes from each manifest's site.url, so this stays right for a prefixed deploy."
  echo "Check a URL:  node $CONFORMANCE/check_site.mjs <url> --chrome <absolute chrome path>"
  echo "Check this checkout on loopback:  bash scripts/submit-desk.sh --chrome <absolute chrome path>"
  exit 0
fi

URL="${1%/}"
[[ -n "$URL" ]] || { echo "usage: scripts/submit-desk.sh [<desk url> [--chrome <path>]|--chrome <path>]" >&2; exit 2; }
DESK=""
LOOPBACK=0
case "$URL" in
  http://127.0.0.1:*|http://localhost:*) LOOPBACK=1 ;;
esac
for desk in desk-a desk-b desk-c; do
  if [[ "$LOOPBACK" == 1 ]]; then
    # Loopback is allowed by path only: the folder being served has to be the folder the manifest names.
    # Anything else about the URL is the server's business, and a non-loopback host must match exactly.
    served="/${URL#*://*/}"                       # the folder a loopback URL is actually serving
    [[ "$(desk_hint "$desk")" == "$served" ]] && DESK="$desk"
  else
    [[ "$(desk_url "$desk")" == "$URL" ]] && DESK="$desk"
  fi
done
if [[ -z "$DESK" ]]; then
  echo "that URL is not one this build publishes; expected one of:" >&2
  for desk in desk-a desk-b desk-c; do printf '  %s\n' "$(desk_url "$desk")" >&2; done
  exit 2
fi
echo "checking $URL (published folder sites/${DESK})"

# The checker's own rules, so this script cannot report a pass that the organizers would not see:
# --local-site is a boolean meaning "this URL is on loopback", and it is refused together with
# --files-only; --chrome is the browser path, and there is no --tool option at all.
ARGS=("$CONFORMANCE/check_site.mjs" "$URL")
[[ "$URL" == http://127.0.0.1* || "$URL" == http://localhost* ]] && MODE="local-site" || MODE="live"
if [[ ${2:-} == "--chrome" ]]; then
  CHROME_PATH="${3:?--chrome needs a path}"
  ARGS+=(--chrome "$CHROME_PATH")
  [[ "$MODE" == "local-site" ]] && ARGS+=(--local-site)
else
  ARGS+=(--files-only)
fi
# The checker exits non-zero for reasons that are not a failure of this desk (see below), so its status
# is captured rather than allowed to end the script under set -e.
if OUT=$(node "${ARGS[@]}" 2>&1); then rc=0; else rc=$?; fi
printf '%s\n' "$OUT"
if [[ ${2:-} != "--chrome" ]]; then
  # --files-only always exits non-zero, because it deliberately did not look at the page. What this
  # script can honestly decide is whether any published file check failed, and whether it saw results
  # at all: a run that reported nothing is not a pass.
  passes=$(printf '%s\n' "$OUT" | grep -cE '^PASS[[:space:]]' || true)
  if printf '%s\n' "$OUT" | grep -qE '^(FAIL|ERROR)[[:space:]]'; then
    rc=1
  elif [[ "$passes" -lt 20 ]]; then
    echo "the checker reported ${passes} passing checks, which is not a complete files check" >&2
    rc=1
  else
    rc=0
  fi
fi
echo
if [[ ${2:-} == "--chrome" ]]; then
  exit $rc
fi
if [[ $rc -ne 0 ]]; then
  echo "The checker did not pass. Nothing here can make that URL work: the site has to be published"
  echo "and answering at that exact path before the check can read it."
elif [[ "$MODE" == "live" ]]; then
  echo "Files and structure pass over real http. The page part needs a browser:"
  echo "  node $CONFORMANCE/check_site.mjs $URL --chrome <absolute chrome path>"
else
  echo "Files and structure pass. Serve the folder and add the browser for the page part:"
  echo "  node scripts/serve-agentic.mjs --port 8080   # then:"
  echo "  node $CONFORMANCE/check_site.mjs $URL --local-site --chrome <absolute chrome path>"
fi
exit $rc
