/**
 * Live smoke for issue #25, through the real stdio MCP server. Run it with
 * test/discarded-tab-smoke.sh, which starts a throwaway headless Vivaldi and sets CDP_BASE.
 *
 * Discards a background tab the way Vivaldi's Hibernate does (chrome.tabs.discard, evaluated in
 * Vivaldi's own UI target), then: evaluate_script fails in about 1s with the "tab is discarded"
 * error (plain and allContexts paths), navigate_page reload brings it back without activating it,
 * evaluate_script works again, and a tab whose main thread is merely busy is NOT called discarded.
 */
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { fileURLToPath } from "node:url";

declare const Bun: {
  spawn(cmd: string[], o: { env: Record<string, string>; stdout: "pipe"; stderr: "pipe" }): { stdout: ReadableStream; stderr: ReadableStream; exited: Promise<number> };
};

if (!process.env.CDP_BASE || /:9222\b/.test(process.env.CDP_BASE)) {
  console.error("refusing to run: CDP_BASE must point at a throwaway browser (use test/discarded-tab-smoke.sh)");
  process.exit(2);
}
const childEnv: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) childEnv[k] = v;
childEnv.CDP_TOOL_PROFILE = "full";
delete childEnv.CDP_REQUIRE_LEASE;
const client = new Client({ name: "cdp-discarded-smoke", version: "0.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../src/mcp.ts", import.meta.url))], env: childEnv }));

type Res = { content: Array<{ type: string; text?: string }>; isError?: boolean };
const call = async (name: string, args: Record<string, unknown>) => {
  const t0 = Date.now();
  const r = (await client.callTool({ name, arguments: args })) as Res;
  const text = r.content.map((c) => c.text ?? "").join("");
  return { isError: r.isError === true, text, ms: Date.now() - t0, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
};
let failures = 0;
const verdict = (label: string, ok: boolean, detail: string) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}: ${detail}`);
  if (!ok) failures++;
};
type Page = { targetId?: string; id?: string; title?: string; url?: string; type?: string };
const pages = async (): Promise<Page[]> => {
  const r = await call("list_pages", { all: true });
  const j = r.json;
  return (Array.isArray(j) ? j : (j?.pages ?? j?.targets ?? [])) as Page[];
};
const idOf = (p: Page | undefined) => p?.targetId ?? p?.id;

try {
  await call("new_page", { url: "data:text/html,<title>wake-fg</title>fg", focus: true });
  await call("new_page", { url: "data:text/html,<title>wake-bg</title><input id=x>", background: true });
  await call("new_page", { url: "data:text/html,<title>wake-busy</title>busy", background: true });
  await new Promise((r) => setTimeout(r, 800));
  const ui = idOf((await pages()).find((p) => (p.url ?? "").endsWith("/window.html")));
  verdict("found Vivaldi's UI target", !!ui, String(ui).slice(0, 8));
  const tabsExpr = "chrome.tabs.query({}).then(ts => ts.map(t => ({ title: t.title, active: t.active, discarded: t.discarded })))";

  const disc = await call("evaluate_script", {
    target: ui,
    expression: "chrome.tabs.query({}).then(async ts => { const t = ts.find(t => t.title === 'wake-bg'); const n = await chrome.tabs.discard(t.id); return n.discarded; })",
  });
  verdict("discarded the background tab", disc.text.trim() === "true", disc.text.slice(0, 80));
  await new Promise((r) => setTimeout(r, 500));
  const bg = idOf((await pages()).find((p) => p.title === "wake-bg"));

  const e1 = await call("evaluate_script", { target: bg, expression: "document.title" });
  verdict("evaluate_script on a discarded tab fails fast", e1.isError && /tab is (discarded|not answering, most likely discarded)/.test(e1.text) && e1.ms < 2500, `${e1.ms}ms: ${e1.text.slice(0, 110)}`);
  verdict("the error carries the reload hint", e1.text.includes("navigate_page {reload: true}"), e1.text.slice(-120));

  // The whole CLI process, not just the MCP call: the abandoned enable must not keep it alive.
  const cliT0 = Date.now();
  const cli = Bun.spawn(["bun", "run", fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "evaluate_script", "--target", String(bg), "--json", '{"expression":"1"}'], { env: childEnv, stdout: "pipe", stderr: "pipe" });
  const [cliOut, cliErr] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text()]);
  const cliCode = await cli.exited;
  const cliMs = Date.now() - cliT0;
  verdict("CLI process exits fast on a discarded tab", cliCode !== 0 && cliMs < 4000 && (cliOut + cliErr).includes("discarded"), `exit=${cliCode} ${cliMs}ms ${(cliErr || cliOut).trim().slice(0, 90)}`);

  const e2 = await call("evaluate_script", { target: bg, expression: "document.title", allContexts: true });
  verdict("allContexts path fails fast too", e2.isError && e2.text.includes("discarded") && e2.ms < 2500, `${e2.ms}ms: ${e2.text.slice(0, 80)}`);

  const rl = await call("navigate_page", { target: bg, reload: true });
  verdict("navigate_page reload wakes it", !rl.isError && rl.json?.woke === "discarded" && rl.json?.reloaded === true, `${rl.ms}ms: ${rl.text.replace(/\s+/g, " ").slice(0, 160)}`);

  const e3 = await call("evaluate_script", { target: bg, expression: "[document.title, document.wasDiscarded, document.visibilityState]" });
  verdict("evaluate_script works after the reload", !e3.isError && e3.text.includes("wake-bg") && e3.text.includes("true"), `${e3.ms}ms: ${e3.text.replace(/\s+/g, " ").slice(0, 80)}`);

  const tabs = await call("evaluate_script", { target: ui, expression: tabsExpr });
  const list = (tabs.json ?? []) as Array<{ title: string; active: boolean; discarded: boolean }>;
  const active = list.filter((t) => t.active).map((t) => t.title);
  verdict("focus never moved: wake-fg is still the active tab", active.includes("wake-fg") && !active.includes("wake-bg"), JSON.stringify(active));

  const busy = idOf((await pages()).find((p) => p.title === "wake-busy"));
  // A MessageChannel task, not setTimeout: background-tab timer throttling would delay the loop.
  await call("evaluate_script", { target: busy, expression: "{ const c = new MessageChannel(); c.port1.onmessage = () => { const e = Date.now() + 3000; while (Date.now() < e) {} }; c.port2.postMessage(0); 1 }" });
  const b = await call("evaluate_script", { target: busy, expression: "document.title" });
  verdict("a busy (not discarded) tab is waited for, not called discarded", !b.isError && b.text.includes("wake-busy") && b.ms > 1000, `${b.ms}ms: ${b.text.slice(0, 80)}`);
} catch (e) {
  verdict("smoke threw", false, e instanceof Error ? e.stack ?? e.message : String(e));
} finally {
  await client.close().catch(() => undefined);
}
console.log(failures === 0 ? "SMOKE PASS" : `SMOKE FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
