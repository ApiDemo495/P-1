#!/usr/bin/env bash
# Keep the autostarted demo up for as long as this machine is alive.
#
#   bash scripts/keep-up.sh                      loop forever (run it in the background)
#   KEEP_UP_ONCE=1 bash scripts/keep-up.sh       check once and exit - what the test runs
#   KEEP_UP_INTERVAL=60 ...                      check every 60s instead of every 20s
#
# Why a watchdog is part of an "autostart" claim: autostart brings everything up when it is run, and a
# machine is not a moment. A codespace sleeps and resumes, a preview sandbox is restarted, a port dies
# with its parent. Without this loop, "it started automatically" is true for one boot and false after
# that, which is exactly the state a person on a phone cannot debug.
#
# The loop is deliberately built out of autostart's own --probe, which reads the three desks over real
# sockets and cannot change anything: no rebuild, no bind, no spawn. When the probe fails, this starts
# one autostart, which is idempotent by design (a port already answering with the project's signature is
# reused, not fought over). And when the probe keeps failing, it gives up rather than filling the process
# table every twenty seconds: a stack of doomed servers is harder to diagnose than one logged reason.
set -uo pipefail
cd "$(dirname "$0")/.."

INTERVAL="${KEEP_UP_INTERVAL:-20}"
# The ports are autostart's to choose; passing them through is how a test points the watchdog at a range
# where nothing listens and requires it to say so.
export LOOPCLEAR_PORT="${LOOPCLEAR_PORT:-8080}"
export LOOPCLEAR_DEV_PORTS="${LOOPCLEAR_DEV_PORTS:-4101,4102,4103}"
LOG="${KEEP_UP_LOG:-/tmp/loopclear-keep-up.log}"
DEMO_LOG="${KEEP_UP_DEMO_LOG:-/tmp/loopclear-autostart.log}"
PIDFILE="${KEEP_UP_PIDFILE:-/tmp/loopclear-demo.pid}"
MAX_RESTARTS="${KEEP_UP_MAX_RESTARTS:-20}"
restarts=0

note() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG"; }

note "watchdog started (interval ${INTERVAL}s, ports 8080 and 4101-4103)"

while :; do
  if node scripts/autostart.mjs --probe >> "$LOG" 2>&1; then
    :  # healthy: the probe already read every desk on both server shapes
  else
    if [[ "$restarts" -ge "$MAX_RESTARTS" ]]; then
      note "giving up after ${restarts} restart attempts; see ${DEMO_LOG}"
      exit 1
    fi
    restarts=$((restarts + 1))
    note "probe failed, starting autostart (attempt ${restarts}/${MAX_RESTARTS})"
    # Detached from this loop's shell so a restart of the demo is not tied to the watchdog's lifetime,
    # and its pid recorded so a later run can tell what it owns.
    nohup node scripts/autostart.mjs --no-tests >> "$DEMO_LOG" 2>&1 &
    echo "$!" > "$PIDFILE"
    # Then wait for this attempt to actually come up, instead of letting the next scheduled probe fire
    # a second start over a server that is still building. The observed cost of not doing this was a
    # redundant autostart every interval until the first one finished.
    for _ in $(seq 1 10); do
      sleep 3
      if node scripts/autostart.mjs --probe >> "$LOG" 2>&1; then
        note "attempt ${restarts} is serving again"
        break
      fi
    done
  fi
  if [[ "${KEEP_UP_ONCE:-0}" == 1 ]]; then
    note "single pass complete"
    exit 0
  fi
  sleep "$INTERVAL"
done
