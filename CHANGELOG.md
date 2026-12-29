# Changelog

All notable changes to cdp-toolkit are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [3.18.0] - 2026-12-28

### Changed

- **The MCP server no longer opens a WebSocket for every call.** It keeps one browser socket per endpoint and gives each call a fresh session on it, detached when the call ends, so overrides and enabled domains still reset between calls. The idle socket closes after 5 minutes and at shutdown, and a browser restart gets a new one. When the browser socket or the attach fails or takes over 2 seconds, the call dials the page socket as before, and calls to that endpoint keep doing so for a minute. The CLI, library callers, workers, recorders, mocks, screencasts, heap snapshots and traces keep their own socket. Leases, target resolution and policy checks still run on every call.
- **A tall screenshot no longer stops the server while it is stitched.** The two trial compressions that pick each block's filter now run on zlib's thread pool. The files are byte for byte the same.
- **Heap snapshots and traces are written to disk as they arrive** instead of being gathered in memory first. The content is the same. They go to a `.partial-` file beside the target that is renamed when complete, so a failed capture leaves no file and an existing one is untouched (a process killed by a signal it does not handle can leave the partial file). Two consequences: the directory of `savePath` must be writable, and overwriting a file gives it default permissions.

### Fixed

- Two endpoints that serve only a browser socket no longer share one connection when they are used at the same time.
- On such an endpoint, a tab that closes while a command is running now fails that command at once with `connection closed` instead of at its timeout.

## [3.17.0] - 2026-12-18

### Added

