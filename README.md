# cdp-toolkit

**A lightweight, drop-in alternative to [`chrome-devtools-mcp`](https://github.com/ChromeDevTools/chrome-devtools-mcp) that won't wedge your agent.** It drives the Chrome tabs you point it at over the raw DevTools Protocol: any number of tabs, one explicitly named target per call over one direct socket, with a bounded timeout on every call, so a stuck page returns a clean error instead of hanging your agent and forcing a `/mcp` restart. Same idea, no all-target fan-out, plus tab leases so several agents can work one browser (and know when a human is using it too), plus a built-in network-mocking fake backend. **53 tools, behind a 7-entry static, cacheable MCP listing** (5 everyday tools plus `search_tools` and `call_tool` to find and run the rest); `CDP_TOOL_PROFILE=full` lists all of them (see [Progressive disclosure](#progressive-disclosure)). Chrome is the flagship default; a second backend drives Firefox over WebDriver BiDi behind the same tool surface (see below).

> For AI-agent developers and Claude Code / Cursor users who need **the tabs they name driven reliably**, not a Puppeteer-managed browser.

[![CI](https://github.com/sblattj/cdp-toolkit/actions/workflows/ci.yml/badge.svg)](https://github.com/sblattj/cdp-toolkit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/cdp-toolkit?color=cb3837&logo=npm)](https://www.npmjs.com/package/cdp-toolkit)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Model Context Protocol](https://img.shields.io/badge/MCP-compatible-1f6feb)](https://modelcontextprotocol.io)

<!-- Demo: record with `vhs docs/demo.tape` (see docs/demo.tape) and commit docs/demo.gif -->
![cdp-toolkit demo](docs/demo.gif)

## In plain terms

You let an AI agent (Claude Code, Cursor, any MCP host) control a Chrome tab: click, type, read the page, take screenshots, even fake API responses to test a UI before its backend exists. [`chrome-devtools-mcp`](https://github.com/ChromeDevTools/chrome-devtools-mcp) does this too, but it runs a whole Puppeteer browser and talks to *all* your open tabs at once, which is why a single busy tab can freeze it and leave you typing `/mcp` to restart the server mid-task.

`cdp-toolkit` keeps it simple: **one connection to the one tab each call names, and a time limit on every action.** Drive as many tabs as you like, one named target at a time, and point several agents at the same Chrome without them stealing each other's tabs. When something stalls, you get an error back, not a frozen agent. Same things you could do before, minus the wedging and the restarts.

That's the whole pitch. The technical *why* (fan-out, lazy domain enabling, the `Network.enable` hang) is below.

## Why it exists

If [`chrome-devtools-mcp`](https://github.com/ChromeDevTools/chrome-devtools-mcp) ever **wedged your agent on a busy tab**, you've met its design: it manages a Puppeteer browser, fans every operation out across *all* attached targets, and enables the `Network` domain on connect so it can passively buffer everything. That generality is exactly what makes it fragile once you already know which tab you want to drive.

`cdp-toolkit` makes the opposite bet. Every call makes **one** direct attachment to the **one** target it resolved, enables only the CDP domains it needs, and enforces a **per-command timeout** so a stuck renderer can never hang the caller. That attachment lives for the call and closes after it, so nothing bleeds between tabs. For driving tabs you already have in hand, the common automation and evidence-gathering case, it's materially more robust.

## cdp-toolkit vs chrome-devtools-mcp

| | **cdp-toolkit** | **chrome-devtools-mcp** |
|---|---|---|
| **Target scope** | one resolved tab per call (`active` / `index:N` / `url:` / `title:`), any number of tabs across calls | all attached targets; fan-out can stall on an unrelated tab |
| **`Network.enable`** | lazy, only when a tool needs it | eager on connect, a known hang on busy renderers |
| **Per-command timeout** | ✅ bounded (`CDP_TIMEOUT_MS`, 15s default), rejects, never hangs | ❌ none; a stuck renderer blocks indefinitely |
| **Element refs** | stateless `backendDOMNodeId` (resolved on demand) | server-side handle table (can drift / expire) |
| **Network mocking** | ✅ persistent per-target fake backend | ❌ not available |
| **Runtime deps** | CDP/CLI layer: native `WebSocket` + `fetch` (the MCP server adds only the MCP SDK) | Puppeteer stack |
| **Auto-wait / retry** | ❌ single-shot; re-snapshot between steps | ✅ Puppeteer's auto-wait envelope |

**Use `chrome-devtools-mcp`** if you need multi-target autonomy or Puppeteer's auto-wait/retry on an *unknown* page. **Use `cdp-toolkit`** when you know which tabs you want driven, however many that is, and need them not to hang. They coexist: `cdp-toolkit`'s tools are namespaced `mcp__cdp-toolkit__*`, distinct from `mcp__chrome-devtools__*`.

## Measured, not marketed: the wedge benchmark

Every number above is runnable. `bun run bench:wedge` spawns an isolated headless Chrome, points a throwaway page at an endpoint that accepts the connection and never responds, and measures the full stuck-page lifecycle (re-run with `CDP_TIMEOUT_MS=3000` for a ~60s sample; defaults below use the 15s bound):

| Phase | Measured (2026-09-29, HeadlessChrome 154.0.8037.59, isolated headless, 8 wedges) |
|---|---|
| Healthy `evaluate_script` (50×) | p50 **1ms**, p95 **3ms** |
| Wedged `navigate` → dead endpoint (8×) | **rejected at p50 15.01s, max 15.02s** — the configured bound, never a hang |
| Witness tab evaluated mid-brick (8×) | p95 **3ms** — other tabs never stall |
| Recovery: close bricked tab + reopen + evaluate (8×) | p95 **33ms** |
| `/mcp` restarts · server restarts | **0** · **0** |

One honest caveat the benchmark also reports: while a navigation to a dead endpoint is pending, *that page* stays unresponsive to new sessions — the blast radius is the tab, not the server. Closing it is a browser-level command (2ms) and a fresh page answers at healthy latency; your other tabs, and the MCP server, never noticed. Exit code is nonzero unless every wedge rejected in-bound and every recovery landed under 1s, so the benchmark is CI-able.


## Is this for you?

**Yes, if you:**
- drive tabs you name from Claude Code / Cursor / any MCP host and want them to never wedge;
- need to **mock a backend** to build or test a UI before the real API exists;
- have been bitten by the eager-`Network.enable` hang on a busy renderer;
- run **multiple agents against one Chrome** and need them to stop stealing each other's tabs.

**Probably not, if you:**
- need **WebKit / Safari**, or a browser that is neither Chromium nor Firefox — use [`playwright-mcp`](https://github.com/microsoft/playwright-mcp). Firefox *is* supported here, as a first-class backend (see [Firefox (WebDriver BiDi)](#firefox-webdriver-bidi));
- need Puppeteer's auto-wait/retry envelope for an unknown, changing page;
- want one server to fan out across *all* your open tabs at once.

## Quickstart (about 30 seconds)

**Fastest path — the interactive installer.** `cdp install` registers the MCP server into a harness you pick and appends a shell alias that launches your browser with its debug port open:

```bash
npx -y --package cdp-toolkit cdp install     # or `cdp install` from a clone / after a global install
```

It asks for a harness (`claude` | `codex` | `opencode`), a debug port, and a browser (`arc` | `chrome` | `firefox` | `vivaldi` | `helium`), then writes an idempotent marker block into your `~/.zshrc`/`~/.bashrc`. The same flags drive it non-interactively: `--harness --browser --port --name --no-alias --yes`. The Firefox alias it writes includes `--marionette` (required for cdp-toolkit's orphaned-session auto-recovery — see [Firefox](#firefox-webdriver-bidi)). It is a CLI subcommand, **not** a tool: `cdp --list` does not show it.

Prefer to wire it by hand? The manual path is three steps:

```bash
# 1. Start Chrome/Chromium with the DevTools port open
open -a "Google Chrome" --args --remote-debugging-port=9222
#   (Linux: google-chrome --remote-debugging-port=9222)

# 2. Add cdp-toolkit to Claude Code at user scope (every project, no install step)
claude mcp add cdp-toolkit --scope user -- npx -y cdp-toolkit   # or: bunx -y cdp-toolkit

# 3. In Claude Code, call a tool to prove it works:
#    mcp__cdp-toolkit__list_pages
```

That's it. Tools appear namespaced as `mcp__cdp-toolkit__<tool>`. The server connects to Chrome **lazily per call**, so it loads cleanly even when Chrome isn't running.

Prefer the **CLI**? Every tool is runnable directly:

```bash
npx -y --package cdp-toolkit cdp list_pages          # or swap npx → bunx
npx -y --package cdp-toolkit cdp navigate_page --target index:0 --url https://example.com
# …or from a clone: `bun run src/cli.ts <tool> …`
```

**Requirements:** Node ≥ 22 **or** Bun ≥ 1.1: `npx -y cdp-toolkit` and `bunx -y cdp-toolkit` both work (the published bins are plain Node ESM, and the server + CLI are CI-tested under both runtimes). Chrome/Chromium with `--remote-debugging-port=9222`. Smoke-check the port: `curl -s http://127.0.0.1:9222/json/version`. Under Bun only, `--transport streamable-http` (with `--port`/`--host`, default `127.0.0.1:3000`) serves the same MCP surface over loopback HTTP instead of stdio.

**Upgrading from 2.x:** the MCP server's default `tools/list` went from 49 entries to 7 (the 5 gateway tools plus `search_tools` and `call_tool`); the other tools are still there, reached through `call_tool`. Set `CDP_TOOL_PROFILE=full` to get the old listing back. The CLI is unchanged. See [Progressive disclosure](#progressive-disclosure).

### MCP client setup

<details>
<summary><b>Claude Code</b></summary>

Either let `cdp install` register it for you (pick `claude` at the harness prompt), or wire it by hand:
```bash
claude mcp add cdp-toolkit --scope user -- npx -y cdp-toolkit   # or: bunx -y cdp-toolkit
claude mcp get cdp-toolkit   # status (should show ✓ Connected)
```
A newly-registered server loads on the next Claude Code start; in an existing session, reconnect via `/mcp`.
</details>

<details>
<summary><b>Cursor / Windsurf / any MCP host</b></summary>

Add to your MCP config (e.g. `~/.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "cdp-toolkit": { "command": "npx", "args": ["-y", "cdp-toolkit"] }
  }
}
```
</details>

<details>
<summary><b>From a local checkout</b></summary>

```bash
git clone https://github.com/sblattj/cdp-toolkit && cd cdp-toolkit && bun install
claude mcp add cdp-toolkit --scope user -- bun run "$(pwd)/src/mcp.ts"
bun run mcp:smoke   # spawn the server + a real initialize/tools-list/tools-call round-trip
```
</details>

## Key capabilities

- **One target per call, never a broadcast.** Each call attaches to the one target it named, with a bounded timeout on every CDP command, lazy domain enabling, and stateless element refs. The MCP server keeps one browser socket per endpoint and gives every call a fresh session on it, detached when the call ends; the CLI opens one page socket per call. Drive as many tabs as you like across calls; there is still no broadcast step that can stall on a wedged tab.
- **Network mocking: build the UI before the backend exists.** `mock_request` arms a persistent per-target fake backend: return canned responses, force errors, or inject latency/fault rates. Mocks survive reloads and navigations until `clear_mocks`.
- **Full chrome-devtools-mcp parity + extras.** All 29 upstream tools, plus `performance_trace` (a robust single-call trace), Lighthouse audits, heap snapshots, a cookie group that reads, writes, and deletes httpOnly cookies, real HTML5 drag-and-drop, raw scroll/mouse dispatch, download capture, permission grants, tab-to-video screen recording, and native tab groups (list, create, ungroup; Chrome-family only). The MCP server lists 7 of them by default on one static, cacheable `tools/list` (≈1.6k tokens, −83% vs 2.7.0's default) and serves the rest through `search_tools` (find a tool, read its docs and `inputSchema`) and `call_tool` (run it); `CDP_TOOL_PROFILE=full` lists all of them. The CLI exposes all 52 regardless. They coexist with `chrome-devtools-mcp` in a separate namespace.
- **A whole page is a file, not a wedged tab.** Chrome cannot encode a screenshot past 16384 device px on either side, and past that `Page.captureScreenshot` does not error — it never answers, and leaves the tab resized to the clip it was capturing. On a ratio-2 display that ceiling arrives at about 8192 CSS px: an ordinary long article. `take_screenshot` measures the projection before every capture and, past the cap, takes the page as vertical bands stitched losslessly into one PNG — a 140,982 CSS px page comes back as a 2780×281964 file in 18 bands, in 17 seconds, with the tab still healthy. Also per-capture `scale`, and `renderWidth`/`renderHeight` to shoot one capture at an emulated viewport and restore the tab afterwards.
- **Many agents, one browser, no stolen tabs.** `claim_page` hands out an opaque lease token for one tab; every other tool checks it at target resolution, so an unqualified call against a leased tab is refused by name rather than silently retargeted to whatever tab a different agent is driving.
- **Knows when a human is already using the tab you're driving.** An in-page activity beacon distinguishes a person's clicks/keys/scrolls from the toolkit's own dispatched input, so `claim_page` and `list_leases` can report `humanActiveMs` and warn on contention instead of silently fighting someone for the keyboard. See "Staleness: is a human already using this tab?" below.
- **Out-of-model secret handling.** A read that would return a credential, a JWT in `localStorage` via `evaluate_script` or an httpOnly session cookie via `list_cookies`, takes a `savePath` that writes the value to a file and keeps it out of the tool response entirely, so the secret never lands in the agent transcript. That same per-call, in-process design makes cdp-toolkit a clean substrate for credential-injection tools: a vaulted password can be typed straight into the DOM while only a status crosses back to the model, never the secret.
- **See what your agents are doing.** `cdp agent-grid enable` opts in to a click-through, never-focused overlay of live thumbnails of every tab any cdp-toolkit process is driving, toggled with Ctrl+Opt+Cmd+G (macOS). See "Agent grid" below.
- **Provenance that outlives the lease.** `list_pages` reports `origin: "agent"` (with the creating `label`) for every tab this toolkit opened, and `"unknown"` otherwise. It never claims `"human"`: the absence of a creation record cannot prove a person opened the tab, so `"unknown"` is the honest word once an agent releases, expires, or dies and its tab is left behind.

## Why raw CDP beats the MCP for known targets

Each point below leads with the symptom you've probably hit, then the cause, then the fix.

- **Your agent stalls on a call when a busy background tab is open** → that's the **all-target fan-out**: every operation broadcasts to all attached targets. every cdp-toolkit call resolves *one* target (`active | index:N | url:<substr> | title:<substr> | label:<name> | <targetId>`, plus `frame:<substr>` for an out-of-process iframe, Chrome-only) and attaches to just that page, so a busy tab you did not name is never touched.
- **A tool hangs forever and never returns** → the MCP's eager `Network.enable` on a busy or hung renderer is a known wedge. cdp-toolkit enables domains **lazily**, only where a tool needs them (the recorder enables `Network`/`Runtime`/`Log`; most tools touch only `Page`/`Runtime`/`DOM`).
- **No way to bound a slow call** → `CdpConnection.send()` enforces `CDP_TIMEOUT_MS` (15s default) on *every* command and **rejects rather than hangs**, so a stuck renderer can never block a caller indefinitely.
- **Element handles drift across calls** → a `uid` **is** a CDP `backendDOMNodeId`, resolved on demand via `DOM.resolveNode`. There is no server-side handle table to drift or expire.

The trade-off is generality: this toolkit acts on one named page per call and does **not** replicate Puppeteer's auto-wait/retry envelope. Re-`take_snapshot` between steps rather than expecting an implicit wait.

## Network mocking: a fake backend for building/testing UIs

Build and test a UI before its backend (or its data) exists. `mock_request` arms a persistent per-target interception session; mock several endpoints by calling it repeatedly, then iterate on the page; the mocks survive reloads and navigations until `clear_mocks`.

```bash
# Return empty search results and reload to see how the UI renders the zero state
cdp mock_request --urlPattern '*/api/search*' --body '{"results":[],"total":0}' --reload true
# Force the endpoint to error (does the UI show a clean error or hang?)
cdp mock_request --urlPattern '*/api/search*' --action fail --errorReason Failed --reload true
# Resilience: fail 30% of calls + add 800ms latency
cdp mock_request --urlPattern '*/api/*' --failRate 0.3 --delayMs 800
cdp list_mocks
cdp clear_mocks --all true
```

> Cross-origin fetches (e.g. from a `data:` page) need an `Access-Control-Allow-Origin` header on the mock: `--json '{"urlPattern":"*api*","body":"{}","headers":{"Access-Control-Allow-Origin":"*"}}'`. Persistent mock sessions live in the long-lived MCP-server process; under the one-shot CLI each `mock_request` is its own process, so use `--reload true` to apply-and-observe within the single invocation.

## CLI usage

```bash
# Run any tool by its MCP name; args come from --json and/or --key value flags.
cdp <tool> [--target <sel>] [--json '<obj>'] [--<key> <value> ...]
cdp --list                                   # list every available tool name
cdp --help                                   # top-level usage
cdp take_screenshot --help                   # that tool's arguments, from its schema — touches no browser

cdp list_pages
cdp navigate_page --target index:0 --url https://example.com
cdp take_snapshot --target url:example --interactiveOnly true
cdp click --target index:0 --uid 42
cdp evaluate_script --json '{"expression":"document.title"}'
# Read a value WITHOUT it landing in the response (or an agent transcript):
# savePath writes the value to a JSON file and returns {path,bytes,type,target} only.
cdp evaluate_script --json '{"expression":"localStorage.getItem(\"auth\")","savePath":"auth.json"}'
# Cookies, httpOnly ones included (document.cookie cannot see those):
cdp list_cookies --target index:0 --json '{"domain":"example.com"}'
# Same read, with the values kept out of the response: {path,bytes,count,target} only.
cdp list_cookies --json '{"name":"session","savePath":"cookies.json"}'
# Write one, httpOnly included (document.cookie cannot create those either):
cdp set_cookie --json '{"name":"session","value":"abc","url":"https://example.com/","httpOnly":true}'
# Remove it again. Either url or domain is required on both write tools.
cdp delete_cookies --json '{"name":"session","url":"https://example.com/"}'
cdp take_screenshot --target url:example --fullPage true
# A whole page, however long: past Chrome's 16384-device-px encode limit the capture is
# taken as vertical bands and stitched into one lossless PNG. No flag needed — this is the
# default — and the result says so: {"width":2780,"height":281964,"tiled":true,"bands":18}.
cdp take_screenshot --target url:example --fullPage true --savePath /tmp/whole-page.png
# 3x output pixels for one capture (Chrome, or Firefox 160+). The page is not told anything changed.
cdp take_screenshot --target url:example --scale 3
# Shoot a responsive page at desktop width from a tab that isn't that size, then restore it.
cdp take_screenshot --target url:example --renderWidth 1920 --renderHeight 1080
cdp lighthouse_audit --url https://example.com --json '{"categories":["performance"]}'
```

**Argument parsing:** the first positional token is the tool name. `--json '<obj>'` merges a JSON object into the args (applied first). `--target <sel>` sets `args.target`. Repeated `--key value` pairs become `args.key`. A key the tool's schema types as a string keeps its raw text (so `--requestId 91775.10` stays `"91775.10"`); any other key is coerced (`true`/`false` → boolean, numeric strings → number, else string). A bare `--flag` is `true`. Explicit flags override keys from `--json`. Output is `JSON.stringify(result, null, 2)` on stdout (exit 0); on any throw, `{"error":"<message>"}` goes to stderr and the process exits 1.

**`--help`/`-h`** are recognized anywhere in argv, ahead of every other flag, and are never treated as a tool argument or a tool name — as of 1.9.3, `<tool> --help` used to run the tool instead. With no tool named, `cdp --help` prints the usage above. With a tool named, `cdp <tool> --help` prints that tool's arguments (name, type, required/optional, description) read from its schema, and exits 0 having made no CDP connection, taken no lease, and written no file.

### Programmatic use

```ts
import { TOOLS, withPage, resolveTarget, CdpError } from "cdp-toolkit";

const pages = await TOOLS.list_pages({});
await TOOLS.navigate_page({ target: "index:0", url: "https://example.com" });
```

### Environment knobs

| Env var | Default | Purpose |
|---|---|---|
| `CDP_BASE` | `http://127.0.0.1:9222` | DevTools HTTP origin (drives discovery + the lighthouse `--port`). The endpoint named `default` when named endpoints are configured. |
| `CDP_PORT` | `9222` | Port of the default endpoint when `CDP_BASE` is unset; the host stays `127.0.0.1`, or the Windows host inside WSL 2. See "WSL 2" below. |
| `CDP_WSL` / `CDP_WSL_HOST` / `CDP_WSL_NETWORKING` | auto | Inside WSL 2: `CDP_WSL=off` ignores WSL (`on` forces it in a container), `CDP_WSL_HOST` names the Windows host, `CDP_WSL_NETWORKING=nat\|mirrored` skips `wslinfo`. See [docs/wsl.md](docs/wsl.md). |
| `CDP_ENDPOINTS` | unset | Chrome only. Extra named endpoints, `name=url` comma-separated, e.g. `browser=http://127.0.0.1:9222,teams=http://127.0.0.1:9333?mode=read`. See "Named endpoints" below. |
| `CDP_ENDPOINTS_FILE` | unset | Chrome only. Path to a JSON file defining named endpoints (same meaning as `CDP_ENDPOINTS`, merged with it). See "Named endpoints" below. |
| `CDP_TIMEOUT_MS` | `15000` | Per-command timeout. |
| `CDP_BROWSER_WS` | unset | The `ws://…/devtools/browser/<uuid>` URL, for a Chrome that serves no `/json`. Only consulted after an HTTP listing has already failed. See "Attaching to a Chrome that serves no `/json`" below. |
| `CDP_USER_DATA_DIR` | unset | Profile directory to read `DevToolsActivePort` from, to find that browser socket without naming its uuid. Opt-in on purpose: nothing is scanned unless you name it. |
| `CDP_ARTIFACT_DIR` | `/tmp/cdp-toolkit` | Screenshots, traces, heap snapshots, lighthouse reports, recorder buffers. |
| `CDP_STATE_DIR` | `/tmp/cdp-toolkit` | `select_page` selected-target file, in-flight trace state. |
| `CDP_RESTORE_FRONT_APP` | on (macOS only) | `0` stops `new_page` / `claim_page` / `close_page` from putting the user's frontmost app back after a background tab brings the browser forward. |
| `CDP_HIDDEN_TABS` | auto | MCP server only, Chrome only. Unset (also `auto`, `1`, `true`, `yes`, `on`): `new_page` / `claim_page` without `focus:true` open a hidden tab (`Target.createTarget {background:true, hidden:true}`) when the browser is detected as Vivaldi, which comes to the front when a background tab opens, and an ordinary background tab elsewhere. `always`: hidden on every browser. `never` (also `0`, `false`, `no`, `off`): never hidden. See "Hidden tabs" below. Ignored by the CLI, where a hidden tab would die at exit. |
| `CDP_BROWSER` | detected | `vivaldi` or `chromium` overrides browser detection, for a browser the target list does not identify. Unset, the toolkit reads the target list once per browser run: Vivaldi's own UI extension (`chrome-extension://mpognobbkildjkofajifpdfhcoklimli/`) is always listed there, while `/json/version` reports plain Chrome. The answer picks the quirks: hidden tabs on (`CDP_HIDDEN_TABS` unset) and Chrome tab groups refused on Vivaldi. |
| `CDP_DENY_FOCUS` | off | `1` refuses every tab raise, even an explicit one: `new_page` / `claim_page` `focus:true` open a background tab, `select_page` `focus:true` only selects, screencast `bringToFront:true` is skipped. `new_page` and `select_page` then return `focusDenied: true`. For a shared browser the user is working in. |
| `CDP_HIDDEN_FORM` | on | Chrome only. A hidden tab (background or `CDP_HIDDEN_TABS`) whose page has drawn no text field, and either no form control and next to no text or an empty sign-in container (an element whose id or class says sign-in or login, rendered with nothing in it, the way a sign-in page shows its header and footer and fills its sign-in box only once visible), may be a sign-in page that only draws while visible. `navigate_page` and `wait_for` (after every load; there only an empty sign-in container or a body with no text counts), `take_snapshot`, and `fill` / `fill_form` / `type_text` / `click` when their element is missing, then emulate focus on that page for a moment (no tab or window is raised), and the result carries `hiddenForm {drawn, via, elapsedMs, hint}`; a `wait_for` timeout on such a page has the hint in its error. `0` turns it off. |
| `CDP_HIDDEN_FORM_RAISE` | off | `1` lets that step raise an ordinary background tab for a moment when focus emulation drew nothing, wait for the form (`CDP_HIDDEN_FORM_WAIT_MS`), then put the previously visible tab back (and the frontmost app, on macOS). Never for a `CDP_HIDDEN_TABS` tab, never under `CDP_DENY_FOCUS`. Every `hiddenForm` hint names this variable. Unset, no tab is ever raised. |
| `CDP_HIDDEN_FORM_WAIT_MS` | `1500` | How long each of those steps waits for a form control to appear. |
| `CDP_CONTEXT_QUIET_MS` | `500` | Chrome only. How long the context set must stay unchanged before `list_contexts` and `evaluate_script {allContexts}` stop waiting for late frames. Per-call `settleMs` wins. |
| `CDP_CONTEXT_CAP_MS` | `2000` | Chrome only. The most any of those waits, `context:'auto'` included. Per-call `settleCapMs` wins. |
| `CDP_HIDDEN_TABS_MAX` | `20` | Most hidden tabs open at once per endpoint. At the cap `new_page` refuses and names the open hidden ids; it never closes one for you. |
| `CDP_CLOSE_ON_EXIT` | on | MCP server only. When the server exits it closes the agent tabs it opened, except tabs opened or shown for the human (`focus:true`). `0` turns it off. See "Close on exit and the agent-tab cap" below. |
| `CDP_MAX_AGENT_TABS` | `20` | MCP server only. Most background agent tabs one server keeps open at once (visible or hidden; `focus:true` tabs are not counted). At the cap `new_page` / `claim_page` refuse and name the open tabs; they never close one for you. `0` = no cap. |
| `CDP_EXTRACT_BASE_URL` | `http://127.0.0.1:8090/v1` | `extract_page` only. Base URL of the OpenAI-compatible extraction endpoint (the server appends `/chat/completions`). The default is loopback llm-ferry, so page content never leaves the machine; overriding it sends page content wherever the operator points. |
| `CDP_EXTRACT_MODEL` | `schematron` | `extract_page` only. Model name for the extraction endpoint call. |
| `CDP_EXTRACT_API_KEY` | unset | `extract_page` only. Bearer token for the endpoint. Never logged and redacted from every error; the response never contains it. |
| `CDP_EXTRACT_TIMEOUT_MS` | `90000` | `extract_page` only. Default budget (ms) for the endpoint call; per-call `timeoutMs` overrides, hard max 300000. |
| `CDP_EXTRACT_MAX_CHARS` | `300000` | `extract_page` only. Default character cap on the cleaned HTML payload; per-call `maxChars` overrides. |
| `CDP_EXTRACT_PROMPT` | `html` | `extract_page` only. Prompt shape: `html` sends the cleaned HTML as the only user message (the hosted Schematron API injects the schema server-side); `schematron` sends the open-weight Schematron model-card prompt with the schema inline. Per-call `prompt` overrides; any other value is a validation error. |
| `CDP_AGENT_LABEL` | `pid-<pid>` | Name shown for this process in the agent grid's tile captions (e.g. the lane or agent name), and the tab group for its tabs that have no `label` when `CDP_TAB_GROUPS` is on. See "Agent grid" and "Automatic tab groups" below. |
| `CDP_TAB_GROUPS` | off | `1` puts each tab the toolkit opens in a browser tab group. Chrome-family only. Installs the tab-groups helper extension in the profile. See "Automatic tab groups" below. |
| `CDP_TAB_GROUP_AGENTS` | `agents` | Group title for background tabs with no `label` and no `CDP_AGENT_LABEL`. Only read with `CDP_TAB_GROUPS`. |
| `CDP_TAB_GROUP_PERSON` | `For you` | Group title for tabs opened or shown for the person (`focus:true`). Only read with `CDP_TAB_GROUPS`. |
| `CDP_AGENT_GRID_CACHE` | `~/Library/Caches/cdp-toolkit` | Where `cdp agent-grid` caches its compiled overlay helper. |
| `CDP_LEASE_TTL_MS` | `900000` | How long a tab lease survives without use before another agent can reclaim it. Refreshed on every checked call. |
| `CDP_REQUIRE_LEASE` | off | Strict mode, MCP server only (inert under the CLI regardless of value). Turns leasing from optional into mandatory: a call against an unheld tab acquires a lease instead of driving it lease-free, and `list_pages`/`list_leases` close tabs an abandoned agent left behind. See "Parallel tabs" below. |
| `CDP_TOOL_PROFILE` | `gateway` | MCP server only. Startup-only filter on what `tools/list` advertises, read once and fixed for the life of the process. `gateway` (the default, and what unset/empty means) lists 7 tools: `search_tools`, `call_tool`, and the 5 gateway tools (`navigate_page`, `evaluate_script`, `take_snapshot`, `click`, `fill`); `full` lists every group; `core` lists the 12 everyday tools plus `search_tools` and `call_tool`; or a comma-separated group list, e.g. `gateway,network,console` (adds only the named groups on top of the gateway tools) or `core,network,console` (a list without `gateway` always includes `core`). An unknown group name is a configuration error: the server prints `CDP_TOOL_PROFILE: unknown tool group 'x'. Known: gateway, full, core, input, …` and exits 1. Tools the profile leaves out stay callable through `call_tool` (or by name). See "Progressive disclosure" below. |
| `CDP_REAP_GRACE_MS` | `2700000` | Extra grace (on top of `CDP_LEASE_TTL_MS`) before an `expired` lease's tab is actually destroyed by reap; `dead-pid` tabs are reaped immediately regardless. See "Reap" below. |
| `CDP_FIREFOX_MARIONETTE_PORT` | `2828` | Firefox backend only. The Marionette side-channel port used to force-clear Firefox's orphaned BiDi session during orphan-session recovery (a blind `WebDriver:DeleteSession`). Only effective when that Firefox was launched with `--marionette`. See "Firefox" below. |
| `CDP_FIREFOX_SESSION_WAIT_MS` | `10000` | Firefox backend only. How long a second process waits for a live holder to release Firefox's one BiDi session before returning the distinguishable "held by a live process" error. See "Firefox" below. |
| `CDP_FIREFOX_MUX` | `daemon` when attaching, `host` when launching | Firefox backend only. Which process hosts the loopback BiDi multiplexer that lets several cdp-toolkit processes drive one Firefox: `daemon` (attach-mode default) spawns/joins a detached process that owns the real session for as long as anyone needs it; `host` makes THIS process the holder (launch mode's default, since a launched Firefox and its holder already share a lifetime); `off` restores pre-mux behavior — one live session per Firefox, a second process refused after the wait. See "Firefox" below and "Parallel tabs" below. |
| `CDP_FIREFOX_MUX_IDLE_MS` | `15000` | Firefox backend only, daemon mode. How long the mux daemon stays up with zero connected clients before it exits on its own (also counted from its own startup, so a spawner that never connects can't strand one). |
| `CDP_FIREFOX_BODY_COLLECTOR` | on | Firefox 160+ only. `off` skips the session-wide response-body collector, so Firefox keeps no response bodies for this toolkit; `get_network_request` `includeBody` then reads only bodies armed by a capture call first, like Chrome. |
| `CDP_FIREFOX_MUX_DAEMON` | resolved from the running module's location | Firefox backend only, tests only. Absolute path override for the daemon script the driver spawns, in place of the built-in resolution (`./mux-daemon.ts` in source, `dist/bidi/mux-daemon.js` in the published package). |

## Progressive disclosure

As of 3.0 the MCP server's default `tools/list` has **7 entries**: the 5 gateway tools (`navigate_page`, `evaluate_script`, `take_snapshot`, `click`, `fill`) plus two meta-tools, `search_tools` and `call_tool`. The other 47 tools are still there; a model finds and runs them through the two meta-tools. Wire order is `search_tools`, `call_tool`, then the gateway tools in manifest order.

The listing is still **static**. It is computed once at startup and frozen: byte-identical on every call, on every connection, and unchangeable by anything a client does mid-session. On a 2026-era connection it carries cache hints (`ttlMs: 3600000`, `cacheScope: "public"`) so a client can hold it for an hour instead of re-fetching, and `capabilities.tools.listChanged` is `false`: nothing will ever notify, because nothing ever changes. What 3.0 changed is the default profile, not that design.

That shape is deliberate. The MCP **2026-07-28** revision puts lazy discovery on the *host* side, and a server cooperates by publishing a complete, deterministic, cacheable list rather than by mutating its own. The revision makes it a MUST that a server's tool set not change as a side effect of other requests on the connection. See [Build an MCP server](https://modelcontextprotocol.io/docs/2026-07-28/develop/build-server) and [Client best practices](https://modelcontextprotocol.io/docs/2026-07-28/develop/clients/client-best-practices); the latter also notes that adding or removing tool definitions mid-conversation invalidates the host's prompt cache, which a list that never changes never does. 2.0.0's `browser_tools` runtime activation toggle mutated the listing mid-connection, which is exactly that anti-pattern; it was **removed in 2.1** and calling it returns `unknown tool: browser_tools`. `search_tools` and `call_tool` do not touch the listing.

**How a model reaches a tool that is not listed.** A model can only invoke tools its host puts in front of it, and hosts forward `tools/list`, so an unlisted tool is unreachable for a model without help. That is what the two meta-tools are for:

```json
{"tool": "search_tools", "arguments": {"query": "new_page"}}
{"tool": "call_tool", "arguments": {"name": "new_page", "arguments": {"claim": true, "label": "demo"}}}
```

**`search_tools {query?, limit?}`** is the catalog and inspect layer:

- With no `query` it returns the grouped catalog text below.
- A `query` that is an exact tool name returns that one tool.
- Any other `query` ranks the available tools by name (strongest), group, and full docs, and returns JSON `{query, total, matches: [{name, group, listed, description, inputSchema}], next}`. `limit` defaults to 8, max 20.

The whole 53-tool surface, as `search_tools {}` prints it on the default profile under Chrome:

```
cdp-toolkit 3.18.0 · browser=chrome · 53 tools available, 7 in tools/list (CDP_TOOL_PROFILE=gateway)
[partly listed] core (13): list_pages, new_page, close_page, inspect_page_close_state, select_page, navigate_page, wait_for, take_snapshot, click, fill, type_text, evaluate_script, take_screenshot
[hidden] input (9): hover, drag, scroll, dispatch_mouse, press_key, fill_form, upload_file, focus_emulation, click_focus_gated
[hidden] cookies (3): list_cookies, set_cookie, delete_cookies
[hidden] network (2): list_network_requests, get_network_request
[hidden] console (2): list_console_messages, get_console_message
[hidden] mocking (3): mock_request, list_mocks, clear_mocks
[hidden] emulation (2): emulate, resize_page
[hidden] performance (6): performance_start_trace, performance_stop_trace, performance_analyze_insight, performance_trace, take_heapsnapshot, lighthouse_audit
[hidden] recording (2): start_screen_recording, stop_screen_recording
[hidden] leases (3): claim_page, release_page, list_leases
[hidden] permissions (1): grant_permissions
[hidden] dialogs (1): handle_dialog
[hidden] downloads (1): wait_for_download
[hidden] extraction (1): extract_page
[hidden] tabs (3): list_tab_groups, group_tabs, ungroup_tabs
[hidden] contexts (1): list_contexts
Run any tool with call_tool {name, arguments}; search_tools {query:<name>} returns its docs and inputSchema.
```

**`call_tool {name, arguments?}`** unwraps and re-enters the same dispatch as a direct call, so availability errors, lease handling, and error shapes are identical to calling the tool directly. The `lease` is read from the inner `arguments`. It refuses to wrap a meta-tool (`call_tool: 'call_tool' is a meta-tool; call it directly`), requires `name` (``call_tool: `name` is required (find one with search_tools)``), and requires `arguments`, when given, to be an object (``call_tool: `arguments` must be an object``). `bun run gateway:smoke` (`test/gateway-smoke.ts`) proves the lease half against a real browser: without the inner `lease` a claimed tab is refused, with it the call succeeds.

**`CDP_TOOL_PROFILE` is the only filter, and it is startup-only** — set once by whoever configures the server, then fixed for the life of the process. Every profile lists `search_tools` and `call_tool` first. Measured over raw stdio at 1e9f25f (bytes = compact JSON of the `tools` array, tokens ≈ bytes ÷ 4):

| `CDP_TOOL_PROFILE` | browser | entries in `tools/list` | bytes | ≈ tokens |
|---|---|---|---|---|
| unset / `gateway` — the 3.0 default | chrome | 7 | 5,072 | ≈1,268 |
| unset / `gateway` | firefox | 7 | 5,072 | ≈1,268 |
| `gateway,network,console` | chrome | 11 | 7,899 | ≈1,975 |
| `core` | chrome | 14 | 9,661 | ≈2,415 |
| `core,network,console` | chrome | 18 | 12,488 | ≈3,122 |
| `full` | chrome | 50 | 37,911 | ≈9,478 |
| `full` | firefox | 37 | 28,899 | ≈7,225 |
| 2.7.0 default (`full`, for comparison) | chrome | 49 | 37,346 | ≈9,336 |

The default listing is **−86.4% bytes** vs 2.7.0's default. Re-measured the same way at 3.6.0 (51 tools): `full` lists 53 entries / 43,914 bytes under chrome and 40 entries / 34,396 bytes under firefox, and the default 7-entry listing was 5,453 bytes. At 3.7.0 (52 tools) the default listing is 6,398 bytes (≈1,600 tokens, **−82.9%** vs 2.7.0's default): four of the five gateway tools gained the `context` and `settleCapMs` params, and `evaluate_script` also `allContexts` and `settleMs` (see [Nested frames](#nested-frames-and-late-contexts-context-list_contexts)). `full` is 54 entries / 46,155 bytes under chrome and 40 entries / 35,936 bytes under firefox.

**What you trade away for that:**

- **Name-keyed host allowlists and per-tool permission prompts.** A tool reached through `call_tool` shows up to the host as `call_tool`, so a host rule like "allow `click`, deny `evaluate_script`" cannot tell apart the 46 non-gateway tools. If you need per-tool host rules, set `CDP_TOOL_PROFILE=full`.
- **Drop-in parity with `chrome-devtools-mcp`'s listing.** Its 29 tool names still exist and are still callable under the same names, but only 5 are *listed* by default. `CDP_TOOL_PROFILE=full` restores a listing with all of them.

A `CDP_TOOL_PROFILE` value is `gateway` (the default; also what unset or empty means), `full`, `core`, or a comma-separated group list. A list *without* `gateway` always includes `core` (the 2.x behaviour). A list *with* `gateway` adds only the named groups on top of the 5 gateway tools, e.g. `gateway,network,console`. An unknown group is a startup error: `CDP_TOOL_PROFILE: unknown tool group 'x'. Known: gateway, full, core, input, …`, exit 1.

Rules worth knowing:

- **Unlisted does not mean blocked.** Only discovery is filtered. Calling an unlisted tool directly by name still works over the wire for SDK and CLI consumers, and `call_tool` reaches it for a model. Only a tool the selected browser cannot run at all is refused by name.
- **Profiles, `search_tools`, and `call_tool` are MCP-only.** `cdp search_tools` fails as an unknown tool, and the CLI keeps exposing all 53 tools no matter how `CDP_TOOL_PROFILE` is set.
- **`describe_tool` is unlisted but still answered** for 2.x callers, with the same output as 2.x; `describe_tool {}` returns the same catalog as `search_tools {}`.

### MCP protocol eras

The server serves **both** eras off the same stdio transport, and the era is pinned per connection by how the client opens:

- A modern client opens with **`server/discover`** and gets `protocolVersion` `2026-07-28`, `resultType: "complete"`, the `_meta['io.modelcontextprotocol/serverInfo']` envelope, and the `ttlMs`/`cacheScope` cache hints on both `server/discover` and `tools/list`.
- A 2025-era client opens with **`initialize`** and gets `protocolVersion` `2025-11-25`, exactly as before — this upgrade is invisible to it.

Measured 2026-09-01: Claude Code 2.1.258 and Codex CLI 0.147.0 both connect and both pin the **legacy** era — their binaries carry the 2026-07-28 client strings, but neither opens with `server/discover` by default, and the MCP SDK's own `Client` behaves the same unless it opts in. So serving both eras is load-bearing, not courtesy, and today the `ttlMs`/`cacheScope` hints reach only clients that ask for the modern era. The static listing pays off on either one — no mid-session tool churn, and no prompt-cache invalidation.

## Attaching to a Chrome that serves no `/json`

Chrome has two ways in, and until recently every build served both: (A) the HTTP discovery endpoints `/json/version` and `/json/list`, plus a per-target socket at `/devtools/page/<targetId>`; and (B) one browser-level socket at `/devtools/browser/<uuid>`, over which `Target.getTargets` lists and `Target.attachToTarget` reaches a page.

A Chrome started with `--remote-debugging-port` serves both, and nothing below is reached on one. A Chrome that had debugging turned on **at runtime**, through the toggle on `chrome://inspect/#remote-debugging`, serves only (B) — measured on Chrome 153:

| Request | `--remote-debugging-port` Chrome | runtime-toggled Chrome |
|---|---|---|
| `ws://127.0.0.1:<port>/devtools/browser/<uuid>` | 101 | **101** |
| `ws://127.0.0.1:<port>/devtools/page/<targetId>` | 101 | **403** |
| `http://127.0.0.1:<port>/json/version`, `/json/list` | 200 | **404** |

That is the transport a user gets when they attach to the browser they were *already using* rather than relaunching it — a logged-in profile with their real tabs — so it is worth supporting rather than working around. cdp-toolkit reaches it with `Target.getTargets` for discovery and one flat `Target.attachToTarget` session per call for the work, over a single refcounted browser socket.

**The HTTP path is untouched.** `list_pages` issues its original `GET /json/list` first and unconditionally; only a request that did *not* answer reaches the fallback. On a Chrome that serves (A) the code path is the one that shipped, with no added round-trip and no added failure mode. The transport is then cached, so the 404 is paid once per process.

**Nothing is auto-discovered — you name the browser.** Connecting to a DevTools endpoint is not a neutral act: a runtime-toggled Chrome raises a modal *"Allow remote debugging?"* prompt on the user's screen for each new client, and that prompt grants full access to a logged-in session. So cdp-toolkit never scans the default profile looking for a browser socket. Point it at one explicitly:

```bash
# the browser socket directly (its uuid is minted fresh on every Chrome start)
CDP_BROWSER_WS=ws://127.0.0.1:9222/devtools/browser/<uuid> cdp list_pages

# or name the profile, and the uuid is read from its DevToolsActivePort file
CDP_USER_DATA_DIR="$HOME/Library/Application Support/Google/Chrome" cdp list_pages
```

**The one-target-per-call guarantee still holds.** Discovery is one `Target.getTargets` — metadata only, it attaches to nothing — so a browser with hundreds of tabs costs one round trip, not one attach per tab. Each call then attaches to the one target it named and detaches on close. Every command still carries `CDP_TIMEOUT_MS`, per command id rather than per socket, so a wedged tab rejects at the bound and the shared socket stays clear for everyone else. `bun run browser-ws:wedge` proves exactly that: it blackholes one tab, then measures a witness tab, `list_pages`, and a freshly opened tab on the same socket.

```bash
bun run browser-ws:smoke    # drives discovery + per-tab work on a browser-ws-only endpoint
TABS=200 bun run browser-ws:smoke
bun run browser-ws:wedge    # one stuck tab must not wedge the shared socket
```

Both spawn their own disposable headless Chrome and front it with a proxy that removes exactly what the runtime-toggle mode removes (`test/browser-ws-only-proxy.ts`), because the real mode cannot be requested with a flag and puts a consent dialog in front of every client. They never look for a Chrome you are already running.

## Structured page extraction (`extract_page`)

`extract_page` turns a page into **schema-conformant JSON** instead of prose: it grabs the target page's HTML, cleans it (scripts, styles, hidden elements and other non-content noise stripped), and sends it to an OpenAI-compatible `/chat/completions` endpoint along with your JSON Schema, returning JSON that matches the schema — fields you name, not a paragraph you have to parse. A `selector` scopes extraction to one subtree (piercing open shadow roots), so you can extract the article or the table rather than the whole page.

**Privacy posture: loopback by default.** The default endpoint is llm-ferry at `http://127.0.0.1:8090/v1` with model `schematron`, so **page content stays on this machine** unless the operator explicitly points `CDP_EXTRACT_BASE_URL` (or the per-call `baseUrl`) somewhere else — that override is an operator decision about where page content may travel, and the tool treats it as one. `CDP_EXTRACT_API_KEY` is never logged and is redacted from every error; `usage` token counts (and cost, when the endpoint reports one) come back inline on every call, so a bloated extraction is visible in the answer, not discovered on a bill.

**The schema is the prompt.** Extraction instructions live in the schema's property `description`s — write them like prompts ("the job title, exactly as printed", "ISO date, not 'yesterday'"). A schema whose properties carry no descriptions is rejected up front with an error saying exactly what to fix, because a description-less schema extracts garbage with no hint why. Cleaned HTML over `maxChars` (default 300000) fails with `html_too_large` naming the actual size rather than silently truncating — a half page extracted as though it were whole is a wrong answer that looks right; shrink with `selector` or `clean:"aggressive"`, or raise the cap if you truly need it all.

```json
{"tool": "extract_page", "arguments": {"target": "index:0", "schema": {"type": "object", "properties": {"title": {"type": "string", "description": "the page title, exactly as printed"}}}}}
```

**Prompt shape (`prompt`, `CDP_EXTRACT_PROMPT`).** By default (`prompt:"html"`) the cleaned HTML is the *only* user message and your schema rides in `response_format` alone — which is what the **hosted** Schematron API expects, since it injects the schema into the prompt server-side. Point `baseUrl` at a **locally served open-weight Schematron** (e.g. an MLX `schematron8B`) and that breaks: the open weights were fine-tuned on a prompt with the schema *inside* the user message, and a bare-HTML prompt returns garbage even under constrained decoding. `prompt:"schematron"` sends the model card's own messages instead — a `You are a helpful assistant` system message plus a user message carrying the compact `JSON.stringify`'d schema, then the HTML, then `MAKE SURE ITS VALID JSON.` That adds roughly the stringified schema's length to the prompt (`maxChars` caps the **HTML** only; the true count still comes back in `usage.promptTokens`). `schematron` mode sends **no `response_format`** at all — the schema already lives in the prompt, and the client validates only that the response parses as JSON. (Measured 2026-09-12 against a locally served open-weight Schematron-8B under llguidance-constrained decoding: identical messages returned `{"stories": []}` in 6 completion tokens with `response_format` present, versus a valid, schema-conformant 5-story result in 285 tokens with it omitted — constrained decoding on top of an already-inlined schema is redundant and, on real markup, harmful.) The per-call arg wins over `CDP_EXTRACT_PROMPT`, and anything but `html`/`schematron` is rejected before any page or network work.

Works on both backends (Chrome and Firefox); see the `extract_page` row in [The tools](#the-tools-29-parity--24-superset--53) for the full parameter set.

## Firefox (WebDriver BiDi)

cdp-toolkit ships a second backend, Firefox over [WebDriver BiDi](https://w3c.github.io/webdriver-bidi/), behind the same tool surface. Chrome stays the default and its behavior is unchanged, opt in explicitly to reach Firefox:

```bash
cdp --browser firefox take_snapshot                 # CLI: explicit flag
CDP_BROWSER=firefox cdp take_snapshot                # CLI: env var (same precedence, lower priority)
cdp --capabilities --browser firefox                 # see what's available and why the rest isn't
```

Backend selection precedence: `--browser chrome|firefox` flag, then `CDP_BROWSER`, then `chrome`. For the MCP server, set `CDP_BROWSER=firefox` (or pass `--browser firefox` in its launch args) in your MCP client config; the backend is fixed for the life of that server process.

Firefox runs in one of **two modes**, and the difference between them is process ownership.

**LAUNCH (default): a fresh throwaway-profile Firefox, launched and killed per session.** `--browser firefox` with no `--connect`/`CDP_FIREFOX_ENDPOINT` starts a brand-new Firefox process with an empty profile — a login wall for anything that needs a real, already-authenticated session:

- **CLI** (one process per invocation): each command launches Firefox, runs exactly one tool call, and disposes the session and kills the process before exiting, win or lose. State does not carry between separate CLI invocations: there is no running Firefox left afterward for a second command to find.
- **MCP server** (long-lived): the first Firefox tool call launches one Firefox process and memoizes its BiDi session for the life of the server; every later Firefox call reuses it. The session is torn down on `SIGINT`/`SIGTERM`/stdin close. Multi-step Firefox workflows (navigate, then snapshot, then click) need the MCP server, not the CLI, for exactly this reason.

**ATTACH (`--connect <port|host:port|ws-url>` / `CDP_FIREFOX_ENDPOINT`): connect to a Firefox YOU already started.** Launch a Firefox with its debug port open yourself, and cdp-toolkit connects to that process's BiDi endpoint instead of spawning a throwaway one — so tools see your real, logged-in profile, cookies and all. This process never launches or kills that Firefox: dispose only ends the BiDi session (`session.end`), never the browser.

```bash
# 1. Start YOUR Firefox with the debug port open (a separate, empty --no-remote profile
#    is recommended so it doesn't collide with a Firefox you already have open; drop
#    -profile/-no-remote to attach to your everyday profile instead, once nothing else
#    is holding its BiDi session). --marionette enables cdp-toolkit's orphaned-session
#    auto-recovery over the Marionette side channel; without it, a killed client's
#    wedged session can only be cleared by restarting Firefox (see "one session" below):
firefox --remote-debugging-port 9223 --marionette --no-remote -profile /tmp/ff-attach-profile &

# 2. CLI: --connect implies --browser firefox, so it doesn't need to be passed too
bun run src/cli.ts --connect 9223 take_snapshot
cdp --connect 127.0.0.1:9223 take_snapshot          # host:port also works
cdp --connect ws://127.0.0.1:9223/session take_snapshot   # or the full ws:// URL
```

**A side effect of the daemon above: CLI target ids now survive across separate invocations, for as long as the daemon does.** Before it, every CLI call opened and closed its own throwaway BiDi session against the shared Firefox, and Firefox hands out fresh browsing-context ids on every new session — so a `cdp list_pages` id was already stale by the time a following `cdp <tool> --target <id>` call used it; only `url:`/`title:`/`label:` selectors survived across invocations. Measured 2026-09-04 against headless Firefox 153.0.3: three consecutive `cdp list_pages` calls on one attached Firefox returned the SAME tab id all three times in the default (daemon) mode (the 2nd and 3rd calls took ~31ms, joining the already-running daemon instead of standing up a session), and a DIFFERENT id on each of the three calls under `CDP_FIREFOX_MUX=off`. So a `list_pages` → `<tool> --target <id>` CLI pipeline now works by id — not just by `url:`/`title:`/`label:` — for as long as the daemon stays up: the idle window (`CDP_FIREFOX_MUX_IDLE_MS`, default `15000`ms after the last call) or indefinitely while any MCP server keeps a client joined to it.

3. MCP client config: set the env var instead of a flag (the endpoint doesn't belong in `args`):

```json
{
  "mcpServers": {
    "cdp-toolkit": {
      "command": "npx",
      "args": ["-y", "cdp-toolkit"],
      "env": { "CDP_BROWSER": "firefox", "CDP_FIREFOX_ENDPOINT": "9223" }
    }
  }
}
```

`<endpoint>` accepts three spellings, all normalized to a ws URL: a bare port (`9223`), `host:port` (`127.0.0.1:9223`), or a full `ws://`/`wss://` URL. `--connect`/`CDP_FIREFOX_ENDPOINT` implies the Firefox backend on its own and errors against an explicit `--browser chrome`.

**On Linux, and over SSH to a remote host.** Attach is a plain loopback WebSocket, so it is byte-identical on every OS; only the *launch* half is platform-specific. On Linux the binary is `firefox` on `PATH` (or `/usr/bin/firefox`), and the same `--remote-debugging-port 9223 --marionette` opens the endpoint (keep `--marionette` for the orphan-recovery reason above). One catch worth stating plainly: if your everyday Firefox is already running, relaunching it with the flag just focuses the open window and opens no port (see "Attaching is not relaunching" below). To attach to your real logged-in profile, quit Firefox first and reopen it with the flag; to run beside your daily browser instead, use the separate `--no-remote -profile` instance shown above.

When Firefox runs on a different host than cdp-toolkit (a remote box, a container), its debug port binds to loopback *there*, so forward the port and attach to localhost:

```bash
ssh -L 9223:127.0.0.1:9223 you@the-box     # forward the remote debug port
cdp --connect 9223 take_snapshot           # then attach as if it were local
```

For Claude Code, register the MCP server with the endpoint in one line (the env var implies the Firefox backend):

```bash
claude mcp add cdp-toolkit -e CDP_FIREFOX_ENDPOINT=9223 -- npx -y cdp-toolkit
```

**Firefox allows only one active WebDriver BiDi session at a time.** A second `session.new` against the same endpoint fails outright while a first session is open. Disposing cleanly (the normal exit path — normal exit, `SIGINT`/`SIGTERM`, stdin close) sends `session.end` first, which frees the slot for the next process cross-process. When several cdp-toolkit processes attach to the **same** user Firefox endpoint, they now coordinate that single session slot through a file-based lease (a sibling of the tab-lease mechanism), so a collision no longer hard-wedges both sides:

- **Two genuinely live processes** are serialized rather than both wedging: the second waits up to `CDP_FIREFOX_SESSION_WAIT_MS` (default `10000`ms) for the slot to free, then returns a distinguishable, fast error naming the live holder — "Firefox's single WebDriver BiDi session on `<endpoint>` is held by a LIVE process `<label>` (pid N) … wait & retry, or point this server at a different endpoint/browser" — instead of hanging.
- **An orphaned session from a dead holder** — the classic wedge, a client `SIGKILL`ed or crashed without `session.end`, which Firefox does not reap on its own — is now **auto-recovered**: cdp-toolkit force-clears the orphaned session over the **Marionette side channel** (a blind `WebDriver:DeleteSession` on port `2828`, `CDP_FIREFOX_MARIONETTE_PORT`) **without** killing or restarting Firefox, then retries. This works **only** if that Firefox was launched with `--marionette` (verified against FF153: `--remote-debugging-port` alone does **not** start Marionette). When Marionette is absent it degrades to a clear, actionable error ("orphaned … could not be auto-cleared. Marionette recovery needs Firefox launched with `--marionette` …; otherwise restart Firefox") rather than the old dead-end.

**Several agent PROCESSES driving one Firefox at once: a live holder is now something you JOIN, not just wait on.** The slot's holder fronts the one real session with a loopback WebSocket server that itself speaks BiDi — a multiplexer (`src/bidi/mux.ts`) answering `session.new`/`end`/`subscribe`/`unsubscribe`/`status` locally and forwarding everything else on the single upstream connection, fanning events out per client. A second (third, fourth, …) cdp-toolkit process attaching to the same endpoint finds the holder's mux advertised in the slot record and dials it instead of polling the slot; from that joiner's side a joined connection is indistinguishable from a real one, and it drives its own tab exactly as if it held the session outright — measured with 4 server processes each claiming and driving its own tab concurrently on one Firefox, 0 wedges (`test/firefox-multi-agent-smoke.ts`, `bun run firefox:multi:smoke`). Three modes, `CDP_FIREFOX_MUX`:

- **`daemon`** (the default when attaching): the session is owned by a small **detached daemon** process, not by any client. The first process to attach spawns it (`dist/bidi/mux-daemon.js` in the published package); every process, including the spawner, joins it the same way. This is deliberate, not incidental: with the session living inside a client process, that client exiting — even cleanly, e.g. the first agent session finishing while a second is still mid-task — would re-create the session and invalidate every other client's tab ids, leases and origin records. A client process dying is invisible to the others (measured: 3 survivors finish all rounds with 0 retries after a 4th server process is `SIGKILL`ed). The daemon exits on its own once nobody is joined to it (`CDP_FIREFOX_MUX_IDLE_MS`, default `15000`ms with zero clients, also counted from its own startup), when Firefox goes away, or on `SIGTERM`/`SIGINT`/`SIGHUP` — it never outlives the browser it fronts. It runs with no console (spawned detached, stdio ignored); its diagnostics go to `<CDP_ARTIFACT_DIR or /tmp/cdp-toolkit>/ff-mux-<endpoint>.log`, which a driver error names if a daemon it spawned never advertises within the wait window.
- **`host`**: the mux runs inside the first process itself rather than a detached daemon. This is launch mode's default (a launched Firefox and its holder already share a lifetime, so there is nothing extra to leak) and an opt-in for attach mode if you'd rather not have a stray daemon process at all, at the cost of the invalidation risk above.
- **`off`**: restores the pre-mux behavior exactly — no mux hosted, none joined, two live processes serialize on the slot as described above.

**One caveat, and it is narrow.** Firefox regenerates every top-level browsing-context id whenever its one BiDi session is re-created — measured on 153.0.3: true even after a clean `session.end` + `session.new`, the tab survives at the same URL but `browsingContext.getTree` reports a new id. A client process dying never triggers this (that is the entire point of the daemon), but if the **daemon itself** dies and a new one takes over, ids issued before the handover go stale. The next call against a stale id fails with `no-such-target` plus a hint that the session was re-established and to re-resolve the tab with `list_pages` (`url:`/`title:` selectors) and claim it again — the tab itself, its state, and its lease are untouched, only the id changed.

This coordinates and recovers **around** Firefox's one-session limit; it does not remove it. There is still exactly one real session, and `CDP_FIREFOX_MUX=off` still serializes on it exactly as before — the mux's default just means most agents never have to.

**Attaching is not relaunching.** The one thing that is genuinely impossible is handing a debug port to an *already-running* Firefox process after the fact: the `--remote-debugging-port` flag only takes effect on a process's original launch, so relaunching the `firefox` binary against a running instance hands off to it and exits silently, opening no port (verified against Firefox 153.0.3). That is a real, narrow limitation of the Firefox binary itself. It is not the same claim as "Firefox cannot be attached to" — a Firefox that was launched *with* the debug port open, whether by this toolkit or by your own hand, exposes a plain BiDi endpoint that any number of fresh clients can connect to later, which is exactly what `--connect`/`CDP_FIREFOX_ENDPOINT` does.

**Tool availability is filtered per backend**, not per call: `tools/list` (MCP) and `--list`/`--capabilities` (CLI) only ever advertise a tool the selected browser can actually run. A tool is never listed and then thrown from at call time. On the MCP server a second filter composes on top: a tool is listed only when the backend can run it *and* the startup profile includes it — backend availability first, `CDP_TOOL_PROFILE` second (see [Progressive disclosure](#progressive-disclosure)). Under Firefox, six capability areas are absent because WebDriver BiDi (as of Firefox 160) has no equivalent domain:

- `performance_start_trace`, `performance_stop_trace`, `performance_analyze_insight`, `performance_trace` (needs `trace.performance`)
- `take_heapsnapshot` (needs `heap.snapshot`)
- `lighthouse_audit` (needs `audit.lighthouse`)
- `start_screen_recording`, `stop_screen_recording` (needs `capture.screencast`): BiDi has no streamed-frame primitive at all, only the one-shot `browsingContext.captureScreenshot`.
- `focus_emulation`, `click_focus_gated` (need `emulate.focus`): no BiDi command keeps a background tab reporting focus.
- `list_tab_groups`, `group_tabs`, `ungroup_tabs` (need `browser.tabGroups`): Chrome tab groups live in `chrome.tabGroups`, which the toolkit reaches through a helper extension's service worker; BiDi has no way to evaluate in an extension background context, and Firefox's own tab groups have no WebExtension or BiDi API to create them.
- `list_contexts` (needs `runtime.contexts`): BiDi has realms, but this toolkit's BiDi driver does not expose them yet. The `context` / `allContexts` params on the shared tools are refused on Firefox with the same capability named, never silently run in the top document.

**Firefox 160 closed several gaps (cdp-toolkit 3.3.0).** Each was measured against a real Firefox 160.0 and is version-gated: on an older Firefox the same call returns an `unsupported` error naming the Firefox version it needs, never a half-applied change.

| Capability | Tools / parameters | Firefox-side behavior to know |
|---|---|---|
| `input.raw` | `dispatch_mouse` | A `down` in one call stays held for an `up` in a later call. Each event is preceded by a move to its point, so expect an extra `mousemove`. `clickCount` is ignored (BiDi has no such field). |
| `input.modifierClick` | `click` `modifiers` | Alt/Control/Meta/Shift reach the page. On macOS, Firefox treats Ctrl+click as a context-menu gesture: the page gets `mousedown` + `contextmenu` with `ctrlKey`, and no `click`. |
| `emulate.mediaFeatures` | `emulate` `mediaFeatures` | e.g. `prefers-color-scheme`. A media *type* (`media: "print"`) is refused `unsupported`. |
| `emulate.networkConditions` | `emulate` `networkConditions` | **Offline only.** Any latency/throughput throttle is refused `unsupported`, never silently ignored. |
| `browser.downloads` | `wait_for_download` | Same arguments and result as Chrome. Firefox stays redirected only until the call returns or times out, then later downloads go back to the profile's normal folder, so arm before *every* download. While armed, a download the user starts in that Firefox is redirected too. |
| `browser.permissions` | `grant_permissions` | Firefox grants **persist in the profile** across sessions, so `reset` and session shutdown put back the state the page saw before the first grant. A process killed with `SIGKILL` leaves its grants behind. Names are mapped to W3C names (`audioCapture`→`microphone`, `videoCapture`→`camera`, `durableStorage`→`persistent-storage`, `wakeLockScreen`→`screen-wake-lock`, plus `geolocation`, `notifications`, `midi`, `midiSysex`). Anything else (e.g. `clipboardReadWrite`, which Firefox rejects) is refused `unsupported`. Only the named permissions are touched, unlike Chrome's grant. |
| `network.responseBodyPostHoc` | `get_network_request` `includeBody` | A body the page fetched *before* the body call is readable by request id, with no capture call first; the id must come from a network event this process observed (`list_network_requests`, `get_network_request`). A request that predates this process has no id here. One collector is armed when the session is created (2 MB cap per response). Firefox owns the total budget (measured ~100–200 MB) and evicts the oldest bodies first; an evicted or unknown body is a clear error, never empty text. Chrome still does not have this. `CDP_FIREFOX_BODY_COLLECTOR=off` turns the collector off. |
| `screenshot.scale` | `take_screenshot` `scale` | Rides `browsingContext.setViewport {devicePixelRatio}` for one capture, then restores the previous ratio. |

Still unimplemented in Firefox 160 (the commands return `unknown command`): forced-colors emulation, disabling scripting, touch emulation, and `locateNodes` by `innerText`.

Everything else, including `mock_request`/`list_mocks`/`clear_mocks` (Firefox's `network.addIntercept` covers the same fake-backend use case as Chrome's `Fetch` domain), the `claim_page`/`release_page`/`list_leases` lease group, the `extract_page` extraction tool (its page work runs entirely through the driver's evaluate, no CDP-only capability), and the new `scroll` tool (Chrome dispatches `Input.dispatchMouseEvent{type:'mouseWheel'}`, Firefox uses BiDi's `wheel` input source — both live-verified), is available under both backends: 38 of the 53 tools on Firefox 160 or newer. Under `CDP_BROWSER=firefox` the MCP server's `CDP_TOOL_PROFILE=full` listing is therefore 40 entries — those 38 plus `search_tools` and `call_tool` — while the 3.0 default (`gateway`) lists 7 under either browser; the profile filter applies after this backend filter. One asymmetry to know before expecting Chrome-style concurrency: the lease group fences *tabs* on both backends, but Firefox permits only **one BiDi session per browser instance**, so multiple agent PROCESSES under Firefox share that one session rather than opening independent ones the way Chrome's unlimited CDP connections allow — coordinated by the cross-process session lease and, by default, joined through the BiDi multiplexer above, so sharing no longer means waiting a turn — see "Parallel tabs" below.

**Honest capability gaps, not oversold parity:**

- **No accessibility tree.** `take_snapshot` under Chrome reads a native a11y tree (`Accessibility.getFullAXTree`). Firefox's BiDi (still as of 160) has no equivalent domain, so the Firefox snapshot is a DOM-heuristic walk that infers roles from tag/attribute conventions. It is good enough to find and click things; it is not a substitute for a real accessibility audit.
- **No atomic text insert.** Chrome's `fill`/`type_text` commit a value in one `Input.insertText` call. BiDi has no equivalent primitive, so Firefox always synthesizes real per-character keystrokes via `input.performActions` (one `<select>` exception: an exact-match value/index assignment, since typeahead-by-first-letter cannot reliably commit an arbitrary option).
- **Partial emulation.** Viewport size/DPR, `userAgent`, media features and offline mode are applied (the last two on Firefox 160+). CPU throttling and latency/throughput throttling are not available: BiDi has no command for either.
- **No tracing, heap snapshots, or Lighthouse.** See the capability list above; there is no BiDi equivalent for any of the three.
- **`locate.text` is not available** (Firefox 160's `browsingContext.locateNodes` still rejects the `innerText` locator type as unsupported), unlike Chrome, which has it via `DOM.performSearch`.
- **Modifier-key clicks need Firefox 160.** On an older Firefox a non-empty `modifiers` array throws rather than being silently dropped. A plain click works on every version.
- **No real HTML5 drag-and-drop mode.** `drag`'s `mode:"html5"` requires capability `input.html5Drag` and is rejected with a clear error under Firefox; `mode:"mouse"` (the default) works on both. Measured on Firefox 160.0: a BiDi pointer drag fires `dragstart`, `dragenter` and `dragover`, but never `drop` or `dragend`, so the capability stays undeclared.
- **Screenshot `scale` needs Firefox 160; band tiling is a Chrome-only workaround Firefox has no use for.** `scale` (`screenshot.scale`) rides a one-capture `devicePixelRatio` change on Firefox 160+ (see the table above); on older Firefox it is refused and the refusal points at `emulate {deviceScaleFactor}` + a scale-1 capture instead. `tile:true` (`screenshot.tile`) is **not** a Firefox gap: measured against Firefox 153.0.3, `take_screenshot --fullPage true` on a 20,000px-tall page returned one 1366×20000 PNG at scale 1 from a single BiDi `captureScreenshot(origin:"document")` call — verified complete top-to-bottom (a marker at y=0, a marker at y=20000, an unbroken ruler through the middle, no truncation). Chrome's banding exists solely to route around its 16384-device-px encode cap; Firefox has no such cap, so there is nothing for tiling to work around, and auto-tiling correctly never fires there — a Firefox `fullPage` capture is already the whole page in one shot, however long. **`renderWidth`/`renderHeight` (`screenshot.renderSize`) are available on both backends** — that one is not a gap.

### Guarded close

On Chromium, pass `respectBeforeUnload: true` to `close_page`. On the CLI, use `cdp close_page --target <targetId> --respectBeforeUnload` or `--respectBeforeUnload=true`. The tool checks that the tab can respond, sends `Page.close`, and reports success only after observing the exact target disappear. Firefox rejects the option. All entry points reject unknown arguments.

A guarded close can return `success: false` with a `status` and `reason`:

- `canceled` means Chromium reported that the beforeunload prompt was declined, like choosing Stay.
- `dialog` means a dialog was observed open while its target still existed. The tool leaves unrelated dialogs unanswered and waits for an answer or destruction up to its deadline.
- `not-requested`: the close was never sent. A hung renderer or an already-open dialog can prevent the readiness check from answering.
- `unconfirmed`: the tool could not confirm an issued close. Chromium may still finish it after the tool returns. Check `list_pages` before assuming the target still exists.

The tool releases the lease on confirmed success. After dispatch, each unsuccessful result describes what the tool verified by the deadline. Chromium can finish a pending close after the tool detaches, including after someone answers a dialog. A declined beforeunload explicitly cancels that prompt’s close. A slow handler can run past the deadline and then prevent the close, leaving the tab open and potentially unresponsive while Chromium handles it. The lease stays with a surviving target and follows normal stale-target handling if the target later disappears. Chromium requires trusted interaction before showing a beforeunload prompt, so callers need their own evidence about unsaved input.

### Close only an untouched page

To clean up idle agent tabs, inspect the tab, then pass its `documentId` as `ifUntouched`: `cdp close_page --target <targetId> --ifUntouched <documentId>`. Chromium only. The check runs again inside that call, right before a guarded close. The tab closes only if all of this holds:

- It still shows the first document it loaded, the one you inspected, has one history entry, and is not the active tab in its window. The result of a submitted form stays open, and so does a page that another page in the tab went on to by script or link, or one the browser reports as reloaded. The browser sometimes reports that for a new tab too, which then stays open. A server redirect is fine.
- This toolkit opened it in the background, and no tool that may change a page has run on it since. `navigate_page` counts as one, reloads included. So does `evaluate_script`, whatever the script does, because a script can fill a field without leaving a trace the browser reports.
- Its document was never on screen and received no input. A tab opened or shown with `focus: true`, or released with `release_page {close: false}`, stays open.
- No text field holds text, and there is no editor, embedded document, closed shadow root, changed control or playing media. `scripted-page` and `unload-listener` alone don't keep it open.

Otherwise the tab stays open and the reply is `success: false`, `status: "kept"` and a `reason`. The same goes for anything the tool can't read, including the active tab when the tab-groups helper isn't installed. The call starts an installed helper that is asleep, and never installs one.

A tab whose first document can't be identified stays open too, for example a page that takes longer than about two seconds to answer.

A tool run in a frame counts for the tab it is in. A tool run in a worker, or in a frame whose tab is unknown, counts for every tab tracked at that moment.

A tab the toolkit opens gets a small file in `CDP_ARTIFACT_DIR` that says it is unused. A tool that may change the page deletes it before it runs, and without it the tab stays open. So a lost file, for example after a temp cleanup, never closes a tab. If the file can't be deleted, the tool is refused before it does anything. The error names the file and says what to fix. Tools on other tabs run as before.

A tool used on a tab without such a record, while another tab is being opened, can make that new tab stay open too.

Some use isn't recorded. Don't use `ifUntouched` on tabs that any of these may also change:

- a toolkit process with another `CDP_ARTIFACT_DIR`
- a toolkit process older than this version
- another debugger client
- another tab: a tool that runs in one tab counts only for that tab, even if the page then changes a second tab, for example through `BroadcastChannel`, storage events or `window.opener`
- code you left running in a worker, which changes a tab opened later

The `notObserved` list below applies here too: a page's own background work can end with the tab.

### Inspect a page before closing

Run `cdp inspect_page_close_state --target <targetId>` on Chromium. The tool uses the ordinary page lease gate and returns the resolved `targetId` and main document's opaque `documentId` (Chromium loader ID). A reload changes the document ID. `active` is the browser's tab-strip state, so a minimized window's tab can be active while the document is hidden.

The `blockers` array can report `author-closed-shadow`, `embedded-document` (including a PDF), `editor`, `unload-listener` (Window `beforeunload` or `unload`), `scripted-page` (executable script elements or inline event handlers present in the DOM), `changed-form-control` and `playing-media`. The read checks the main document and its open shadow roots for changes from form defaults, selected files, invalid input the browser is holding, and media playback. It skips native form-control shadow roots.

Never ignore `scripted-page` in your own checks. Expect it on most real pages. Treat a page with this blocker as having unknown unsaved state. A controlled input can copy the user's typed text into the field's default, so the value comparison can miss the edit and `scripted-page` may be the only signal.

`unknown` gives a field and a reason for observations the tool attempted but could not complete. If the main document changes during inspection, the tool returns unknown checks and a null document ID. `notObserved` lists inherent limits on every result: script history, workers, timers, transfers, downloads, isolated-world unload listeners, off-DOM media (including `new Audio()`), Web Audio, EditContext, and form-associated custom elements. For example, the tool can detect a registered Window unload listener after the script that set it is removed, but it cannot detect a draft that the removed script is holding in memory.

The read detaches when done and returns blocker kinds without page text, field contents, page URLs, or listener source. Some browser debugging transports may show a banner or consent prompt. Activation comes from the optional tab-groups helper's live worker. If the worker is absent or idle, the tool leaves the extension profile alone and returns `active:"unknown"`.

The caller decides whether to close. Empty `blockers` and `unknown` arrays mean the requested observations completed without a finding at that moment. State can change between calls, and a subsequent close is a separate operation.

## The tools (29 parity + 24 superset = 53)

This table is the **full view** — all 53 tools, which is what `cdp --list` and the MCP server's `CDP_TOOL_PROFILE=full` listing show (the MCP default lists only 7; see [Progressive disclosure](#progressive-disclosure)). They are partitioned into 16 static profile groups: `core` (13: list_pages, new_page, close_page, inspect_page_close_state, select_page, navigate_page, wait_for, take_snapshot, click, fill, type_text, evaluate_script, take_screenshot), `input` (9: hover, drag, scroll, dispatch_mouse, press_key, fill_form, upload_file, focus_emulation, click_focus_gated), `cookies` (3: list/set/delete_cookies), `network` (2: list/get_network_request), `console` (2: list/get_console_message), `mocking` (3: mock_request, list_mocks, clear_mocks), `emulation` (2: emulate, resize_page), `performance` (6: the four trace tools, take_heapsnapshot, lighthouse_audit), `recording` (2: start/stop_screen_recording), `leases` (3: claim_page, release_page, list_leases), `permissions` (1: grant_permissions), `dialogs` (1: handle_dialog), `downloads` (1: wait_for_download), `extraction` (1: extract_page), `tabs` (3: list_tab_groups, group_tabs, ungroup_tabs), `contexts` (1: list_contexts). `CDP_TOOL_PROFILE=core` narrows the MCP listing to the first group; any group it leaves out stays callable by name. See [Progressive disclosure](#progressive-disclosure).

The 29 parity tools are 1:1 with `chrome-devtools-mcp`; the 24 superset tools (`performance_trace`, the `list_cookies`/`set_cookie`/`delete_cookies` cookie group, the `mock_request`/`list_mocks`/`clear_mocks` group, the `claim_page`/`release_page`/`list_leases` lease group, the `start_screen_recording`/`stop_screen_recording` screen-recording pair, `scroll`, `dispatch_mouse`, `wait_for_download`, `grant_permissions`, the `focus_emulation`/`click_focus_gated` focus pair, `extract_page`, the `list_tab_groups`/`group_tabs`/`ungroup_tabs` tab-group trio, `list_contexts`, and `inspect_page_close_state`) are toolkit additions. Each row notes the underlying CDP method(s) and the precise parity gaps.

| MCP name | CDP method(s) | Parity notes / gaps |
|---|---|---|
| `list_pages` | `GET /json/list` | `all` flag also exposes worker/background and out-of-process (OOPIF) iframe targets; MCP lists only page tabs. A non-page targetId from this listing is accepted by any tool's `target` param as a bare id, and `take_snapshot` marks a cross-origin iframe node with `frame:"<targetId>"` (input inside such an iframe is invisible to the activity beacon — see "Staleness" below — but the frame itself is fully driveable as its own target). Each row additionally carries `origin` (`agent` or `unknown`, never `human`) plus `label`/`createdAt` for tabs this toolkit created, and, for a tab under an active lease of this backend, a `lease:{label,pid,idleMs,expiresAt,stale}` field (unconditional on `probe`). `probe:true` pings each page-type target's renderer (one bounded 500ms `Runtime.evaluate`, never more) and adds `responsive:boolean` plus `humanActiveMs` where that round trip found human-attributed input; a wedged/unreachable tab reports `responsive:false`, never an error for the whole call. Under `CDP_REQUIRE_LEASE` also reaps abandoned agent tabs first (destructively, only once a lease is `CDP_REAP_GRACE_MS` past its TTL — see "Staleness" below), reporting closures in an additive `reaped` array. This server's hidden tabs (`CDP_HIDDEN_TABS`) are listed last with `hidden:true`. |
| `new_page` | `Target.createTarget` (+ lease file) | Opens the tab in the background (`background:true`), so the user's visible tab and focus stay put; `focus:true` opens it in the foreground. Returns `{targetId,url}`; does not await navigation (use `navigate_page`). `claim:true` also claims the new tab and returns a `lease` token (`label`/`ttlMs` optional). Under `CDP_REQUIRE_LEASE` the tab is claimed and a `lease` returned even without `claim:true`. With hidden tabs on (MCP server: Vivaldi detected, or `CDP_HIDDEN_TABS=always`) a non-focus `new_page` opens a hidden tab instead and returns `hidden:true` (a `chrome://` page still opens as a background tab); see "Hidden tabs". The MCP server closes its non-focus tabs when it exits and refuses past `CDP_MAX_AGENT_TABS`; see "Close on exit and the agent-tab cap". With `CDP_TAB_GROUPS=1` the tab then joins a tab group; see "Automatic tab groups". |
| `close_page` | `Target.closeTarget`, opt-in `Page.close` (Firefox: `browsingContext.close`) | Requires an explicit target. A successful close releases that tab's lease. Pass `respectBeforeUnload:true` on Chromium to use [guarded close](#guarded-close), or `ifUntouched:<documentId>` to [close only an untouched page](#close-only-an-untouched-page). |
| `inspect_page_close_state` | `DOM.getDocument`, `DOMDebugger.getEventListeners`, `Page.getFrameTree` | Bounded Chromium-only [inspection](#inspect-a-page-before-closing) of one leased target and its current document. |
| `select_page` | selected-state file (+ `Target.activateTarget` with `focus:true`) | Writes a flat-file selected target and returns `{selected,focused}`; it raises the tab only with `focus:true`; `resolveTarget` does not read it, so `active` still means `index:0` unless a tool opts in. On a hidden tab, `focus:true` reopens its URL in a new visible tab, closes the hidden one, and returns the new id as `selected` plus `revealedFrom`. |
| `navigate_page` | `Page.navigate` / `Page.reload` + load events, or `history:'back'\|'forward'` (Chrome: `Page.getNavigationHistory` + `Page.navigateToHistoryEntry`; Firefox: `browsingContext.traverseHistory`) | Returns `{url,frameId,waitedFor}` (no auto-snapshot; a history move also returns `traversed:'back'\|'forward'`). `waitUntil` supports `load`/`domcontentloaded`. `reload:true` (+ `ignoreCache:true` for a hard reload). `url`/`reload`/`history` are mutually exclusive; going back from the first entry (or forward from the last) is an error naming the direction, never a silent no-op. Works on both backends. Chrome: a hidden sign-in page still waiting to draw (see `CDP_HIDDEN_FORM`) adds `hiddenForm`. |
| `wait_for` | `Runtime.evaluate` (poll `innerText`) | Text-substring waiting only; throws on timeout rather than returning `{found:false}`. Chrome: a hidden sign-in page still waiting to draw adds `hiddenForm`, or the hint to the timeout error (see `CDP_HIDDEN_FORM`). |
| `evaluate_script` | `Runtime.evaluate` / `callFunctionOn` | No live `page`/element handle; `args` are plain JSON. Main frame's main world by default; toolkit additions (Chrome): `context` runs it in one execution context, `allContexts:true` runs it in every one and returns a row per context (see [Nested frames](#nested-frames-and-late-contexts-context-list_contexts)). Toolkit addition: optional `savePath` writes the value to a JSON file and keeps it out of the response entirely. If `expression` is missing/empty and the call instead carries `function`/`code`/`js`/`script`/`fn`/`body`, the error names the wrong key and points at `expression`. One of four tools that also accept `target: "worker:<substring>"` (Chrome only, capability `worker.targets`) to reach an MV3 extension's background service worker — see "Driving MV3 extensions" below. |
| `list_cookies` *(superset)* | `Network.getCookies` | Reads the target page's cookie store, httpOnly cookies included, which `document.cookie` and therefore `evaluate_script` cannot see. Page-scoped on purpose, not the browser-wide jar (`Storage.getCookies`), so it answers for the tab you named. Optional `domain`/`name` filters; optional `savePath` writes the array to a JSON file and returns `{path,bytes,count,target}` with no cookie value in the response. |
| `set_cookie` *(superset)* | `Network.setCookie` | Writes one cookie, httpOnly and secure ones included, which `document.cookie` cannot create. Either `url` or `domain` is required and the call is refused with an error when neither is given. Chrome's `success:false` refusal is raised as an error rather than reported as a write. Answers `{set:true,target}` and never echoes the value back. `path` is passed through as given, never defaulted. |
| `delete_cookies` *(superset)* | `Network.deleteCookies` | Removes the named cookie, httpOnly ones included. Requires `name` plus `url` or `domain`, so a name-only call cannot sweep the store; optional `path` narrows further. Answers `{deleted:true,target}` with no count, because neither protocol reports one; read `list_cookies` before and after for a real count. |
| `take_snapshot` | `Accessibility.getFullAXTree` | uid is the raw `backendDOMNodeId` (stateless, non-sequential). Full tree of the target's main frame in one shot: a same-process nested iframe's contents are not in it (measured on Chromium 158). `interactiveOnly` is a toolkit addition, and so is `context` (Chrome): the tree of one nested frame (`getFullAXTree {frameId}`), see [Nested frames](#nested-frames-and-late-contexts-context-list_contexts). |
| `list_contexts` *(superset)* | `Runtime.enable` replay + `Runtime.executionContextCreated/Destroyed/Cleared` + `Page.getFrameTree` | Every JavaScript execution context in the target: `{id, uniqueId, frameId, origin, name, isDefault, type, isMainFrame, frameUrl, frameName}`. Waits for late contexts (`settleMs` quiet window, `settleCapMs` cap). Read-only. **Chrome only** (`runtime.contexts`). See [Nested frames](#nested-frames-and-late-contexts-context-list_contexts). |
| `click` | `Input.dispatchMouseEvent` | No implicit auto-wait/retry; resolves and acts once; re-snapshot between steps. `clickCount:3` triple-clicks (selects a paragraph/line in most editors). `modifiers` (Alt/Control/Meta/Shift) holds keys for the press and release, e.g. a shift-click — On Firefox it needs Firefox 160+ (`input.modifierClick`); an older Firefox throws rather than dropping the keys. |
| `hover` | `Input.dispatchMouseEvent` (`mouseMoved`) | Same single-shot model as `click`. |
| `scroll` *(superset)* | Chrome: `Input.dispatchMouseEvent{type:'mouseWheel'}`; Firefox: BiDi's `wheel` input source | Anchor at `uid`/`selector`/`x`+`y`, or the viewport center if all three are omitted; an element anchor is scrolled into view first. At least one of `deltaX`/`deltaY` is required (positive `deltaY` scrolls down, positive `deltaX` scrolls right — wheel convention). Returns `{x,y,deltaX,deltaY,target}`. Works on both backends. |
| `drag` | Chrome: `Input.dispatchMouseEvent` (press→move→release), or `mode:"html5"`: `Input.setInterceptDrags` + `Input.dispatchDragEvent` | `mode:"mouse"` (default) sends a synthetic mouse drag; Chrome does turn this into a real HTML5 drag too, but which `dragenter`/`dragover`/`drop` events reach the page depends on where the interpolated pointer path lands — at the default `steps:2`, a standard HTML5 drop zone (`preventDefault` inside `dragover`) sees zero `dragover` events and refuses the drop. `mode:"html5"` replays the page's own drag data as `dragEnter`/`dragOver`/`drop` exactly at the destination, so it works regardless of pointer path — **Chrome-only** (`input.html5Drag`), rejected with a clear error under Firefox. `steps` (default 2) sets the interpolated-move count for mouse mode. Destination is `to:{uid\|selector\|x,y}` or a new `by:{dx,dy}` offset (sliders, map panning); exactly one of `to`/`by` is required. |
| `dispatch_mouse` *(superset)* | `Input.dispatchMouseEvent` (one event per call) | The raw primitive: dispatch exactly one `move`/`down`/`up` at absolute viewport coordinates (`x`/`y` required on every call — CDP has no notion of a "current pointer position"). Compose your own move/down/move/up sequences for anything a physical mouse can do that `click`/`drag`'s fixed sequences can't: canvas drag-painting, marquee/rubber-band selection, a custom-hit-testing widget. Takes the same `button`/`clickCount`/`modifiers` as `click`. Firefox 160+ too (`input.raw`, via `input.performActions`; `clickCount` ignored there), refused `unsupported` on an older Firefox. |
| `focus_emulation` *(superset)* | `Emulation.setFocusEmulationEnabled` | Makes the tab *believe* it is focused (`document.hasFocus()`→true, visibility stays `visible`, focus events fire) while the real OS window stays put — no focus theft. The primitive that unlocks focus-gated UI (a button a site disables unless its tab is focused, e.g. the Claude Code OAuth **Authorize** button) on a background tab. Call with `enabled:false` to restore. **Chrome-only** (`emulate.focus`): BiDi's emulation module has no focus primitive, so absent from `tools/list` under `--browser firefox`. |
| `click_focus_gated` *(superset)* | `Emulation.setFocusEmulationEnabled` + `Input.dispatchMouseEvent` | The one-call compose: enable focus emulation, poll until the button (CSS selector or exact visible-text match, e.g. `"Authorize"`) exists **and** is enabled, deliver a **trusted** click (`isTrusted:true` — a content script's synthesized events can never satisfy a focus gate), then restore emulation (always, unless `keepFocus`, even on throw). Timeout error names the failure mode ("never located" vs "found but stayed disabled"). Same **Chrome-only** gap as `focus_emulation`. |
| `fill` | `Input.insertText` | Atomic paste-like commit, not per-character keystrokes. Toolkit addition (Chrome, also on `click`, `hover`, `type_text`, `fill_form`): `context` finds the `selector` inside a nested frame, `'auto'` searches every frame. |
| `fill_form` | per field: `callFunctionOn` + `insertText` | Array of `{uid|selector,value}`; same insertText caveat. |
| `type_text` | `Input.insertText` | Appends (does not clear first); insertText, not per-key. |
| `press_key` | `Input.dispatchKeyEvent` | Curated named-key table + single chars; not the full Puppeteer KeyInput enum. |
| `upload_file` | `DOM.setFileInputFiles` | Requires a resolvable `<input type=file>` (uid or selector). |
| `take_screenshot` | `Page.captureScreenshot` (+ `Page.getLayoutMetrics` on **every** capture) | Full-page uses `captureBeyondViewport` + a layout-metrics clip. `scale` (>0, ≤8; Firefox 160+ via a one-capture `devicePixelRatio`) multiplies output pixels for one capture: output px = `ceil(css × scale × devicePixelRatio)`, and the page is never told (`devicePixelRatio`/`innerWidth` are unmoved). `renderWidth`+`renderHeight` (**both backends**, required together) emulate a viewport for one capture and restore it after — media queries flip, so this is how you shoot a responsive page at 1920×1080 from a tab that isn't. Chrome cannot encode past **16384 device px per side** and does not refuse politely there, so past the cap the capture is taken as vertical bands and stitched losslessly into one PNG (`tile`, auto by default; `tiled`/`bands` on the result): a 140,982 CSS px page returns 2780×281964 px in 18 bands instead of hanging and wedging the tab. Banding is vertical only (an over-wide projection is refused, not split), PNG-only, and never with `returnBase64`; content the page loads only on real scroll renders blank past the first viewport. `width`/`height` are decoded from the encoded bytes and omitted when undecodable. |
| `start_screen_recording` *(superset)* | `Page.startScreencast` / `Page.screencastFrame` / `Page.screencastFrameAck` | **Toolkit addition; chrome-devtools-mcp has no screen-recording tool.** Opens a persistent per-target connection and spools frames to a ledger on disk; pairs with `stop_screen_recording` in the SAME process, for the same cross-process reason as `performance_start_trace`. ffmpeg is probed here so a missing encoder fails before a recording is captured. Chrome only: absent from `tools/list` under `--browser firefox` (needs `capture.screencast`, which BiDi has no primitive for). |
| `stop_screen_recording` *(superset)* | `Page.stopScreencast` (+ ffmpeg encode) | Assembles the spooled frames into an H.265 (`hevc_videotoolbox`, falling back to `h264_videotoolbox` → `libx265` → `libx264`) MP4 using per-frame durations from the capture ledger, coalesced onto ffmpeg's 40ms concat-demuxer grid. Returns `{path,bytes,durationMs,frameCount,encodedFrames,codec,encoder,width,height,droppedFrames,target}` (`frameCount` captured vs. `encodedFrames` in the video). On an ffmpeg failure the spool is kept and the exact re-run command is named in the error. |
| `emulate` | `Emulation.*` / `Network.emulateNetworkConditions` | Stateless: UA/CPU/media/network overrides reset when the per-call connection closes. No named device presets. |
| `resize_page` | `Emulation.setDeviceMetricsOverride` | Verifies via `window.innerWidth/innerHeight`. Override persists on the target. |
| `handle_dialog` | `Page.javascriptDialogOpening` / `handleJavaScriptDialog` | Caller arms first and triggers out-of-band (or `handleDialogForExpression` to trigger-and-handle atomically). Supports wait-for-next and auto-handle-for-N-ms. |
| `list_console_messages` | `Runtime`/`Log` events (+ `Page.reload`, or LISTEN for `durationMs` on a worker target) | `reload:true` records console+network into a unique per-capture file; default read returns the latest. Args flattened best-effort. Accepts `target: "worker:<substring>"` (Chrome only) to capture an MV3 service worker's `console.log` — see "Driving MV3 extensions" below. |
| `get_console_message` | reads the shared "latest" buffer | Index into the latest capture; throws if out of range. Resolves a worker-keyed buffer too, but is deliberately not advertised as worker-capable (see CHANGELOG 1.9.1). |
| `list_network_requests` | `Network.*` events (+ `Page.reload`, or LISTEN for `durationMs` on a worker target) | Correlated rows from the per-capture buffer; redirect chains collapse to the first row. No timing breakdown / POST data. Accepts `target: "worker:<substring>"` (Chrome only) to capture the requests an MV3 service worker itself makes — see "Driving MV3 extensions" below. |
| `get_network_request` | above + `Network.getResponseBody` | Bodies only via a fresh capture (CDP serves bodies from the live session); `includeBody` matches by **url**. Worker-capable, same as `list_network_requests`. |
| `performance_start_trace` | `Tracing.start` / `dataCollected` | Works ONLY within one process; a live trace buffer is bound to its connection. Use `performance_trace` for robustness. |
| `performance_stop_trace` | `Tracing.end` / `tracingComplete` | Must run in the SAME process as `performance_start_trace`; throws a clear error otherwise. |
| `performance_analyze_insight` | parses a trace JSON file | A **CDP-native approximation** of the MCP insight analyzer (FCP/LCP/CLS/TBT/long-tasks); close but not byte-identical. Requires an explicit `tracePath`. |
| `take_heapsnapshot` | `HeapProfiler.takeHeapSnapshot` | Returns `{path,bytes,chunks,target}`; does not parse the snapshot. Written to disk as it arrives, so a large one is never held in memory (load the `.heapsnapshot` in the DevTools Memory panel). |
| `lighthouse_audit` | **none (non-CDP)**, spawns `npx --yes lighthouse …` | The toolkit's sole non-CDP tool. Defaults to the desktop preset. Returns numeric category scores (full report on disk). |
| `performance_trace` *(superset)* | `Tracing.*` (+ `Page.reload`) | **Toolkit convenience.** A robust single-call trace: start → optional reload → capture for `durationMs` → end → write the trace JSON → return `{path,bytes,events,metrics}`. Preferred over the `start`/`stop` pair (CDP tracing is browser-global and bound to one connection). |
| `mock_request` *(superset)* | `Fetch.*` (+ `Page.reload`) | **A fake backend.** Registers a rule on a target's persistent session: fulfill with a canned response, fail, or continue (with optional `delayMs`/`failRate`). Persists across reloads until `clear_mocks`. Request-stage only. Cached requests aren't intercepted (use `reload:true`). |
| `list_mocks` *(superset)* | `Runtime.evaluate` (liveness probe) | Lists active mock sessions with rules + hit counts; prunes sessions whose tab closed. |
| `clear_mocks` *(superset)* | `Fetch.disable` | Tears down the resolved target's mock session (or all with `all:true`). |
| `claim_page` *(superset)* | `Target.createTarget` + lease file | Opens a fresh tab in the background and claims it (no `target`/`targetId`; `focus:true` opens it in the foreground), or takes over a tab that is already open (`target`, any selector, or the exact-id `targetId`) and returns an opaque lease token plus `opened` (true only when this call created the tab). Never steals a tab another live process holds. Also returns `humanActiveMs` (ms since input this server did not dispatch; `null` means no data, never "no human") and, on a takeover of a tab a human used within the last 30s, a `contention` warning; the claim is never refused for it. MCP only; the CLI refuses it. The `search_tools` and `call_tool` meta-tools are likewise MCP-only. |
| `release_page` *(superset)* | lease file | Gives a lease back via `lease` (the token) or `target` (a selector, for a lease the gate auto-acquired and so never handed out a token for). Idempotent. Closes the tab by default when this toolkit's creation ledger says it opened it; leaves a merely-claimed tab open. Override either way with `close`. |
| `list_leases` *(superset)* | lease file | Who holds what, with pid liveness and reclaimability, plus computed `idleMs`/`expiresAt` and, where the tab's beacon answers, `humanActiveMs` (absent, not null, when there's no answer). Needs no token; never returns the nonce. A lease file that could not be read or parsed is reported as an `unreadable` row instead of being skipped (with `idleMs`/`expiresAt` omitted). Under `CDP_REQUIRE_LEASE` also reaps abandoned agent tabs, reporting closures in an additive `reaped` array. |
| `wait_for_download` *(superset)* | `Browser.setDownloadBehavior` + `Browser.downloadWillBegin`/`downloadProgress` on a standing browser-endpoint connection | Waits for a download to finish and returns it as a real file on disk: `{path,suggestedFilename,bytes,url,target}`. **Ordering rule, not optional:** call `wait_for_download{arm:true}` *before* the click that starts the download, then click, then call `wait_for_download` again to collect it — arming this late is not a preference, it's because Chrome reverts the download-behavior override the instant the arming client disconnects, and denies an unarmed download outright. **Browser-global side effect:** while armed, *every* download in the browser is redirected into the toolkit's downloads directory. **MCP-server only:** the arm lives on a connection this server process holds open; the one-shot CLI's connection dies with the process, so nothing is captured there. Firefox 160+ too (`browser.setDownloadBehavior`), where each call re-arms and the profile's normal download folder is restored when it returns. |
| `grant_permissions` *(superset)* | `Browser.grantPermissions` / `Browser.resetPermissions` on the same standing connection | Grants permissions (`geolocation`, `notifications`, `clipboardReadWrite`, ...) for an origin up front, so a page doesn't show a prompt no agent can click. Keyed by **origin**, not tab — every tab on that origin is affected, including ones opened later. `reset:true` clears this server's previous grants first (or instead); note CDP's reset is not origin-scoped, so it clears every origin at once. Same MCP-server-only reasoning as `wait_for_download`: Chrome discards the grant the moment the granting connection closes. Firefox 160+ too (`permissions.setPermission`), with the name mapping and persistence notes in the Firefox section. |
| `extract_page` *(superset)* | `Runtime.evaluate` (clean the HTML in-page) → **non-CDP** `fetch` of an OpenAI-compatible `/chat/completions` endpoint | Sends the page's cleaned HTML plus your JSON Schema to the endpoint and returns **schema-conformant JSON** instead of prose. **The default endpoint is loopback** — llm-ferry at `http://127.0.0.1:8090/v1`, model `schematron` — so page content stays on this machine unless the operator points `baseUrl`/`CDP_EXTRACT_BASE_URL` elsewhere (see [Structured page extraction](#structured-page-extraction-extract_page)). The extraction *instructions* live in the schema's property `description`s; a schema whose properties carry none is rejected up front. Over `maxChars` (default 300000) it fails with `html_too_large` rather than truncating — shrink with `selector`/`clean:"aggressive"` or raise the cap. `usage` tokens (and cost, when the endpoint reports it) come back inline on every call; `savePath` keeps large payloads out of the transcript. `prompt:"schematron"` (or `CDP_EXTRACT_PROMPT`) swaps the default HTML-only user message for the open-weight Schematron model-card prompt with the schema inline — needed when `baseUrl` points at a locally served open-weight Schematron. Works on both backends. |
| `list_tab_groups` *(superset)* | helper extension: `chrome.tabGroups.query` + `chrome.tabs.query` + `chrome.debugger.getTargets` | Every window's tab groups: `{groupId, title, color, collapsed, tabs:[{tabId, targetId, index, url, title, pinned}]}`, plus each window's ungrouped count (`includeUngrouped:true` lists those tabs too). `targetId` is the CDP id every other tool takes as `target`. Installs the helper on first use (see [Tab groups](#tab-groups-chrome-family)). **Chrome-family only** (`browser.tabGroups`). |
| `group_tabs` *(superset)* | helper extension: `chrome.tabs.group` + `chrome.tabGroups.update` | Puts tabs (exactly one of `tabIds`, `targetIds`, `urlMatch`) into a new group (optional `title`, `color`, `collapsed`) or an existing one (`groupId`). A selection across several windows is refused unless `windowId` names the window the group goes in; tabs from other windows are then moved there and reported in `moved`. Never focuses a window. Fails loudly on a browser that accepts the call but creates no real group (Vivaldi). |
| `ungroup_tabs` *(superset)* | helper extension: `chrome.tabs.ungroup` | Takes tabs out of their groups (a selector, or `groupId` for a whole group); an emptied group disappears. Tabs stay open where they are. Returns `ungrouped` (with each tab's former `groupId`) and `alreadyUngrouped`. |

## Nested frames and late contexts (`context`, `list_contexts`)

Chrome only. A target (a tab, an out-of-process iframe, an Electron or WebView2 webview) often holds documents that are **not** targets of their own: every same-process `<iframe>` is a frame inside its parent's renderer, with its own JavaScript realm. CDP calls each realm an *execution context*. Without help, `evaluate_script` and every css `selector` run in the target's main frame only, so an input inside a nested frame reports `css '#chat-input' matched no element` even though it is on screen. `frame:<substr>` does not reach it either: that picks out-of-process iframe **targets**, and a same-process frame is not one.

S-T: a webview page that loads its chat box in an inner `<iframe>` has two separate `document`s. `document.querySelector` in the outer one never sees the inner one's input.

```bash
cdp list_contexts --target 'frame:/webview'
cdp fill --target 'frame:/webview' --selector '#chat-input' --value 'hi' --context auto
cdp evaluate_script --target 'frame:/webview' --allContexts true --expression 'document.querySelector("#chat-input") !== null'
cdp take_snapshot --target 'frame:/webview' --context 'name:active-frame'
```

- **`context`** (on `click`, `hover`, `fill`, `type_text`, `fill_form`, `take_snapshot`, `evaluate_script`): a number (an id from `list_contexts`), `id:<n>`, `frame:<frameId>`, `url:<substring>` (the frame's url, else the context's origin), `name:<substring>` (the `<iframe name>`, else the context's name), or `'auto'`. Element tools report the context they used as `{context:{id, frameId, frameUrl}}`.
- **`'auto'`** (element tools with a css `selector` only) tries the main frame first, then every other frame's main world in creation order, and uses the first whose document matches the selector. It keeps polling while late frames appear, up to the cap, then fails naming every frame it searched. `evaluate_script` and `take_snapshot` refuse `'auto'`: there is no selector to match, so use `allContexts:true` or name the context.
- **`allContexts:true`** (`evaluate_script`) runs the expression in every context and returns one row per context: `{contextId, frameId, origin, name, isDefault, type, frameUrl, frameName, value}`, or `error` instead of `value` when that context threw. One context failing never fails the call. It cannot be combined with `context`, and `savePath` writes the whole row array.
- **Late contexts.** `Runtime.enable` replays the contexts that exist at that moment, but a frame still being built shows up hundreds of ms later (an Electron webview inserting its chat frame after load, a lazily added iframe). So the toolkit listens before it enables, then waits until no context has appeared or gone for `settleMs` (default 500, `CDP_CONTEXT_QUIET_MS`), capped at `settleCapMs` (default 2000, `CDP_CONTEXT_CAP_MS`). A named `context` waits until it exists, up to the cap, and does not stop at the quiet window.
- **Isolated worlds.** Extensions (ad blockers, password managers) add an *isolated world* context to most frames. It shares the frame's DOM, so `allContexts` shows it as a second row for the same frame. `url:`/`name:`/`frame:` prefer the frame's main world and only pick an isolated world when nothing else matches; `'auto'` never tries one; a numeric id can still name one on purpose.
- **Ambiguity is an error, not a guess.** A substring that matches two frames fails and lists both with their ids.
- **Ids** stay valid across calls for a context's life (measured on Chromium 158: two separate connections to one target see the same ids). A frame that navigates or is removed gets a new id; re-run `list_contexts`.
- **Clicks land where the element is on screen.** In a nested frame, `click`/`hover` aim at the element's `DOM.getContentQuads` center (root-viewport coordinates), not its frame-local `getBoundingClientRect`.
- **Not on Firefox:** BiDi has realms, but this toolkit's BiDi driver does not expose them yet, so `context`, `allContexts` and `list_contexts` fail with a Chrome-only error rather than silently running in the top document. On Firefox `list_contexts` is absent from `tools/list`.

`bun run contexts:smoke` proves it against a real Chrome-family browser (`CDP_BASE`): it serves a page whose cross-site iframe inserts a nested frame 600ms after load, opens one background tab of its own, and checks fill, click, `allContexts`, `list_contexts` and `take_snapshot` there before closing the tab.

## Tab groups (Chrome-family)

`list_tab_groups`, `group_tabs` and `ungroup_tabs` read and build the browser's native tab groups: the named, colored chips in the tab strip. CDP has no tab-group domain, so the toolkit installs a tiny MV3 helper extension (permissions `tabs`, `tabGroups`, `debugger`; no host access, no content scripts) and calls `chrome.tabGroups` from its service worker. Facts measured on Helium (Chromium 158) and Vivaldi (Chromium 156) before building it:

- **Install is one CDP call.** `Extensions.loadUnpacked` on the browser endpoint installs the helper from `$CDP_ARTIFACT_DIR/tab-groups-helper` (default `/tmp/cdp-toolkit/tab-groups-helper`). A fixed manifest `key` pins its id to `fnoambimeopboidifdmagpjfihclpilo` whatever the path. The helper stays in the profile afterwards; remove it with `Extensions.uninstall {id}` or the browser's extensions page.
- **The worker sleeps, so every call wakes it.** An idle MV3 worker is evicted after about 30s and a browser restart leaves it stopped; re-running `loadUnpacked` brings it back in milliseconds. The helper reports a content hash of its own code, so a stale copy from an older toolkit is replaced, never called.
- **No infobar, no focus change.** Tab-to-target mapping uses `chrome.debugger.getTargets()`, which never attaches. Grouping and moving tabs between windows did not change the frontmost app in any run.
- **Cross-window grouping is explicit.** `chrome.tabs.group` on tabs from several windows silently moves them all into the last-focused window (and closes windows it empties). `group_tabs` refuses such a selection unless you pass `windowId`, and reports every moved tab.
- **The browser must run on this machine** (the helper directory is a local path the browser reads), and the tools need no lease: they act on tabs by id, not through a page connection.
- **Vivaldi is not supported.** It answers `chrome.tabs.group` with an id but keeps its own tab stacks: the "group" has `windowId -1` and no tabs. So when the browser is detected as Vivaldi (or `CDP_BROWSER=vivaldi`), all three tools refuse up front with `Vivaldi does not support Chrome tab groups` and the helper extension is never installed; on a Vivaldi the detection missed, `group_tabs` still fails with an error saying so. Firefox: absent (see above).

```json
{"tool": "group_tabs", "arguments": {"urlMatch": "github.com/myorg", "windowId": 1234, "title": "Reviews", "color": "purple"}}
```

## Automatic tab groups

With `CDP_TAB_GROUPS=1` every tab the toolkit opens joins a tab group, so agent tabs and the person's tabs are easy to tell apart in the tab strip. It is off by default because it installs the helper extension above, and it can move tabs in the strip.

- **Which group.** A background tab joins the group named by its `label`, else `CDP_AGENT_LABEL`, else `CDP_TAB_GROUP_AGENTS`. A tab opened or shown with `focus:true` joins `CDP_TAB_GROUP_PERSON`. An agent label equal to the person's title is not grouped. Groups are per window: a tab is never moved to another window.
- **After the tab opens, never in its way.** `new_page` returns without waiting. If grouping fails or the browser has no Chrome tab groups (Vivaldi), the tab just stays ungrouped. Grouping does not change the active tab or bring the browser forward.
- **A tab is placed once.** The only later move is from the agent group to the person's group when the tab is shown, and only if it is still where the toolkit put it. A tab the person dragged out is not put back, and a tab the person opened is never grouped, even when an agent claims it. Pinned tabs are left alone.
- **Popups** join their opener's group. A popup of a tab the person dragged out loses its origin record, so nothing closes it. The browser may still place it in a group, because it inserts popups beside the active tab.

### The origin record, for cleanup tools

Every tab the toolkit opens has a JSON record, `$CDP_ARTIFACT_DIR/origin-<backend>-<targetId>.json`. These fields are written whether or not grouping is on, except `group`:

| Field | Values | Meaning |
|---|---|---|
| `openedBy` | `server`, `cli` | An MCP server opened it, or a one-shot CLI call whose tab is meant to outlive it. |
| `kept` | `true`, `false` | Whether it was left open on purpose. |
| `keptWhy` | `shown`, `released` | Only with `kept:true`. Opened or shown with `focus:true`, or given up with `release_page {close:false}`. |
| `group` | a title | The group the toolkit put it in, written once the tab is in it, so it can appear a moment after `new_page` returns. |

**A missing field means unknown, and an unknown tab should be left open.** That covers records from before 3.13.0. To see whether the person moved a tab, compare `group` with the title `list_tab_groups` reports for its `targetId`. The toolkit's own cleanups (close on exit, the `CDP_REQUIRE_LEASE` reap) skip kept tabs, moved ones and records with no `kept`. After a browser restart, restored tabs have new ids and no record, so they are left open too.

`bun run tab-grouping:smoke` (with `CDP_BASE` on a throwaway browser) checks this live.

## Driving MV3 extensions

An MV3 extension's logic lives in a background **service worker**, not a page, so `chrome.storage.local`, `chrome.runtime`, and everything else the extension owns is unreachable through a page-typed selector. Four tools accept `target: "worker:<substring>"` (Chrome only, capability `worker.targets`) — `evaluate_script`, and, as of 1.9.1, `list_network_requests`, `get_network_request`, and `list_console_messages` — any substring of the worker's url, so `worker:<extension-id>` and `worker:background.js` both work:

```json
{"tool": "evaluate_script", "arguments": {"target": "worker:ekgaohljhieodkfggjkfgmmamfpngdhn", "expression": "chrome.storage.local.get()", "args": []}}
```

A few facts worth knowing before you reach for it, all measured against a real browser rather than assumed:

- **An idle MV3 worker is evicted within seconds of its last activity, and once evicted it is invisible to every target listing** — not "stopped and still visible," genuinely absent from `/json/list` and `Target.getTargets` under any filter. So a `worker:` miss almost always means "asleep," not "wrong id," and the error says so.
- **`wake` defaults to `true`:** a selector that matches nothing, or a known-but-stopped worker, is started for you first, then re-resolved. Pass `wake:false` to fail fast instead — the error then teaches the eviction fact rather than reading like a typo.
- **A wake is verified by re-reading the target list, never by the start command's own result** — Chrome's start command reports success even for a scope that doesn't exist, so nothing here trusts it.
- **Worker targets bypass the lease gate entirely.** `claim_page`/strict mode never mint a lease for a worker-targeted call, on any of the four tools; a worker id is Chrome's to create and destroy, not this toolkit's to fence.
- **If you're loading your own unpacked extension for testing, `--load-extension` does nothing on recent Chrome**, even with the documented unblock flag. Use `Extensions.loadUnpacked` over CDP instead (what this toolkit's own extension smoke does).
- **The extension id is a hash of the unpacked extension's absolute path**, so it's deterministic across loads from the same directory but differs from the id a packed/store install would get — don't hardcode an id copied from a different machine's path.
- **Before deep-debugging something that looks like "the toolkit can't see it," check you're driving the build you think you are:** `evaluate_script {target:"worker:<id>", expression:"chrome.runtime.getManifest().version"}`. Chrome keeps serving a stale unpacked build's worker until you explicitly reload the extension, and an outdated loaded build mimics every symptom below.

### Watching what a worker sends and logs (1.9.1)

`list_network_requests`, `get_network_request`, and `list_console_messages` record a worker the same way they record a page — over the worker's own CDP session, the same `Network`/`Runtime` domains, the same `get_*` follow-up for bodies — with one difference: a worker capture can't be driven by reload. Measured against Chrome 151.0.7922.109: `Page.enable`/`Page.reload` don't exist on a worker session (`-32601 'Page.enable' wasn't found`), so a worker capture LISTENS for `durationMs` instead of reloading; `Network.requestWillBeSent`/`responseReceived`/`loadingFinished` and `Runtime.consoleAPICalled` all arrive on that same session, and `Network.getResponseBody` serves the body, exactly like a page capture.

```json
{"tool": "list_network_requests", "arguments": {"target": "worker:ekgaohljhieodkfggjkfgmmamfpngdhn", "reload": true, "durationMs": 5000}}
```

- **Recording a worker keeps it alive for the length of the capture — a documented side effect, not a bug.** A held CDP session suppresses MV3 idle eviction (measured: alive and still emitting events at 60s held; evicted ~30s after the recorder detaches). Watch a worker and Chrome won't put it to sleep out from under you until you stop.
- **`wake` (default `true` on a capture) is refused on a read-only call and on a bare target id**, rather than accepted and quietly doing nothing useful. A worker that idle-evicts and restarts comes back under a brand-new target id (measured: re-minted on every restart), and the buffer is keyed by id, so waking on a *read* would hand back a live worker with an empty buffer — "0 requests" for a capture that really did record some, a zero shaped like an answer. Re-run with `reload:true` to record a fresh capture instead.
- **A worker woken by the capture has already run its top-level code by the time the recorder attaches**, so a fetch it makes at startup can be missed. Trigger the request you want to observe (a message, an alarm) after the capture starts rather than relying on the worker's own boot-time fetch.
- **A `self.fetch` monkeypatch via `evaluate_script` won't reliably intercept a worker's requests, and reading a module-scoped value from `evaluate_script` won't reliably work either — both for ordinary JavaScript reasons, not a service-worker-specific one.** A value bound at module top level is not visible from `evaluate_script`'s global scope (plain lexical scoping, identical in a page); assigning `self.fetch` cannot rebind a `fetch` reference the module already captured (closure semantics, also identical in a page). `list_network_requests`/`get_network_request` observe the `Network` domain on the worker's own session directly and need neither.

`worker:` is deliberately absent everywhere else — `close_page`/`select_page`/`release_page` and `claim_page`'s `target` stay page-only, refusing the arm by name rather than silently missing, and Firefox refuses it with a capability error (`worker.targets`), since WebDriver BiDi has no extension-service-worker target to map onto.

## Parallel tabs: many agents, one browser

Two agents pointed at the same Chrome both resolve `target: active` to whatever tab the human last focused. Nothing errors. Each one gets plausible, well-formed output from the wrong page: a snapshot of someone else's form, a fill that lands in someone else's field. A crash gets caught; a silent wrong-tab success does not.

`claim_page` fixes that by handing you an opaque lease token for one tab:

```json
{"tool": "claim_page", "arguments": {"url": "https://example.com", "label": "checkout-agent"}}
```

```json
{"lease": "chrome:1A2B...:0f3c...", "targetId": "1A2B...", "url": "https://example.com", "label": "checkout-agent", "ttlMs": 900000, "expiresAt": 1754400000000}
```

Pass that token as `lease` on every later call against the tab. `new_page` with `claim: true` does the open-and-claim in one call. `release_page` gives it back and, by default, closes the tab if this toolkit opened it (see "Close on release" below). `list_leases` shows who holds what.

**Firefox: the ceiling is one BiDi session per browser instance, but several PROCESSES can now drive it at once.** The `claim_page`/`release_page`/`list_leases` tab-lease group works under both backends, but a real asymmetry sits underneath it. Chrome accepts unlimited concurrent CDP connections, so "many agents, one browser" there means many genuinely independent sessions. Firefox permits only **one** WebDriver BiDi session per browser instance (see [Firefox](#firefox-webdriver-bidi)) — that ceiling is real and does not move — but as of the BiDi multiplexer described there, several cdp-toolkit *processes* attached to the same Firefox now share that one session by joining a mux fronting it rather than waiting their turn for it: each still claims and drives its own tab concurrently, measured at 4 distinct server processes with a call in flight at once, not the historical one-at-a-time wedge. Expect Chrome-style *within-process* concurrency (many subagents, one server, unlimited connections) on Chrome; on Firefox the tabs are still leasable per process exactly the same way, and the session underneath is one shared real session multiplexed across processes rather than independent ones — `CDP_FIREFOX_MUX=off` is the one setting that goes back to strict serialization.

**Opt in, and only ever a refusal — this is the default, with `CDP_REQUIRE_LEASE` unset.** A tab nobody claimed behaves exactly as it did before. Omitting `lease` is identical to pre-1.2 behavior in every respect: no default changed, no return shape changed, no previously legal call now needs a new argument. This is why it was 1.2 and not 2.0.

### Strict mode: `CDP_REQUIRE_LEASE`

The default above is opt-in on purpose, but opt-in means an agent that never learns the protocol never gets the protection either. `CDP_REQUIRE_LEASE=1` (also `true`/`yes`/`on`, case-insensitively), read only by a long-lived MCP server process (never the CLI, see below), turns holding a lease from optional into mandatory: any call that resolves to a tab nobody holds now **acquires** a lease on it instead of driving it lease-free, so "you cannot drive a tab you do not hold" becomes literally true rather than a convention an agent can forget. `new_page` claims the tab it just created even without `claim:true`, for the same reason: a tab nobody holds the instant it exists is a tab the very next call would have to auto-acquire anyway.

That auto-acquired lease is a weaker tier than an explicit one, and the difference is what keeps strict mode ergonomic instead of a second protocol to learn:

- **Auto** (acquired by the gate, or by `new_page` without `claim:true`): owned by a *process*. Any later call from the same pid passes with no `lease` argument at all; only another process is refused.
- **Explicit** (`claim_page`, or `new_page{claim:true}`): still demands its token on every call, even from the process that claimed it. This is how one subagent fences a tab off from sibling subagents that share its pid, since a Claude Code session's subagents all run inside one MCP server process.

An unleased tab under strict mode is still refused to a different process exactly as under the default: the tab's whole selector surface (`active`, no target, `index:N`, `url:`, `title:`, `label:`, a bare targetId) all resolve through the same gate, so there is no selector form that quietly bypasses acquisition. Turning `CDP_REQUIRE_LEASE` off never locks a process out of leases it already holds: the pid-only check on an auto lease is not itself gated on the flag, only the *acquiring* is.

**Strict mode is MCP-only, unconditionally, not by convention.** The CLI never reads `CDP_REQUIRE_LEASE` as true no matter how it is set, because a CLI invocation is one process per call: a lease it auto-acquired would be reclaimable by the dead-pid rule the instant that process exited, which is a worse position than no lease at all, and reap (below) would then read that instantly-dead-pid record as an abandoned agent tab and could close it the next time anything lists pages.

**What can newly fail.** Any call that resolves to a leased tab without presenting that tab's token is refused, naming the tab, its url, and the label of whoever holds it. That is every selector form, not one of them: `active` or no target at all, `index:N`, `url:<substring>`, `title:<substring>`, `label:<name>`, and a bare targetId all reach the same check. The case worth singling out is `active` (or no target) against a leased tab index 0, because there you did not name the tab and before 1.2 the call silently succeeded against whatever tab happened to be first. That refusal is the point of the feature, and it is called out here rather than left to be discovered.

**Reclamation.** A lease is reclaimable when its owning process is gone, or when `lastUsedAt` is older than `ttlMs` (default 15 minutes, `CDP_LEASE_TTL_MS`). Those two are the whole list. A lease whose tab is no longer open is *reported* by `list_leases` as `target-gone` (the browser has no target of any type with that id, so another process's open hidden tab is not reported as gone), which is useful to see, but that report is not what frees it: such a record is freed by the same two rules as any other, whichever lands first. Every checked call refreshes `lastUsedAt`, so an agent that is working never expires and no heartbeat is needed. Reclaiming mints a fresh nonce, which invalidates the previous owner's token: a stalled agent that comes back cannot keep driving a tab someone else now owns. This applies equally to an auto lease and an explicit one; the tier only changes who may use the lease without a token, never how or when it goes stale.

### Taking over a tab that is already open

`claim_page` had one mode before: open a fresh tab (or claim an exact `targetId`) and return a token for it. Neither covers "work in the tab I already have open", the ordinary shape of a human handing an agent a task in a tab that is already sitting in front of them, since a human does not have a targetId to hand over. `target` is that path — the toolkit's whole selector grammar, resolved against the tab that is actually there:

```json
{"tool": "claim_page", "arguments": {"target": "active", "label": "continuing-agent"}}
```

```json
{"lease": "chrome:9F1A...:7b2e...", "targetId": "9F1A...", "url": "https://app.example.com/inbox", "label": "continuing-agent", "ttlMs": 900000, "expiresAt": 1754400000000, "opened": false}
```

`opened: false` says this call took over a tab rather than creating one; it is `true` only from the fresh-tab mode. That flag matters because `release_page` reads the same distinction: a tab `claim_page{target}` took over has no creation-ledger record (this toolkit did not open it), so releasing it always leaves it open, regardless of `close`. Two safety properties hold without exception: **a selector that matches nothing is an error, never a silently substituted new tab** (`target` given means the fresh-tab branch is unreachable), and **there is no force or steal** — a tab another live process holds, auto-acquired or explicit, is refused with the same conflict error `claim_page` has always thrown, naming the holder. The tab this exists to take over is a human's, and a human's tab carries no lease to begin with.

### Close on release

`release_page` used to only ever give the lease back. It now also closes the tab, **by default and without any flag**, when the creation ledger says this toolkit opened it — the one thing a caller sees change without setting `CDP_REQUIRE_LEASE` at all:

- A tab `new_page` or `claim_page` created is closed on release.
- A tab that was already open, and merely claimed (`claim_page{targetId}` or `claim_page{target}`), is released and left exactly alone.
- `close: false` opts a call out of closing; `close: true` forces a close either way.
- A release that did not actually happen — already released, reclaimed, or expired — never closes anything, because the tab may belong to a different agent by then. That is the one rule here that is a safety property, not a convenience, and it holds regardless of `close`.

Under `CDP_REQUIRE_LEASE`, `release_page{target}` is how you give back a lease the gate acquired for you automatically, since that path never hands out a token to pass to `lease`.

### Reap: abandoned agent tabs get closed on read

`release_page` closes a tab an agent gives back; it does nothing for a tab whose agent crashed, was killed, or simply stopped calling; a timeout ending an agent is more common than a clean shutdown. Under `CDP_REQUIRE_LEASE`, `list_pages` and `list_leases` reap first: a tab is closed only when **all four** hold — its lease is for the browser being listed and is actually readable (an `unreadable` row is never touched), the lease is stale for `dead-pid` or `expired` (never `target-gone`, already closed, or a healthy lease), the target is still genuinely open, and **the toolkit both opened the tab and leased it**. That last condition is the one that matters most: an agent-created tab with no lease at all is never reaped, because that is exactly what `new_page` produces for a caller who never touches leases, and closing those would be data loss dressed as cleanup. Closed tabs are reported in an additive `reaped` array (`{targetId, label, reason}`), present only when something actually closed, so the common-case response shape is unchanged; a close that fails is silently left for the next read to retry rather than reported as done. Reap is strict-mode only, for the same reason auto-acquire is: outside a long-lived process, a dead-pid record proves nothing about abandonment.

**Reclaimable and destroyed are two different moments, on purpose (`CDP_REAP_GRACE_MS`).** A lease reads `stale`/reclaimable in `list_leases` the instant its `ttlMs` elapses — cheap and reversible, since another agent may simply take it over. Reap's *close*, the destructive half, waits longer: an `expired` lease only qualifies for reap once `now - lastUsedAt > ttlMs + CDP_REAP_GRACE_MS` (default `2700000`, 45 minutes, so 60 minutes total after last use). An agent 20 minutes into a build between tool calls does not come back to find its tab destroyed just because another agent could, in principle, have reclaimed the lease. `dead-pid` is unaffected by grace and reaps immediately — that process is never coming back, so there is nothing to wait for.

**Unreadable lease files.** A row in `list_leases` can carry `unreadable`, holding the errno (for example `EACCES`) or `"unparseable"`, when the lease file exists but could not be read or parsed. On such a row `label`, `pid`, `createdAt`, `lastUsedAt`, and `ttlMs` are zero placeholders, not real values, since they live inside the file that could not be read. `stale` is always `false` on that row, deliberately: `stale` is what a reader treats as free to take, and an unreadable lease must never read that way.

**Verifying it against a real browser.** `bun run lease:smoke` (`test/lease-smoke.ts`) is the end-to-end harness for this feature, and `bun test` cannot reach any of it: a lease is keyed on the claiming pid, so only a second genuinely separate OS process can collide with the first, and reap only ever fires from a long-lived process. It drives a REAL browser on `CDP_BASE` (default `http://127.0.0.1:9222`) and spawns real child OS processes to play a tokenless stranger, a doomed child that claims a tab and exits, and a corpse that exists only to donate a genuinely dead pid. Under the default (flag off): it asserts the owner can act, a tokenless stranger is refused with the `LeaseConflictError` type, `targetId` and `holder` intact and NOT coded `no-such-target`, the refusal actually prevented the side effect (proved by reading a marker back, not by the throw), a genuinely missing target still reports `no-such-target`, the stranger is admitted after `release_page`, and an orphaned lease from a real dead child is reclaimable with a fresh nonce. It then turns `CDP_REQUIRE_LEASE` on for the rest of the run and asserts: a second strict process with no token is refused the same way; an ordinary ungated call auto-acquires a lease, marked `auto` and owned by that pid; `release_page{target}` closes a tab this toolkit opened and leaves alone one with no creation record, even when explicitly claimed; and reap closes a tab with a genuinely dead-pid lease, names it in `reaped` with `reason:"dead-pid"`, and leaves every other tab the run opened untouched. A final scenario takes over a stand-in for a human's tab (open, unleased, no creation record) via `claim_page{target}`, drives it with the returned token, releases it, and confirms it is still open, then confirms a target that matches nothing is refused and opens no tab. It is safe to point at a browser with real tabs open: every tab it touches is one it opened itself, addressed only by its own target id, and it never calls `Browser.close`. It captures its own baseline tab listing at runtime and fails only if a tab that existed before the run went missing; tabs you open mid-run are ignored. Lease and origin files go to a private temp dir that is removed on exit, and reap — the single most destructive path exercised here — only ever considers a tab with both a lease record and an origin record in that private directory, which no pre-existing tab has.

### Staleness: is a human already using this tab?

`lastUsedAt` measures TOOLKIT calls only, so a tab a person has been typing in for ten minutes looks perfectly idle by that field — exactly the case that matters once `claim_page{target}` lets an agent take over a tab a human already has open. 1.8.0 adds an in-page activity beacon and surfaces what it sees, without ever refusing anything because of it.

**The beacon.** A capture-phase, passive listener on `pointerdown`/`mousedown`/`keydown`/`wheel`/`touchstart` records `window.__cdpToolkitLastInput = Date.now()`. It's injected at claim time on both `claim_page` modes and `new_page{claim:true}`. On Chrome, `Page.addScriptToEvaluateOnNewDocument` alone does not survive navigation under this toolkit's per-call connection lifetime: the registration dies the instant the installing connection closes, which is every tool call. So the driver holds one connection open per beaconed tab purely to keep the registration alive across navigations (bounded at 32 tabs, oldest-first eviction; an evicted tab still answers for input on its current document, only the next navigation's re-arm is lost). Firefox needs none of this — its BiDi session lives for the whole process, so a `script.addPreloadScript` registration survives navigation for free.

**Telling a person from the toolkit itself.** CDP-dispatched input is `isTrusted:true` too, so the beacon alone can't distinguish a human click from the toolkit's own — every input-dispatching call (`click`, `drag`, `scroll`, `fill`, `fill_form`, `type_text`, `press_key`, `dispatch_mouse`) writes through one dispatch-log choke point, and a beacon timestamp counts as human only when it postdates the toolkit's own last dispatch on that tab by more than 1500ms. Known blind spots: input inside a cross-origin iframe is invisible to it, and a *second* MCP server process's dispatches read as human to this one.

**Surfacing.** `claim_page` and `list_leases` both return `humanActiveMs` — milliseconds since input this server did not dispatch. **`null` (or an absent field) means NO DATA — no beacon on that tab yet, or every input on it was this server's own — it never means "no human."** On a `claim_page` takeover of a tab a human used within the last 30 seconds, the result also carries a `contention` warning string. **The claim is never refused for this**: taking over a person's tab is what takeover mode is for, so by the time you'd read the warning you already hold the lease and the tab is yours to drive — it just tells you that driving it now means fighting a live person for the keyboard and mouse, so you can open your own tab instead or ask first. `list_pages{probe:true}` adds a third read on top: one bounded (500ms) renderer ping per page-type target, annotating `responsive:boolean` (false on a timeout or a wedged tab, never an error for the whole call) and, where that same round trip found one, `humanActiveMs`.

### Which tab did an agent open? (`origin`)

A lease answers "who is *driving* this tab right now". It cannot answer "who *opened* it", and that second question outlives the first: the moment an agent releases, expires, or dies, its abandoned tab is indistinguishable from one you opened yourself. Diffing two `list_pages` snapshots does not settle it either, since a tab you opened a minute ago looks exactly like a stray agent tab.

So every tab this toolkit creates is written to a creation ledger, and `list_pages` reports it:

```json
{"id": "1A2B...", "url": "https://example.com", "title": "Example", "type": "page",
 "origin": "agent", "label": "checkout-agent", "createdAt": 1754400000000}
```

- `origin: "agent"` means cdp-toolkit created the tab, via `new_page` or via `claim_page` with no `targetId`. The row then also carries the creating `label` (the same value a lease would show, defaulting to `pid-<pid>`) and `createdAt`.
- `origin: "unknown"` means there is no creation record. **It never says `"human"`.** The toolkit cannot prove a person opened a tab: no record is equally consistent with a tab opened before the server started, a tab restored from a previous session, another tool driving the same Chrome, or a record that could not be written. `unknown` is the honest word, and reading it as "safe, a human opened this" is the one mistake this field exists to prevent.

**It outlives the lease, deliberately.** `release_page`, expiry, and reclamation all leave the record alone. Only the tab going away removes it: the ledger is reaped when it is read, dropping records for targets the browser no longer has, so it stays self-cleaning with nothing scheduled. Under `CDP_REQUIRE_LEASE`, the record is also what authorizes a *close*: `list_pages`/`list_leases` reap an abandoned agent's tab only when it has both this origin record and a stale (`dead-pid`/`expired`) lease, never on the origin record alone, and `release_page` (or reap) consults it to decide whether closing this specific tab is this toolkit's call to make. See "Reap" above.

**Claiming a tab you did not open records nothing.** `claim_page` with an explicit `targetId`, or with `target` (the takeover path), takes ownership of an existing tab without creating one; that tab keeps reporting `origin: "unknown"`, because provenance is not ownership. That is also why `release_page` leaves such a tab open no matter how it was claimed.

**Unreadable records.** If a target has a creation record that could not be read or parsed, its row reports `origin: "unknown"` plus `originUnreadable` (the errno, for example `EACCES`, or `"unparseable"`). Same principle as `list_leases`' `unreadable` rows: a broken record must never be indistinguishable from no record at all. A missing or unreadable ledger never fails `list_pages`; every page simply reports `unknown`.

**Backward compatible.** `id`, `url`, `title`, and `type` are unchanged. The provenance fields are purely additive.

**What this does not do.**

- No fan-out. Every call still names exactly one tab. An agent that wants several drives them a call at a time and holds a separate lease per tab; a single call acting on many tabs is a different feature and is not addressed.
- No isolation. Two leased tabs on one Chrome still share cookies, `localStorage`, and every other origin-scoped store. A lease is ownership of a tab, not isolation of the browser under it.
- No protection from humans. The lease is enforced against cdp-toolkit's own tool calls. It cannot stop someone clicking into the tab.
- Not for the CLI. A CLI invocation is one process per call, so a lease it claimed would be reclaimable immediately by the dead-pid rule. `claim_page` is refused there. CLI calls can still present a token minted by the MCP server with `--lease`. Strict mode (`CDP_REQUIRE_LEASE`) is likewise MCP-only and for the same underlying reason, doubled: an auto-acquired lease would be reclaimable on arrival, worse than no lease at all, and reap would then be free to read that instantly-dead-pid record as an abandoned tab and close it on the next listing.

## Agent grid: watch what your agents are doing (opt-in, macOS)

When several agents drive one browser, their tabs are usually in the background, so you can't see what they're up to. The agent grid is a small always-on-top overlay in the top-left corner of the screen. It shows a live thumbnail of every tab any cdp-toolkit process is driving right now.

```bash
cdp agent-grid enable            # compiles the overlay helper, installs a LaunchAgent, starts the watcher
cdp agent-grid status            # enabled? watcher pid? which tabs are active right now
cdp agent-grid disable           # stops it and removes the LaunchAgent (off is the default)
cdp agent-grid enable --hotkey ctrl+opt+cmd+v   # pick another show/hide key ('none' for no hotkey)
```

- **It's off by default.** When it's off, nothing extra runs, nothing is written, and no extra CDP traffic is sent. `CHROME_BIN=<a Chromium binary> bun run agent-grid:smoke --base <a checkout from before this feature>` checks this on a throwaway headless browser behind a counting proxy: with the grid off, a two-lane workload sends exactly the same CDP connections, messages and HTTP requests (8 / 16 / 8) as the old code.
- **It never takes focus, and clicks pass through it.** The overlay is a native non-activating `NSPanel`. It has `ignoresMouseEvents`, never becomes key or main, and doesn't appear in the Dock or Cmd+Tab. The smoke test reads the frontmost app before and after tiles appear, and checks that it hasn't changed.
- **Ctrl+Opt+Cmd+G shows or hides it.** The hotkey is a Carbon `RegisterEventHotKey`, so it needs no Accessibility permission. If you've hidden the grid, it shows itself again when a new tab starts being automated.
- **Layout.** A single tile can be up to half the screen wide, anchored top-left. Tiles shrink to fit as more appear, and the grid never grows past the left half of the screen. Up to 8 tiles are shown, picking the most recently driven tabs. Each tile has a caption line: the agent label (`CDP_AGENT_LABEL`, else `pid-<n>`), the site, and the last tool called.
- **Hidden tabs count.** A `CDP_HIDDEN_TABS` tab gets a tile too (another process lists it as type `other`), refreshed by screenshot since it never paints. `bun run agent-grid:mcp-smoke` checks this through a real MCP server lane.
- **It only looks at tabs.** The watcher attaches only to the tab ids it shows, using `Target.attachToTarget`. It never calls `Target.setAutoAttach`, so new tabs are never paused waiting for a debugger. That's the Playwright/Puppeteer behaviour that leaves links you click opening as blank tabs. The watcher also never activates, resizes or navigates a tab.
- **How frames arrive.** A foreground tab streams with `Page.startScreencast`. A background tab paints nothing, so it gets zero screencast frames. For those, the watcher takes a scaled `Page.captureScreenshot` about once a second, sent only when the image has changed. Capturing a background tab doesn't change its `visibilityState` or `hasFocus()`.

**How "being automated" is detected.** Every tool call goes through one lease check, `assertLeaseOk` in `src/leases.ts`. Every tab the toolkit opens goes through `recordOrigin` in `src/origins.ts`. While a watcher is running, both write a small, throttled `agentgrid-active-*.json` record into `CDP_ARTIFACT_DIR`, next to the lease and origin files. The watcher polls that directory. This is how it sees tabs driven by any cdp-toolkit process sharing the browser, MCP servers and one-shot CLI calls alike. A tab drops off the grid 30 s after its last call. Two limits follow from this design. A lane with a different `CDP_ARTIFACT_DIR` is invisible to the grid. A lane running a cdp-toolkit older than 3.11.0 writes no records, so restart running MCP servers after upgrading.

**Requirements and other platforms.** `enable` compiles a ~300-line Swift helper with the system `swiftc` (Command Line Tools: `xcode-select --install`). It caches the result under `~/Library/Caches/cdp-toolkit/`, and `CDP_AGENT_GRID_CACHE` overrides that location. The activity records, the watcher and the line-JSON helper protocol are platform-neutral, so other platforms need only a new helper:
- **Windows** is fully feasible. A layered `WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT` window gives the click-through, no-focus overlay, and `RegisterHotKey` gives the hotkey.
- **Linux on X11** works with an override-redirect window with an empty input shape and an `XGrabKey` hotkey.
- **Linux on Wayland** is the hard case. Clients can't make themselves global always-on-top or grab global keys. That would need `wlr-layer-shell` (wlroots compositors and KDE), and GNOME has no equivalent.

## Hidden tabs: no browser flash (`CDP_HIDDEN_TABS`)

By default agent tabs are ordinary background tabs (`Target.createTarget {background:true}`): they sit in the tab strip, the user can look at or close them, and the user's active tab stays put. Whether the browser **app** also stays behind what the user is working in depends on the browser. Measured on macOS by watching the frontmost app around each raw CDP call, with a foreground tab as the control:

| Call | Helium 0.22 (Chromium 158) | Vivaldi 8.3 (Chromium 156) |
|---|---|---|
| foreground tab (control) | comes to the front | comes to the front |
| `{background:true}` | stays behind | comes to the front |
| `{background:true, hidden:true}` | stays behind | stays behind |

On Helium, if the app was hidden with Cmd+H, opening a background tab shows its windows again, still behind the user's app.

So on a browser like Helium nothing needs setting, and **on Vivaldi the MCP server opens hidden tabs by itself (since 3.16.0)**: it detects Vivaldi from the target list, where Vivaldi always lists its own UI extension (`/json/version` reports plain Chrome on Vivaldi, so it cannot tell), once per browser run. `CDP_HIDDEN_TABS=never` turns that off, `CDP_HIDDEN_TABS=always` turns hidden tabs on for any browser that still comes forward (`CDP_RESTORE_FRONT_APP` puts the user's app back afterwards but cannot stop the flash), and `CDP_BROWSER=vivaldi|chromium` overrides the detection. `1` / `true` / `yes` / `on` mean the same as unset. If the target list cannot be read, no quirk applies and the next call tries again. On Vivaldi `{background:true, focus:false}`, a background `newWindow` and a minimized new window come to the front too; `Target.closeTarget` and `Page.navigate` on an existing tab do not.

With hidden tabs on (Vivaldi detected, or `CDP_HIDDEN_TABS=always`), `new_page` / `claim_page` on the **MCP server** without `focus:true` open hidden tabs:

- **Fully drivable.** A hidden tab starts with a 0x0 viewport, where screenshots hang and clicks land nowhere, so the server attaches to it, sets a 1280x800 viewport at the screen's own device pixel ratio (read from the tab), and keeps that session open. Snapshots, screenshots, clicks, typing and navigation then work from any call. It shares the normal browser profile (the default browser context: no `browserContextId` is passed), so cookies and logins carry over both ways: a sign-in made in a hidden tab is seen by an ordinary tab at once, and survives a browser restart as far as the same sign-in made in an ordinary tab does. `bun run browser-quirks:smoke` proves it live. A site that keeps its session in `sessionStorage` or in the page itself still loses it in a new tab, hidden or not.
- **Invisible.** It is in no window. `list_pages` marks it `hidden:true` and lists it after the visible tabs, so `index:` numbers and the default target are unchanged for the visible ones. Every selector (`url:`, `title:`, `label:`, an id) reaches it.
- **Tied to this server.** A hidden tab lives only while the server's connection that created it is open. A server restart, a browser restart or a dropped socket takes every hidden tab with it; the next `new_page` reconnects, and calls on a dead id fail fast with `no-such-target`. That is also why the CLI ignores the variable: its tab would die when the command exits.
- **Showing one to the user.** `select_page {focus:true}` cannot raise a hidden tab (Chromium accepts the activate call and shows nothing), so it opens the tab's current URL in a new visible tab (this one flash is the point), closes the hidden tab, and returns `{selected:<new id>, revealedFrom:<old id>}`. The tab's label moves with it; a lease moves too, and its new token comes back as `lease`. State the URL does not carry (form input, scroll position, a POST result) is lost. `new_page {focus:true}` still opens an ordinary visible tab.
- **No `chrome://` pages.** `chrome://settings` and `chrome://bookmarks` in a hidden tab crash the whole browser (Helium 0.22, Vivaldi 8.3), and so do `view-source:chrome://settings` on Helium and `vivaldi://settings` on Vivaldi. `new_page` therefore opens any `chrome:` URL, a browser's own name for one (`vivaldi:`, `helium:`, `brave:`, `edge:`, `opera:`) or `view-source:` of either as an ordinary background tab, and `navigate_page` (history included) and `performance_trace {navigateTo}` refuse one inside a hidden tab.
- **Bounded.** The user cannot see or close these tabs, so at most `CDP_HIDDEN_TABS_MAX` (default 20) are open per endpoint. At the cap `new_page` refuses with an error naming the open hidden ids, oldest first; it never closes a tab another call may still be driving. `close_page` frees one, and server shutdown closes them all.
- **Scope.** Chrome-family browsers over CDP only (Firefox is unchanged). Only hidden tabs this server opened are marked; another server's hidden tabs list with the browser's own type, `"other"`.

## Close on exit and the agent-tab cap

An MCP server is started and stopped with its agent's session, and a session that ends by timeout, kill or a closed terminal never calls `close_page`. So the **MCP server** remembers the tabs it opened (`new_page`, and `claim_page` when it opens a fresh tab) and, when it exits, closes them.

- **Every exit path.** SIGTERM, SIGINT, SIGHUP, stdin EOF (the client closed the pipe), and, in stdio mode, the parent process going away without closing the pipe (the server notices it was reparented within about a second). Closing is bounded to 5 seconds so a wedged browser cannot hold the process open, and one stderr line says what happened: `[cdp-toolkit] shutdown (SIGTERM): closed 2 agent tab(s), kept 1 for the human`. A crash or SIGKILL of the server itself skips this; `CDP_REQUIRE_LEASE`'s reap still covers a leased tab whose owner died.
- **Only its own tabs.** A tab is closed only when this server created it and still holds it: `close_page` and `release_page` (even `release_page {close:false}`) give it up, and a tab another process now holds a lease on is left alone. A tab must also still carry its origin record (`list_pages` origin `agent`); a tab of `unknown` origin is never closed, and neither is another server's agent tab. A tab whose record says `kept:true`, or that the person moved out of its [automatic tab group](#automatic-tab-groups), is left open as well.
- **Tabs for the human survive.** `new_page {focus:true}` (and `claim_page {focus:true}`) open a tab the person is meant to look at, such as a draft they still have to send, so it is kept on exit. `select_page {focus:true}` on one of this server's tabs marks it the same way (a revealed hidden tab's visible replacement too).
- **Popups are the opener's.** A tab opened BY one of this server's tabs (`window.open`, a `target=_blank` link, a web app that moves itself to a new tab and closes the old one) is this server's too: it gets an `agent` origin record with the opener's label, closes on exit and counts toward the cap. A popup of a `focus:true` tab is kept on exit, like its opener. A popup of a tab this server does not hold (the person's, another server's) is left alone. Chrome only: the server holds one browser socket per endpoint and reads `openerId` from `Target.targetCreated`, because Chrome drops `openerId` from the target list once the opener closes and `/json/list` never shows it. A popup cannot be refused, so popups can take a server past the cap; the next `new_page` is then refused. Chrome hidden targets (`CDP_HIDDEN_TABS=always`) open no popups at all (measured on Chrome 158), so there this applies to `focus:true` tabs.
- **The cap.** `CDP_MAX_AGENT_TABS` (default 20, `0` = none) bounds how many background agent tabs one server holds. At the cap `new_page` refuses with `agent-tab cap reached ... (CDP_MAX_AGENT_TABS=N)` and the open ids, oldest first; it does not close the oldest for you, because an agent may still be driving it. Tabs closed behind the server's back (by the person, by the browser) are dropped from the count before it refuses. `focus:true` tabs do not count. Under `CDP_HIDDEN_TABS=always` both caps apply and the smaller wins.
- **Scope.** MCP server only: the CLI records nothing, because its tab has to outlive the command that opened it. `CDP_CLOSE_ON_EXIT=0` turns closing off (the cap stays). Both backends. `bun run close-on-exit:smoke` (with `CDP_BASE` pointing at a throwaway Chrome, never `:9222`) proves every exit path live.

## WSL 2: driving the Windows browser from Linux

Run cdp-toolkit inside WSL 2 and it drives the browser installed on Windows with no config. In
mirrored networking it connects to `127.0.0.1`, which WSL shares with Windows. In the default NAT
mode it connects to the Windows host from the Linux default route. `cdp browser-list` shows the
Windows browsers, and `cdp browser-launch --browser chrome|edge|brave|vivaldi|firefox` starts one with
its debug port and a dedicated Windows profile, then waits for the port. `cdp install` inside WSL
writes the same Windows command as its alias. NAT mode needs one Windows port proxy, because a
Windows browser listens on Windows loopback only. Setup, the PowerShell start commands, the proxy
and what is verified: [docs/wsl.md](docs/wsl.md). Nothing changes on macOS or plain Linux.

## Named endpoints: several browsers or apps from one server

One server can drive more than one DevTools port: your browser on `9222` and, say, the Microsoft Teams desktop app (WebView2, launched with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333`) or an Electron app. Chrome backend only.

```bash
CDP_ENDPOINTS="browser=http://127.0.0.1:9222,teams=http://127.0.0.1:9333?mode=read"
# or
CDP_ENDPOINTS_FILE=~/.config/cdp-endpoints.json
```

```json
{ "default": "browser",
  "endpoints": {
    "browser": { "base": "http://127.0.0.1:9222" },
    "teams":   { "base": "http://127.0.0.1:9333", "readOnly": true } } }
```

- **Selecting one:** prefix any target selector with `endpoint:<name>/`, e.g. `endpoint:teams/title:Chat` or `endpoint:teams/<targetId>`. `endpoint:teams` alone means that endpoint's active page. No prefix means the default endpoint. Tools without a `target` (`new_page`, `list_pages`) take an `endpoint` argument instead; giving both, naming different endpoints, is an error.
- **Discovery:** `list_pages { endpoint: "teams" }` lists one endpoint; `list_pages { allEndpoints: true }` lists all of them, tags each page row with `endpoint`, and adds an `endpoints` array where an unreachable endpoint shows as `{ endpoint, down: true, error }` instead of failing the call. Every row from a non-default endpoint carries `endpoint`.
- **App endpoints** often list an empty host page first (the Teams app's first `page` target has 3 accessibility nodes); the real window is the page whose title names it, so use `title:`.
- **The default endpoint** is the file's `"default"` key if set, else the endpoint named `default`. `CDP_BASE` is the endpoint named `default`; with neither it is `http://127.0.0.1:9222`. With only `CDP_BASE` (or nothing) set, behavior is exactly what it was before named endpoints.
- **Precedence:** `CDP_ENDPOINTS` and the file are merged, not shadowed: a name defined in both must be defined identically, or startup fails naming it. Listing order is env string, then file.
- **Errors:** a bad URL, duplicate name, unknown `mode` (only `read` / `write`), unknown key, or an unreadable or invalid file is a startup error for the MCP server (it prints the problem and exits 1) and a first-use error for the CLI. Names are letters, digits and `_`.
- **Late starters:** endpoints are tried on every call, never at startup, so an app launched after the server is reachable as soon as it is up.
- **Adding an endpoint without a restart:** `CDP_ENDPOINTS_FILE` is re-read whenever its modification time or size changes, so a second app (a debug-port Electron window, a WebView2 host) is one file edit away from a running server. A file edited into an invalid state fails the next call with the same error a bad file gives at startup. `CDP_ENDPOINTS` (an env var) cannot change under a running process; there is deliberately no per-call raw `base:` URL, because it would bypass the read-only policy that a named endpoint carries.
- **Leases and origins** are kept per endpoint: the default endpoint's files keep their names (`lease-chrome-<id>.json`), a named one gets `lease-chrome@<name>-<id>.json`, and reap only ever compares an endpoint's leases against that endpoint's own live targets. An endpoint whose base equals the default's shares the default's lease space (two names, one browser).
- **Lease tokens carry their endpoint.** A token minted on a named endpoint starts `chrome@<name>:`, so `release_page { lease }` (or any call that passes only a `lease`) acts on that endpoint with no prefix needed. A prefix or `endpoint` argument that names a different endpoint than the token is an error.

### Read-only endpoints

Mark an endpoint read-only with `?mode=read` in `CDP_ENDPOINTS`, or `"readOnly": true` (or `"mode": "read"`) in the file. On a read-only endpoint, every tool that can change page or browser state is refused **before any HTTP request or CDP message is sent**, with an error naming the tool and the endpoint:

```
Error: 'click' is not allowed on endpoint 'teams': the endpoint is read-only (tools that change state are refused before any CDP message is sent)
```

The classes live in `src/policy.ts`, and a test fails if a new tool is added without being classified. A tool that is in neither class is refused (default-deny).

| Class | Tools |
|---|---|
| **Read** (allowed) | `list_pages`, `list_leases`, `take_snapshot`, `list_contexts`, `inspect_page_close_state`, `take_screenshot`, `wait_for`, `evaluate_script`, `extract_page`, `list_cookies`, `list_console_messages`, `get_console_message`, `list_network_requests`, `get_network_request`, `performance_analyze_insight`, `take_heapsnapshot`, `list_mocks` |
| **Mutating** (refused) | everything else: clicks, typing, fill, drag, scroll, hover, navigation, new/close/select page, emulation and resize, dialogs, cookie writes, uploads, downloads, permissions, mocks, traces, recording, Lighthouse, `claim_page` / `release_page` |

- **Argument escalation.** Some read tools change state with certain arguments, and those calls are refused too: `take_screenshot` with `renderWidth`/`renderHeight` (applies a device-metrics override), `list_console_messages` / `list_network_requests` with `reload: true`, and `get_network_request` with `includeBody` plus `url` (drives a reload capture).
- **`evaluate_script` is allowed.** This is a deliberate choice: the script can do anything, and the agent is responsible for running only reads on a read-only endpoint. Use it to read app state that the accessibility tree misses.
- **No reap.** Under `CDP_REQUIRE_LEASE`, `list_pages` and `list_leases` normally close abandoned agent tabs. On a read-only endpoint that reap is skipped entirely, so those reads never close a tab there.
- **`call_tool` is checked too.** `call_tool { name: "click", arguments: { target: "endpoint:teams/..." } }` is refused exactly like a direct `click`.
- **`tools/list` hints.** Every listed tool carries `annotations.readOnlyHint`, `true` exactly for the read class, so a client can tell which tools a read-only endpoint will accept.
- The CLI enforces the same policy: a refused call prints `{"error": ...}` and exits 1.

### Example: the Microsoft Teams desktop app, read-only

The macOS Teams app is built on Edge WebView2 and opens a DevTools port when launched with an extra browser argument. Quit Teams fully first, then:

```bash
open -a "Microsoft Teams" --env WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333
curl -s http://127.0.0.1:9333/json/version     # reports an Edg/ browser
```

Configure it next to your browser, read-only:

```bash
CDP_ENDPOINTS="teams=http://127.0.0.1:9333?mode=read"    # CDP_BASE (or 9222) stays the default
```

```json
{ "mcpServers": { "cdp-toolkit": {
    "command": "npx", "args": ["-y", "cdp-toolkit"],
    "env": { "CDP_ENDPOINTS": "teams=http://127.0.0.1:9333?mode=read" } } } }
```

Then read the open chat. The app's first page is an empty host page, so select the chat window by title:

```
list_pages { endpoint: "teams" }
take_snapshot { target: "endpoint:teams/title:Chat" }
take_screenshot { target: "endpoint:teams/title:Chat" }
click { target: "endpoint:teams/title:Chat", uid: "..." }   # refused: read-only
```

If Teams is not running when the server starts, `teams` just shows as down in `list_pages { allEndpoints: true }` until you launch it; no restart needed.

## How it's built

```
src/
  client.ts          # CdpConnection, openPage/withPage/openBrowser, resolveTarget, timeouts
  types.ts           # Target, TargetSelector, Uid, CDP envelopes
  index.ts           # TOOLS registry (53) + re-exported client primitives
  cli.ts             # the Bun CLI
  mcp.ts             # stdio MCP server, dual-era (serveStdio): static cacheable tools/list
  version.ts         # the VERSION constant, single source of truth with package.json
  manifest.ts        # JSON Schemas advertised by the MCP server (one per tool)
  toolGroups.ts      # tool-to-group map + CDP_TOOL_PROFILE resolution (startup-only filter)
  toolDocs.ts        # full per-tool prose served on demand by search_tools (and describe_tool, unlisted, for 2.x callers)
  leases.ts          # lease records, staleness, reclamation, assertLeaseOk, CDP_REQUIRE_LEASE
  leases-tools.ts    # claim_page / release_page / list_leases
  origins.ts         # tab creation ledger: who OPENED a tab, outliving its lease
  reap.ts            # closes abandoned agent tabs on list_pages / list_leases (strict mode)
  tools/
    pages.ts navigation.ts evaluate.ts snapshot.ts input.ts
    screenshot.ts emulation.ts dialogs.ts recorder.ts console.ts
    network.ts performance.ts heap.ts lighthouse.ts network_mock.ts
test/
  smoke.ts             # safe end-to-end tool smoke (bun run smoke)
  mock-smoke.ts        # network-mocking end-to-end smoke (bun run mock:smoke)
  network_mock.test.ts # pure-logic unit tests (bun test)
  mcp-smoke.ts         # MCP handshake + live tools/call round-trip (bun run mcp:smoke)
  lease-smoke.ts       # two-process live lease harness (bun run lease:smoke)
  gateway-smoke.ts     # call_tool lease pass-through on a live browser (bun run gateway:smoke)
  firefox-multi-agent-smoke.ts # N concurrent server PROCESSES on one shared Firefox (bun run firefox:multi:smoke)
```

Each module ends with a footer comment listing the exact CDP methods it uses and its parity gaps. The full design contract lives in [`CONTRACT.md`](./CONTRACT.md).

## Contributing

Issues and PRs welcome, see [`CONTRIBUTING.md`](./CONTRIBUTING.md) and the [`good first issue`](https://github.com/sblattj/cdp-toolkit/labels/good%20first%20issue) label. By participating you agree to the [Code of Conduct](./CODE_OF_CONDUCT.md).

## License

[MIT](./LICENSE) © Stephen Blatt
