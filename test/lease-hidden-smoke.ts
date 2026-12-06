/**
 * Two real MCP servers on one browser. The holder (CDP_HIDDEN_TABS=always) leases a hidden tab, a
 * visible tab and a tab that is then closed behind its back; the observer calls list_leases.
 * Run through lease-hidden-smoke.sh, which owns the throwaway browser and the scratch dirs.
 */
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { fileURLToPath } from "node:url";

const base = process.env.CDP_BASE;
if (!base || !process.env.CDP_ARTIFACT_DIR) throw new Error("run this through test/lease-hidden-smoke.sh");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(name: string, ok: boolean, detail: string): void {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
}

async function server(name: string, extra: Record<string, string>) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  for (const k of ["CDP_HIDDEN_TABS", "CDP_REQUIRE_LEASE", "CDP_ENDPOINTS"]) delete env[k];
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
  return { client, call, json, pid: transport.pid };
}

interface Row { targetId: string; stale: string | false; pid: number; pidAlive: boolean }
const targets = async () => (await (await fetch(`${base}/json/list`)).json()) as Array<{ id: string; type: string }>;
const typeOf = async (id: string) => (await targets()).find((t) => t.id === id)?.type ?? "absent";

for (const strict of [false, true]) {
  const tag = strict ? "strict" : "default";
  const mode: Record<string, string> = strict ? { CDP_REQUIRE_LEASE: "1" } : {};
  const holder = await server("holder", { ...mode, CDP_HIDDEN_TABS: "always" });
  const observer = await server("observer", mode);
  try {
    const open = (label: string, focus = false) => holder.json("new_page", { url: `data:text/html,<title>${label}</title>`, claim: true, label, focus });
    const hidden = await open("hidden");
    const visible = await open("visible", true);
    const gone = await open("gone");
    await fetch(`${base}/json/close/${gone.targetId}`);
    for (let i = 0; i < 30 && (await typeOf(gone.targetId)) !== "absent"; i++) await sleep(100);

    check(`${tag}: two separate server processes`, holder.pid !== observer.pid, `holder=${holder.pid} observer=${observer.pid}`);
    check(`${tag}: the browser lists the three tabs as other / page / absent`,
      (await typeOf(hidden.targetId)) === "other" && (await typeOf(visible.targetId)) === "page" && (await typeOf(gone.targetId)) === "absent",
      `hidden=${await typeOf(hidden.targetId)} visible=${await typeOf(visible.targetId)} gone=${await typeOf(gone.targetId)}`);
    for (const [who, s] of [["holder", holder], ["observer", observer]] as const) {
      const rows = (await s.json("list_leases")).leases as Row[];
      const stale = (id: string) => rows.find((r) => r.targetId === id)?.stale;
      check(`${tag}: ${who} reads the hidden tab's lease as live`, stale(hidden.targetId) === false, `stale=${stale(hidden.targetId)}`);
      check(`${tag}: ${who} reads the visible tab's lease as live`, stale(visible.targetId) === false, `stale=${stale(visible.targetId)}`);
      check(`${tag}: ${who} reads the closed tab's lease as target-gone`, stale(gone.targetId) === "target-gone", `stale=${stale(gone.targetId)}`);
    }
    const take = await observer.call("claim_page", { target: hidden.targetId });
    check(`${tag}: the observer cannot take over the held hidden tab`, take.isError && /leased by/.test(take.text), take.text.slice(0, 120));
    await observer.json("list_pages");
    const still = await holder.call("evaluate_script", { target: hidden.targetId, lease: hidden.lease, expression: "document.title" });
    check(`${tag}: the holder still drives the hidden tab afterwards`, !still.isError && still.text.includes("hidden"), still.text.slice(0, 120));
    const origin = ((await observer.json("list_pages", { all: true })).pages as Array<{ id: string; origin: string }>).find((p) => p.id === hidden.targetId)?.origin;
    check(`${tag}: the hidden tab keeps its creation record`, origin === "agent", `origin=${origin}`);
  } finally {
    await observer.client.close().catch(() => undefined);
    await holder.client.close().catch(() => undefined);
  }
}
console.log(failed ? `${failed} check(s) FAILED` : "all checks passed");
process.exit(failed ? 1 : 0);
