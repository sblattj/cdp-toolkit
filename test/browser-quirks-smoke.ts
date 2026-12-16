/**
 * #38, live. Run through browser-quirks-smoke.sh, which owns the throwaway browser and its restart.
 * Phase "signin": MCP servers with CDP_HIDDEN_TABS unset and =never, tab-group refusal, and a sign-in
 * in a hidden tab read from an ordinary tab. Phase "restart": the sign-in survived the restart.
 */
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { fileURLToPath } from "node:url";

const base = process.env.CDP_BASE;
const expectBrowser = process.env.EXPECT_BROWSER;
const phase = process.argv[2];
if (!base || !process.env.CDP_ARTIFACT_DIR || !expectBrowser) throw new Error("run this through test/browser-quirks-smoke.sh");
const vivaldi = expectBrowser === "vivaldi";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(name: string, ok: boolean, detail: string): void {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
}

// A sign-in page: the response sets an HttpOnly persistent cookie, the page sets localStorage.
const app = (globalThis as unknown as { Bun: { serve(o: unknown): { port: number; stop(): void } } }).Bun.serve({
  port: Number(process.env.SMOKE_APP_PORT ?? 0) || 0,
  fetch(req: Request) {
    const u = new URL(req.url);
    if (u.pathname === "/login") {
      // ?as=ctl is the control: the same sign-in in an ordinary tab, under other names.
      const ctl = u.searchParams.get("as") === "ctl";
      return new Response(`<title>login</title><body>signed in<script>localStorage.setItem('${ctl ? "ctl" : "tok"}','t1')</script></body>`, {
        headers: { "content-type": "text/html", "set-cookie": `${ctl ? "ctl" : "sid"}=abc123; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax` },
      });
    }
    return new Response(`<title>whoami</title><body>cookie=${req.headers.get("cookie") ?? "none"}</body>`, { headers: { "content-type": "text/html" } });
  },
});
// One origin for both phases: localStorage is per origin, and the port is part of it.
const origin = `http://localhost:${process.env.SMOKE_APP_PORT ?? app.port}`;

async function server(name: string, extra: Record<string, string>) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  for (const k of ["CDP_HIDDEN_TABS", "CDP_BROWSER", "CDP_REQUIRE_LEASE", "CDP_ENDPOINTS", "CDP_TAB_GROUPS"]) delete env[k];
  Object.assign(env, { CDP_TOOL_PROFILE: "full", CDP_AGENT_LABEL: name }, extra);
  const client = new Client({ name, version: "0.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../src/mcp.ts", import.meta.url))], env });
  await client.connect(transport);
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name: tool, arguments: args })) as { content: Array<{ text?: string }>; isError?: boolean };
    return { isError: r.isError === true, text: r.content.map((c) => c.text ?? "").join("") };
  };
  const json = async (tool: string, args: Record<string, unknown> = {}) => {
    const r = await call(tool, args);
    if (r.isError) throw new Error(`${name} ${tool}: ${r.text}`);
    return JSON.parse(r.text);
  };
  return { client, call, json };
}
const extensionsInstalled = async () =>
  ((await (await fetch(`${base}/json/list`)).json()) as Array<{ url: string }>).filter((t) => t.url.includes("tab-groups") || t.url.startsWith("chrome-extension://") && t.url.endsWith("/sw.js")).length;

const reader = await server("reader", { CDP_HIDDEN_TABS: "never" });
const whoami = async () => {
  const tab = await reader.json("new_page", { url: `${origin}/whoami` });
  await reader.json("wait_for", { target: tab.targetId, text: ["cookie="] }).catch(() => undefined);
  const r = await reader.json("evaluate_script", { target: tab.targetId, expression: "document.body.innerText + ' ls=' + localStorage.getItem('tok') + ' ctl_ls=' + localStorage.getItem('ctl')" });
  return String(r.result ?? r.value ?? JSON.stringify(r));
};

try {
  if (phase === "signin") {
    const auto = await server("auto", {});
    try {
      const t = await auto.json("new_page", { url: `${origin}/login` });
      check(`CDP_HIDDEN_TABS unset on ${expectBrowser}: new_page ${vivaldi ? "is" : "is not"} hidden`, (t.hidden === true) === vivaldi, JSON.stringify(t));
      for (let i = 0; i < 30; i++) {
        const r = await auto.json("evaluate_script", { target: t.targetId, expression: "document.body ? document.body.innerText : ''" }).catch(() => ({}));
        if (JSON.stringify(r).includes("signed in")) break;
        await sleep(100);
      }
      // The control sign-in, in an ordinary tab, for the restart phase to compare with.
      const ctl = await reader.json("new_page", { url: `${origin}/login?as=ctl` });
      await reader.json("wait_for", { target: ctl.targetId, text: ["signed in"] }).catch(() => undefined);
      const seen = await whoami();
      check("an ordinary tab sees the sign-in made in that tab (cookie and localStorage)", seen.includes("sid=abc123") && seen.includes("ls=t1"), seen);
      const before = await extensionsInstalled();
      const groups = await auto.call("list_tab_groups");
      if (vivaldi) {
        check("list_tab_groups on Vivaldi says unsupported", groups.isError && /Vivaldi does not support Chrome tab groups/.test(groups.text), groups.text.slice(0, 160));
        check("and installs no helper extension", (await extensionsInstalled()) === before, `helper workers before=${before} after=${await extensionsInstalled()}`);
      } else {
        check(`list_tab_groups on ${expectBrowser} is not refused as Vivaldi`, !/Vivaldi/.test(groups.text), groups.text.slice(0, 160));
      }
    } finally {
      await auto.client.close().catch(() => undefined);
    }
    const never = await server("never", { CDP_HIDDEN_TABS: "never" });
    try {
      const t = await never.json("new_page", { url: "about:blank" });
      check("CDP_HIDDEN_TABS=never: an ordinary background tab", t.hidden !== true, JSON.stringify(t));
    } finally {
      await never.client.close().catch(() => undefined);
    }
  } else {
    const seen = await whoami();
    // The hidden tab's sign-in must persist exactly as far as the control's does: what a restart
    // keeps is up to the browser's own flush, not to where the sign-in happened.
    const hid = { cookie: seen.includes("sid=abc123"), ls: / ls=t1/.test(seen) };
    const ctl = { cookie: seen.includes("ctl=abc123"), ls: /ctl_ls=t1/.test(seen) };
    check("after a restart the hidden tab's sign-in persisted the same as an ordinary tab's", hid.cookie === ctl.cookie && hid.ls === ctl.ls, `${seen} hidden=${JSON.stringify(hid)} ordinary=${JSON.stringify(ctl)}`);
    check("and the restart kept the whole sign-in (the browser was closed with Browser.close)", hid.cookie && hid.ls && ctl.cookie && ctl.ls, seen);
  }
} finally {
  await reader.client.close().catch(() => undefined);
  app.stop();
}
console.log(failed ? `${failed} check(s) FAILED` : "all checks passed");
process.exit(failed ? 1 : 0);
