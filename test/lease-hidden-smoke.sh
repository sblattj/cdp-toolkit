#!/usr/bin/env bash
# Live check that list_leases tells a hidden tab held by ANOTHER process from a closed one.
# Starts its own headless browser (own profile, own port), stopped by the EXIT trap, then runs
# lease-hidden-smoke.ts, which starts two MCP servers against it.
#
#   CHROME_BIN=/path/to/chromium-family-binary bash test/lease-hidden-smoke.sh
set -euo pipefail
: "${CHROME_BIN:?set CHROME_BIN to a Chromium-family browser binary}"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/lease-hidden-smoke.XXXXXX")"
pid=""
cleanup() {
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "${work:?}"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir -p "$work/profile" "$work/artifacts" "$work/state"
"$CHROME_BIN" --headless=new --use-mock-keychain --password-store=basic \
  --user-data-dir="$work/profile" --remote-debugging-port=0 \
  --no-first-run --no-default-browser-check --disable-gpu about:blank >"$work/browser.log" 2>&1 &
pid=$!
for _ in $(seq 1 100); do
  [ -s "$work/profile/DevToolsActivePort" ] && break
  sleep 0.1
done
port="$(head -1 "$work/profile/DevToolsActivePort")"
export CDP_BASE="http://127.0.0.1:$port" CDP_ARTIFACT_DIR="$work/artifacts" CDP_STATE_DIR="$work/state"
echo "CDP_BASE=$CDP_BASE"
echo "CDP_ARTIFACT_DIR=$CDP_ARTIFACT_DIR"
echo "CDP_STATE_DIR=$CDP_STATE_DIR"
bun run "$here/lease-hidden-smoke.ts"
