/**
 * Agent grid (#26), MCP path: a real stdio MCP server lane with CDP_HIDDEN_TABS=always drives a hidden
 * tab while the watcher runs. Proves the record comes through runTool (tool name in the caption),
 * that another process's hidden tab (listed as type "other") still becomes a tile with frames, and
 * that the agent's own take_screenshot and screen recording still work on a tiled tab.
 * AGRID_CONTROL_NO_WATCHER=1 runs the same steps with no watcher (the tile checks then fail by design).
 *
 * Owns everything it touches: its own headless Chromium-family browser (CHROME_BIN, its own
 * --user-data-dir and port, killed in finally) and its own CDP_ARTIFACT_DIR.
 *
 *   CHROME_BIN=/path/to/chromium bun run test/agent-grid-mcp-smoke.ts
 */
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CHROME = process.env.CHROME_BIN;
if (!CHROME) throw new Error("set CHROME_BIN to a Chromium-family browser binary (never your daily browser profile)");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const port = 9400 + Math.floor(Math.random() * 400);
const profile = mkdtempSync(join(tmpdir(), "agrid-mcp-profile-"));
const artifacts = mkdtempSync(join(tmpdir(), "agrid-mcp-artifacts-"));
const browser = spawn(CHROME, ["--headless=new", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"], { stdio: "ignore" });

let failed = 0;
let total = 0;
function check(name: string, ok: boolean, detail: string): void {
  total++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
}
const text = (r: { content: Array<{ type: string; text?: string }>; isError?: boolean }) => r.content.map((c) => c.text ?? "").join("");

const ac = new AbortController();
let client: Client | undefined;
try {
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${base}/json/version`)).ok) break;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  process.env.CDP_BASE = base;
  process.env.CDP_ARTIFACT_DIR = artifacts;

  const { runWatcher } = await import("../src/agent-grid/watcher.ts");
  const layouts: Array<Array<{ id: string; caption: string }>> = [];
  const frames = new Map<string, number>();
  const sink = {
    layout: (t: Array<{ id: string; caption: string }>) => void layouts.push(t),
    frame: (id: string) => void frames.set(id, (frames.get(id) ?? 0) + 1),
    show: () => undefined,
    hide: () => undefined,
    close: () => undefined,
  };
  const watching = process.env.AGRID_CONTROL_NO_WATCHER ? Promise.resolve() : runWatcher({ sink, screen: { w: 1496, h: 939 }, scale: 1, pollMs: 300, windowMs: 6_000, stillMs: 700, signal: ac.signal, log: () => undefined });
  await sleep(400);

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  Object.assign(env, { CDP_HIDDEN_TABS: "always", CDP_AGENT_LABEL: "mcp-lane", CDP_TOOL_PROFILE: "full" });
  client = new Client({ name: "agent-grid-mcp-smoke", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../src/mcp.ts", import.meta.url))], env }));

  const opened = await client.callTool({ name: "new_page", arguments: { url: "data:text/html,<title>hidden-lane</title><body style='background:%23264'><h1>mcp lane</h1>" } });
  const openedText = text(opened as never);
  const targetId = /"targetId"\s*:\s*"([0-9A-F]{32})"/i.exec(openedText)?.[1] ?? "";
  check("MCP: new_page opened a hidden tab", targetId !== "" && /"hidden"\s*:\s*true/.test(openedText), openedText.slice(0, 160));
  const listing = (await (await fetch(`${base}/json/list`)).json()) as Array<{ id: string; type: string }>;
  check("MCP: another process sees that hidden tab as type 'other' (why the watcher accepts it)", listing.find((t) => t.id === targetId)?.type === "other", `type=${listing.find((t) => t.id === targetId)?.type ?? "absent"}`);

  for (let i = 0; i < 6; i++) {
    await client.callTool({ name: "evaluate_script", arguments: { target: targetId, expression: `document.querySelector('h1').textContent = 'mcp lane step ${i}'` } });
    await sleep(400);
  }
  const tiled = layouts.some((l) => l.some((t) => t.id === targetId));
  check("ON: the hidden MCP tab became a tile", tiled, `layouts=${layouts.length}`);
  const caption = layouts.flat().filter((t) => t.id === targetId).at(-1)?.caption ?? "";
  const mine = layouts.flat().filter((t) => t.id === targetId).map((t) => t.caption);
  check("ON: caption names the lane and the MCP tool (runTool path)", caption.includes("mcp-lane") && caption.includes("evaluate_script"), caption);
  check("ON: every caption for the tile names the lane, from new_page on", mine.length > 0 && mine.every((c) => c.startsWith("mcp-lane")), JSON.stringify([...new Set(mine)]));
  check("ON: frames arrived for the hidden tile", (frames.get(targetId) ?? 0) > 0, `frames=${frames.get(targetId) ?? 0}`);

  const shot = await client.callTool({ name: "take_screenshot", arguments: { target: targetId } });
  check("agent's take_screenshot still works on a tiled tab", !(shot as { isError?: boolean }).isError, text(shot as never).slice(0, 120) || "image content");
  // Recording needs repaints, and a hidden tab never repaints (0 frames with no watcher running at
  // all), so the screencast-coexistence check uses a painting tab: focus:true, also tiled.
  const shown = text((await client.callTool({ name: "new_page", arguments: { url: "data:text/html,<h1>shown</h1>", focus: true } })) as never);
  const shownId = /"targetId"\s*:\s*"([0-9A-F]{32})"/i.exec(shown)?.[1] ?? "";
  await client.callTool({ name: "evaluate_script", arguments: { target: shownId, expression: "1" } });
  await sleep(1200);
  check("ON: the focus:true tab is tiled too (the watcher screencasts it)", layouts.some((l) => l.some((t) => t.id === shownId)), shownId.slice(0, 8));
  const rec = await client.callTool({ name: "start_screen_recording", arguments: { target: shownId } });
  for (let k = 0; k < 8; k++) {
    await client.callTool({ name: "evaluate_script", arguments: { target: shownId, expression: `document.body.style.background = '#${k}${k}4'` } });
    await sleep(150);
  }
  const stop = await client.callTool({ name: "stop_screen_recording", arguments: { target: shownId } });
  const stopText = text(stop as never);
  check("agent's screen recording still works on a tiled tab", !(rec as { isError?: boolean }).isError && !(stop as { isError?: boolean }).isError, stopText.replace(/\s+/g, " ").slice(0, 160));
  const before = frames.get(shownId) ?? 0;
  for (let k = 0; k < 4; k++) {
    await client.callTool({ name: "evaluate_script", arguments: { target: shownId, expression: `document.querySelector('h1').textContent = 'after recording ${k}'` } });
    await sleep(300);
  }
  check("watcher still gets frames after the agent's recording stopped", (frames.get(shownId) ?? 0) > before, `frames ${before} -> ${frames.get(shownId) ?? 0}`);

  ac.abort();
  await watching;
} finally {
  ac.abort();
  await client?.close().catch(() => undefined);
  browser.kill("SIGKILL");
  rmSync(profile, { recursive: true, force: true });
  rmSync(artifacts, { recursive: true, force: true });
}
console.log(`${total - failed}/${total} checks passed`);
process.exit(failed ? 1 : 0);