- **cdp-toolkit inside WSL 2 drives the browser installed on Windows.** It sees WSL from `/proc/version` and asks `wslinfo --networking-mode` for the networking mode. In mirrored mode the default endpoint stays `http://127.0.0.1:9222`, because WSL shares loopback with Windows. In NAT mode it becomes the Windows host from the Linux default route, e.g. `http://172.29.80.1:9222`. A Firefox attach given as a bare port resolves the same way. `CDP_BASE` still wins verbatim, and macOS and plain Linux are unchanged. New knobs: `CDP_PORT` (the default endpoint's port, any OS), `CDP_WSL=off|on`, `CDP_WSL_HOST` and `CDP_WSL_NETWORKING`. A container on Docker Desktop's WSL 2 backend (`/.dockerenv`, `/run/.containerenv`) is not treated as WSL. `lighthouse_audit` now passes `--hostname` when the endpoint is not loopback.
- **`cdp browser-list` and `cdp browser-launch`: the launch helper as a command.** `browser-launch --browser <arc|brave|chrome|edge|firefox|vivaldi|helium> [--port N] [--json]` starts the browser detached with its debug port and a dedicated profile, waits until the browser answers over HTTP (a bare TCP accept, such as a port proxy with nothing behind it, does not count), and prints the endpoint. Exit 0 means the port answers (also when it already did), 1 a usage error, 2 no binary found, and 3 the port did not answer in time. Inside WSL both commands use the Windows `.exe` through `/mnt/c` and a profile under `%LOCALAPPDATA%\cdp-toolkit`. `cdp install` inside WSL writes that Windows command as its alias and registers `CDP_PORT` instead of a pinned `CDP_BASE`. Edge and Brave are now browser choices everywhere. Setup and the NAT-mode port proxy: `docs/wsl.md`. Fixes #39.

### Changed

- **Behavior change inside WSL 2 NAT mode only:** with `CDP_BASE` unset, a browser running in the Linux distro itself is no longer the default target, since the default is now the Windows host. `CDP_WSL=off` or `CDP_BASE=http://127.0.0.1:9222` keeps the old target.

## [3.16.0] - 2026-12-16

### Added

- **The toolkit now tells which browser it is connected to and applies that browser's quirks by itself.** Vivaldi's `/json/version` reports plain Chrome, so the toolkit reads the target list instead, once per browser run: Vivaldi always lists its own UI extension there. On Vivaldi the MCP server now opens hidden tabs with `CDP_HIDDEN_TABS` unset (Vivaldi brings itself to the front for an ordinary background tab), and `list_tab_groups`, `group_tabs` and `ungroup_tabs` refuse up front with `Vivaldi does not support Chrome tab groups`, without installing the helper extension. Other browsers are unchanged. `CDP_HIDDEN_TABS=never` (also `0`, `false`, `no`, `off`) turns hidden tabs off, `always` turns them on everywhere as before, and the new `CDP_BROWSER=vivaldi|chromium` overrides the detection. A target list that cannot be read means no quirk, and the next call tries again. Live proof: `bun run browser-quirks:smoke` on a throwaway headless browser, which also shows that a sign-in made in a hidden tab reaches an ordinary tab at once and survives a restart as far as the same sign-in in an ordinary tab (hidden tabs use the default browser context). Fixes #38.

## [3.15.2] - 2026-12-10

### Fixed

- **`navigate_page` and `wait_for` now say when a page waits to be visible, and make it draw.** A sign-in page that shows its header and footer at once but fills its sign-in box only while the tab is visible loaded blank in a background tab, and `navigate_page` returned plain success while `wait_for` ran out with no reason. On Chromium, after every load `navigate_page` now checks the page once; a hidden page with an empty sign-in container (an element whose id or class says sign-in or login, rendered with nothing in it) or a body with no text is made to draw by focus emulation (no tab or window raised); decorative elements named that way (a `login-bg-image`, an `applogin-background`, a logo or banner) don't count, and the result carries `hiddenForm {drawn, via, elapsedMs, hint}`. `wait_for` checks the same way before it polls, and its timeout error carries the hint when the page never drew. Every hint names `CDP_HIDDEN_FORM_RAISE=1`, which lets a page that still draws nothing have its tab raised for a moment, the form waited for, and the previously visible tab put back; without it no tab is raised. `take_snapshot`, `fill`, `fill_form`, `type_text` and `click` now count an empty sign-in container too, so a sign-in page with a header button and text is no longer skipped. The `select_page` and `new_page` descriptions name visibility-gated pages as a reason to show a tab. Live proof: `bun run visibility-gated:smoke` on a throwaway headless browser (a mock sign-in page, the opt-in raise with the previous tab put back, and controls for content pages and pages with no form).

## [3.15.1] - 2026-12-10

### Fixed

- **A sign-in page that stays blank in a background or hidden tab now draws, and the result says why.** Some identity-provider login pages only draw their form while the tab is visible, so in a background tab (or a `CDP_HIDDEN_TABS` tab) `take_snapshot` showed no textbox and `fill` failed with "matched no element". On Chromium, when a hidden page has no form control and next to no text, `take_snapshot` (and `fill`, `fill_form`, `type_text` and `click` when their element is missing) now emulates focus on that page for a moment, without raising any tab or window, and takes the tree again or runs the action once more. The result carries `hiddenForm {drawn, via, elapsedMs, hint}`; when the page still draws nothing, the hint names the fix (`select_page {focus:true}`). `CDP_HIDDEN_FORM=0` turns this off, `CDP_HIDDEN_FORM_RAISE=1` also allows a brief raise of an ordinary tab that puts the previously visible tab back, and `CDP_HIDDEN_FORM_WAIT_MS` (default 1500) bounds each wait. A hidden page with real text pays one probe and nothing more. Live proof: `bun run hidden-form:smoke` on a throwaway headless browser.

## [3.15.0] - 2026-12-08

Fixes #34.

### Added

- **`close_page` can close a tab only if nothing in it can be lost (#34).** On Chromium, pass the `documentId` from `inspect_page_close_state` as `ifUntouched`. The check runs inside the same call, right before the close: still the first document the tab loaded (not a form result, a page the browser reports as reloaded or a page the first one went on to), not the active tab, opened by this toolkit in the background, no tool that may change a page has run on it (navigation and `evaluate_script` included), document never on screen, no input and no text in a field. Otherwise the tab stays open with `status:"kept"` and a reason. Tabs opened by an earlier version are always kept. Firefox rejects the option. Use by a process with another `CDP_ARTIFACT_DIR`, an older toolkit or another debugger client isn't seen; the README lists the limits.

### Changed

- **A tool can be refused when its use of a tab can't be recorded (#34).** On Chromium, a tool that may change a page now first deletes the small file in `CDP_ARTIFACT_DIR` that says the tab is unused. If that fails (read-only directory, sandbox) and the tab is one this version opened and nothing has used yet, the tool doesn't run. The error names the file and says to make the directory readable and writable and call again. Other tabs, and tools that only read, work as before.

## [3.14.0] - 2026-12-07

Fixes #31, #32.

### Added

- **Opt-in beforeunload handling for `close_page`.** On Chromium, `respectBeforeUnload:true` requests a normal page close, dismisses a beforeunload prompt to keep the tab open, and reports success only after confirming the target is gone. A close that may still finish in Chromium is reported as `unconfirmed` with the lease retained. Firefox rejects the option. All entry points reject unknown arguments and `respectBeforeUnload:null`. The library rejects an `endpoint` key. The CLI accepts both `--respectBeforeUnload` and `--respectBeforeUnload=true`.

- **Read-only page-close inspection on Chromium.** `inspect_page_close_state` reports document identity, browser tab activation when available, embedded documents, author-closed shadow DOM, editors, scripts in the DOM, Window unload listeners, changed form controls and playing media. Incomplete observations carry explicit reasons. A separate list identifies what every inspection leaves unobserved. Unknown arguments are rejected. The library rejects an `endpoint` key.

## [3.13.0] - 2026-12-06

### Added

- **Each tab's origin record now says who opened it and whether it was left open on purpose.** Fixes #30. `openedBy` is `server` or `cli`, `kept` is true or false, and `keptWhy` is `shown` (`focus:true`) or `released` (`release_page {close:false}`). `kept:true` is written before the tab is shown or released, and if that write fails the record is removed, so a cleanup never mistakes a wanted tab for a leftover. Records from older versions lack the fields: treat that as unknown and leave the tab open.
- **Opt-in tab groups: `CDP_TAB_GROUPS=1`.** A background tab joins a group named after its `label`, else `CDP_AGENT_LABEL`, else `CDP_TAB_GROUP_AGENTS` (default `agents`). A tab opened or shown for the person joins `CDP_TAB_GROUP_PERSON` (default `For you`). The record's `group` holds the title once the tab is in it. Off by default, because it installs the tab-groups helper extension in the browser profile. Grouping runs after `new_page` returns and a failure leaves the tab ungrouped. A tab the person drags out is not put back, and tabs the person opened are never grouped. Chrome-family browsers with native tab groups only.
- `list_tab_groups` rows, and the rows `group_tabs` and `ungroup_tabs` return, include `pinned`.

### Changed

- Close on exit and the `CDP_REQUIRE_LEASE` reap leave open a tab whose record says `kept:true`, one the person moved out of its automatic group, and one whose record has no `kept` (opened by an older version).

## [3.12.0] - 2026-12-06

### Changed

- **`CDP_HIDDEN_TABS=1` now opens ordinary background tabs; hidden tabs moved to `CDP_HIDDEN_TABS=always`.** On Helium 0.22 (Chromium 158) a plain `{background:true}` tab leaves both the front app and the active tab alone, so there is no reason to hide agent tabs where nobody can see or close them. `true`, `yes` and `on` changed the same way. Set `always` on a browser that still comes to the front when a background tab opens, such as Vivaldi. With `1` set today, expect these differences: agent tabs show in the tab strip and in `list_pages` as ordinary pages without `hidden:true`; only `CDP_MAX_AGENT_TABS` limits them, not `CDP_HIDDEN_TABS_MAX`; they can open popups; `select_page {focus:true}` raises the tab itself instead of reopening it; and they outlive a server that crashes or is killed with SIGKILL, where hidden tabs went away with its connection. A normal exit still closes them.

### Fixed

- **A `chrome://` page can no longer crash the browser through a hidden tab.** Fixes #29. `chrome://settings` and `chrome://bookmarks` in a hidden target crash the whole browser (SIGSEGV on Helium 0.22 and Vivaldi 8.3), and so do `view-source:chrome://settings` on Helium and `vivaldi://settings` on Vivaldi. `new_page` now opens any `chrome:` URL, or a browser's own name for one, as an ordinary background tab even under `CDP_HIDDEN_TABS=always`, and `navigate_page` (by URL or history) and `performance_trace {navigateTo}` refuse one in a hidden tab, another process's included, before the browser sees it.

## [3.11.2] - 2026-12-06

### Fixed

- **`list_leases` no longer reports a live lease on another process's hidden tab as `target-gone`.** Fixes #28. It compared leases with `page` targets only, but the browser lists another process's hidden tab (`CDP_HIDDEN_TABS=1`) as type `other`, so a tab in use looked abandoned. It now compares with every target the browser has, which also corrects a lease on an out-of-process iframe. A closed tab still reads `target-gone`, and a dead owner or an elapsed ttl still makes any lease stale. Only the report was wrong: `claim_page` already refused to take over such a tab. `bun run lease-hidden:smoke` checks it live with two MCP servers on a throwaway headless browser (`CHROME_BIN`).

## [3.11.1] - 2026-11-30

### Fixed

- **`bun test` no longer runs a Firefox it merely finds on disk (#27).** The live Firefox test gate (`test/helpers/firefox160.ts`) used to pick `/Applications/Firefox.app` on its own and run `firefox --version` when the module loaded. Five test files import it, so every `bun test` executed the binary. On a Mac where that Firefox was never opened, Gatekeeper put its "downloaded from the Internet" dialog in front of the user. Live Firefox tests now run only with an explicit `FIREFOX_BIN` (CI already sets one). For a binary inside a macOS `.app`, the version comes from the bundle's `Info.plist`, never from running it. `test/firefox160-gate.test.ts` checks this with fake binaries that leave a marker file when run. Tests only; the published package is unchanged.

## [3.11.0] - 2026-11-30

### Added

- **Agent grid: an opt-in overlay that shows what your agents are doing (#26, macOS).** `cdp agent-grid enable` installs a LaunchAgent and starts a watcher. The watcher shows a live thumbnail of every tab any cdp-toolkit process is driving, in an always-on-top grid in the top-left of the screen. One tile is up to half the screen wide. Tiles shrink as more appear, up to 8, and stay in the left half. Each tile has a caption: `CDP_AGENT_LABEL` or `pid-N`, the site, and the last tool. The overlay is a native non-activating `NSPanel`. It never takes focus, clicks pass through it, and it is compiled from bundled Swift source with the system `swiftc` on first use. Ctrl+Opt+Cmd+G shows or hides it (`--hotkey` changes the key), and it shows itself again when a new tab starts being automated. Activity comes from the toolkit's own lease check (`assertLeaseOk`, `src/leases.ts`) and tab-creation record (`recordOrigin`, `src/origins.ts`). These write throttled `agentgrid-active-*.json` files to `CDP_ARTIFACT_DIR`, but only while a watcher is running. With the grid off, nothing is written and no extra CDP traffic is sent. The watcher attaches only to the tab ids it shows (`Target.attachToTarget`). It never calls `setAutoAttach`, so new tabs are never paused, and it never activates a tab. Background tabs, which get no screencast frames, are refreshed with a scaled screenshot. `cdp agent-grid status` and `disable` round it out. `test/agent-grid.test.ts` covers the layout (1 to 8 tiles on 4 screen sizes) and activity detection. `bun run agent-grid:smoke` runs two CLI lanes against a throwaway headless browser behind a counting proxy. With `--base <old checkout>`, it proves that grid-off traffic matches the code before this feature. `bun run agent-grid:mcp-smoke` drives a real MCP server lane with `CDP_HIDDEN_TABS=1`. It checks that the hidden tab (which other processes see as type `other`) gets a captioned tile with frames, and that the agent's own `take_screenshot` and screen recording still work on a tiled tab.

## [3.10.0] - 2026-11-30

### Added

- **`helium` is a supported `cdp install --browser` choice.** Wired like `vivaldi`: binary detection (`HELIUM_BIN`, `/Applications/Helium.app/Contents/MacOS/Helium`, `helium` on PATH), the Chromium launch flags with a dedicated profile (`~/.cdp-toolkit/helium-profile`), default port 9222, alias `cdp-helium`, and the wizard help and errors. Verified on macOS (Helium 0.22.5.1, Chromium 158); the Linux binary names are unverified.

## [3.9.2] - 2026-11-29

### Fixed

- **A discarded background tab fails in about 1s instead of hanging for 15s (#25).** On a tab the browser has unloaded (Chrome memory saver, Vivaldi hibernate), `Runtime.enable`, `Page.enable` and every other renderer command are held until the tab reloads, so `evaluate_script` and the other tools waited out the full timeout and then reported only `'Runtime.enable' timed out after 15000ms`. Every domain enable now goes through `sendWaking` (`src/cdp/wake.ts`). After about 600ms with no answer, it sends `Page.setWebLifecycleState {state:'active'}` to wake a frozen tab. This runs browser-side and never takes focus: no `Target.activateTarget`, no bring-to-front. If the tab is still silent, it fails with a `tab is discarded` error (code `timeout`) and a hint to reload with `navigate_page {reload: true}`. It fails when a 1x1 screenshot shows the tab has no renderer, or when the current history entry reads `reload`, which every entry of a discarded tab does. Any other silent tab is treated as busy and waited for, as before. `navigate_page {reload: true}` now reloads a discarded tab without needing `Page.enable` first and reports `woke: "discarded"`. A failed enable no longer stays marked as enabled. `test/wake.test.ts` covers the decision rows. `bun run discarded:smoke` runs the whole flow through the MCP server and the CLI on a throwaway headless Vivaldi (its own profile and port, stopped by an EXIT trap).

## [3.9.1] - 2026-11-27

### Fixed

- **Piped CLI output is no longer cut off (#23).** `cdp` exited right after writing its result, so when stdout was a pipe (`cdp list_pages | jq`) anything the pipe had not taken yet was dropped: output stopped at 64 KiB under node and 128 KiB under bun, and a redirect to a file was the only way to get it all. The CLI now waits for every stdout and stderr write to flush before it exits. A reader that closes early (`| head -c 10`) still ends the CLI at once, with no stack trace. `test/cli-piped-stdout.test.ts` pipes a ~400 KB result under bun (src and dist) and node (dist) and compares it byte for byte with a file redirect.

## [3.9.0] - 2026-11-26

### Changed

- **Smaller package (#21).** `dist/` is now minified and split: code the four entries share lives once in `dist/chunk-*.js` instead of being copied into each bundle. The JavaScript goes from 2.49 MB to 0.89 MB (gzip 569 KB to 253 KB). The bins, the exports and the `dist/bidi/mux-daemon.js` path are unchanged.
- `CHANGELOG.md` is no longer in the npm tarball; it stays on GitHub. Packed size drops from 699 KB to about 322 KB, installed from 2.7 MB to 1.1 MB.
- The bare-import guard in `test/package-files.test.ts` now scans every built file, chunks included, and matches minified imports.

## [3.8.0] - 2026-11-26

### Added

- **Close on exit.** The MCP server now closes the agent tabs it opened when it exits: on SIGTERM, SIGINT, SIGHUP (new handler), stdin EOF, and, in stdio mode, when its parent process goes away without closing the pipe (it notices being reparented). Only tabs this process created and still holds, with an `agent` origin record and no other process's lease, are closed; a tab of `unknown` origin or another server's tab never is. Tabs opened for the human (`new_page` / `claim_page` `focus:true`, or later raised with `select_page focus:true`) are kept. Bounded to 5 seconds; one stderr line reports it. `CDP_CLOSE_ON_EXIT=0` turns it off. Before this only hidden tabs (`CDP_HIDDEN_TABS`) died with the server.
- **`CDP_MAX_AGENT_TABS` (default 20, `0` = none).** A per-server cap on background agent tabs, visible or hidden. At the cap `new_page` and `claim_page` refuse with an error naming the open tabs, oldest first, rather than closing one an agent may still be driving. `focus:true` tabs are not counted. Tabs closed behind the server's back free their slot.
- **Popups inherit.** A tab opened by one of the server's tabs (`window.open`, a `target=_blank` link, a web app hopping to a copy of itself) inherits its opener's ownership and `agent` origin, read from `Target.targetCreated`'s `openerId` on a held browser socket (Chrome). It closes on exit and counts toward `CDP_MAX_AGENT_TABS`; a copy of a `focus:true` tab is kept. Popups of other tabs are untouched. Before this a popup was origin `unknown` and outlived the server.
- `bun run close-on-exit:smoke`: a live check of every exit path and the cap against a throwaway Chrome (it refuses `CDP_BASE` on port 9222).

### Changed

- `close_page` and `release_page` forget the tab from the server's own list, so it is neither closed on exit nor counted; `release_page {close:false}` therefore leaves the tab open past exit, as it says.
- The CLI is unchanged: it records nothing, has no cap, and its tabs outlive it as before.

### Removed

- **`src/` is no longer in the npm tarball** (#19). Every bin, export and the Firefox mux daemon already ran from `dist/`; the TypeScript sources were about 1.1 MB of unused install. Read the sources on GitHub, or run a checkout with `bun run ./src/cli.ts`.
- **No runtime dependencies** (#19). `@modelcontextprotocol/server` (and the zod it pulls in) is now bundled into `dist/mcp.js` instead of installed next to it. An install is one package of about 2.7 MB instead of four packages of about 18 MB; the MCP wire behavior is unchanged.

## [3.7.0] - 2026-11-20

### Added

- **Nested frames and late execution contexts (#12).** A same-process nested iframe (an Electron or WebView2 webview's chat box, an embedded editor) is not a target, so css selectors and `evaluate_script` only saw the target's main frame. New `context` param on `click`, `hover`, `fill`, `type_text`, `fill_form`, `take_snapshot` and `evaluate_script`: an id from `list_contexts`, `id:`/`frame:`/`url:`/`name:`, or `'auto'` (element tools: the first frame whose document matches the css selector). `evaluate_script {allContexts:true}` returns one row per context, errors as data. New read-only `list_contexts` tool (group `contexts`). Contexts created after `Runtime.enable` are waited for: a quiet window plus a cap (`settleMs`/`settleCapMs`, `CDP_CONTEXT_QUIET_MS`/`CDP_CONTEXT_CAP_MS`, defaults 500/2000). Nested-frame clicks aim at `DOM.getContentQuads` (root coordinates). Chrome only (`runtime.contexts`); Firefox refuses the params instead of running in the top document. `bun run contexts:smoke` proves it live.
- **`CDP_ENDPOINTS_FILE` reloads while the server runs (#12).** The file is re-read when its mtime or size changes, so a second endpoint (an Electron app on its own debug port) is one file edit away, no restart.

### Changed

- The default `tools/list` grows from 5,453 to 6,398 bytes, because four of the five gateway tools gained `context`/`settleCapMs`.

## [3.6.0] - 2026-11-20

### Added

- **Tab groups: `list_tab_groups`, `group_tabs`, `ungroup_tabs` (#17).** Read and build the browser's native tab groups (named, colored chips in the tab strip). CDP has no tab-group domain, so the toolkit installs a small MV3 helper extension with `Extensions.loadUnpacked` and calls `chrome.tabGroups` from its service worker; a pinned manifest key keeps its id stable, and every call wakes the worker and replaces a stale copy. Rows carry each tab's CDP `targetId`, so a group's tabs feed straight into the other tools.
  - `group_tabs` selects with exactly one of `tabIds`, `targetIds` or `urlMatch`, creates a group (`title`, `color`, `collapsed`) or adds to one (`groupId`). Chrome moves a multi-window selection into whatever window was focused last, so such a selection is refused unless `windowId` names the target window; moved tabs are reported in `moved`.
  - No focus change: measured on Helium, the frontmost app never changed while grouping and moving tabs across windows.
  - Chrome-family only (new `browser.tabGroups` capability; absent under Firefox). Vivaldi answers the API but keeps its own tab stacks, so `group_tabs` there fails with an error instead of reporting a group that does not exist.
  - The helper stays installed in the browser profile; it needs the browser on the same machine. New `tabs` profile group; the three tools count as mutating for read-only endpoints. `bun run tab-groups:smoke` is the live check.

- **`CDP_DENY_FOCUS=1` refuses every tab raise, even an explicit one.** Since 3.4.0 nothing raises a tab implicitly, but `new_page` / `claim_page` `focus:true`, `select_page` `focus:true` and screencast `bringToFront:true` still pull the browser over the user's work when an agent follows a hint to use them. With the switch on they take the background path, and `new_page` / `select_page` return `focusDenied: true`. Default off; output is unchanged unless a raise was refused. The `press_key` not-delivered note now says that `new_page focus:true` raises the browser.

## [3.5.0] - 2026-11-18

### Added

- **Hidden tabs: `new_page` without any flash of the browser (opt-in, `CDP_HIDDEN_TABS=1`).** 3.4.0's restore puts the user's app back, but on macOS the browser still comes forward for a moment: every visible `Target.createTarget` variant activated Vivaldi in a tight `lsappinfo front` sample (`background`, `focus:false`, `newWindow`, a minimized new window, `window.open` from a background tab). Only `hidden:true` targets stayed clean. With `CDP_HIDDEN_TABS=1` in the MCP server, `new_page` and `claim_page` open such a tab on one held owner connection per endpoint, which keeps it alive and sets a 1280x800 viewport at the screen's pixel ratio, so screenshots, clicks and typing work and logins are shared (same browser context). Measured through the MCP server with the restore off: 3/3 `new_page` + `close_page` runs never changed the front app, against a flash on the visible path.
  - `list_pages` marks these tabs `hidden: true` (the user cannot see them) and lists them after visible tabs.
  - `select_page` with `focus:true` on a hidden tab reopens its URL in a visible tab, closes the hidden one, and returns the new id with `revealedFrom`. Page state the URL does not carry (form input, scroll) is lost.
  - At most `CDP_HIDDEN_TABS_MAX` (default 20) hidden tabs; past the cap `new_page` is refused with the open ids. Server shutdown closes them all. A hidden tab dies with the server or the browser and then reports `no-such-target`.
  - Default off, and the one-shot CLI always uses visible tabs (a hidden tab would die when the CLI exits). `focus:true` keeps the visible path.

## [3.4.0] - 2026-11-18

### Changed

- **Nothing the toolkit does implicitly takes focus or switches the user's visible tab any more.** This is a behavior change:
  - `new_page`, and `claim_page` when it opens a fresh tab, now open the tab in the background (CDP `Target.createTarget` `background:true`; Firefox `browsingContext.create` `background:true`). Before, Chromium browsers foregrounded every new tab. New optional `focus` boolean (default false) opens it in the foreground as before. `claim_page` ignores `focus` on takeover.
  - On macOS a background `Target.createTarget` still brings the browser app in front of the user's current app (measured on Vivaldi: the active tab stays put, the window comes forward). `new_page` / `claim_page` (opening a background tab) and `close_page` (closing a tab, which raises the app too) now note the frontmost app first and put it back if it lost the front (`lsappinfo` to read, System Events to restore). `CDP_RESTORE_FRONT_APP=0` turns this off; it never runs off macOS or with `focus:true`.
  - `select_page` now only writes the selected-state file by default and no longer sends `Target.activateTarget` / `browsingContext.activate`. New optional `focus` boolean (default false) raises the tab as before. The result gains `focused`.

### Fixed

- **Text input on a background tab (Chrome).** A background tab that never had a trusted click receives no trusted keyboard input at all (measured on Vivaldi: `Input.insertText` and `Input.dispatchKeyEvent` changed nothing and fired no keydown, with or without focus emulation), so `fill` reported success while the field stayed empty. `fill`, `fill_form` and `type_text` still try the trusted commit first, then verify it (text changed, or a `beforeinput`/`input` event fired) and fall back in-page: `document.execCommand('insertText')`, else the native value setter plus `input`/`change` events. The result carries `inputPath` (`inputPaths` for `fill_form`) only when the fallback ran or `type_text` skipped the element (disabled, read-only, non-text); a fallback that changes nothing is an error. `press_key` fakes nothing: on a definite miss the result says `delivered:false` with a note. A trusted `click` on the page gives the tab focus, after which trusted keys land (measured). Firefox is unchanged and not measured live.
- **`fill` / `fill_form` on a disabled or read-only field.** The clear step ran before the edit check, so the field's value was wiped and the result still said `filled:true` (`inputPath:"skipped"`). Both drivers now refuse such a field before touching it, with a `page-error` ("cannot fill a readonly field: it was left unchanged"); `fill_form` stops at that field.

## [3.3.0] - 2026-11-16

### Added

- **Firefox 160 parity.** Eight capabilities the BiDi backend lacked on Firefox 153 now work on Firefox 160 or newer, each measured against a real Firefox 160.0. They are version-gated (`BIDI_CAPABILITY_MIN_FIREFOX`, `src/bidi/driver.ts`): on an older Firefox the same call returns `unsupported` naming the version it needs. Under `--browser firefox`, 38 of the 48 tools are now available (was 35).
  - `dispatch_mouse` (`input.raw`), with a press held across calls. `clickCount` is ignored on Firefox.
  - `click` `modifiers` (new capability token `input.modifierClick`, also declared by Chrome). On macOS, Firefox turns Ctrl+click into a context-menu gesture with no `click`.
  - `emulate` `mediaFeatures` and offline `networkConditions`. Latency/throughput throttling and a media type are refused `unsupported`, never ignored.
  - `wait_for_download` (`browser.setDownloadBehavior`, re-armed per call) and `grant_permissions` (`permissions.setPermission`, with a W3C name mapping and restore-on-reset/dispose, because Firefox grants persist in the profile). New `src/bidi-browser-tools.ts`.
  - `get_network_request` `includeBody` reads a body fetched before any capture call (`network.addDataCollector`, 2 MB per response, Firefox-managed total budget). Evicted or unknown bodies are clear errors. Chrome does not have this.
  - `take_screenshot` `scale` via a one-capture `devicePixelRatio` change that is then restored.
- `CDP_FIREFOX_BODY_COLLECTOR=off` skips the session-wide response-body collector.

### Notes

- Still unimplemented in Firefox 160: forced-colors emulation, disabling scripting, touch emulation, `locateNodes` by `innerText`, and HTML5 drag (a BiDi pointer drag never fires `drop` or `dragend`).

## [3.2.0] - 2026-11-10

### Added

- Action results now say what they touched, not just where. `click`, `hover`, `fill`, `type_text` and `upload_file` return an `element` field with a snapshot-style `role "name"` string (`{"clicked":true,"element":"button \"Save\"","x":85,"y":95}`), so a transcript shows "clicked button Save" instead of a bare uid. `fill_form` returns `elements` (one per field, `null` where none could be read) and `drag` returns `element` for the source plus `target_element` when `to` is an element. The description is read in the page before the action (a click can navigate or unmount its node; `fill` reports the field's label, not the new value), is bounded to 2s, and is omitted rather than thrown on failure, so it can never break or mask the action's own result or error. Additive: no existing field changed. (`src/shared-tools.ts`, `test/describe-element.test.ts`)
- The role and accessible-name heuristics behind the Firefox snapshot walker are now one shared in-page source (`ACCNAME_HELPERS_SOURCE`, `src/bidi/snapshot.ts`) used by both the walker and the new describe step; the walker's generated function is byte-identical modulo whitespace. Caveat: on Chrome the snapshot comes from the native accessibility tree while `element` uses this DOM heuristic, so the two agree for buttons, links, tabs and labelled inputs but can differ on exotic accname cases.
- **Browser-WebSocket transport: attach to a Chrome that serves no `/json`.** A Chrome that had debugging turned on at runtime, through the toggle on `chrome://inspect/#remote-debugging`, serves only the browser-level socket — measured on Chrome 153, `/devtools/browser/<uuid>` returns 101 while `/devtools/page/<targetId>` returns 403 and `/json/version`+`/json/list` both return 404. That is the transport a user gets when they attach to the browser they were already using rather than relaunching it, and the toolkit could not reach it at all. Discovery now falls back to `Target.getTargets` over that one socket, and each call reaches its page through a flat `Target.attachToTarget` session on it. **The HTTP path is byte-for-byte unchanged**: `listTargets` issues its original `GET /json/list` first and unconditionally, and only a request that did not answer reaches the fallback — no added round-trip, no added failure mode, and the transport is cached after the first listing. The switch happens only when detection confirms the endpoint serves no `/json`: on a Chrome that does, a single failed `/json/list` (a restart, a timeout) is reported and the next call tries HTTP again, and `/json/version` is still asked on every call, so a restarted Chrome's new browser uuid is picked up. A cached browser-socket URL that stops answering is detected again once, which picks up a restarted Chrome's new `DevToolsActivePort`. The one-target-per-call guarantee holds: `Target.getTargets` is metadata-only and attaches to nothing, so a browser with hundreds of tabs costs one round trip rather than one attach per tab. Nothing is auto-discovered — a runtime-toggled Chrome raises a modal consent prompt for each new client, so the browser is named explicitly with `CDP_BROWSER_WS` (the socket URL) or `CDP_USER_DATA_DIR` (the profile whose `DevToolsActivePort` holds it), and the default profile is never scanned. (`src/cdp/endpoint.ts`, `src/cdp/session.ts`, `src/client.ts`, `src/cdp/driver.ts`)
- **`bun run browser-ws:smoke` and `bun run browser-ws:wedge`.** Both spawn their own disposable headless Chrome and front it with a proxy that removes exactly what the runtime-toggle mode removes (`test/browser-ws-only-proxy.ts`), because that mode cannot be requested with a flag and puts a consent dialog in front of every client. The smoke drives discovery and per-tab work against a confirmed `/json/version=404 /json/list=404 page-ws=403` endpoint, with every phase capped at the real 60s MCP tool timeout: at `TABS=200` it listed 201 pages (410 targets across 6 types) in 0.08s, evaluated in 0.09s, snapshotted in 0.03s, and drove 5 consecutive tabs in 0.03s. The wedge proves the timeout bound survives socket sharing, which `bench:wedge` cannot — that benchmark gives every page its own socket, where a hung renderer can only block the one socket dialed into it, while this transport puts every page on ONE socket. Observed in CI on headless Chrome 156 against a 5s bound: the blackholed tab rejected at 5.00s while a witness tab answered in 3ms, `list_pages` in 4ms and a freshly opened tab in 13ms, all on the same socket. (An earlier "under 1ms" figure was an artifact: the wedge read the clock before awaiting the call, so every success measured about 0ms.) Both scripts now run in CI, in their own job. (`test/browser-ws-smoke.ts`, `test/browser-ws-wedge.ts`)
- With named endpoints, transport detection runs per endpoint. `CDP_BROWSER_WS` and `CDP_USER_DATA_DIR` each name one browser, so they apply to the default endpoint only. (`src/cdp/endpoint.ts`)

### Fixed

- `stop_screen_recording` failed on new ffmpeg (9.0.1 on Homebrew) with `Unrecognized option 'vsync'`, because `-vsync` is gone there. The encoder probe now also reads `ffmpeg -version` and uses `-fps_mode vfr` on ffmpeg 5.1 and later (and git snapshots), keeping `-vsync vfr` for 4.4 and 5.0. If `-version` fails or prints no readable version, the probe reads the option list from `-h full` instead, and if that fails too it picks `-fps_mode`, never the removed `-vsync`. Verified on ffmpeg 9.0.1: a 4 s two-frame ledger encoded to 4.04 s with `-fps_mode`; the old argv exited 8. (`src/tools/screencast.ts` `supportsFpsMode`, `test/screencast.test.ts`)
- Tests could reach the developer's own browser on the default DevTools port. A stub that fails `/json/list` on purpose sent the browser-ws fallback to the real `/json/version`, and the transport learned there stayed cached for the rest of the run, so later stubbed listing tests read live tabs. A `bun test` preload (`test/helpers/no-live-browser.ts`, wired in `bunfig.toml`) now refuses any fetch or WebSocket to the default endpoint's port and clears the transport caches before each test.

## [3.1.0] - 2026-11-10

### Added

- Named endpoints (#15): one server drives several DevTools ports, e.g. a browser and an Electron or WebView2 app such as the Microsoft Teams desktop app. Configure them with `CDP_ENDPOINTS="browser=http://127.0.0.1:9222,teams=http://127.0.0.1:9333?mode=read"` or a JSON file named by `CDP_ENDPOINTS_FILE`. Pick one per call with a `endpoint:<name>/<selector>` target prefix or an `endpoint` argument. A `chrome@<name>:` lease token also selects its own endpoint, and if the token and a prefix disagree the call is an error. Leases and origins are namespaced per endpoint. `list_pages {allEndpoints:true}` lists every endpoint, and a down one shows as `down:true`. An endpoint that is down at startup works once it comes up, with no restart. This supersedes item 5 of #12. (`src/endpoints.ts`, `src/mcp.ts`, `src/cli.ts`, `src/leases.ts`)
- Read-only endpoints (`?mode=read`, or `"readOnly": true` in the file): only read tools run there (snapshot, screenshot, lists, `evaluate_script`, waits). A mutating tool, or a read tool with an argument that changes the page (`reload`, `renderWidth`/`renderHeight`, a body fetch that re-requests), is refused before any CDP message goes out, with error code `read_only_endpoint`. `call_tool` can't get around this, because the inner tool is checked again. Strict-lease reaping never closes tabs on a read-only endpoint. (`src/policy.ts`, `src/reap.ts`)
- `tools/list` now carries `annotations.readOnlyHint` on every tool.
- Existing single-`CDP_BASE` setups behave as before: same lease and origin filenames, same `chrome:` tokens, and no endpoint fields in output.

### Fixed

- A tool whose result was `undefined` (e.g. `evaluate_script` on `void 0`) sent a reply with no text, and the MCP SDK rejected it with JSON-RPC -32602. It now answers `null`. The CLI prints `null` too.

## [3.0.3] - 2026-10-29

### Fixed

- `new_page` (and `claim_page` opening a fresh tab) wedged the tab in Vivaldi: blank content, an empty URL, a renderer that never answered again, and a 15 s `new_page` timeout under `claim:true`, until a person reloaded it. Vivaldi breaks any tab that something attaches to in its first few milliseconds, and the activity beacon attached straight after `Target.createTarget`. `newPage` now waits for the tab's first `Target.targetInfoChanged` (capped at 2 s) before returning. Verified live on Vivaldi 8.2 (Chromium 152) through `new_page {claim:true}`: on 3.0.2 two of two Fidelity tabs hung; with the fix three of three loaded in 230 to 390 ms with the beacon installed. (`src/cdp/driver.ts` `createSettledTarget`, `test/new-page-settle.test.ts`)

### Added

- `vivaldi` is now a supported `cdp install --browser` choice, wired like `arc`: binary detection (`VIVALDI_BIN`, `/Applications/Vivaldi.app/Contents/MacOS/Vivaldi`, `vivaldi` on PATH, `/usr/bin/vivaldi`), the `cdp-vivaldi` alias, the CLI choice list and help text, and the README. Vivaldi is Chromium, so it takes the same launch flags and the server env is the same as chrome and arc. (`src/install/browser.ts`, `src/install/wizard.ts`, `test/install-browser.test.ts`, `test/install-wizard.test.ts`)

## [3.0.2] - 2026-10-03

### Fixed

- CLI: `get_network_request --requestId <id>` failed with "no network request matched" for every Fetch/XHR request. CDP mints those ids as `<pid>.<n>` (e.g. `91775.34`), and the CLI coerced any numeric-looking flag value to a number, so the lookup compared a number against the stored string, and `91775.10` was mangled to `91775.1`. Flag coercion now follows the tool's schema: a key typed as a string keeps its raw text, and every other key is coerced as before. Verified live on headless Chrome 154: all 6 captured requests resolve by `--requestId` from both the source and the built CLI; on 3.0.1 the 5 Fetch requests failed and only the hex-id Document request resolved. MCP callers were not affected, since their arguments arrive already typed. (`src/cli.ts`, `test/cli-coerce.test.ts`)

## [3.0.1] - 2026-09-29

### Fixed

- `bench:wedge` now drives the headless Chrome it spawns (free port, HeadlessChrome check); it previously drove CDP_BASE/9222, so the 2026-09-16 README numbers were not from an isolated instance. Re-measured.

## [3.0.0] - 2026-09-29

**The default MCP tool listing went from 49 tools to 7 (37,346 bytes to 5,072, -86.4%; about 9,336 tokens to about 1,268).** With `CDP_TOOL_PROFILE` unset, `tools/list` now advertises `search_tools`, `call_tool` and five core tools (`navigate_page`, `evaluate_script`, `take_snapshot`, `click`, `fill`); every other tool is found with `search_tools` and run with `call_tool`. `CDP_TOOL_PROFILE=full` restores the 2.x listing (plus the two meta-tools). The 48 underlying tools and the `cdp` CLI are unchanged, and the listing is still static: computed once at startup, `listChanged:false`, same cache hints.

### Changed — BREAKING

- **The default profile is now `gateway`, not `full`.** Measured `tools/list` (raw stdio, compact JSON, tokens = bytes/4): 2.7.0 default 49 entries / 37,346 bytes / about 9,336 tokens; 3.0 default 7 entries / 5,072 bytes / about 1,268 tokens (identical on Chrome and Firefox). `CDP_TOOL_PROFILE=full` is now 50 entries / 37,911 bytes on Chrome (the 2.7.0 listing plus the two meta-tools).
- **`describe_tool` is no longer listed**, but is still answered with 2.x output for back-compat; `describe_tool {}` returns the same catalog as `search_tools {}`.
- **What is traded away.** A tool reached through `call_tool` appears to the host as `call_tool`, so name-keyed host allowlists and per-tool permission prompts (for example "allow click, deny evaluate_script") cannot distinguish the 43 non-gateway tools; set `CDP_TOOL_PROFILE=full` if you need per-tool host rules. Drop-in parity with chrome-devtools-mcp's listing is also gone by default: its 29 tool names still exist and are callable with the same names, but only 5 are listed unless you set `full`.
- Direct calls to unlisted tools by name still work over the wire (SDK and CLI consumers are unaffected). `call_tool` exists because a model can only invoke tools its host puts in front of it, and hosts forward `tools/list`.
- This does not repeat 2.0's `browser_tools` design, which mutated the listing mid-connection (a spec MUST-NOT); the 3.0 listing never changes. See `docs/design/2026-09-29-v3-gateway-default.md`.

### Added

- **`search_tools {query?, limit?}`.** No query returns the grouped catalog; a query that is an exact tool name returns that one tool; anything else ranks available tools by name (strongest), group, then full docs, returning JSON `{query,total,matches:[{name,group,listed,description,inputSchema}],next}`. `limit` defaults to 8, max 20. (`src/mcp.ts`)
- **`call_tool {name, arguments?}`.** Unwraps and re-enters the same dispatch as a direct call, so availability errors, lease handling (the `lease` is read from the inner `arguments`) and error shapes are identical. Refuses to wrap a meta-tool. Verified live on headless Chrome 154 (`bun run gateway:smoke`): `new_page` via `call_tool {claim:true}` mints a lease, `navigate_page` without it is refused naming the lease holder, with it succeeds, and `close_page` releases it. (`src/mcp.ts`)
- **The `gateway` profile and `gateway,<groups>` lists.** `gateway` is the default; `gateway,network,console` adds only the named groups on top of the five gateway tools (11 entries, 7,899 bytes, about 1,975 tokens). A group list without `gateway` still always includes `core`, as in 2.x (`core`: 14 entries, 9,661 bytes; `core,network,console`: 18 entries, 12,488 bytes). Every profile lists `search_tools` and `call_tool` first. Unknown groups exit at startup with `CDP_TOOL_PROFILE: unknown tool group 'x'. Known: gateway, full, core, input, ...`. (`src/toolGroups.ts`)
- The server instructions (1,862 chars, under Claude Code's 2 KB cap) now tell the model that only 5 tools are listed, how to find and run the rest, and "No tab yet? call_tool {name:'new_page'}", since none of the five opens a tab.

- **Wedge benchmark (`bun run bench:wedge`).** A runnable, CI-able proof of the core claim: an isolated headless Chrome drives a throwaway page into an endpoint that accepts the connection and never responds, 8 times, and measures the whole stuck-page lifecycle — the wedged `navigate` rejects at the configured bound (15.03s observed against the default 15s bound), a witness tab keeps answering at healthy latency mid-brick (p95 3ms), and closing the bricked tab plus reopening evaluates at p95 89ms with zero `/mcp` restarts. Also reports, as an observation rather than a failure, that the stuck page itself stays unresponsive while its load is pending: the blast radius is the tab, not the server. (`scripts/wedge-bench.ts`)

### Migrating from 2.x

- **Do nothing** if your host and model can use `search_tools` plus `call_tool`.
- **Set `CDP_TOOL_PROFILE=full`** if you rely on per-tool host allowlists or permission rules, or simply want the old listing.
- **SDK and CLI callers** that call tools by name are unaffected.

## [2.7.0] - 2026-09-15

**Cross-origin iframes are now discoverable and addressable.** A visible out-of-process iframe used to be a silent hole: `take_snapshot` on the parent page stopped at a bare `Iframe` line with no hint that an entire interactable document lived behind it, `list_pages` hid the iframe's target by default, and the only way to drive it was to know that a raw target id from `list_pages {all:true}` happened to work. Now the snapshot marks the boundary, the docs say the target exists, and a `frame:` selector addresses it by URL. Verified live against Chrome 153 with a real cross-origin iframe: marker present in both snapshot modes, `evaluate_script`/`take_snapshot` drive the frame through both its target id and the new selector, and two iframes with the same URL produce an ambiguity error naming both ids instead of a silent first-match.

### Added

- **OOPIF markers in `take_snapshot`.** When an emitted `<iframe>` node owns an out-of-process (cross-origin) frame, its snapshot line now carries the frame's identity: `[4821] Iframe "Checkout" [frame="F405BF…" frameUrl="https://example.com/"]`. `frame` is the frame id, which IS the iframe's CDP target id — feed it straight back as `target` to any interaction tool. The marker appears in `interactiveOnly` mode too (an iframe at a process boundary is itself the interactable thing), while same-origin iframes are unchanged: their AX subtrees were already merged into the parent tree. Detection drives off the browser's target list correlated through `DOM.getFrameOwner` — deliberately not `Page.getFrameTree`, which omits out-of-process child frames on a page-level attachment (observed Chrome 153) — and is failure-soft end to end: any error in detection degrades to the pre-marker snapshot, never a failed call. (`src/cdp/driver.ts`, `test/iframe-markers.test.ts`)
- **`frame:<url-substring>` target selector (Chrome).** Resolves against the browser's out-of-process iframe targets by URL substring, so an iframe is addressable without first correlating raw target ids out of `list_pages {all:true}`. Follows the `worker:` arm's rules: an empty needle matches nothing, more than one match is an ambiguity error naming every id+url (never a silent first-match), and a miss lists the live iframes and teaches that only out-of-process iframes appear as targets. Accepted by every tool whose `target` flows through the shared resolver (evaluate_script, take_snapshot, click, screenshot, …); `close_page`/`select_page`/`release_page`/`claim_page` refuse it with a page-only message, and Firefox refuses it with `unsupported` naming the `frame.targets` capability, same as `worker:`. A bare iframe target id still resolves everywhere it did before. (`src/frames.ts`, `src/client.ts`, `src/shared-tools.ts`, `src/bidi/driver.ts`, `test/frame-selector.test.ts`)

### Documented

- `list_pages {all:true}` now says it lists out-of-process iframes (not just workers/background pages) and that a returned non-page targetId is accepted as a bare id by any tool's `target` param — in the tool's deep doc, the manifest, the MCP server instructions, the README tools table and target-grammar bullet, the CLI help grammar, and the CONTRACT grammar rule. The snapshot doc names the cross-origin boundary and the marker. (`src/toolDocs.ts`, `src/mcp.ts`, `src/manifest.ts`, `README.md`, `CONTRACT.md`, `skills/using-cdp-toolkit/SKILL.md`)

### Deferred

- Recursing child-frame accessibility nodes into the parent snapshot is NOT in this release. `backendDOMNodeId` uids are per-renderer-process, so child-frame uids would collide with parent uids under every interaction tool's `DOM.resolveNode` — recursion requires session-aware uid namespacing across all nine interaction tools, plus a BiDi-side answer where no AX domain exists. The marker + `frame:` pair ships the discoverability without that surgery.

## [2.6.0] - 2026-09-15

**Bun is now a first-class, CI-tested runtime, and the MCP server can serve streamable HTTP.** The package has always declared `engines.bun`, but nothing proved the server actually booted under Bun — or under Node, for that matter. This release pins both: the server and CLI run under Bun ≥ 1.1 or Node ≥ 22, importing `dist/mcp.js` / `dist/cli.js` as libraries is now silent (no server start, no CLI usage dump), and under Bun the same `mcp.js` entry can serve the full MCP surface over loopback HTTP with `--transport streamable-http` for hosts that launch it as an HTTP service instead of a stdio child.

### Added

- **`--transport streamable-http` (Bun only).** `mcp.js` accepts `--transport <stdio|streamable-http>` (default `stdio`, byte-identical behavior to previous releases), plus `--port` (default 3000; `0` picks an OS port, announced on the stderr listening line) and `--host` (default 127.0.0.1). The HTTP path is built on the MCP SDK 2.0's Web-standard `createMcpHandler` behind the same `buildServer()` factory stdio uses, so both transports can never drift apart; loopback host-header and origin validation are enforced in front of it. Launched under Node with `--transport streamable-http`, the server fails fast with a clear stderr message rather than half-serving. The listening URL goes to stderr only — stdout remains the stdio JSON-RPC channel. (`src/mcp.ts`)
- **CI `runtime` job that gates the badge.** Boots the BUILT `dist/mcp.js` under both `node` (22, matching the `engines.node` floor) and `bun` on every push/PR: silent-import checks for `dist/mcp.js` and `dist/cli.js` under both runtimes, a hand-rolled stdio JSON-RPC `initialize` + `tools/list` handshake under both runtimes (no SDK client, so the wire is what's asserted), and a streamable-http `initialize` round-trip under Bun. No browser involved, so every failure is a real regression. New `bun run test:runtime` runs the same suite locally (`test/runtime-entry.test.ts`, 7 tests). (`.github/workflows/ci.yml`)

### Fixed

- **Importing the entries is now silent under both runtimes.** `dist/mcp.js` and `dist/cli.js` used to start serving / print usage the moment any bundler or `require.resolve`-style host imported them. Both files now gate on a direct-run check (`realpathSync(process.argv[1])` against `import.meta.url`, which handles bin symlinks under npm/bunx and works identically under Node and Bun, ESM-only): only direct/bin invocation runs the server or CLI; library import is side-effect free. `buildServer` is exported from `src/mcp.ts` for embedders. (`src/mcp.ts`, `src/cli.ts`)

## [2.5.1] - 2026-09-12

### Fixed

- **`extract_page { prompt: "schematron" }` no longer sends `response_format`.** Measured against a locally served open-weight Schematron-8B on `mlx_vlm.server` (llguidance-constrained decoding): with `response_format` present, a real CNN zone came back as `{"stories": []}` in 6 completion tokens; the IDENTICAL messages with `response_format` omitted returned valid, schema-conformant JSON with 5 stories in 285 tokens. A 3-link toy page worked either way, so the collapse only shows on real markup. The schema already rides inline in the schematron prompt, so constrained decoding on top of it was redundant and, on real pages, actively harmful; `response_format` is now omitted entirely (never sent as `null`) in `schematron` mode, unchanged in `html` mode. Since nothing constrains the shape server-side anymore in `schematron` mode, `extractPage` now also rejects a syntactically valid but non-object JSON response (array/null/primitive) with the same invalid-JSON error shape. One new unit test pins `html` mode still sending `response_format`; the existing schematron wire-shape test now asserts its absence (`test/extract.test.ts`).

## [2.5.0] - 2026-09-12

### Added

- **`extract_page { prompt }` — a second prompt shape, for locally served open-weight Schematron.** The tool used to send the cleaned HTML as the ONLY user message and let `response_format: json_schema strict` carry the schema; that is right for the HOSTED Schematron API, which injects the schema into the prompt server-side, and wrong for open weights served locally (e.g. an MLX `pchamart/schematron8B-mlx-8bit` lane), which were fine-tuned on a prompt with the schema INSIDE the user message and return garbage from a bare-HTML prompt even under constrained decoding. `prompt:"schematron"` sends the `inference-net/Schematron-8B` model card's own messages verbatim — a `You are a helpful assistant` system message plus a user message with the compact `JSON.stringify`'d schema, the HTML, and the `MAKE SURE ITS VALID JSON.` tail. `prompt:"html"` (the default) is byte-identical to the previous wire shape; `CDP_EXTRACT_PROMPT` sets the default and the per-call arg wins over it; anything else is rejected before any page or network work. `response_format` is still sent in BOTH modes (llguidance-constrained decoding on mlx_vlm honours it, and it is harmless elsewhere). The schema text is charged to the prompt on top of the HTML — `maxChars` caps the HTML only, and the real number comes back in `usage.promptTokens`. Five new unit tests pin both wire shapes, the env/arg precedence and the rejection (`test/extract.test.ts`).

### Fixed

- **`extract_page` names an output-cap truncation for what it is.** A completion the endpoint cut off at `max_tokens` (8192) used to surface as `endpoint returned invalid JSON (Unterminated string)`, which reads as a model or quoting defect and sends the operator debugging the wrong layer. The tool now reads `choices[0].finish_reason`: `length` fails with a dedicated message naming the cap, the completion-token count, and the remedy (narrow the payload with `selector`, or ask the schema for less); any other parse failure carries the `finish_reason` alongside the excerpt. Two new unit tests pin both paths (`test/extract.test.ts`, 24).

## [2.4.0] - 2026-09-12

**Structured extraction: pages come back as schema-conformant JSON, not prose.** A new `extract_page` tool takes the target page's HTML, cleans it in-page (scripts, styles, hidden elements and other non-content noise stripped), and sends it to an OpenAI-compatible `/chat/completions` endpoint along with your JSON Schema, returning JSON that matches the schema instead of a paragraph you have to parse. The default endpoint is **loopback llm-ferry** (`http://127.0.0.1:8090/v1`, model `schematron`), so page content stays on this machine unless the operator points `CDP_EXTRACT_BASE_URL` elsewhere; the API key is never logged and redacted from every error, and `usage` token counts (plus cost when the endpoint reports one) come back inline on every call. This is prompt-driven extraction: the extraction instructions live in the schema's property `description`s, and a schema whose properties carry no descriptions is rejected up front rather than extracting garbage. A cleaned payload over `maxChars` fails with `html_too_large` naming the actual size instead of silently truncating — shrink with `selector`/`clean:"aggressive"` or raise the cap.

### Added

- **`extract_page`** — cleaned page HTML → OpenAI-compatible extraction endpoint → schema-conformant JSON. Params: `schema` (required, both the contract and the prompt), `selector` (subtree scoping, pierces open shadow roots), `source` (`dom` default; `served` is a not-implemented error, not a guess), `clean` (`standard`/`aggressive`/`none`), `maxChars`, `timeoutMs`, `model`, `baseUrl`, and `savePath` (write the JSON to a file; the response carries the path and usage counts only). Errors are distinguishable by name: `html_too_large`, `upstream_error` (status + body, key redacted), `timeout`. New env knobs `CDP_EXTRACT_BASE_URL` / `CDP_EXTRACT_MODEL` / `CDP_EXTRACT_API_KEY` / `CDP_EXTRACT_TIMEOUT_MS` / `CDP_EXTRACT_MAX_CHARS`.
- New profile group **`extraction`** (14 groups total): `CDP_TOOL_PROFILE` can now name `extraction`, and the default `full` listing grows to 49 entries (48 tools + `describe_tool`).
- **Unit tests `test/extract.test.ts` (22)** pinning schema validation (must be a `type:"object"` JSON Schema, `additionalProperties:true` refused, the property-description rule), every argument check (`selector`/`source`/`clean`/`maxChars`/`timeoutMs`/`model`/`baseUrl`), the `served` not-implemented error, `html_too_large`, and API-key redaction.
- New live harness **`test/extract-smoke.ts`** (`bun run extract:smoke`): a real page through the real loopback endpoint, proving the schema-conformant JSON round trip and the guard errors end to end.
- **Firefox wiring.** `extract_page` is backend-neutral by construction (its page work runs entirely through the driver's evaluate, no CDP-only capability), so it joins the Firefox registry: 35 of the 48 tools under `CDP_BROWSER=firefox`, 36 entries in the default listing.

## [2.3.0] - 2026-09-10

**Drive focus-gated pages on a background tab without stealing OS window focus.** Some sites gate a button behind `document.hasFocus()`/`visibilitychange` — the canonical case is Anthropic's Claude Code OAuth page (`claude.ai/oauth/*`), whose **Authorize** button stays disabled on a background tab, forcing an agent driving `claude -p` login to keep a human clicking. Two new Chrome-only tools port the mechanism of the [`danbuhler/claude-code-auto-authorize`](https://github.com/danbuhler/claude-code-auto-authorize) extension: `Emulation.setFocusEmulationEnabled` makes the page *believe* it is focused (hasFocus→true, visibility stays `visible`, focus events fire) while the real window stays put, and `Input.dispatchMouseEvent` delivers the **trusted** click (`isTrusted:true`) that a content script's synthesized events can never produce.

### Added

- **`focus_emulation { enabled }`** — the raw toggle: a tab reports focused/visible with no OS focus change. Call with `enabled:false` to restore.
- **`click_focus_gated { selector|text, timeoutMs, pollMs, keepFocus }`** — the one-call compose: enable focus emulation, poll until the button (CSS selector or exact visible-text, e.g. `"Authorize"`) exists **and** is enabled, trusted-click it, restore emulation (always, unless `keepFocus`, even on throw). Timeout error names the failure mode ("never located" vs "found but stayed disabled").
- New capability **`emulate.focus`** (Chrome declares it; BiDi's emulation module has no focus primitive, so both tools are absent from `tools/list` under `--browser firefox`, per ADR-001).
- New live harness **`test/focus-emulation-smoke.ts`** (`bun run focus:smoke`): a real headless Chrome serves a focus-gated Authorize fixture (disabled until `hasFocus()`), proves the gate is closed in a background tab (control), then `click_focus_gated` opens it and lands a trusted click — page log shows `gate:unlocked` + `CLICKED trusted=true` with the tab never activated. Plus unit tests `test/focus-emulation.test.ts` (16) pinning validation, capability gating, and manifest/docs/group registration.

## [2.2.0] - 2026-09-04

**Several agent PROCESSES can now drive tabs of ONE user-launched Firefox at the same time.** Firefox serves exactly one WebDriver BiDi session per browser (measured on 153.0.3: a second `session.new` gets "Maximum number of active sessions", a second WebSocket to `/session/<id>` is refused at the HTTP upgrade). Previously a second cdp-toolkit process attaching to the same Firefox was refused after the session-slot wait; now the process that wins the slot fronts the one real session with a loopback BiDi multiplexer, and every other process joins it instead of waiting. **Measured** (`bun run firefox:multi:smoke`, headless Firefox 153.0.3, 4 agents × 6 rounds): before, 4 server processes attached to one Firefox — 1 of 4 completed, the other 3 refused after the session wait; after, all 4 completed concurrently (40 calls, wall 437ms vs serial 1375ms, 4 distinct processes in flight), a killed server process left 3 survivors finishing with 0 retries, and a killed daemon was replaced within the recovery path with every survivor finishing on its original tab via the stale-id hint (`firefox:coord:smoke` 11/11, `bun test` 929 pass). See [`docs/design/2026-09-04-firefox-multi-agent-session-mux.md`](docs/design/2026-09-04-firefox-multi-agent-session-mux.md).

### Added

- **`src/bidi/mux.ts`** — a zero-dependency loopback WebSocket server that speaks BiDi over one real upstream session: answers `session.new`/`end`/`subscribe`/`unsubscribe`/`status` locally, forwards every other command on the single upstream connection, fans events out per client.
- **`src/bidi/mux-daemon.ts`** (built to **`dist/bidi/mux-daemon.js`**, a fourth `scripts/build.ts` entrypoint) — a detached daemon that owns the real BiDi session and hosts the mux, so the session outlives every client process. The first process to attach an endpoint spawns it; every process, including the spawner, joins it. It exits on its own after `CDP_FIREFOX_MUX_IDLE_MS` (default 15000ms) with no clients, when Firefox goes away, or on `SIGTERM`/`SIGINT`/`SIGHUP`. Diagnostics: `<CDP_ARTIFACT_DIR or /tmp/cdp-toolkit>/ff-mux-<endpoint>.log`.
- **`CDP_FIREFOX_MUX`** (`off` | `host` | `daemon`, default `daemon` when attaching and `host` when launching), **`CDP_FIREFOX_MUX_IDLE_MS`** (default `15000`), **`CDP_FIREFOX_MUX_DAEMON`** (absolute path override of the daemon script; tests only).
- **A stale-target-id hint.** Firefox assigns new browsing-context ids whenever its BiDi session is re-created (measured: true even after a clean `session.end`), so if the daemon dies and a new one takes over, ids issued before the handover are stale. The driver's `no-such-target` error now names this and tells the agent to re-resolve the tab with `list_pages` (`url:`/`title:` selectors) and claim it again.
- **`src/bidi/session-lease.ts`**: `SessionSlotRecord` gains `muxEndpoint`; `acquireSessionSlot` returns `joinMux` immediately when a live holder advertises one, instead of polling out to `SessionSlotBusyError`; new `advertiseMux()` and `muxDaemonLogFile()`.
- **New live harness `test/firefox-multi-agent-smoke.ts`** (`bun run firefox:multi:smoke`): N agent PROCESSES each claim their own tab of one shared headless Firefox, navigate, write a marker, and run several rounds of isolated reads, so a call landing in another tab fails; every call is timestamped so concurrency is measured, not assumed. Also covers a SIGKILL of one server process (survivors finish with 0 retries) and a SIGKILL of the daemon itself (survivors hit the stale-target hint, re-resolve, and finish on the same tab).
- New unit tests `test/bidi-mux.test.ts`, `test/mux-daemon.test.ts`, plus additions to `test/session-lease.test.ts` and `test/session-coord.test.ts`.

### Changed

- **`test/firefox-session-coord-smoke.ts`**: scenarios 1–4 are now pinned to `CDP_FIREFOX_MUX=off` (they test the no-mux refusal/orphan-recovery semantics specifically); a new scenario 5 covers the mux default, asserting a live holder is a detached daemon, a second process joins it instead of waiting, the daemon survives its spawner exiting, and a killed daemon's slot is recovered by the existing orphan-steal + Marionette force-clear path.

### Fixed

- **`evaluate_script.args` now declares `items: {}`.** It was the only array property in `tools/list` without an `items` schema, and Gemini function declarations reject exactly that shape: a host that forwarded the full tool list to a Gemini model (opencode through an OpenRouter Gemini lane, 135 tools) got no response headers at all until the gateway timed the request out. Every other array in the listing already carried `items`; the live `bun src/mcp.ts` `tools/list` now shows none missing.

## [2.1.0] - 2026-09-01

**Re-based on the MCP 2026-07-28 revision: `tools/list` is now one complete, deterministic, cacheable listing that never changes, and the runtime `browser_tools` activation toggle 2.0.0 shipped three days ago is removed.** The honest headline on cost: the **default** listing grows from ≈2,457 to **≈8,471 tokens** (46 entries, 33,886 bytes, measured over raw stdio against the real entry point), because a standards-conformant list must be complete and static — still **−58% against 1.x's ≈20,200**. `CDP_TOOL_PROFILE=core` keeps the lean ≈2,266-token surface (13 entries, 9,066 bytes, −89% vs 1.x) for hosts that eagerly load every schema. Tool names, parameters, and schema shapes are unchanged, now gated by a durable wire-vs-manifest deep-equal check rather than the one-off strip-descriptions comparison 1.10.0 and 2.0.0 used. No new runtime dependency.

### Added

- **The 2026-07-28 protocol era, actually served.** `src/mcp.ts` connects through `serveStdio` (dual-era, default `legacy: 'serve'`) instead of `Server.connect(new StdioServerTransport())`. A modern client that opens with `server/discover` gets `supportedVersions: ["2026-07-28"]`, `resultType: "complete"`, and the `_meta['io.modelcontextprotocol/serverInfo']` envelope; a 2025-era client that opens with `initialize` still negotiates `2025-11-25` and sees no difference at all. The era is pinned per connection, and the server logs which one it pinned to stderr.
- **Cache hints on the listing.** `cacheHints` now declares `ttlMs: 3600000` + `cacheScope: "public"` for both `tools/list` and `server/discover` (emitted on modern-era connections), instead of the SDK's conservative `{ ttlMs: 0, cacheScope: 'private' }` default. The listing is identical for every caller — a stdio server has no per-caller auth — and a restart under a different `CDP_TOOL_PROFILE` or `--browser` is a different server configuration, not a mid-life change to this one.
- **`describe_tool` now doubles as the catalog.** Its `name` parameter became optional; called with no name it returns the grouped catalog of every tool the selected browser supports — a header line (`cdp-toolkit 2.1.0 · browser=chrome · 45 tools available, 46 in tools/list (CDP_TOOL_PROFILE=full)`), then one `[listed]`/`[hidden] <group> (n): names` line per group, then `Unlisted tools are callable by name; describe_tool {name} documents any of them.` The whole 45-tool catalog is 1,141 characters.
- **`CDP_TOOL_PROFILE` accepts a comma-separated group list** on top of `full` and `core` — e.g. `core,network,console` (17 entries, 11,893 bytes, ≈2,973 tokens). `core` is always included, so a list can never strand the basics, and the label is canonicalised to group order so equivalent spellings read the same. An unknown group name is now a configuration error rather than a silent fallback: the server prints `CDP_TOOL_PROFILE: unknown tool group 'x'. Known: full, core, input, …` and exits 1.
- **`src/version.ts`** — the `VERSION` constant moved out of `src/mcp.ts` into its own module, and a test asserts it equals `package.json`'s `version`. The two drifted apart between 1.11.0 and 2.0.0; that can no longer happen quietly.
- **`test/mcp-protocol.test.ts`** — raw-stdio protocol coverage: `server/discover` and `tools/list` field shapes, the cache hints, byte-identical deterministic ordering across repeated calls and connections, the **wire-vs-manifest deep-equal gate** (the durable replacement for the one-off strip-descriptions gate), the legacy `initialize` handshake, a `-32022` negative control, each profile, and proof that an unlisted tool is still callable. **`test/tool-profile.test.ts`** covers `resolveProfile` directly.

### Changed

- **The tool listing is static.** It is computed once at startup — `describe_tool` first, then manifest order, filtered by backend availability and then by the profile — frozen, and returned as the same array to every `tools/list` on every connection. `capabilities.tools.listChanged` is now **`false`**; nothing will ever notify, because nothing ever changes. The 2026-07-28 revision makes it a MUST that a server's tool set not change as a side effect of other requests on the connection, and the client best-practices page notes that adding or removing tool definitions mid-conversation invalidates the host's prompt cache.
- **`CDP_TOOL_PROFILE` default flipped `core` → `full`.** Three reasons, in order of weight: (1) the standard puts lazy discovery on the **host** — the client runs its own catalog → inspect → execute funnel — and a host that defers schemas (Claude Code lists MCP tool *names* and loads schemas on demand) pays little for a complete list; (2) consumers that hold per-tool permission allowlists, or per-tool interception keyed on the tool NAME, for non-core tools (the console and network readers, `performance_analyze_insight`) were silently broken by a `core` default, because those tools were simply absent from `tools/list`; (3) a list that never changes never invalidates the prompt cache. `core` remains a first-class choice for hosts that eagerly load every schema — it is now a deployment decision, not a default imposed on everyone.
- **Host protocol eras, MEASURED 2026-09-01.** Two real hosts were pointed at the 2.1 server through a wrapper that tees its stderr: Claude Code 2.1.258 and Codex CLI 0.147.0 both connected and both logged `connection pinned to the legacy protocol era` — today they still open with `initialize` even though their binaries carry the 2026-07-28 client strings (capability present, not exercised by default). The SDK 2.0.0 `Client` does the same unless `versionNegotiation` opts in. So the dual-era default is load-bearing, not courtesy: a modern-only server would be unreachable from every host measured. The modern era is currently exercised by the raw-stdio test suite and by `mcp:smoke`'s pinned client. The static listing pays off on either era; the `ttlMs`/`cacheScope` hints are emitted only on modern connections.
- **The server `instructions` block** trades the activation walkthrough for how to read a fixed, cacheable listing (`tools/list` is complete and fixed for this process's life — cache it; `describe_tool {name}` / `describe_tool {}`; profile semantics; unlisted tools stay callable). 2,019 → 1,976 characters, still under the 2 KB cap.
- **SDK usage, deliberately unchanged in shape.** The server stays on the low-level `Server` with string-method `setRequestHandler('tools/list', …)`, which SDK 2.0 still supports for advanced use cases (and which `McpServer` itself is built on; `McpServerFactory` explicitly accepts a `Server`). `McpServer.registerTool` was evaluated and rejected on two grounds: it wants a Standard-Schema (zod) object for `inputSchema`, and `CONTRACT.md` rule 1 forbids any runtime dependency beyond the SDK — our manifest is plain JSON Schema — and it cannot express "unlisted tools remain callable by name", which is the whole point of `CDP_TOOL_PROFILE`.
- **`test/mcp-smoke.ts`** additionally connects with the SDK client pinned to `2026-07-28` and asserts the modern era end to end, alongside the existing legacy handshake and live `tools/call` round trip.
- Under `CDP_BROWSER=firefox` the default listing is 35 entries (26,533 bytes, ≈6,633 tokens): the 34 tools Firefox's BiDi surface supports, plus `describe_tool`.

### Removed

- **`browser_tools`** — the `list_groups`/`activate`/`deactivate`/`set_profile` meta-tool, removed three days after 2.0.0 shipped it. Mutating the advertised tool set at runtime and firing `notifications/tools/list_changed` is precisely what the 2026-07-28 revision forbids (the tool set MUST NOT change as a side effect of other requests) and what the client best-practices page warns invalidates the host's prompt cache. Its open question — "does any given client actually re-fetch on `listChanged`?" — becomes moot once the list is static. Calling it now returns `unknown tool: browser_tools`; nothing else needs it, because every tool it could have activated is either already listed under the new `full` default or reachable by name under a narrower profile, and `describe_tool {}` covers what `list_groups` reported.

### Fixed

- **v2.0.0 was not on the current protocol revision, despite running on the 2.0 SDK.** Probed raw over stdio, it answered `server/discover` with `-32601 Method not found` and served a `tools/list` carrying no `resultType`, `ttlMs`, or `cacheScope`: a 2025-11-25 (legacy-era) server, because `Server.connect(new StdioServerTransport())` **is** the legacy path. The `"2026-07-28"` literal that appears inside the SDK packages is `SUPPORTED_MODERN_PROTOCOL_VERSIONS` in `@modelcontextprotocol/server/stdio` — the modern era is reachable only through `serveStdio` (or the HTTP `createMcpHandler`), never through `connect()`. Both eras are now served.

## [2.0.0] - 2026-08-29

**Progressive disclosure: the default `tools/list` an agent loads shrinks ~88% (≈20,200 → ≈2,500 tokens) to 12 core tools plus two meta-tools, with the full 45-tool surface, and the full per-tool documentation, one `browser_tools` call away.** This is the first npm publication since 1.11.0, so it also **carries the [1.11.1] changes below** (the two Firefox BiDi navigation fixes) that landed on main but were never released. Tool names, parameters, and schema shapes are unchanged — a strip-descriptions deep-equal of the manifest gates the change, the same check 1.10.0 used.

### Added

- **Tool profiles + on-demand group activation.** The server now starts on the `core` profile (`list_pages`, `new_page`, `close_page`, `select_page`, `navigate_page`, `wait_for`, `take_snapshot`, `click`, `fill`, `type_text`, `evaluate_script`, `take_screenshot`) and holds the other 33 tools in 12 activatable groups (`src/toolGroups.ts`). `CDP_TOOL_PROFILE=full` advertises everything at startup — the exact prior behavior. Profiles are MCP-only; the CLI still exposes all 45 tools.
- **`browser_tools` meta-tool** — `list_groups` (every group, its tools, active state), `activate`/`deactivate` (toggle one group), `set_profile` (core|full wholesale). Any change fires `notifications/tools/list_changed` so the client re-fetches `tools/list`; the server now declares `tools.listChanged: true`.
- **`describe_tool` meta-tool** — full description and per-parameter docs for any tool by name, *including tools not currently listed* (`src/toolDocs.ts`, generated verbatim from the pre-2.0 manifest prose). Call it before using an unfamiliar tool; the live listing carries only terse summaries.
- Environment knob: `CDP_TOOL_PROFILE` (`core` default, `full` = prior behavior).
- The server `instructions` block now front-loads the disclosure model: core profile at startup, `browser_tools` to activate, `describe_tool` for full docs, hidden tools still callable by name.

### Changed

- **The manifest advertised over `tools/list` now carries terse one-line descriptions; the full prose moved to `describe_tool`.** Description text drops 61,002 → 14,077 chars; the full 45-tool payload would be ~8.5k tokens (−58% vs 1.x) and the default surface ~2.5k (−88%). Schema shapes are untouched. Hidden does not mean disabled: a hidden-but-available tool called by name still executes — only discovery is gated.
- **MCP SDK 1.29 → 2.0.** The runtime dependency is now `@modelcontextprotocol/server@^2.0.0` (the SDK 2.0 package split), with `@modelcontextprotocol/client@^2.0.0` as a devDependency powering the in-process client tests; `scripts/build.ts` keeps the SDK external under the new package name.
- **Tests re-pointed, guarantees preserved.** Every description assertion in `test/` now reads `TOOL_DOCS` instead of the manifest (worker-capture traps, HTML5 drag modes, lease semantics, the 500ms probe bound — all still asserted, relocated), and `test/origins.test.ts` now proves the "origin is never 'human'" vocabulary is reachable end-to-end through `describe_tool` over a real stdio MCP connection.
- Repo hygiene: the private `.cbm-atlas`/`.cbmignore` indexing artifacts and one internal design plan doc are no longer tracked.

### Fixed

- Seven one-line manifest descriptions that a mechanical compression pass had corrupted with copy-paste text from unrelated tools (`fill.value`, `fill_form.fields[].value`, `emulate.mediaFeatures` item name/value, `mock_request.action`, `lighthouse_audit.categories`, `clear_mocks.all`, `list_mocks.target`) now carry their correct terse wording, derived from the preserved `TOOL_DOCS` prose.
- The runtime version constant (`src/mcp.ts` `VERSION`) had drifted from `package.json` since 1.11.0; both now read from the same release.

## [1.11.1] - 2026-08-25

**Two Firefox BiDi navigation fixes: every plain `reload:true` no longer fails, and `file://` navigation gets automation-pref parity plus an actionable error when the OS still refuses.** Chrome behavior is unchanged. The tool surface is unchanged (45 tools).

### Fixed

- **Every plain `reload:true` on Firefox failed with `Argument "ignoreCache" is not supported yet`.** `browsingContext.reload` was sent `ignoreCache: false` unconditionally, and Firefox's BiDi server rejects the KEY regardless of value — so the default reload path, not just hard reloads, was broken on the Firefox backend. The key is now omitted from the params entirely on plain reloads, and an explicit `ignoreCache: true` fails fast with a clear backend-capability error (the same doctrine as `click`'s modifiers) instead of an opaque mid-flight protocol rejection. The `navigate_page` manifest and docs now state the Firefox limitation up front.
- **#6 — `file://` navigation on the Firefox backend.** Two parts, with their evidentiary limits stated:
  - Launched-Firefox profiles now carry Mozilla's automation prefs. Firefox's Remote Agent has its own recommended automation bundle, but it is gated on `remote.prefs.recommended`, which DEFAULTS TO FALSE (verified in mozilla-central's `remote/shared/RecommendedPreferences.sys.mjs`) — so a bare `--remote-debugging-port` launch ran with consumer prefs while every geckodriver/Marionette-class setup applies the bundle. `launch.ts` now seeds `user.js` into every throwaway profile with `remote.prefs.recommended: true` plus `security.fileuri.strict_origin_policy: false` and `dom.file.createInChild: true` (the latter is the pref Marionette's own `geckoinstance.py` sets). An explicit `profilePath` is deliberately NOT mutated — it belongs to its owner.
  - `NS_ERROR_FILE_ACCESS_DENIED` now maps to an actionable error naming snap/AppArmor confinement (an Ubuntu snap Firefox cannot read host paths outside its mount namespace, and no preference fixes that) and the localhost-server workaround, instead of relaying the bare nsresult.
  - Live-verified on macOS (Firefox 153, launch mode): top-level `file://` navigation, sibling `<script src>` loading, and same-directory `fetch()` all pass end-to-end (`test/firefox-smoke.ts`, 24/24). The Linux snap-confined case cannot be reproduced on macOS and is covered by the error mapping instead; a negative control confirmed sibling-script/fetch behavior does not discriminate the seeded prefs on Firefox 153/macOS, so those smoke checks are regression guards, not causal proof.

### Changed

- **`test/firefox-smoke.ts`** gains the file:// + reload section (check 7b2) with its evidentiary limits documented inline, and no longer claims to avoid `file://` categorically.

## [1.11.0] - 2026-08-18

**Firefox multi-process session coordination + orphan auto-recovery, and a new `cdp install` one-command setup.** Attaching several cdp-toolkit processes to one user Firefox no longer hard-wedges on Firefox's single-BiDi-session limit, and a session orphaned by a killed client is now auto-cleared over the Marionette side channel instead of requiring a Firefox restart. Chrome behavior is unchanged. The tool surface is still 45 tools — the installer is a CLI subcommand, not a new tool.

### Added

- **`cdp install`** — an interactive installer that registers the MCP server into a harness you pick (Claude Code, Codex, or opencode), asks for a debug port and a browser (Arc, Chrome, or Firefox), and appends an idempotent shell alias that launches that browser with its remote-debugging port open. The Firefox alias includes `--marionette` (required for orphan auto-recovery, below). Runs non-interactively too: `--harness`/`--browser`/`--port`/`--name`/`--no-alias`/`--yes`. It is a CLI-only subcommand; `cdp --list` / `tools/list` still advertise exactly 45 tools.
- **Cross-process Firefox session coordination** (`src/bidi/session-lease.ts`). A file-based lease — a sibling of the existing tab-lease group — serializes Firefox's single WebDriver BiDi session slot across processes attaching to the same endpoint. When the slot is held by a genuinely live process, a second process now waits up to `CDP_FIREFOX_SESSION_WAIT_MS` (default `10000`) and then returns a fast, distinguishable error naming the live holder, instead of hanging or emitting the raw "Maximum number of active sessions" wedge. (#5)
- **Firefox orphan-session auto-recovery** (`src/bidi/marionette.ts`). A session stranded by a client that died without `session.end` — the classic wedge Firefox never reaps — is force-cleared over the Marionette side channel (a blind `WebDriver:DeleteSession` on `CDP_FIREFOX_MARIONETTE_PORT`, default `2828`) without killing or restarting Firefox, then the connection is retried. Requires the attached Firefox to have been launched with `--marionette`; when it wasn't, the toolkit degrades to a clear, actionable error rather than a permanent dead-end. (#4)
- Environment knobs: `CDP_FIREFOX_MARIONETTE_PORT` (default `2828`) and `CDP_FIREFOX_SESSION_WAIT_MS` (default `10000`).

### Fixed

- **#4 — an orphaned Firefox BiDi session no longer permanently wedges the next server process.** A client killed without `session.end` left Firefox's single session slot occupied (Firefox does not reap it), so every subsequent process's first `session.new` failed with no recovery short of restarting Firefox. cdp-toolkit now detects the dead holder, force-clears the orphan over Marionette, and retries — verified end-to-end against Firefox 153 (the browser stays the same pid, never restarted).
- **#5 — two concurrent live processes contending for Firefox's one BiDi session no longer both hard-wedge identically.** The loser now gets a fast, distinguishable, retryable signal naming the live holder, instead of an ambiguous, unrecoverable error indistinguishable from the orphan case.

### Changed

- **README:** Firefox is documented as a supported backend (only WebKit/Safari now routes to `playwright-mcp`); the attach examples add `--marionette`; the "many agents, one browser" section states Firefox's one-session-per-browser ceiling explicitly; the `cdp install` on-ramp and the two new env knobs are documented; the stale "restart Firefox to recover" guidance is replaced by the new coordinate-and-recover behavior.

## [1.10.0] - 2026-08-18

**MCP context-rot reduction: the `tools/list` payload every consuming agent loads is cut ~24% (≈26,600 → ≈20,150 tokens), with NO change to tool behavior, names, parameters, or schema shapes** — the trim touched `description` strings only and was proven shape-identical to the prior manifest (a strip-descriptions deep-equal check gates the regeneration).

### Added

- **Server `instructions` block** (MCP `initialize` result). The conventions previously re-stated inside every tool schema — the target-selector grammar, the lease-token model, the Chrome-only MV3 `worker:`/`wake` arm, and the `origin` vocabulary — are now stated once here, loaded a single time at session start. Front-loaded and kept under Claude Code's 2 KB instructions cap so nothing critical is clipped.

### Changed

- **Deduplicated the shared parameter blurbs.** The 453-character `lease` description was copy-pasted onto 42 tools (~5,900 tokens of pure duplication) and the `target` selector was written 17 different ways; both now collapse to short, consistent pointers at the server `instructions`. Every per-tool description was tightened for signal density with each tool's load-bearing footgun front-loaded — the "declared-not-discovered" warnings are all preserved, just terser (e.g. `list_pages` 2,702 → 1,188 chars, `claim_page` 2,058 → 1,198).

### Fixed

- **`list_pages`'s description exceeded Claude Code's 2 KB per-description cap and was being silently truncated from the end** (dropping its `responsive`/`humanActiveMs` tail). Every tool description is now ≤ 2 KB.

## [1.9.7] - 2026-08-14

### Fixed

- **A dropped Firefox WebDriver BiDi connection is now re-dialed instead of erroring
  permanently.** The backend memoizes one `BidiConnection` per endpoint, and `getConnection`
  (`src/bidi/driver.ts`) returned the cached one unconditionally; once its socket dropped —
  a Firefox restart, an idle/network drop, or a lost BiDi session slot — every later call
  rejected forever with `connection not open`, for the entire life of the MCP server.
  `getConnection` now evicts a dead cached connection (via a new `BidiConnection.isOpen`
  getter) and re-creates the session on the next call, so Firefox tools recover on their own
  instead of needing a server restart.
- **Firefox launch mode no longer returns the hardcoded macOS Firefox path on Linux.**
  `resolveBinary` (`src/bidi/launch.ts`) returned the first truthy candidate without checking
  it existed, so on Linux it handed back `/Applications/Firefox.app/Contents/MacOS/firefox`
  and never fell back to `firefox` on `PATH` — `ENOENT` at spawn, in launch mode only. An
  absolute candidate (`FIREFOX_BIN`, the macOS path) is now only returned if it exists on this
  box; the bare `firefox` name is left for `spawn` to resolve against `PATH`.
- **Recorder artifact directory is now resolved per call, so `CDP_ARTIFACT_DIR` is honored at
  runtime instead of being frozen at import time.** The buffer directory in `src/tools/recorder.ts`
  was a module-level `const` bound the moment the module loaded, so a caller (or a test) that set
  `CDP_ARTIFACT_DIR` afterward was ignored and `recFile`/`captureFile` still pointed at
  `/tmp/cdp-toolkit`. On a clean CI runner that path does not exist, so the first buffer
  `writeFile` threw `ENOENT` and the worker-capture suite failed there while passing on any box
  where `/tmp/cdp-toolkit` happened to exist. It now reads the env var per call through a local
  `artifactDir()` helper — the same "read per call, not at module load" pattern as `leaseDir()` in
  `src/leases.ts` — so the directory is resolved at write time and a redirect takes effect.

## [1.9.6] - 2026-08-13

**Fix: `upload_file`'s `files` parameter is now declared array-only in the tool manifest** (was
`"type": ["string","array"]`). Google's Gemini function-calling API rejects union-typed parameter
schemas — the `any_of` branch's untyped `items` fails its `$type == Type.ARRAY` predicate — which
hard-fails the entire `GenerateContentRequest` and kills any Gemini-backed agent session the
moment this manifest is included in its toolset (observed as subagents returning empty results on
every dispatch). Runtime behavior is unchanged: the handler still accepts and wraps a bare string
for direct CDP/CLI callers; MCP/model callers now pass `[path]` per the declared schema.

## [1.9.5] - 2026-08-11

**Documentation and stale code-comment clarifications; NO behavior changes since 1.9.4.** Two
updates. First, the Firefox `fullPage` screenshot gap that 1.9.2's docs hedged as "unmeasured" is
now resolved: measured against a real Firefox 153.0.3 through the shipped CLI in attach mode, a
20,000px-tall page captured with `take_screenshot --fullPage true` came back as a single
1366×20000 PNG at scale 1 — verified complete top-to-bottom (a marker at y=0, a marker at y=20000,
an unbroken ruler through the middle, no truncation). Firefox has no equivalent of Chrome's
16384-device-px encode cap, so `browsingContext.captureScreenshot(origin:"document")` returns the
whole long page in one BiDi call and never needs the band-tiling Chrome's cap requires — tiling
exists solely to route around that cap, and Firefox doesn't have one, so `screenshot.tile` is a
non-issue for Firefox correctness rather than a gap. `screenshot.scale` remains a genuine,
unrelated Firefox gap: BiDi's `captureScreenshot` has no scale parameter at all, so Firefox
captures stay 1x only. That same measured result also replaces three stale "unmeasured"/"probably
implementable" comments in `src/bidi/driver.ts` describing `screenshot.tile` — comments only, no
logic changed, since `screenshot.tile` was already correctly left undeclared and `tile:true`
already correctly refused on Firefox; only the *reasoning* in the comments was stale. Second, this
release also gives a changelog entry to doc-only additions that landed on top of 1.9.4 without one:
Linux and remote-over-SSH attach guidance, and a `claude mcp add` one-liner, both in README.md's
setup instructions.

### Added

- README.md: Linux and remote-over-SSH `--connect`/`CDP_FIREFOX_ENDPOINT`
  attach guidance, and a `claude mcp add cdp-toolkit --scope user -- bun run
  "$(pwd)/src/mcp.ts"` one-liner in the quick-start block.

### Changed

- README.md's "Honest capability gaps" list and CONTRACT.md's `screenshot.ts`
  module row: the Firefox `tile:true`/`screenshot.tile` hedge ("unmeasured
  gap... probably implementable") is replaced with the measured result above.
  `scale`'s status is unchanged and still called out as a genuine gap.
- `src/bidi/driver.ts`: three comment blocks (the `BIDI_CAPABILITIES` header
  comment, the `capture()` method's `tile:true` refusal comment, and the
  per-capability doc-comment list) rewritten from "unmeasured"/"probably
  implementable" to the measured result above. No capability declarations, no
  refusal logic, and no error-message text changed — comments only.

### Notes

- Tool count unchanged at **45**; no tool added, renamed, or removed.
- Version bump only: `package.json` and `src/mcp.ts`'s `VERSION` constant move
  1.9.4 → 1.9.5. No runtime behavior changed anywhere in this release.

## [1.9.4] - 2026-08-11

Firefox gains a second mode: **attach**. Until now `--browser firefox` always spawned a
throwaway-profile Firefox — a login wall for anything needing a real, already-authenticated
session. `--connect <port|host:port|ws-url>` (or env `CDP_FIREFOX_ENDPOINT`) instead connects to
a Firefox **you** already started with `--remote-debugging-port`, so tools see your real logged-in
profile. This process never launches or kills that browser: dispose only ends the BiDi session
(`session.end`), never the process. Also fixes a doc-nit (README/CONTRACT overclaimed "Firefox
cannot be attached to at all" — the real, narrower limitation is that you cannot relaunch the
`firefox` binary with the debug flag against an already-running instance) and a real hang (a
second attach against a Firefox that already has an active BiDi session used to hang forever;
it now fails fast with an actionable error).

### Added

- **`--connect <endpoint>` / `CDP_FIREFOX_ENDPOINT`** — Firefox attach mode. `<endpoint>` accepts
  three spellings, all normalized to a ws URL: a bare port (`9223`), `host:port`
  (`127.0.0.1:9223`), or a full `ws://`/`wss://` URL. Flag beats env, mirroring
  `--browser`/`CDP_BROWSER` precedence. An endpoint **implies** the Firefox backend on its own —
  there is nothing else it could mean — and errors against an explicit `--browser chrome` /
  `CDP_BROWSER=chrome` rather than silently picking one side.
- `src/backend.ts`: `normalizeBidiEndpoint`, `resolveFirefoxEndpoint`, `stripConnectFlag`,
  `resolveBackend` (the single backend-selection entry point `cli.ts`/`mcp.ts` now both call —
  returns `{kind, endpoint?}`), and `startFirefoxSession`/`getOrCreateFirefoxSession` now accept
  an `{ endpoint }` to attach instead of launch.
- `src/bidi/client.ts`: `connectBidiSessionUrl(wsUrl, opts?)` — connects directly to a ws URL,
  no port-to-URL construction. `connectBidiSession(port, opts)` is now a thin wrapper over it
  (kept exported, unchanged behavior).
- `src/bidi/driver.ts`: `createFirefoxDriverForEndpoint(wsUrl, opts?)` — the attach-mode driver
  constructor. The driver's connection identity moved from a bare `port: number` to a ws
  `endpoint: string`, so an attach endpoint can carry a different host/port/path than a launched
  Firefox's `ws://127.0.0.1:<port>/session`.
- `firefox:attach:smoke` script (`test/firefox-attach-smoke.ts`) — drives the real attach path
  against an out-of-band-spawned Firefox: attach, read a page, dispose (Firefox stays alive), a
  second attach cycle to the same Firefox (proves `session.end` freed the slot), and confirms
  `resolveBackend` auto-implies `firefox` from `--connect` alone.
- `test/backend-attach.test.ts` — pure-unit coverage of `normalizeBidiEndpoint`,
  `resolveFirefoxEndpoint`, `stripConnectFlag`, and `resolveBackend`, including the
  `--browser chrome` + `--connect` conflict.

### Fixed

- **A second attach against a Firefox with an already-active BiDi session used to hang forever.**
  Firefox allows exactly one active WebDriver BiDi session at a time; a colliding `session.new`
  fails with the raw wire message `Maximum number of active sessions`, which reached no caller
  as an error — it hung. `getConnection` (`src/bidi/driver.ts`) now catches that specific message
  and raises a clear, actionable error naming the endpoint and the fix (close the other client,
  or restart Firefox; a client killed without a clean dispose, e.g. `SIGKILL`, can leave a
  session Firefox does not reap on its own).
- **Attach-mode dispose was undefined behavior before this release** (the mode did not exist):
  `BidiBrowserDriver.dispose()` now sends `session.end` before closing the socket, which is what
  actually frees Firefox's single session slot for the next attach — closing the socket alone
  does not. Launch-mode dispose is unaffected: the spawned process is still killed after the
  driver disposes, same as before.
- **`src/bidi/launch.ts` doc-nit** (the issue's explicit ask, code unchanged): the header/footer
  said Firefox "cannot be attached to at all." That overstated a real, narrower fact — you cannot
  *relaunch* the `firefox` binary with `--remote-debugging-port` against an already-running
  instance and have it take effect (the relaunch hands off and exits, opening no port; still true,
  still verified against Firefox 153.0.3). Attaching to a port a Firefox process was *originally*
  launched with — by this toolkit or by hand — always worked and is now this release's first-class
  path. README.md and CONTRACT.md carried the same overclaim and are corrected too.

### Notes

- Tool count unchanged at **45**; no tool added, renamed, or removed. Both Firefox modes expose
  the same tool set as before (see README's "Tool availability is filtered per backend").
- The CLI is one process per invocation either way: an attach-mode CLI call still launches no
  process and kills none, it just skips `launchFirefox` entirely. Multi-step attach workflows
  still want the MCP server, same reasoning as launch mode.

## [1.9.3] - 2026-08-10

`cli.ts` had **no `--help` handling at all.** `--help` fell through the generic
`--key value` branch into `args.help = true`, and the named tool ran with that
as an inert extra property; `-h` doesn't even start with `--`, so it fell all
the way to the positional-token branch and was silently dropped once a tool
name was already set. Either way, **the tool ran.** Measured live this
session: `cdp take_screenshot --help` executed a real capture of whatever tab
happened to be active and wrote a 1.2 MB PNG to `/tmp/cdp-toolkit` — a "tell
me, don't do it" discovery gesture that silently photographed what the user
was looking at. Reproduced again here with the safe, non-capturing
`list_pages --help` against a `CDP_BASE` pointed at a closed port: pre-fix it
printed `{"error":"Unable to connect. Is the computer able to access the
url?"}` and exited 1 — proof the tool dispatched and tried to reach the
browser instead of printing help. Post-fix, the identical invocation against
the same dead port prints usage and exits 0, and a directory listing of the
artifact dir taken before and after is byte-identical: no file, no browser
touch.

### Fixed

- **`--help`/`-h` now short-circuit before any tool dispatch, recognised
  anywhere in argv** (not just as the first token), and are never treated as
  a tool argument or a tool name. With no tool named, `cdp --help`/`-h` prints
  the existing top-level usage banner (now also documenting the flag itself).
  With a tool named, `cdp <tool> --help` prints that tool's argument list —
  name, type, required/optional, description — read directly from
  `MANIFEST`'s `inputSchema` (`src/manifest.ts`), the exact JSON Schema the
  MCP server advertises via `tools/list`, so there is no second
  hand-maintained argument list to drift from it.
- An unknown tool name alongside `--help` (`cdp nope --help`) is reported as
  `{"error":"unknown tool 'nope'. ..."}` and exits 1 — the same message the
  CLI already gives for `cdp nope` without `--help` — rather than silently
  falling back to top-level usage as though the name had been accepted.
- **Decision, stated explicitly:** an unknown `--flag` passed to a *known*
  tool still passes through as a tool argument, unchanged from pre-1.9.3
  behavior. Every `inputSchema` already declares `additionalProperties:
  false`, but neither `cli.ts` nor `mcp.ts` has ever enforced that — each tool
  validates its own args at runtime, extra keys are typically just ignored,
  and an existing caller may already depend on that leniency for something
  harmless. Rejecting unknown flags here would diverge the CLI from the MCP
  server (whose validation this release does not touch) to fix a problem this
  bug did not create. `--help`/`-h` are instead recognised by name,
  specifically, ahead of generic flag parsing — narrow enough that it needs
  none of that broader, riskier call.

### Added

- `test/cli-help.test.ts` (6 tests): spawns the real CLI as a subprocess with
  `CDP_BASE` pointed at a closed port, so any invocation that still reaches
  tool dispatch fails loudly with a connection error instead of silently
  succeeding. Watched fail against the pre-fix code first — 5 of 6 red on
  exit code 1 instead of 0 — before confirming green post-fix.

### Notes

- Tool count unchanged at **45**; no tool added, renamed, or removed.
  `take_screenshot` is not among the files this release touches.
- 748 pass / 0 fail across 22 files, up from 742/21. `bun run typecheck` clean.

## [1.9.2] - 2026-08-10

`take_screenshot` grows four arguments — `scale`, `renderWidth`/`renderHeight`,
`tile` — and stops being able to hang the tab it is capturing. The constraint
worth learning from this release: **Chrome cannot encode a screenshot larger
than 16384 device px on either side, and past that it does not refuse politely
— `Page.captureScreenshot` never answers, and because `captureBeyondViewport`
resizes the renderer to the clip for the length of the capture, a call that
never returns never puts it back.** Output px are `ceil(css × scale ×
devicePixelRatio)`, so on an ordinary ratio-2 display that ceiling arrives at
about 8192 CSS px — a long article, a chat log, a docs page. A plain no-flag
`take_screenshot` of a 9000 CSS px page timed out (probed with an 8 s command
timeout) and left the tab wedged at 1390×9000, with every later capture on it
timing out too. It now returns a 2780×18000 px file in 1 second, as two
stitched bands. Tool count
stays 45 — no new tool, `take_screenshot` grew arguments. Five commits landed
it in sequence, on top of two measurement passes that drove a live
Chrome 151.0.7922.76 and wrote no code — the encode cap and the band-artifact
hunt. Every number below comes off a measurement, and where a measurement
contradicted the brief that ordered the work, the measurement is what is
written down.

### Added

- **`scale` — a per-capture output multiplier**, a finite number greater than
  0 and at most 8 (default 1), Chrome only (capability `screenshot.scale`).
  Measured exact on a live tab: a 2780×2128 default capture at `scale 3` is
  8340×6384, a `--fullPage` at `scale 2` is 5560×13000, a 400×250 CSS element
  at `scale 4` is 3200×2000 — `sips` agrees with the reported size on 9 of 9
  artifacts, PNG and JPEG alike. It re-renders, it does not upsample, and it
  changes nothing the page can see: `devicePixelRatio` read 2 and
  `innerWidth`/`innerHeight` read 1390×1064 both before and after a `scale 3`
  capture. Firefox refuses it rather than silently returning a 1x image the
  caller could not tell apart from the one they wanted —
  `browsingContext.captureScreenshot` has no scale parameter, and the refusal
  points at `emulate {deviceScaleFactor}` instead.

- **`renderWidth`/`renderHeight` — emulate a viewport for exactly one capture,
  then put the previous one back.** Required together, integers in
  `[1, 16384]` CSS px, and declared by **both** backends (capability
  `screenshot.renderSize`) — unlike `scale`, this is not a Chrome-only
  argument. A 1390×1064 tab captured at 1920×1080 yields 3840×2160 device px
  and reads back at 1390×1064 afterwards; captured at 420×900 it is
  **byte-identical** (sha256 `93ffca74…`) to the same page genuinely emulated
  at 420×900, media query flipped and all. That is the difference from `scale`
  in one sentence: `scale` re-renders the same layout at more pixels,
  `renderWidth`/`renderHeight` change what the page *believes* for one
  capture. The restore holds on the success path, on the throwing path, and
  over a caller's prior `emulate` (a tab emulated at 777×555 is 777×555 again
  afterwards, not the real device). Two honest limits ride in the result
  rather than in a comment: the restore can only put back an override **this
  toolkit** applied — one set by the DevTools UI, another client, or an older
  build leaves no record and is reset to the real device — and a capture that
  TIMES OUT cannot be restored at all, because the `finally` runs while
  Chrome's own command is still executing and re-resizes the page behind it.
  `renderRestored: false` (plus `renderRestoreError`) is what the caller gets
  when the tab is still emulated and they must fix it themselves.

- **`tile` — vertical band capture, stitched losslessly, and AUTO by
  default.** Three-valued: omitted means one shot when the projection fits and
  bands when it does not; `false` never bands and refuses instead (the exact
  pre-1.9.2 behaviour); `true` always bands, even when one shot would have
  fitted. Only `true` costs a capability (`screenshot.tile`, Chrome only).
  The headline, a plain call with no flags on a 140,982 CSS px page:
  **2780×281964 px, 18 bands, 10,818,058 bytes, 17–18 s**, tab healthy
  afterwards (`[innerWidth, innerHeight, devicePixelRatio]` = `[1390, 1064,
  2]`, `scrollY` 0) and two runs byte-identical. 281964 is 140982 × 2 exactly:
  the whole document, nothing dropped. A banded capture is PNG-only and cannot
  also `returnBase64`; both combinations are refused in 21–31 ms measured,
  before a single band is captured, with a message naming the band count and
  the region that forced the decision. Tiling is **vertical only** — a projected WIDTH
  past the cap is refused (naming the largest scale, or renderWidth, that
  would fit), not split into a grid, because PNG scanlines are the unit that
  can be concatenated without decoding the image whole.

- **New result fields.** `scale` is always present. `width`/`height` are
  **decoded from the encoded bytes** (PNG IHDR, JPEG SOF marker walk) rather
  than projected, and are **omitted entirely** when the bytes cannot be
  decoded — absent beats invented. `renderSize`, `renderRestored` and
  `renderRestoreError` accompany a render-size capture; `tiled: true` and
  `bands: <n>` are present only on a banded one, so a caller always knows when
  an image was assembled rather than captured.

- **`src/png.ts`, a streaming lossless PNG band stitcher**, zero runtime
  dependencies (`node:zlib` is a builtin). Peak RSS is **135.3 MB while
  writing a 1.42 GB image** (368,640 rows) — 9× the raw pixels of a 157 MB one
  for 11.7% more memory, because peak tracks band size, not image size (Bun's
  own floor is 23.6 MB of that).
  Its output is byte-identical under ffmpeg's raw decode to the source bands
  concatenated, at every one of PNG's five row filters, and a 2-band stitch of
  a page that fitted decodes to the identical sha256 as the single shot of the
  same page. It carries `gAMA`/`cHRM`/`sRGB`/`iCCP`/`pHYs` from the first band
  and throws on a mismatch: every Chrome capture measured carries an embedded
  ICC profile, so a stitcher that dropped ancillary chunks — the obvious
  default — would silently recolour every image it touched.

### Changed

- **Every capture now costs one `Page.getLayoutMetrics` round trip, including
  the plain default one.** That is the change that closed the hazard. The
  plain path was the one path that built no clip, so the encode guard never
  ran on it, while `captureBeyondViewport: true` is hardcoded for every
  capture — meaning an ordinary long page, hit with an ordinary flagless
  screenshot, was already capturing beyond the viewport with nothing standing
  between it and the hang. Nothing else about that path moved: it still sends
  **no `clip` key at all**, and every step of this release A/B'd the common
  path against its own parent commit's binaries on the same live tab —
  default, `fullPage`, `scale 2`, `jpeg`, element-clip and `tile:false` all
  came back byte-identical.

- **`savePath` outside the artifact dir now works.** The destination directory
  is created from the output path's own dirname rather than always
  `CDP_ARTIFACT_DIR`; previously a `savePath` in a non-existent directory
  failed `ENOENT` while `CDP_ARTIFACT_DIR` was created for nobody.

- **The default filename's stamp is the capture's START**, not its end: a
  banded capture writes as bands arrive and has no finished image to name a
  file after, and one naming path is easier to trust than two.

- **A new state-file type**, `${CDP_ARTIFACT_DIR}/viewport-<scheme>-<targetId>.json`,
  a sibling of the lease and origin files. A render-size capture must restore
  the caller's *previous* override, and a `PageDriver` lives for exactly one
  call (under the CLI, one process), so the record has to outlive the
  connection the same way a lease does — measured: an `emulate` override set
  in one process is still in force when read from another.

### Fixed

- **An element-clipped `take_screenshot` returned the wrong region of the page
  whenever the element was not already on screen.** `--selector` and `--uid`
  both, at every page height tried. The mechanism is a frame mismatch worth
  learning on its own: `DOM.getBoxModel` answers in the **viewport** frame (its
  quad matched `getBoundingClientRect()` to the pixel every time), but
  `captureBeyondViewport: true` — hardcoded on every capture here — makes
  Chrome read `clip.x`/`clip.y` as **document** coordinates. The driver scrolled
  the element into view with `DOM.scrollIntoViewIfNeeded` and then handed
  Chrome the element's now-small *on-screen* y as if it were its position in
  the document, so the capture landed within one viewport height of the top of
  the page no matter how far down the element really was. Measured on
  Chrome 151.0.7922.76, a 10,000 CSS px page with the target at y=5000: the
  scroll settled at `scrollY` 4593 with `rectTop` 407, and the returned
  2780×500 PNG was `document[407..657]` — a flat slab of page background with
  no part of the element in it. Identical failure at the two sizes this bug was
  first reported at, 16,578 px (`scrollY` 14593) and 140,982 px (`scrollY`
  69593). Starting the same call from `scrollY` 4950 instead — element already
  visible at `rectTop` 50, so the driver's own scroll is a no-op — returned
  `document[50..300]`: the document's top banner for its first 100 CSS px, then
  background, boundary on the predicted pixel. **The fix is the frame
  conversion**: the page's scroll offset is added to the box-model quad, in CSS
  px (`cssVisualViewport.pageX`/`pageY`), read **after** the scroll settles and
  off the same single `Page.getLayoutMetrics` every capture already pays for —
  reading it before the scroll would correct by 0 on a freshly navigated tab
  and change nothing. Those same three page heights now return the element
  itself, and the three starting scroll positions 0 / 4950 / 9000 return one
  identical sha256 `54b96705…` instead of two different wrong images. `scale`
  (5560×1000 at `scale 2`), `renderWidth`/`renderHeight` (1600×500 at 800×600,
  `renderRestored: true`), `tile` and the `uid` path all ride the corrected
  rect unchanged, and the short-page control — element inside the initial
  viewport, no scroll needed, offset 0 — is byte-for-byte what it was.
  **Two honest notes.** First, the units are a live trap: on a scrolled page
  `visualViewport.pageX`/`pageY` come back in **CSS** px (700/4593) while
  `clientWidth`/`clientHeight` on that very same rect are **device** px
  (2780×2128), and only `layoutViewport` reports the offset in device px
  (1400/9186) — so "no `css` prefix means device px" is false for exactly the
  fields this fix reads, and a plausible implementation that divided them by
  the pixel ratio would have halved the correction. Second, this release's own
  regression check could not have caught it: the element-clip A/B recorded
  under *Changed* above compared each commit against its parent's binaries and
  came back byte-identical **because both sides were wrong the same way** — a
  same-vs-same check is blind to a bug older than both of its arms.
  `DOM.scrollIntoViewIfNeeded` was kept rather than dropped, and that was
  measured too, not assumed: with `captureBeyondViewport` nothing has to be on
  screen to be captured, but on a fixture whose target fills itself from an
  `IntersectionObserver`, the capture with the scroll reads "LAZY CONTENT
  LOADED" and the same capture without it returns the unloaded placeholder in
  the correct region — the same caveat the tiling notes below record, from the
  other side. WebDriver BiDi never had this defect: it passes
  `clip: {type: "element"}` and does no coordinate arithmetic of its own.

- **`emulate {clearOverrides: true}` reported `"cleared": true` while clearing
  nothing.** Reproduced across three separate CLI processes: process A set
  802×601, process B cleared and reported success, process C read back
  `[802, 601]`. `Emulation.clearDeviceMetricsOverride` only reverts to the real
  device when the clearing connection is also the connection that *set* the
  override — and under this toolkit's per-call connection lifetime it
  essentially never is, so this was the common case, not an edge case. The
  driver now reads the tab's currently effective size, re-asserts that exact
  size on its own connection (a value the caller cannot observe changing,
  whose only job is to take ownership), and then clears; the same trace now
  reads back `[1390, 1064]`, the real device. If any step of that sequence
  throws, the call throws too rather than returning a false success, and the
  viewport record is deliberately left in place so a later capture does not
  read "no record" as "nothing to restore".

### Measured, not assumed — the numbers this release ships on

- **16384 device px per side, both axes, clipped and unclipped alike.**
  16384×1600 encodes in 266 ms; 16400×1600 — sixteen pixels more — never
  answers (60 s probe cap). With no `clip` key at all: 2560×16384 succeeds in
  217 ms, 2560×24000 hangs. **It is not an area limit:** 8192×8192 (67,108,864
  px) succeeds in 1.3 s while 16400×1600 (26,240,000 px, 2.6× less) hangs. The
  cap is also in DEVICE px, so a CSS clip of 8200×800 at `deviceScaleFactor: 2`
  hangs identically to asking for 16400×1600 directly.
- **Band tiling is visually clean, and this was falsification-tested rather
  than assumed.** A `position: fixed` header present in the top band appears
  **zero** times in a band 8000 px down; a `position: sticky` header appears
  only in the band containing its true document position. Seams are row-exact
  — band A ends on ROW 039, band B begins on ROW 040, no duplicate, no gap.
  Clipped bands are byte-identical across three different real scroll
  positions, so a stitcher never has to manage scroll. `clip.y` is always CSS
  px and `scale` only multiplies resolution, so the two compose without
  rescaling offsets. Content-verified end to end on the 140,982 px page: all
  **71** label bands land at exactly their expected rows across 9 bands and 8
  seams.
- **The honest caveat.** A page that loads content only on real scroll —
  lazy images, virtualized lists, infinite scroll — renders **blank** in bands
  the real viewport never reached. Measured directly: a page whose
  `IntersectionObserver` had loaded 9 of 300 rows still reported 9 after a
  deep-band capture, and the deep band was uniform `#222`.
  `captureBeyondViewport` does not trigger an `IntersectionObserver`. This is
  a property of the source page, not a bug in the stitch, and it is not
  fixable here — which is exactly why an auto-tiled capture reports `tiled`,
  so a caller knows to reason about it (pre-scroll the page, or disable
  virtualization, before capturing).
- **Two corrections to earlier internal notes, kept rather than quietly
  dropped.** (1) At 140,982 CSS px the *old* code did not hang: it failed in
  about a second with `Page.captureScreenshot: Page is too large.` and left
  the tab healthy. The hang-and-wedge lives at *modest* overshoot — the 9000
  CSS px page above. Both are failures, but "it hangs at 140,982" is not what
  this Chrome build does. (2) A wedged tab is **not** recovered by
  `emulate --clearOverrides`: measured in order, clearing reports success and
  the tab stays 1390×9000, an explicit `emulate --width/--height` recovers it,
  and clearing again puts it *back*. Only a reload actually clears it. The
  renderer's real viewport is what the abandoned capture resized, so
  "clear to the real device" lands on the wrong size.

### Notes

- Tool count is unchanged at **45**. `take_screenshot` grew four arguments;
  no tool was added, renamed, or removed.
- **Firefox/BiDi does not declare `screenshot.scale` or `screenshot.tile`**,
  and for two different reasons stated plainly rather than dressed up as
  design: `browsingContext.captureScreenshot` genuinely has no scale
  parameter, while band tiling is *probably* implementable there
  (`clip: {type: "box"}` exists) but every property it rests on — does a box
  clip render past the viewport, is `clip.y` CSS px, do fixed elements repeat
  per band, are seams pixel-exact — was measured on Chrome and nowhere else,
  because no Firefox was driven for it. `screenshot.renderSize` **is**
  declared by both. Auto-tiling never fires on a backend without
  `screenshot.tile`, so Firefox behaviour is unchanged.
- New tests: **117**, in `test/screenshot-scale.test.ts` (81) and
  `test/png.test.ts` (36) — 736 pass / 0 fail across 21 files, up from 619.
  Both new suites were mutation-checked rather than merely green: 13 deliberate
  mutants of `src/png.ts` and 6 of the tiling arithmetic were each killed,
  and the three mutants that survived are documented in the source as provably
  equivalent rather than silently "fixed" later.
- `docs/social-preview.html` and `docs/demo.tape` carry no version string and
  needed no re-render for this release.

## [1.9.1] - 2026-08-10

`list_network_requests`, `get_network_request`, and `list_console_messages` now
observe MV3 background service workers, not just pages: the outbound fetch a
worker makes to a real backend is a first-class capture target, not something
you have to fake with an `evaluate_script` monkeypatch. Tool count stays 45 —
the three tools grow a `worker:` arm, no new tool. One seat (N1) landed it,
every protocol claim below probed against a live Chrome 151 before being built
on.

### Added

- **The three console/network reader tools accept `target: "worker:<substring>"`
  or a bare worker target id**, alongside the page selectors they already took.
  Chrome only (capability `worker.targets`) — Firefox refuses the arm from its
  real capability set before launching a browser that could never have served
  the call. The allowlist that grants the arm, `WORKER_CAPABLE_TOOLS` in
  `src/workers.ts`, now names four tools (`evaluate_script` plus these three);
  it is the single source of truth for both the refusal messages and
  `test/manifest-grammar-drift.test.ts`'s exclusion property, so a fifth tool
  cannot silently advertise `worker:` without a deliberate edit here.

- **A worker capture LISTENS instead of reloading.** Measured on Chrome
  151.0.7922.109: `Network.enable` and `Runtime.consoleAPICalled` work
  identically on a direct worker session to how they work on a page — all four
  events the recorder persists (`requestWillBeSent`, `responseReceived`,
  `loadingFinished`, `loadingFailed`) arrive, and `Network.getResponseBody`
  serves the body — but `Page.enable`/`Page.reload` **do not exist** on a
  worker session (`-32601 'Page.enable' wasn't found`). A page capture is
  reload-driven; a worker capture cannot be, so it opens the worker's own CDP
  session and listens for `durationMs` instead. `captureWindow()`'s branch is
  keyed off the resolved target's type, not the selector's shape, so a bare
  worker id takes the listen path too.

- **Recording a worker keeps it alive for the length of the capture — a
  deliberate side effect, not a bug.** A held CDP session suppresses MV3 idle
  eviction; measured in both directions with the same polling loop so
  "stayed alive" isn't an artifact of how the poll works: with the recorder's
  session held, the worker is still present in `/json/list` and still emits a
  fresh `Network.requestWillBeSent` for a triggered fetch at t+60s; once the
  session detaches, the same worker idle-evicts within ~30s. Documented in the
  three tools' manifest descriptions and asserted in both directions by the
  live smoke, not left implicit.

- **`wake` (default `true` on a capture) is REFUSED on a read-only call and on
  a bare target id, rather than accepted and ignored.** Measured: a worker
  that idle-evicts and restarts comes back under a brand-new target id (probed
  restart: `C43F0A18...` → `1F7D3C59...` for the same extension). The recorder
  keys its buffer file by target id, so waking a worker on a *read* would hand
  back a live worker with an empty buffer — "0 requests" for a capture that
  really did record some, a zero shaped like an answer. A wake therefore only
  makes sense when a capture is being started, and only from a
  `worker:<substring>` selector, since an evicted worker's old id no longer
  exists to name. The refusal messages (`workerWakeMisuseMessage`,
  `workerBufferReadMissMessage` in `src/workers.ts`) teach the id-re-mint fact
  rather than just rejecting the argument.

- **Known limitation, stated rather than silently absent: a worker woken BY a
  capture has already run its top-level code by the time the recorder
  attaches**, so a fetch the worker makes at startup can be missed. Trigger
  the request you want to observe (a message, an alarm) after the capture
  starts rather than relying on the worker's own boot-time fetch. Fixing this
  needs `Target.setAutoAttach{waitForDebuggerOnStart}` on a held browser
  session, a different feature; the limitation is documented in
  `recorder.ts`'s header and in the three manifest descriptions instead.

- **`get_console_message` reads the same worker-keyed buffer (so its miss
  message matches what it reads) but is deliberately NOT in
  `WORKER_CAPABLE_TOOLS`** — it already resolved worker targets through the
  1.9.0 arm, routing it through the read-path resolver only sharpens its miss
  message; advertising it as worker-capable was out of scope, and the drift
  test pins the advertised list at four.

### Measured, not assumed — the protocol facts this release ships on

- **`Page.enable`/`Page.reload` are `-32601` on a worker session** — the
  single measurement that shapes the implementation: a worker window cannot
  be reload-driven, so it listens.
- **A held session suppresses MV3 idle eviction; detach restores it** —
  confirmed in both directions with the same polling loop, including a
  post-hold evaluate and a fresh `Network.requestWillBeSent` at t+60s, so
  "alive" means genuinely live, not a stale listing entry.
- **A worker's target id is re-minted on every restart, never stable** — this
  is why `wake` is refused on reads and on bare ids rather than silently doing
  the wrong thing.
- **Two things a caller might reach for instead don't work, for ordinary
  JavaScript reasons, not a service-worker-specific one.** A value bound at
  module top level is not visible from `evaluate_script`'s global scope
  (plain lexical scoping, identical in a page); assigning `self.fetch`
  afterward cannot rebind a `fetch` reference the module already captured
  (closure semantics, also identical in a page). `Network`-domain recording
  on the worker's own session observes what the code ACTUALLY SENT and needs
  neither. (An earlier field report attributing this to service-worker eval
  semantics was a misdiagnosis of an outdated loaded extension build, not a
  real capability gap — see the stale-build tip below.)

### Notes

- Tool count is unchanged at **45** — this release grew the `target` grammar
  on three existing tools, not the tool list.
- `docs/social-preview.html` and `docs/demo.tape` carry no version string and
  needed no re-render for this release.
- Before deep-debugging an extension that "the toolkit can't see": verify the
  loaded build is current with
  `evaluate_script {target:"worker:<id>", expression:"chrome.runtime.getManifest().version"}`.
  An outdated unpacked build left over from a prior load mimics every symptom
  in this release's "measured facts" section above.
- New tests: 20 in `test/worker-capture.test.ts`, 3 more in
  `test/manifest-grammar-drift.test.ts` (allowlist rescoped from an
  evaluate_script-only exclusion to the four-tool `WORKER_CAPABLE_TOOLS`
  allowlist), and new live scenarios in `test/extension-smoke.ts` covering the
  worker fetch/console capture, the eviction pair in both directions, and the
  capture-path wake (proven by the fixture's own start counter, `starts: 2 ->
  3`, never by `ServiceWorker.startWorker`'s result, which reports empty
  success even for a scope that doesn't exist) — 31/31 assertions, up from the
  1.9.0 baseline of 20.

## [1.9.0] - 2026-08-09

Four complaints from a field agent driving an MV3 extension, closed without adding
a tool: the surface grows inside `evaluate_script`, the `target` selector
grammar, and error DX. Tool count stays 45. Two seats landed sequentially —
W2 (`label:` + key-echo) first, W1 (worker targets + idle-wake) on top of it —
and every protocol assertion below was probed against a live Chrome 151 before
being built on, because five 1.8.0 premises were folklore that measured false.

### Added

- **`label:<name>` in the target-selector grammar, universal across every
  page-taking tool.** Resolves an exact label match against BOTH the origin
  ledger (tabs this toolkit created) and live lease records (a tab taken over
  and claimed with a label, which has no origin record) — so a tab you named
  is findable by that name regardless of which path put you in it. A miss
  enumerates the labels that DO exist, deduped across both sources; an
  ambiguity (the same label on two live targets) names both ids rather than
  silently picking the first. **The grammar turned out to have three
  independent copies** — `pickPage` (`src/shared-tools.ts`), `pickTarget`
  (`src/client.ts`, the one `evaluate_script`/`click`/`hover`/… actually call),
  and `pickContext` (`src/bidi/driver.ts`, Firefox) — a fact the live smoke
  caught immediately when `label:` worked in `claim_page` but not in
  `evaluate_script`. The lookup core is now one function, `resolveLiveLabel`
  in `src/origins.ts`, wired into all three call sites, each keeping its own
  error class. A new structural test, `test/manifest-grammar-drift.test.ts`,
  asserts every manifest description that names `title:` also names `label:`,
  so a fourth resolver copy (or a stale description) can't slip past review
  silently again.

- **Key-echo validation on `evaluate_script`.** When `expression` is missing
  or empty and the call instead carries `function`, `code`, `js`, `script`,
  `fn`, or `body`, the error names the wrong key by value and says the right
  one is `expression` — and, when the value looks like a function literal,
  that function literals go in `expression` with `args`. One line, saving the
  round trip the field complaint measured.

- **`evaluate_script` can now evaluate inside an MV3 extension's background
  SERVICE WORKER, not just a page — no raw-CDP escape hatch needed.** Pass
  `target: "worker:<extension-id>"` (or any substring of the worker's url,
  e.g. `worker:background.js`) and read `chrome.storage.local`,
  `chrome.runtime`, and the worker's own globals directly. Chrome-only
  (capability `worker.targets`) and accepted by `evaluate_script` alone —
  `worker:` is deliberately absent from `pickPage`'s page-only grammar
  (closing/selecting/releasing a worker is meaningless) and refused there by
  name, and a new drift-test arm asserts no OTHER tool's manifest description
  ever names `worker:<`, so a later sweep can't advertise a Chrome-only,
  one-tool selector as universal grammar. Firefox refuses the arm with a
  capability-gap error naming `worker.targets`, per ADR-001 — WebDriver BiDi
  has no extension-service-worker target concept to map onto.
  **`wake` (default `true`)** asks Chrome to start the worker first when the
  selector matches nothing or a known-but-stopped worker, then re-resolves;
  `wake:false` fails fast with an error that teaches the MV3 eviction fact
  instead of a bare "not found". Worker targets bypass the lease gate
  entirely (`assertLeaseOk` is skipped for a worker-typed resolution in
  `client.ts`): reap's "close the stale tab" is meaningless for a target
  Chrome starts and stops on its own, and strict mode auto-acquiring a lease
  per evaluate would mint a file keyed on an id that vanishes at the next
  idle — garbage the page-only reap set can never collect. The page-only id
  set reap and leases already keep (`ReapInput.livePageIds`) was left
  unmerged on purpose.

### Measured, not assumed — the protocol facts this release ships on

Every one of these was a hypothesis in the spec and a measurement against a
live Chrome 151.0.7922.109 before any line of feature code was written:

- **`evaluate_script` against a worker never needs a flattened browser
  session.** `/json/list` exposes a running service worker with its own
  `webSocketDebuggerUrl`, and a direct WebSocket connect + `Runtime.evaluate`
  with `awaitPromise` works there exactly as it does against a page — proven
  by `self.constructor.name === "ServiceWorkerGlobalScope"` in the same
  round trip. The feature rides the existing per-target connect path with no
  new connection model.
- **The "awaited value is lost over a flattened session" folklore is false on
  Chrome 151, measured anyway even though it turned out not to matter.**
  `Target.attachToTarget{flatten:true}` against the same worker returns the
  real awaited value too. **No warning was shipped for a loss that cannot be
  triggered.**
- **A stopped MV3 worker is invisible to every target listing — `/json/list`
  and `Target.getTargets` under any filter — so "no such worker" almost
  always means "idle-evicted," not "wrong id."** The only place a stopped
  worker is visible at all is the registration inventory
  `ServiceWorker.enable` pushes as events, which is why the miss/wake error
  text says so explicitly.
- **`ServiceWorker.enable`/`startWorker` do not exist on the browser
  endpoint** (`-32601 wasn't found`) — **they work on a flattened session over
  any page**, including a plain `about:blank` tab with no relationship to the
  extension. That's the wake mechanism: attach to whichever page target
  happens to be open, enable the domain there, start the matched scope.
- **`startWorker` reports empty success for a scope that does not exist at
  all** — its return value is worthless as proof a worker woke. A wake is
  therefore verified only by re-reading the target list until the worker
  reappears (bounded, 30 × 300ms), never by the command's own result.
- **`--load-extension` is inert on Chrome 151**, even with the documented
  `--disable-features=DisableLoadExtensionCommandLineSwitch` unblock flag —
  confirmed by checking the ServiceWorker registration inventory, which would
  show a stopped-but-installed extension even if nothing were running, and
  showed nothing at all. `Extensions.loadUnpacked` over CDP is the install
  path that actually works, and is what the new extension smoke and any
  future extension testing with this toolkit should use. `--headless=new` is
  fine for driving an extension; no headed instance is required.

### Notes

- Tool count is unchanged at **45** — this release grew `evaluate_script` and
  the target-selector grammar, not the tool list.
- `docs/social-preview.html` and `docs/demo.tape` carry no version string and
  needed no re-render for this release.
- New tests: `test/label-selector.test.ts`, `test/worker-selector.test.ts`,
  two new arms in `test/manifest-grammar-drift.test.ts` (inclusion for
  `label:`, exclusion for `worker:`), and a new live smoke,
  `test/extension-smoke.ts`, against a fixture MV3 extension in
  `test/fixtures/mv3-extension/` — 20/20 assertions, including a genuine idle
  eviction (worker absence from `/json/list` asserted before waking) and a
  strict-mode check that a worker evaluate mints zero lease files while a
  page evaluate in the same run still mints one.

## [1.8.0] - 2026-08-09

Two tracks land together, merged onto one integration branch. Track S closes the
gap 1.7.0's takeover mode opened: an agent can now claim a human's open tab, but
nothing detected the human was still there, and reap could destroy an
agent-abandoned tab the moment it went idle. Track P is four groups of input
parity chrome-devtools-mcp already had and this toolkit didn't: a wheel/scroll
tool, a raw mouse primitive, real HTML5 drag-and-drop, and navigation
history/downloads/permissions. Tool count moves 41 → 45. Every new
input-dispatching path (Track P) was wired through Track S's dispatch log as
part of the merge, not left as a follow-up — see "Changed" below.

### Added

- **An activity beacon: `claim_page` and `list_leases` now know when a human is
  already using a tab (`src/activity.ts`).** A tiny in-page script records the
  timestamp of the last `pointerdown`/`mousedown`/`keydown`/`wheel`/`touchstart`,
  installed at claim time on both `claim_page` modes and
  `new_page{claim:true}`. On Chrome, `Page.addScriptToEvaluateOnNewDocument`
  alone does **not** survive navigation under this toolkit's per-call connection
  lifetime — the registration dies with the connection that made it, which is
  every tool call, a fact verified against a live browser before anything was
  built on it (`addScriptToEvaluateOnNewDocument` → new connection → navigate →
  `null`). So the CDP driver now holds one connection open per beaconed tab
  purely to keep the registration alive across navigations, bounded at 32
  tabs with oldest-first eviction; an evicted tab still answers for input on
  its current document, only the next navigation's re-arm is lost. Firefox
  needs none of this — its BiDi session lives for the whole process, so a
  `script.addPreloadScript` registration survives navigation for free, and was
  implemented and live-verified rather than left absent, since the spec's
  Firefox carve-out only applied if the plumbing was intractable and it wasn't.
  CDP-dispatched input is `isTrusted:true` too, so the beacon alone cannot tell
  a human click from the toolkit's own: every input-dispatching call writes to
  an in-process dispatch log, and a beacon timestamp counts as human only when
  it postdates this server's last dispatch on that tab by more than 1500ms.
  `claim_page`/`list_leases` surface it as `humanActiveMs` — milliseconds since
  input this server did not dispatch. **`null`/absent means NO DATA, never "no
  human"**: a fresh tab, a tab whose every input was this server's own, and a
  backend that cannot answer at all are all indistinguishable from each other
  and from silence. A `claim_page` takeover of a tab a human used within the
  last 30 seconds additionally carries a `contention` warning string, and **the
  claim is never refused for it** — taking over a person's tab is what
  takeover mode is for, so the warning informs a caller who already holds the
  lease, it does not gate anything. Known blind spots, stated rather than
  designed away: input inside a cross-origin iframe is invisible to the
  beacon, and a *second* MCP server process's dispatches read as human to this
  one, since dispatch-log correlation is scoped to this process.

- **Split reap horizon: reclaimable and destroyed are different moments, now
  separated by `CDP_REAP_GRACE_MS`.** Before this release, `list_pages` and
  `list_leases` closed an agent's tab the instant its lease read `expired`,
  which is also the instant another agent becomes *entitled* to take it —
  fine for handing the lease to someone else, destructive when applied to the
  tab itself. An agent 20 minutes into a build between tool calls does not
  expect to come back to a destroyed tab just because it could, in principle,
  have been reclaimed. `staleAgentTabs` (`src/reap.ts`) stays a pure function
  but now takes `now`/`reapGraceMs`: an `expired` lease qualifies for the
  destructive close only once `now - lastUsedAt > ttlMs + reapGraceMs`.
  `CDP_REAP_GRACE_MS` defaults to `2700000` (45 minutes), for a 60-minute total
  fuse after last use. Lease *reclaimability* — `list_leases`' `stale` field —
  is byte-for-byte unchanged at `ttlMs`; only the destructive close moved.
  `dead-pid` is unaffected by grace and reaps immediately, because that
  process is never coming back and there is nothing to wait for.

- **Renderer ping and lease observability on `list_pages`/`list_leases`.**
  `list_pages` gains `probe?: boolean` (default false, byte-identical shape
  when omitted): one bounded (500ms) `Runtime.evaluate` per page-type target,
  run concurrently so one wedged tab cannot stall the rest of the listing
  beyond its own budget. Adds `responsive: boolean` (false on a timeout, a
  page-side exception, or an unreachable target — never an error for the
  whole call) and, where the same round trip finds human-attributed input,
  `humanActiveMs`, reusing the beacon's own discrimination rule rather than a
  second implementation of it. Separately and unconditional on `probe`,
  `list_leases` rows gain computed `idleMs` (now−lastUsedAt) and `expiresAt`
  (lastUsedAt+ttlMs, the same value `claim_page` already returns under that
  name), and `list_pages` entries for a tab under an active, readable lease of
  the driver's own backend gain `lease: {label,pid,idleMs,expiresAt,stale}`.
  Both are computed fresh in the tool layer on every call, never stored.

- **`scroll`, a new wheel-dispatch tool, on both backends.** Anchor at
  `uid`/`selector`/`x`+`y` (element anchors are scrolled into view first, same
  as `click`), or the viewport center if all three are omitted; at least one
  of `deltaX`/`deltaY` is required, positive `deltaY` scrolling down and
  positive `deltaX` scrolling right (wheel convention). Chrome dispatches
  `Input.dispatchMouseEvent{type:"mouseWheel"}`; Firefox dispatches WebDriver
  BiDi's `wheel` input source — both live-verified against a real browser, not
  left on "it typechecks." A real bug surfaced along the way: Chrome
  smooth-scrolls a wheel dispatch, so the command's ack resolves once the
  event is *queued*, not once the resulting scroll has *settled*, and a
  caller reading `scrollTop` immediately after could see the pre-scroll
  value. Fixed with a capture-phase `scroll` listener armed before dispatch
  (window-level, since `scroll` doesn't bubble but a capture-phase listener on
  `window` still sees it), debounced 60ms with a 500ms hard cap rather than a
  blind sleep sized wrong for both large and small deltas.

- **`dispatch_mouse`, the raw move/down/up primitive, Chrome-only.** Dispatch
  exactly one `move`/`down`/`up` mouse event at absolute viewport coordinates
  (`x`/`y` required on every call — CDP has no notion of a current pointer
  position to default from); compose your own move/down/move/up sequences for
  anything a physical mouse can do that `click`/`drag`'s fixed sequences
  can't — canvas drag-painting, marquee/rubber-band selection, a custom
  hit-testing widget. Takes the same `button`/`clickCount`/`modifiers` as
  `click`. Lives outside the Driver abstraction by design, alongside
  `heap.ts`/`screencast.ts`'s other chrome-only-tool modules, but is
  lease-gated through the exact same choke point every other interaction tool
  uses. Chrome-only, capability `input.raw`: absent from `tools/list` under
  `--browser firefox`, never present-and-throwing.

- **`click` gains `modifiers` and `clickCount:3`.** `modifiers` (Alt/Control/
  Meta/Shift, CDP bits 1/2/4/8) is held for both press and release, e.g.
  `["Shift"]` for a shift-click; `clickCount:3` triple-clicks, selecting a
  paragraph/line in most editors. `modifiers` is a **Chrome-only parameter on
  an otherwise-universal tool**: a non-empty array throws a clear error under
  `--browser firefox` rather than being silently dropped or ignored — a
  documented param-level gap under ADR-001, not a missing tool.

- **Real HTML5 drag-and-drop (`drag mode:"html5"`), plus `steps`, `to:{x,y}`,
  and `by:{dx,dy}` on the existing mouse-mode drag.** The spec's premise —
  that synthetic mouse events cannot drive HTML5 drag-and-drop at all — is
  **false**, measured against Chrome 151: `mode:"mouse"` (the default) does
  start a real drag and can fire `dragstart`/`dragover`/`drop`. The actual gap
  is that *which* `dragover` events reach the page depends on where the
  interpolated pointer path happens to land, because mouse mode's drag
  events follow that path rather than being dispatched at fixed points. At
  the default `steps:2`, a drop zone written the standard way (`preventDefault`
  only inside `dragover`, the HTML spec's own pattern) sees **zero** `dragover`
  events and refuses the drop outright — a coin flip decided by geometry, not
  a reliable "it doesn't work." `mode:"html5"` closes that gap deterministically:
  `Input.setInterceptDrags(true)` arms interception, the mouse press/move
  sequence runs, `Input.dragIntercepted` hands back the page's own `dragstart`
  DragData, and the toolkit replays it as `dragEnter`→`dragOver`→`drop` exactly
  at the destination — path-independent, and interception is always disabled
  in a `finally`. Missing the intercepted event within 5 seconds (e.g. the
  source isn't `draggable="true"`) is an actionable error, never a silent
  no-op. `mode:"html5"` is Chrome-only (capability `input.html5Drag`, absent
  from `REQUIRED_CAPABILITIES` so `drag` itself stays available on both
  backends) and is rejected with a clear error under Firefox rather than
  silently downgrading to mouse mode, which would report a drop that never
  happened. `steps` (default 2, matching the exact pre-1.8.0 dispatch) sets
  the interpolated-move count for mouse mode; `to` now also accepts an
  absolute `{x,y}` alongside `uid`/`selector`, and a new top-level `by:{dx,dy}`
  offsets from the source point instead (sliders, map panning, resize
  handles) — exactly one of `to`/`by` is required, refused rather than
  resolved by precedence when both or neither are given.

- **`navigate_page` gains `history: "back"|"forward"`, on both backends.**
  Traverses this tab's session history like the browser's own Back/Forward
  buttons: Chrome via `Page.getNavigationHistory` + `Page.navigateToHistoryEntry`,
  Firefox via BiDi's `browsingContext.traverseHistory{delta:±1}`. Mutually
  exclusive with `url`/`reload` — passing two of the three is refused by name,
  never resolved by precedence. Going back from the first entry, or forward
  from the last, is an **error naming the direction**, never a silent
  no-op that navigates nowhere; both backends were made to raise the same
  sentence (Firefox's own error never names a direction, so the BiDi driver
  rewraps it). Waits for the same load milestone as an ordinary navigation.

- **`wait_for_download`, capture a real file download as a file on disk,
  Chrome-only and MCP-server-only.** Returns `{path,suggestedFilename,bytes,
  url,target}`, renaming Chrome's internal guid to the page's own filename
  (collision-suffixed: `report.csv`, `report-1.csv`, ...). Two premises in the
  original design were probed against a real browser before anything was
  built, and both were **false**: `Browser.setDownloadBehavior` does **not**
  persist past the arming client's disconnect (measured: an armed-then-closed
  connection followed by a click landed zero files, no events, anywhere — the
  download is *denied*, not merely misdirected), and the toolkit's per-call
  CDP lifetime means every tool call is exactly such a disconnect. The fix is
  `src/tools/browser-session.ts`: one lazily-opened, module-scoped connection
  to the browser endpoint, held open for the process's life, arming download
  capture once and keeping a ring buffer of completions — opened only when
  `wait_for_download` or `grant_permissions` is first called, so a session
  that never downloads pays nothing. **Ordering rule, not optional:** call
  `wait_for_download{arm:true}` *before* the click that starts the download
  (it arms and returns immediately: `{armed:true,downloadPath,pending}`), then
  click, then call `wait_for_download` again to collect the finished file —
  arming late loses the download with no file anywhere to recover it from.
  **Browser-global side effect:** while armed, *every* download in the
  browser, all tabs and origins, is redirected into the toolkit's downloads
  directory for as long as the server runs. **MCP-server only, not a
  preference:** the arm lives on a connection this server process holds open;
  under the one-shot CLI that connection dies with the process before a
  download could ever complete, so the tool needs the long-lived server the
  same way `performance_start_trace`/`start_screen_recording` already do.
  Chrome-only, capability `browser.downloads`: WebDriver BiDi has no command
  to redirect a download to a chosen directory.

- **`grant_permissions`, pre-answer permission prompts for an origin,
  Chrome-only and MCP-server-only.** `permissions: string[]` takes CDP
  PermissionType values (`geolocation`, `notifications`, `clipboardReadWrite`,
  `camera`, `microphone`, `midi`, ...; an unknown name is refused by Chrome
  with the bad value in the message), keyed by **origin**, not tab — every
  tab on that origin is affected, including ones opened later. `reset:true`
  clears this server's previous grants first, or instead when no permissions
  are given; CDP's reset is not itself origin-scoped, so it clears every
  origin at once. The same probe that falsified `wait_for_download`'s
  persistence assumption was run against `Browser.grantPermissions` on
  spec, since the same per-connection-state trap applies here too, and it
  sprang: a grant also does **not** survive the granting client's disconnect.
  Shares `browser-session.ts`'s standing connection with `wait_for_download`
  for exactly that reason. Chrome-only, capability `browser.permissions`:
  absent from `tools/list` under Firefox, never present-and-throwing.

### Changed (behavior, no flag)

- **Every input-dispatching path, old and new, now writes through one choke
  point, closing a real bug the individual branches could not see.** Track P
  was built against pre-1.8.0 main, before Track S's dispatch log existed, so
  its `scroll` and html5-drag paths sent `Input.*` straight down the
  connection. Merged as-is, this compiles, typechecks, and passes both
  branches' full test suites while the activity beacon reports the toolkit's
  own scroll as a human using the tab — an agent warned about contention with
  itself, the exact failure the beacon exists to prevent, invisible to either
  branch's own tests because neither branch could see the other's code.
  `dispatch_mouse` lives outside the Driver abstraction and has no
  `dispatchInput` to call, so the write moved to a new shared function,
  `sendInput(conn, backend, targetId, method, params)` in `src/activity.ts`;
  `CdpPageDriver.dispatchInput` now delegates to it and `dispatch-mouse.ts`
  calls it directly. `Input.setInterceptDrags` (html5 drag's arm and its
  `finally`) is sent but deliberately **not** recorded: it synthesizes no
  page input, and logging it would suppress a real human input landing in the
  same 1500ms window — classified by denylist, so an `Input.*` command nobody
  thought to classify defaults to being logged, because over-warning is
  recoverable and silent misattribution is the bug this feature exists to
  avoid. Firefox needed no code change: Track P built its BiDi scroll and drag
  on `performActions`, which already called `recordDispatch`, so it inherited
  the log for free — the whole argument for having a choke point in the first
  place. The invariant — nothing in `src/` sends `Input.*` except through
  `sendInput` — is grep-verified post-merge and is now also a test
  (`test/input-dispatch-wiring.test.ts`), mutation-checked by reverting
  `scroll` to a raw send and confirming the test names the exact line and the
  live smoke reproduces the bug (`humanActiveMs=202` on the toolkit's own
  scroll, instead of `undefined`).

### Residuals

- **A stale claim in `drag`'s own manifest description was caught and fixed
  during integration, not by a fresh reader later.** An earlier pass on the
  top-level `drag` description already stated the measured mouse-vs-html5
  finding, but the `mode` property's own enum description still read "does
  nothing on HTML5 draggable elements" — the exact folklore the rest of this
  release measured false. Corrected to match; no test pinned the stale
  string.
- **Second-MCP-server blind spot, stated plainly.** Two MCP server processes
  driving the same browser cannot see each other's dispatch logs, so one
  server's tool calls read as human activity to the other. Accepted: the
  discrimination rule is honest about what it can and cannot see, and the
  alternative (a shared dispatch log across processes) is a much larger
  feature for a scenario this toolkit does not otherwise support (see
  "Parallel tabs" — one writer per flow).
- **Cross-origin iframe input is invisible to the beacon,** since the
  listener is installed on the top document only. Under-warning here is the
  same accepted direction as the denylist above: a missed human input reads
  as agent-only, never the reverse.
- **`dispatch_mouse`'s `modifiers` and `click`'s `modifiers` are two separate
  parameters that happen to share an enum,** not one modifier system: each
  tool validates and documents its own Firefox behavior independently.
- **Firefox's BiDi `scroll` path shipped once and was verified twice, in two
  different seats.** It typechecked and passed unit tests against the real
  BiDi capability set when Track P landed, but no Firefox was available to
  that seat to run it live; the integration seat had one, ran it, and it
  passed unmodified — the implementation was correct the first time, only the
  live evidence was missing. Recorded here so "typechecks" is never mistaken
  for "verified" on the next capability that ships without a live check.

### Notes

- Tool count is now 45 (29 parity + 16 superset: `performance_trace`, the
  cookie group, the network-mocking group, the lease group, the
  screen-recording pair, `scroll`, `dispatch_mouse`, `wait_for_download`, and
  `grant_permissions`); 34 under Firefox, which lacks the eleven
  capability-gated tools — the pre-1.8.0 eight (tracing, heap-snapshot,
  Lighthouse, screen-recording) plus `dispatch_mouse`, `wait_for_download`,
  and `grant_permissions`. `scroll` and the extended `navigate_page`/`click`/
  `drag` params ship on both backends; only `click`'s `modifiers` and `drag`'s
  `mode:"html5"` stay Chrome-only, and only at the parameter level — the
  tools themselves are universal.
- Two new live-smoke scripts, `bun run staleness:smoke` and `bun run
  input:smoke`, are each a single process talking to a single browser:
  `CDP_BASE` is a module-level constant captured at import time, so one
  process cannot address two browsers on two ports. Each is therefore
  env-driven — `staleness:smoke` honors `STALENESS_SMOKE_PORT` (default
  9501), `input:smoke` honors `CDP_SMOKE_PORT` (default 9513) — so the two
  can run against separate scratch Chromes without colliding.

## [1.7.0] - 2026-08-09

Four things land on top of 1.2's opt-in lease model, all under one new switch
plus one default that moves without it. `CDP_REQUIRE_LEASE` turns leasing from
optional into mandatory for a long-lived MCP server: every call auto-acquires
the tab it touches instead of driving it lease-free. `release_page` now closes
a tab this toolkit opened, the one behavior a caller sees without opting into
anything. Reap closes tabs an agent abandoned instead of leaking them forever.
And `claim_page` gained a `target` mode so an agent can take over a tab a human
already has open, not just claim one it created itself.

### Added

- **`CDP_REQUIRE_LEASE`, a switch that makes holding a lease mandatory instead
  of optional, and the `auto` tier that makes it livable.** Off by default, so
  a 1.6.0 consumer is unaffected. On, in a long-lived MCP server process only:
  `assertLeaseOk` now *acquires* a lease on an unheld tab instead of waving the
  call through, which is what makes "you cannot drive a tab you do not hold"
  actually true rather than aspirational. That acquired lease is marked
  `auto: true` on the `LeaseRecord` (absent, and therefore `false`, on every
  record a pre-1.7.0 toolkit ever wrote, so an upgrade never downgrades a held
  lease's protection), and an auto lease is owned by a *process*: any later
  call from the same pid passes with no token, while a lease taken explicitly
  via `claim_page` or `new_page{claim:true}` still demands its token even from
  that same process. That two-tier split is what lets an ordinary tool call
  keep working with zero protocol changes while still giving one subagent a
  way to fence off a tab from its siblings, which share its pid. `new_page`
  auto-claims the tab it just created under strict mode, even without
  `claim:true`, because a tab nobody holds the instant it exists is a tab the
  very next call would have to auto-acquire anyway; `claim:true` still yields
  the stronger, explicit tier. **Strict mode is MCP-only, deliberately and
  unconditionally**, not just by convention: `requireLease()` reads a
  per-process flag that only `mcp.ts` sets at startup, so `CDP_REQUIRE_LEASE=1`
  in a CLI invocation's environment is inert no matter what. A CLI call is one
  process per invocation, so a lease it auto-acquired would be reclaimable by
  the dead-pid rule the instant that process exited, and "a lease that is
  reclaimable on arrival" is worse protection than none; the sharper danger is
  reap, which would then read that instantly-dead-pid record as an abandoned
  agent tab and could close it on the very next `list_pages` call.

- **`release_page{target}`, the counterpart an auto-acquired lease needs**,
  because the gate mints those without ever handing the caller a token to give
  back with `lease`. `target` takes the same selector grammar as everywhere
  else and resolves through `resolvePage`, which is itself the authorization:
  it runs `assertLeaseOk`, so a tab another live process holds is refused
  there and, under strict mode, an unheld tab is acquired on the way in, which
  means the caller genuinely holds it by the time it is released. `lease` and
  `target` are mutually exclusive and exactly one is required.

- **Reap: `list_pages` and `list_leases` close tabs an agent abandoned,
  instead of leaking them forever.** `release_page` only closes a tab an agent
  gives back, and an agent that crashes, is killed, or just stops calling
  never gives anything back; a timeout is a more likely end for an agent than
  a clean shutdown. Rather than a background sweeper (a second lifetime to
  reason about, and a process that has to be running), reap runs on read: the
  two list tools already hold the browser's live target list and the lease
  directory in hand at that moment, so checking costs one extra pass over data
  already fetched. The selection itself, `staleAgentTabs` in the new
  `src/reap.ts`, is a pure function so the four conditions that gate a close
  can be tested exhaustively with no browser and no filesystem, which matters
  because every mistake in this code closes a tab someone wanted: (1) the
  lease row is for this backend and actually readable — an `unreadable` row is
  never a candidate, because a guess in the destructive direction is the one
  guess that cannot be undone; (2) it is stale for `dead-pid` or `expired`,
  never `target-gone` (nothing to close) or a healthy lease; (3) the target is
  still genuinely open, per the live page listing; and (4), the load-bearing
  one, **the toolkit both opened the tab AND leased it** — an origin record by
  itself is not enough. An agent-created tab that never went through
  `claim_page`/`new_page{claim:true}` and was never auto-leased has no lease
  row at all, and that is exactly what `new_page` produces for a caller who
  never touches leases; reaping those would be a data-loss bug wearing a
  cleanup's clothes, not a cleanup. Closed tabs are reported in an additive
  `reaped` array (`{targetId, label, reason}`) present only when something was
  actually closed, so the common-case response shape is byte-identical to
  1.6.0; a close that fails is not reported and the lease is left in place, so
  the next read tries again rather than lying about what is still open.
  Strict-mode gated, for the same MCP-only reason as auto-acquire: a CLI user
  running `list_pages` twice would otherwise watch the second run close the
  tabs the first run's now-dead process just leased.

- **`claim_page{target}`, a takeover path for a tab that is already open.**
  With neither `target` nor `targetId`, `claim_page` still opens a fresh tab,
  which was its only mode before; `targetId` still claims an exact existing
  target id, kept for back-compat. Neither of those covers "work in the tab I
  already have open" when the caller does not have that tab's id to hand,
  which is the ordinary shape of a human asking an agent to continue in a tab
  that is sitting right in front of them. `target` takes the toolkit's whole
  selector grammar (`active | index:N | url:<substr> | title:<substr> |
  <targetId>`) and resolves it against the live page list only: an unmatched
  selector is an error, never a silently substituted new tab, because "the tab
  I asked for is not there" and "here is an empty one instead" are answers a
  caller has to be able to tell apart. The result gained `opened: boolean`,
  true only when this call actually created the tab, which is the same
  distinction the creation ledger records and is what keeps close-on-release
  safe through this new path: a tab taken over this way has no creation
  record, so `release_page` releases it and leaves it open. **Resolution here
  is deliberately gate-free** — it goes through `pickPage`, not `resolvePage`
  — because under strict mode `resolvePage` would auto-acquire a lease on an
  unheld tab on the way in, and the explicit claim right behind it would then
  collide with the lease it had just minted for itself. The protection this
  skips is not lost, only moved one layer down: `claimLease`'s own conflict
  check still refuses a tab any live process holds, auto-acquired or explicit.
  **There is deliberately no force or steal option.** A tab another live agent
  holds is refused with the same conflict error as ever; the tab this feature
  exists to take over is a human's, and a human's tab carries no lease at all.

### Changed (behavior, no flag)

- **`release_page` now closes a tab this toolkit opened, by default.** This is
  the one thing a 1.6.0 caller sees without setting `CDP_REQUIRE_LEASE`:
  previously `release_page` only ever gave the lease back and never touched
  the tab. The close is scoped by the creation ledger from `origins.ts`, which
  answers "did this toolkit open it" independently of the lease, and only
  independently of the lease could it answer that at release time: a tab this
  toolkit opened for an agent is closed, a tab a human already had open and an
  agent merely claimed is released and left exactly alone, and `close: false`
  opts out of a close per call while `close: true` forces one either way. A
  release that did not actually happen — already released, reclaimed, or
  expired — never closes anything, because by then the tab may belong to
  another agent entirely; that is the one rule here that is a safety property
  rather than a convenience, not a default that can be overridden.

### Residuals

Stated plainly rather than designed away, most inherited from strict mode's
design doc, one new to the takeover path:

- **Auto leases do not isolate subagents sharing one MCP server process.** All
  of a session's subagents share one pid, so they pass each other's auto
  leases freely. The escape hatch is an explicit `claim_page`, which demands
  its token even same-process; that is the accepted cost of keeping the
  ordinary path ergonomic.
- **Reap closes an idle-but-alive agent's tab after `ttlMs` elapses.**
  `expired` means reclaimable, so another agent could already have taken the
  tab by the time reap runs; closing it is consistent with that, but it is
  still a close the original agent did not ask for. Tunable via
  `CDP_LEASE_TTL_MS` (default 15 minutes).
- **A read can have a side effect.** `list_pages` and `list_leases` can close
  tabs under strict mode. Mitigated only by reporting every close in `reaped`.
- **`release_page{target}` under strict mode, on an unleased agent tab,**
  auto-acquires it and then closes it in the same call, closing a tab the
  caller itself never drove a single command against. Accepted because under
  strict mode an unleased agent tab means nobody is actually driving it.
- **Auto-acquire can mint a lease on a non-page target.** `pickPage`'s bare-id
  branch searches the full `all:true` listing, so an exact id for a worker or
  an iframe still resolves and gets leased. Harmless, since a lease is just a
  file, but it will show up as a row in `list_leases`.

### Notes

- Tool count is unchanged at 41 (29 parity + 12 superset); 33 under Firefox.
  `claim_page`, `release_page`, and `list_leases` gain arguments and result
  fields, none of them removed or renamed.

## [1.6.0] - 2026-08-09

This release skips 1.5.0 (reserved for in-flight work on another branch).

### Added

- **`start_screen_recording` and `stop_screen_recording`, a tab-to-video capture
  pair.** `take_screenshot` answers "what did the page look like"; nothing in
  the toolkit answered "what did it DO", so proving a flow worked meant
  stitching stills together by hand or shelling out to a desktop recorder that
  captures the whole screen instead of the tab it was told to drive. The pair
  records one named target over `Page.startScreencast`, keyed by targetId like
  network mocking, so several agents can record different tabs in the same
  browser at once. `start_screen_recording` opens a persistent page connection,
  probes ffmpeg, and returns `{target, format, spoolDir, encoder, codec,
  startedAt, note}`; `stop_screen_recording` tears the stream down, encodes the
  spooled frames with ffmpeg, and returns `{path, bytes, durationMs,
  frameCount, encodedFrames, codec, encoder, width, height, droppedFrames,
  target}`. Like `performance_start_trace`/`performance_stop_trace`, the pair
  must run WITHIN THE SAME PROCESS: the frames are events on the connection
  that started the screencast and cannot be re-attached from a fresh process,
  so this needs the MCP server rather than the one-process-per-call CLI.

- **Chrome only, and absent rather than throwing on Firefox.** WebDriver BiDi
  has no streamed-frame primitive at all (the spec offers only the one-shot
  `browsingContext.captureScreenshot`), so both tools declare a new capability,
  `capture.screencast`, that the BiDi driver never offers. Per the toolkit's
  ADR-001 pattern, a capability a backend cannot run means the tool is missing
  from `tools/list` under `--browser firefox`, not present and failing mid-call.

- **Frames are acked before the disk write, not after.** Chrome will not send
  screencast frame N+1 until frame N is acknowledged with
  `Page.screencastFrameAck`, so the ack fires from the event handler before
  the frame's bytes are written to the spool; anything awaited before the ack
  becomes the frame rate. An unacked frame stalls the whole stream.

- **Variable frame rate handled with a timestamped ledger, not a fixed
  encoding rate.** Chrome emits a screencast frame on repaint, not on a clock:
  a still page emits nothing and an animating one emits at whatever rate it
  paints. Every captured frame is timestamped into an in-memory ledger, and on
  stop that ledger is rendered as an ffconcat manifest with an explicit
  per-frame duration, so a still page holds one long frame and the total video
  duration tracks wallclock rather than racing or freezing.

- **Frames are coalesced onto the encoder's 40ms PTS grid, deliberately and
  visibly.** ffmpeg's concat demuxer takes its stream time_base from the first
  file's sub-demuxer, and image files arrive through `image2` at its default
  25fps, so every frame's presentation timestamp is silently snapped to a
  1/25s grid no matter what the manifest's `duration` lines say — `-vsync vfr`
  then drops every frame that collides with an earlier one on that grid, with
  no warning on stderr. A first pass caught this the hard way: a 373-frame
  capture encoded to 102 frames with every check green. Three other fixes were
  measured and rejected: `-r` before `-i` overrides the durations outright (a
  1.000s clip became 0.101s), `-framerate` is not an option the concat demuxer
  accepts, and `settb`/`-video_track_timescale` change only the output
  timebase. The toolkit now snaps the ledger onto the 40ms grid itself before
  handing it to ffmpeg, keeping the first frame per slot, and reports both
  numbers instead of letting them silently differ: `frameCount` is what was
  captured off the wire, `encodedFrames` is what actually reached the video.

- **Encoder ladder, probed once per process from `ffmpeg -hide_banner
  -encoders`, matched on the name column only:** `hevc_videotoolbox` →
  `h264_videotoolbox` → `libx265` → `libx264`. Both HEVC rungs get `-tag:v
  hvc1`, without which QuickTime refuses to play the MP4 it just wrote.
  Matching only the encoder-name column (not the raw text) matters because
  ffmpeg repeats a family name inside a sibling encoder's description — a
  substring match on `libx264` also hits `libx264rgb`, an RGB-only encoder
  that cannot write the `yuv420p` file the tool just promised.

- **ffmpeg is probed at START, with an actionable error, not at stop.** A
  missing ffmpeg now fails before a recording is captured and thrown away,
  rather than after. The error names the two install commands
  (`brew install ffmpeg` / `apt install ffmpeg`) and `CDP_FFMPEG`, the env var
  that points the toolkit at a binary not on `PATH`.

- **A failed encode keeps the spool and hands back the exact re-run
  command.** If ffmpeg exits non-zero, the spooled frames and the generated
  `frames.ffconcat` manifest are kept on disk (named in the error) instead of
  being deleted with the failed attempt, along with the literal ffmpeg
  command line to re-run by hand.

- **`start_screen_recording` takes the same capture knobs as the underlying
  CDP call:** `format` (`jpeg` default, or `png`), `quality` (JPEG 0-100),
  `maxWidth`/`maxHeight` (also pins frame size against a mid-recording
  viewport change), and `everyNthFrame` to skip repaints on a high-framerate
  page before they're coalesced away. `stop_screen_recording` takes
  `savePath` to override the default `<artifact dir>/screen-recording-
  <targetIdShort>-<stamp>.mp4` output path.

### Notes
- Tool count is now 41 (29 parity + 12 superset); 33 under Firefox, which
  lacks the eight capability-gated tools (`start_screen_recording` /
  `stop_screen_recording` join the tracing, heap-snapshot, and Lighthouse
  groups already absent there).

## [1.4.0] - 2026-08-06

This is the first npm release since 1.2.0. Both `v1.2.1` and `v1.3.0` were
tagged and pushed to GitHub but never reached npm, because the release runs
through GitHub Actions with OIDC trusted publishing and Actions was down. Their
changes are folded in here rather than published separately, so 1.4.0 on npm
carries the lease-conflict fix (1.2.1), the tab-origin ledger (1.3.0), and the
cookie group plus the `evaluate_script` file sink below. See the [1.3.0] and
[1.2.1] sections for the folded-in details.

### Added

- **`set_cookie` and `delete_cookies`, the WRITE half of the cookie group.**
  `list_cookies` made the store readable; these make it writable, including the
  httpOnly and secure cookies `document.cookie` can neither create nor remove,
  so seeding an authenticated session or clearing one is a tool call rather
  than a hand-rolled raw CDP detour. `set_cookie` takes `{name, value}` plus
  the usual cookie attributes (`url`, `domain`, `path`, `expires` in Unix
  seconds, `httpOnly`, `secure`, `sameSite`) and answers `{set:true, target}`;
  `delete_cookies` takes `{name}` plus `url` or `domain` and an optional
  `path`, and answers `{deleted:true, target}`. Chrome rides `Network.setCookie`
  and `Network.deleteCookies`, Firefox rides `storage.setCookie` and
  `storage.deleteCookies` partitioned by the resolved browsing context.
  Three deliberate refusals, all of which exist because the alternative is a
  call that looks like it worked. First, either `url` or `domain` is required
  on both tools: a cookie has to be attributed to a site, and guessing the
  current page's origin would write a real cookie somewhere the caller never
  named, while a name-only delete would sweep the whole partition. Second,
  Chrome answers `Network.setCookie` with `success:false` rather than an error
  when it declines a cookie (a domain the url does not cover, a secure cookie
  on an insecure origin, an oversized value), so that false is raised as an
  error instead of being reported as `set:true`. Third, BiDi has no `url`
  parameter and requires a `domain`, so the Firefox driver derives one from the
  url's host and throws on a url with no host (`about:blank`, a `data:` URL)
  rather than sending a call Firefox answers cleanly while writing nothing.
  Two things are deliberately absent: the response never echoes the value back,
  since the value is usually the credential the caller just supplied, and
  `delete_cookies` reports no count, because neither protocol says how many
  cookies it removed and a number here would be invented. Read `list_cookies`
  before and after when a real count is needed. `path` is passed through
  exactly as given and never defaulted to `/`, since Chrome derives the path
  from `url` and an invented default would widen a deliberately narrow cookie.

- **`list_cookies`, a new tool that reads the target page's cookie store,
  httpOnly cookies included.** There was no cookie tool at all before this, so
  reading an httpOnly session cookie, exactly the set `document.cookie` cannot
  see and `evaluate_script` therefore cannot reach, meant dropping to raw CDP
  by hand: a fallback that fights the very contention this toolkit exists to
  avoid, since a page target accepts a second websocket and then never answers
  on it while another client is attached. Each cookie carries `name`, `value`,
  `domain`, `path`, `expires` (Unix seconds, `-1` for a session cookie),
  `size`, `httpOnly`, `secure`, `sameSite` and `session`. The read is
  page-scoped, not browser-wide: Chrome uses `Network.getCookies` rather than
  the whole-profile `Storage.getCookies`, and Firefox uses `storage.getCookies`
  partitioned by that browsing context, so a call naming one tab never returns
  every other site's credentials. Both backends are supported, with the same
  shape: the BiDi differences (a bytes-value that may be base64, an absent
  `expiry` meaning a session cookie, a lowercase `sameSite`) are normalized in
  the driver. Optional `domain` and `name` filters narrow the result: `name` is
  an exact match, `domain` ignores a leading dot on either side and also
  matches subdomains, and that is the entire matching rule. Optional `savePath`
  behaves exactly as `evaluate_script`'s does: the cookie array is written to
  that file as JSON and the response carries only `{path, bytes, count,
  target}`, with no cookie value in any form, no preview and no truncation,
  which is how to capture a session cookie without putting the credential in
  the calling agent's transcript. Tab leases are respected the same way every
  sibling tool respects them, at target resolution.

- **`evaluate_script` can write its value to a file instead of returning it,
  via a new optional `savePath`.** Reading a JWT, a session token, or any other
  credential out of the page previously forced the secret through the tool
  result, which is to say straight into the calling agent's transcript, with no
  way to opt out. With `savePath` set, the evaluated value is serialized as
  JSON to that file and the response carries only `{path, bytes, type, target}`:
  no copy of the value, no preview, no truncated form, no leading characters.
  `type` is the JS `typeof` of the value (`"null"` for null), which describes
  the value without disclosing any of it. Path handling matches
  `take_heapsnapshot`: an absolute path is used as-is, a relative one resolves
  under the artifact dir (`/tmp/cdp-toolkit`, or `CDP_ARTIFACT_DIR`), and
  missing parent directories are created. Omitting `savePath` leaves
  `evaluate_script` behaving exactly as it did before, value returned inline,
  so this is purely additive for every existing caller. Thrown page-side
  exceptions still surface as errors and are never written into the file.

## [1.3.0] - 2026-08-06

`v1.2.1` was tagged and pushed to GitHub but never published to npm: the
release runs through GitHub Actions with OIDC trusted publishing, and Actions
was down for a full day. Rather than publish that fix on its own, it ships
here alongside tab origin, so 1.3.0 is the first npm release carrying both
the lease feature (`claim_page`/`release_page`/`list_leases`) and tab origin.

### Added

- **`list_pages` now reports where each tab came from.** Every tab cdp-toolkit
  creates (`new_page`, and `claim_page` with no `targetId`) is written to a
  creation ledger stored alongside the lease files, and each `list_pages` row
  gains `origin`: `"agent"` when the toolkit created the tab, carrying the
  creating `label` and `createdAt`, otherwise `"unknown"`. The record outlives
  the lease on purpose. Once an agent releases, expires, or dies, its abandoned
  tab was previously indistinguishable from one the human opened, which is
  exactly when provenance is worth having. `origin` is never `"human"`: the
  toolkit cannot prove a person opened a tab, so `"unknown"` is the honest word
  for anything it did not create itself. A tab whose record exists but could
  not be read reports `"unknown"` plus `originUnreadable`, so a broken record is
  never mistaken for no record, matching how `list_leases` reports an unreadable
  lease. The ledger is reaped when it is read, dropping records for targets the
  browser no longer has, so nothing has to be scheduled to clean it up. Purely
  additive: `id`, `url`, `title`, and `type` are unchanged, and a missing or
  unreadable ledger degrades to every page reporting `"unknown"` rather than
  failing the call.

## [1.2.1] - 2026-08-05

### Fixed

- **On Chrome, a refusal caused by another agent's lease is now reported as a
  lease conflict.** It was reported with the code meaning the target did not
  exist, and the holder details were dropped, so a caller could not tell "this
  tab is spoken for, go get the token or retry" apart from "that tab is not
  there, stop looking". The refusal message itself always read correctly, so
  anyone reading the text saw the real reason; only the machine readable code
  and the holder fields were wrong. A genuinely missing target is still
  reported as `no-such-target`. Enforcement was never affected: a leased tab
  was refused before this fix and is refused after it. Firefox was never
  affected, and now reports an identical conflict to Chrome's.

## [1.2.0] - 2026-08-05

Two things landed since 1.0: a second backend, Firefox over WebDriver BiDi,
alongside the existing Chrome over CDP; and lease based tab ownership, so
several agents can drive the same browser without stealing each other's tab.
Both are opt in. Pick Firefox explicitly or you get Chrome as before; omit
`lease` and every call behaves exactly as it did in 1.0.

### Added

- **A second backend: Firefox over WebDriver BiDi**, behind the same tool
  surface as Chrome over CDP. Chrome stays the default; select Firefox with
  `--browser firefox` (CLI) or `CDP_BROWSER=firefox` (CLI or MCP server).
- **Per-backend tool filtering.** `tools/list` (MCP) and `--list`/
  `--capabilities` (CLI) only ever advertise a tool the selected browser can
  actually run; a tool a backend cannot run is absent from the listing rather
  than throwing at call time. Firefox lacks the accessibility tree, atomic
  text insert, full emulation, tracing, heap snapshots, and Lighthouse audits;
  everything else, including network mocking and the lease group below, runs
  on both backends.
- **A Firefox smoke job in CI**, gating the new backend the same way the
  existing Chrome smoke gates the old one.
- **Three tools**: `claim_page` (take a tab, or open and take one in a single
  call, and get back an opaque lease token), `release_page` (idempotent, and
  does not close the tab), and `list_leases` (who holds what, with pid liveness
  and reclaimability; needs no token and never returns the lease nonce).
- **An optional `lease` argument on the other tools.** Present it and a tab
  you hold keeps answering you; omit it and an unleased tab behaves as before.
  `release_page` is the one tool where the token is required.
- **`new_page` gained `claim`, `label`, and `ttlMs`.** With `claim:true` the new
  tab is claimed as part of creating it and the response carries a `lease`
  token, so no other agent can see the tab unclaimed and take it first.
- **`CDP_LEASE_TTL_MS`** (default `900000`, 15 minutes): how long a lease
  survives without use before another agent can reclaim it. Every checked call
  refreshes it, so a working agent never expires and needs no heartbeat.
- Lease files under `CDP_ARTIFACT_DIR`, one per leased tab, created with the
  `wx` exclusive flag so two simultaneous claims cannot both win.

### Changed

- **The one behavior change.** Any call that resolves to a leased tab without
  presenting that tab's token is now refused, naming the tab, its url, and the
  label of the holder. That is every selector form, not just one: `active` or no
  target at all, `index:N`, `url:<substring>`, `title:<substring>`, and a bare
  targetId all reach the same check. The case worth singling out is `active` (or
  no target) against a leased tab index 0, because there you did not name the
  tab and before 1.2 the call silently succeeded against whatever tab happened
  to be first, but it is not the only exposure. What still holds: an unleased
  tab is always allowed, a stale lease (dead owner or elapsed TTL) never blocks,
  and no default, return shape, or previously legal call changed. For a user who
  never claims a tab there are no lease files at all, so nothing changes.
  A lease whose tab is no longer open is reported by `list_leases`
  as `target-gone`, but that report is not what frees it: it is freed by the
  same two rules, whichever lands first.
- `close_page` releases that tab's lease when the close actually succeeds, and
  leaves the lease in place when it does not.
- Enforcement lives at the three target resolution choke points (`resolveTarget`
  for Chrome, `resolveContext` for Firefox, `resolvePage` for `close_page` and
  `select_page`), never in individual tools, so a tool added later is covered
  with no action from whoever writes it.
- `claim_page` is refused from the CLI. A CLI invocation is one process per
  call, so a lease it claimed would be reclaimable immediately under the dead
  pid rule. It is still listed by `--list`, and CLI calls can still present a
  token minted by the MCP server via `--lease`.
- Tool count is now 36 (29 parity + 7 superset); 30 under Firefox, which lacks
  the six capability gated tools.

## [1.0.0] - 2026-06-24

First public release.

### Added
- **33 tools** over raw Chrome DevTools Protocol on a single direct WebSocket:
  - **29 `chrome-devtools-mcp` parity tools**: `list_pages`, `new_page`, `close_page`, `select_page`, `navigate_page`, `wait_for`, `evaluate_script`, `take_snapshot`, `click`, `hover`, `drag`, `fill`, `fill_form`, `type_text`, `press_key`, `upload_file`, `take_screenshot`, `emulate`, `resize_page`, `handle_dialog`, `list_console_messages`, `get_console_message`, `list_network_requests`, `get_network_request`, `performance_start_trace`, `performance_stop_trace`, `performance_analyze_insight`, `take_heapsnapshot`, `lighthouse_audit`.
  - **4 superset tools** beyond parity: `performance_trace` (a robust single-call trace that survives the cross-process limitation of the start/stop pair), and the network-mocking group `mock_request` / `list_mocks` / `clear_mocks` (a persistent per-target fake backend).
- **Single direct WebSocket per call**: every tool resolves exactly one target (`active | index:N | url:<substr> | title:<substr> | <targetId>`); no all-target fan-out.
- **Per-command timeout** (`CDP_TIMEOUT_MS`, default 15s): `CdpConnection.send()` rejects rather than hangs, so a stuck renderer can't block a caller indefinitely.
- **Lazy domain enabling**: domains are enabled only where a tool needs them; no eager `Network.enable` on connect.
- **Stateless element refs**: a `uid` IS the CDP `backendDOMNodeId`, resolved on demand; no server-side handle table to drift or expire.
- **stdio MCP server** (`src/mcp.ts`) exposing every tool via `@modelcontextprotocol/sdk`, with JSON Schemas in `src/manifest.ts`. Connects to Chrome lazily per call, so it loads cleanly even when Chrome isn't running.
- **Bun CLI** (`src/cli.ts`): `bun run src/cli.ts <tool> [--target <sel>] [--json '<obj>'] [--<key> <value> ...]`.
- Hermetic test fixtures: `mock-smoke.ts` mocks `https://mock.invalid/*` (CDP `Fetch.requestPaused` intercepts before DNS, so the smoke needs no real network).

### Notes
- License: MIT.
- Zero runtime dependencies in the CDP/CLI layer (Node's global `WebSocket` + `fetch`). The MCP server adds only `@modelcontextprotocol/sdk`; `lighthouse_audit` is the sole non-CDP tool and shells out to `npx lighthouse`.
- Runtime: Bun ≥ 1.1 (recommended) or Node ≥ 22 (for the global `WebSocket`). Requires Chrome/Chromium started with `--remote-debugging-port=9222`.

[1.9.1]: https://github.com/sblattj/cdp-toolkit/releases/tag/v1.9.1
[1.9.0]: https://github.com/sblattj/cdp-toolkit/releases/tag/v1.9.0
[1.8.0]: https://github.com/sblattj/cdp-toolkit/releases/tag/v1.8.0
[1.7.0]: https://github.com/sblattj/cdp-toolkit/releases/tag/v1.7.0
[1.6.0]: https://github.com/sblattj/cdp-toolkit/releases/tag/v1.6.0
[1.0.0]: https://github.com/sblattj/cdp-toolkit/releases/tag/v1.0.0
