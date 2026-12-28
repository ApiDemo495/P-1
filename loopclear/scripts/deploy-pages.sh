#!/usr/bin/env bash
# Publish this entry to GitHub Pages and prove the published shape is right.
#
#   bash scripts/deploy-pages.sh --dry-run      print exactly what would happen, touch nothing
#   bash scripts/deploy-pages.sh                rebuild for the real host, publish, verify live
#
# Why this is a script and not a paragraph in the README: three separate things have to agree for this
# entry to work at all — where the files are published from, the site.url inside each manifest, and the
# _headers file that makes the published agent files readable across origins. A person doing it by hand
# in a Settings page can get one of the three wrong and be told the site is not conformant, with no
# message that says which one. This script derives all three from the same pair of values.
#
# The Pages folder published here is loopclear/sites, which makes that folder the site root: the desk
# URL is https://<owner>.github.io/<repo>/desk-a/, and the _headers that governs it is the one at
# loopclear/sites/_headers. That is publish shape 1 in AGENTIC.md; shape 2 (publishing the repository
# root) needs a _headers at the repository root instead, which is what build-agentic.mjs --headers-to
# writes. Do not mix them.
set -euo pipefail
cd "$(dirname "$0")/.."

BRANCH=""
# The wait between build polls, overridable so a test can exercise the polling without costing seconds.
POLL_SLEEP="${POLL_SLEEP:-5}"
DRY_RUN=0
SKIP_BUILD=0
for ((i = 1; i <= $#; i++)); do
  case "${!i}" in
    --dry-run) DRY_RUN=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --branch) i=$((i + 1)); BRANCH="${!i}" ;;
    *) echo "unknown argument: ${!i}" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
fail() { printf '%s\n' "$*" >&2; exit "${2:-1}"; }

command -v git >/dev/null || fail "git is required" 2
if [[ -z "$BRANCH" ]]; then BRANCH="$(git rev-parse --abbrev-ref HEAD)"; fi
[[ "$BRANCH" != "HEAD" ]] || fail "not on a branch; pass --branch <name>" 2

# The repository identity comes from the remote, because that is the same fact GitHub will use when it
# serves the site. An owner/repo typed by hand is how a manifest ends up naming somebody else's site.
if OWNER_REPO="$(gh repo view --json owner,name --jq '"\(.owner.login)/\(.name)"' 2>/dev/null)" && [[ -n "$OWNER_REPO" ]]; then
  :
else
  REMOTE_URL="$(git config --get remote.origin.url || true)"
  OWNER_REPO="$(printf '%s' "$REMOTE_URL" | sed -nE 's#.*github\.com[:/]([^/]+)/([^/.]+)(\.git)?#\1/\2#p')"
