#!/usr/bin/env bash
# Live check for #38 on a throwaway headless browser (own profile, own port, stopped by the EXIT trap):
#   1. a real MCP server with CDP_HIDDEN_TABS unset detects the browser by itself: a hidden tab on
#      Vivaldi, an ordinary background tab elsewhere; CDP_HIDDEN_TABS=never opts out;
#   2. tab-group tools on Vivaldi say unsupported without installing the helper extension;
#   3. a sign-in in a hidden tab (an HttpOnly persistent cookie plus localStorage, set by the page)
#      reaches an ordinary tab at once and is still there after the browser restarts on the profile.
#
#   CHROME_BIN=/Applications/Vivaldi.app/Contents/MacOS/Vivaldi EXPECT_BROWSER=vivaldi bash test/browser-quirks-smoke.sh
#   CHROME_BIN=/path/to/other/chromium EXPECT_BROWSER=chromium bash test/browser-quirks-smoke.sh
set -euo pipefail
: "${CHROME_BIN:?set CHROME_BIN to a Chromium-family browser binary}"
: "${EXPECT_BROWSER:?set EXPECT_BROWSER to vivaldi or chromium}"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/browser-quirks-smoke.XXXXXX")"
pid=""
stop_browser() {
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    pid=""
  fi
}
cleanup() {
  stop_browser
  rm -rf "${work:?}"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir -p "$work/profile" "$work/artifacts" "$work/state"
start_browser() {
  rm -f "$work/profile/DevToolsActivePort"
  "$CHROME_BIN" --headless=new --use-mock-keychain --password-store=basic \
    --user-data-dir="$work/profile" --remote-debugging-port=0 \
    --no-first-run --no-default-browser-check --disable-gpu about:blank >>"$work/browser.log" 2>&1 &
  pid=$!
  for _ in $(seq 1 100); do
    [ -s "$work/profile/DevToolsActivePort" ] && break
    sleep 0.1
  done
  port="$(head -1 "$work/profile/DevToolsActivePort")"
  export CDP_BASE="http://127.0.0.1:$port"
}
export CDP_ARTIFACT_DIR="$work/artifacts" CDP_STATE_DIR="$work/state" EXPECT_BROWSER
export SMOKE_APP_PORT="${SMOKE_APP_PORT:-$(bun -e 'const s=Bun.serve({port:0,fetch:()=>new Response("")}); console.log(s.port); s.stop(true)')}"
start_browser
echo "CDP_BASE=$CDP_BASE"
bun run "$here/browser-quirks-smoke.ts" signin
stop_browser
start_browser
echo "CDP_BASE=$CDP_BASE (restarted on the same profile)"
bun run "$here/browser-quirks-smoke.ts" restart