fi
[[ "$OWNER_REPO" == */* ]] || fail "could not work out the owner/repo from gh or the git remote" 2
# Lowercased on purpose: GitHub serves Pages at the login in lower case, and a manifest written with
# the display casing of a login still points at a host that answers.
OWNER="$(printf '%s' "${OWNER_REPO%%/*}" | tr '[:upper:]' '[:lower:]')"
REPO="${OWNER_REPO##*/}"
PUBLISH_PATH="loopclear/sites"
BASE_URL="https://${OWNER}.github.io/${REPO}/{desk}"
LIVE_DESK_URL="https://${OWNER}.github.io/${REPO}/desk-a"

say "repository   ${OWNER}/${REPO}"
say "branch       ${BRANCH}"
say "publishing   ${PUBLISH_PATH} as the site root"
say "desk base    ${BASE_URL}"
say "submit URL   ${LIVE_DESK_URL}"

if [[ "$DRY_RUN" == 1 ]]; then
  say ""
  say "dry run: nothing was built, committed or sent."
  say "without --dry-run this script will:"
  say "  1. node scripts/build-agentic.mjs --base-url \"${BASE_URL}\""
  say "  2. commit and push ${PUBLISH_PATH} on ${BRANCH}"
  say "  3. enable Pages for ${BRANCH}:${PUBLISH_PATH} and wait for the build"
  say "  4. curl the live desk URL and check the header on a public and a private file"
  exit 0
fi

# 1. the published files must describe the place they will actually be served from.
if [[ "$SKIP_BUILD" == 0 ]]; then
  node scripts/build-agentic.mjs --base-url "$BASE_URL"
  if ! git diff --quiet -- sites && ! git diff --cached --quiet -- sites; then
    say "rebuilt sites/ for this host; committing"
    git add sites
    git commit -q -m "publish the desk URLs for ${OWNER}.github.io/${REPO}"
  else
    say "sites/ already describes this host; nothing to commit"
  fi
  git push -q origin "HEAD:${BRANCH}"
fi

# 2. Pages. A 403 here means the credential cannot manage Pages at all, which is a common and easily
#    missed limitation: a GitHub App or an installation token often has repository write but not Pages.
status="$(gh api "repos/${OWNER}/${REPO}/pages" --jq '.html_url' 2>/dev/null || true)"
if [[ -z "$status" ]]; then
  say "Pages is not enabled yet; enabling it for ${BRANCH}:${PUBLISH_PATH}"
  if ! gh api -X POST "repos/${OWNER}/${REPO}/pages" \
      -f "source[branch]=${BRANCH}" \
      -f "source[path]=/${PUBLISH_PATH}" \
      -f build_type=legacy >/dev/null 2>&1; then
    say ""
    say "This credential cannot enable Pages (GitHub refused the request). It has to be done once, by"
    say "someone with the repository's admin rights, on a desktop browser:"
    say "  ${REPO} -> Settings -> Pages -> Build and deployment -> Source: Deploy from a branch"
    say "  Branch ${BRANCH}  /  folder /${PUBLISH_PATH}  -> Save"
    say "Then re-run this script: everything after enabling is automated, including the live checks."
    exit 3
  fi
else
  say "Pages already enabled at ${status}"
fi

# 3. wait for a build rather than guessing. A site that answers 404 for the first minute is normal.
say "waiting for the Pages build"
for _ in $(seq 1 60); do
  build="$(gh api "repos/${OWNER}/${REPO}/pages/builds/latest" --jq '.status' 2>/dev/null || true)"
  case "$build" in
    built) break ;;
    errored)
      msg="$(gh api "repos/${OWNER}/${REPO}/pages/builds/latest" --jq '.error.message' 2>/dev/null || true)"
      fail "the Pages build failed: ${msg:-no error message given}" 1
      ;;
  esac
  sleep "$POLL_SLEEP"
done

# 4. the live header facts. This is the check that has never been run anywhere, because no sandbox in
#    this project's development had egress to github.io: it needs a machine with a normal internet path,
#    which a codespace has and this script is now running on.
header_of() { curl -sS -o /dev/null -D - "$1" 2>/dev/null | tr -d '\r' | grep -i "^$2:" | tail -1 | cut -d' ' -f2- || true; }
say ""
say "live headers"
problems=0
cors="$(header_of "${LIVE_DESK_URL}/agent-manifest.json" access-control-allow-origin)"
cache="$(header_of "${LIVE_DESK_URL}/agent-manifest.json" cache-control)"
private="$(header_of "${LIVE_DESK_URL}/site-actions.js" access-control-allow-origin)"
if [[ "$cors" == "*" ]]; then say "  agent-manifest.json  cross-origin readable: yes"; else
  say "  agent-manifest.json  cross-origin readable: '${cors:-none}' - _headers is not being applied"; problems=$((problems + 1)); fi
if [[ "$cache" == "no-store" ]]; then say "  agent-manifest.json  cache-control: no-store"; else
  say "  agent-manifest.json  cache-control: '${cache:-none}' - a checker may read a stale manifest"; problems=$((problems + 1)); fi
if [[ -z "$private" ]]; then say "  site-actions.js      not cross-origin readable: correct"; else
  say "  site-actions.js      cross-origin readable: '${private}' - the desk's own code is exposed"; problems=$((problems + 1)); fi

say ""
if [[ "$problems" == 0 ]]; then
  say "published and verified. Submit this URL:"
  say "  ${LIVE_DESK_URL}"
  say "Then run the organizers' checker with a browser, which is the half no sandbox here could do:"
  say "  bash scripts/submit-desk.sh ${LIVE_DESK_URL} --chrome <absolute chrome path>"
else
  fail "${problems} live header fact(s) wrong: the published folder or the _headers location is not the shape the manifests describe (see AGENTIC.md)" 1
fi
