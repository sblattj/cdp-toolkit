/** A tab somebody used must never close through close_page {ifUntouched}, however the use happened.
 * Uses only the tools, so it also runs against an older checkout.
 * Run with: CHROME_BIN=... bash test/guarded-close-smoke.sh untouched-close-used-smoke */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, realpathSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { BASE, listTargets, openBrowser } from "../src/client.ts";

declare const Bun: {
  serve(opts: { hostname: string; port: number; fetch(req: Request): Response }): { port: number; stop(force?: boolean): void };
};

assert.notEqual(new URL(BASE).port, "9222");
const DIR = process.env.CDP_ARTIFACT_DIR;
assert.ok(DIR && process.env.CDP_STATE_DIR, "Run via guarded-close-smoke.sh");

const html = (body: string) => `<!doctype html><title>ready</title>${body}<script>window.draft = ""</script>`;
let port = 0;
const bodies: Record<string, () => string> = {
  app: () => html("<input id=i>"),
  framed: () => html(`<iframe src="http://localhost:${port}/child"></iframe>
    <script>onmessage = (e) => { draft = e.data; document.querySelector("iframe")?.remove(); }</script>`),
  child: () => html("child"),
  worker: () => html(`<script>navigator.serviceWorker.register("/sw.js");
    navigator.serviceWorker.onmessage = (e) => { draft = e.data; }; navigator.serviceWorker.startMessages()</script>`),
};
const fixture = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname.slice(1);
    return path === "sw.js"
      ? new Response("self.x = 1", { headers: { "content-type": "text/javascript" } })
      : new Response((bodies[path] ?? bodies.app!)(), { headers: { "content-type": "text/html" } });
  },
});
port = fixture.port;
const at = (name: string) => `http://127.0.0.1:${port}/${name}`;

type Closed = { success: boolean; status?: string; reason?: string };
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
const path = (file: string) => fileURLToPath(new URL(`../src/${file}`, import.meta.url));
async function connect(extra: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: "untouched-close-used-smoke", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path("mcp.ts")], env: { ...env, ...extra } }));
  return client;
}
let client = await connect();
async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
  if (res.isError) throw new Error(res.content[0]!.text);
  return JSON.parse(res.content[0]!.text) as T;
}
/** Another process of this toolkit. */
function cli(args: string[], extra: Record<string, string> = {}, prefix: string[] = []) {
  const [command, ...rest] = [...prefix, process.execPath, path("cli.ts"), ...args];
  const r = spawnSync(command!, rest, { env: { ...env, ...extra }, encoding: "utf8", timeout: 20_000 });
  return { status: r.status, text: (r.stdout + r.stderr).trim() };
}
const DRAFT = ["evaluate_script", "--expression", "window.draft = 'x'", "--target"];
/** The browser sometimes reports "reload" for a new tab, which keeps it. Such a tab can't serve as an unused one. */
const open = async (name = "app") => {
  for (let retry = 1; ; retry++) {
    const { targetId } = await call<{ targetId: string }>("new_page", { url: at(name) });
    await delay(600);
    const { entries } = await raw(targetId, (send) => send<{ entries: Array<{ transitionType?: string }> }>("Page.getNavigationHistory"));
    if (entries[0]?.transitionType !== "reload") return targetId;
    assert.ok(retry <= 5, "every new tab reads as reloaded");
    console.log(`RETRY ${retry} the new tab reads as reloaded`);
    await call("close_page", { target: targetId });
  }
};
async function raw<T>(id: string, fn: (send: <R>(method: string, params?: Record<string, unknown>) => Promise<R>) => Promise<T>): Promise<T> {
  const conn = await openBrowser();
  try {
    const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId: id, flatten: true });
    return await fn((method, params = {}) => conn.send(method, params, { sessionId }));
  } finally {
    conn.close();
  }
}
const read = (id: string, expression: string) => raw(id, async (send) =>
  (await send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression, returnByValue: true })).result.value);
const alive = async (id: string) => (await listTargets()).some((t) => t.id === id);
const activate = async (id: string) => {
  const conn = await openBrowser();
  await conn.send("Target.activateTarget", { targetId: id });
  conn.close();
  await delay(400);
};

/** Inspect and close, again while the machine is only too busy to answer. */
async function tryClose(id: string): Promise<Closed> {
  let res: Closed = { success: false, reason: "no inspection finished" };
  for (let i = 0; i < 8; i++) {
    const { documentId } = await call<{ documentId: string | null }>("inspect_page_close_state", { target: id });
    if (documentId) {
      res = await call<Closed>("close_page", { target: id, ifUntouched: documentId });
      if (res.success || !/^(Could not be determined|The last check|Whether the tab|The first document in)/.test(res.reason ?? "")) return res;
    }
    console.log(`RETRY ${i + 1}: ${res.reason}`);
    await delay(250);
  }
  return res;
}
const failures: string[] = [];
async function verdict(what: string, id: string, want: "kept" | "closed", reason = /./): Promise<void> {
  const res = await tryClose(id);
  const open = await alive(id);
  const ok = want === "closed" ? res.success && !open : !res.success && open && reason.test(res.reason ?? "");
  console.log(`${ok ? "PASS" : "FAIL"} ${open ? "kept" : "CLOSED"}: ${what} | ${JSON.stringify(res)}`);
  if (!ok) failures.push(what);
  if (open) await call("close_page", { target: id });
}
function check(what: string, ok: boolean, detail: unknown): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${ok ? "" : ` | ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push(what);
}

const USED = /tool that may change/;
const MOVED = /navigated since|exactly one history|opened by another page/;
const cases: Record<string, () => Promise<void>> = {
  async control() {
    await verdict("control, nobody used it", await open(), "closed");
  },

  // 1. A use before the record exists.
  async "use while the tab is being created"() {
    if (process.platform !== "darwin") return console.log("SKIP the wait for the front app exists only on macOS; test/page-touch.test.ts covers the order");
    const bin = join(DIR!, "..", "fakebin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "lsappinfo"), `#!/bin/sh\ncase "$1" in front) echo "ASN:0x0-0x1:";; *) echo '"pid"=1';; esac\n`, { mode: 0o755 });
    const url = at("app?race");
    const opener = spawn(process.execPath, [path("cli.ts"), "new_page", "--url", url],
      { env: { ...env, PATH: `${bin}${delimiter}${env.PATH}`, CDP_RESTORE_FRONT_APP: "1" } });
    const done = new Promise((resolve) => opener.on("exit", resolve));
    let id: string | undefined;
    for (let i = 0; i < 1000 && !id; i++) {
      id = (await listTargets()).find((t) => t.url === url && t.title === "ready")?.id;
      if (!id) await delay(2);
    }
    assert.ok(id, "the tab appeared");
    const early = !readdirSync(DIR!, { recursive: true }).some((f) => String(f).endsWith(`${id}.json`));
    await call("evaluate_script", { target: id, expression: "window.draft = 'x'" });
    await done;
    check("the use came before the record", early, { early });
    await verdict("use while the tab is being created", id, "kept", USED);
  },

  // 2. A mark that cannot be written: the tool must not run, or the tab must stay.
  async "record and directory read-only"() {
    if (process.getuid?.() === 0) return console.log("SKIP file modes do not bind root");
    const id = await open();
    const dirs = [DIR!, ...readdirSync(DIR!, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(DIR!, e.name))];
    const records = dirs.flatMap((dir) => readdirSync(dir).filter((f) => f.startsWith("origin-") && f.includes(id)).map((f) => join(dir, f)));
    assert.ok(records.length, "the record exists");
    for (const f of records) chmodSync(f, 0o400);
    for (const d of dirs) chmodSync(d, 0o500);
    const r = cli([...DRAFT, id]);
    for (const d of dirs) chmodSync(d, 0o700);
    for (const f of records) chmodSync(f, 0o600);
    await refusedOrKept("record and directory read-only", id, r);
  },
  async "process that may not write there"() {
    if (process.platform !== "darwin") return console.log("SKIP sandbox-exec exists only on macOS");
    const id = await open();
    const profile = `(version 1)(allow default)(deny file-write* (subpath "${realpathSync(DIR!)}"))`;
    await refusedOrKept("process that may not write there", id, cli([...DRAFT, id], {}, ["/usr/bin/sandbox-exec", "-p", profile]));
  },
  async "record unreadable during the use"() {
    if (process.getuid?.() === 0) return console.log("SKIP file modes do not bind root");
    const id = await open();
    const file = String(readdirSync(DIR!, { recursive: true }).find((f) => String(f).endsWith(`${id}.json`)));
    chmodSync(join(DIR!, file), 0o000);
    const r = cli([...DRAFT, id]);
    chmodSync(join(DIR!, file), 0o600);
    await refusedOrKept("record unreadable during the use", id, r);
  },

  // 3. The same browser under another name.
  async "another endpoint name"() {
    const id = await open();
    const r = cli([...DRAFT, `endpoint:web/${id}`], { CDP_BASE: "http://127.0.0.1:1", CDP_ENDPOINTS: `web=${BASE}` });
    assert.equal(await read(id, "draft"), "x", r.text);
    await verdict("another endpoint name", id, "kept", USED);
  },

  // 4. Frames and workers.
  async "code in a frame that then went away"() {
    const bystander = await open();
    const id = await open("framed");
    const frame = (await listTargets()).find((t) => t.type === "iframe" && t.url.includes("/child"));
    assert.ok(frame, "the frame is its own target");
    await call("evaluate_script", { target: frame.id, expression: "parent.postMessage('x', '*')" });
    await delay(300);
    assert.equal(await read(id, "draft + document.querySelectorAll('iframe').length"), "x0");
    await verdict("code in a frame that then went away", id, "kept", USED);
    await verdict("control, another tab while that frame was used", bystander, "closed");
  },
  async "code in the page's service worker"() {
    const id = await open("worker");
    await call("evaluate_script", {
      target: `worker:127.0.0.1:${port}/sw.js`,
      expression: "clients.matchAll({ includeUncontrolled: true }).then((all) => all.forEach((c) => c.postMessage('x')))",
    });
    await delay(300);
    assert.equal(await read(id, "draft"), "x");
    await verdict("code in the page's service worker", id, "kept", USED);
  },

  // 5. A person's use, then another document.
  async "person used it, then navigate_page reloaded it"() {
    const id = await personUsed();
    await call("navigate_page", { target: id, reload: true });
    await delay(500);
    assert.equal(await read(id, "sessionStorage.draft"), "typed");
    await verdict("person used it, then navigate_page reloaded it", id, "kept", USED);
  },
  async "person used it, then the page replaced itself"() {
    const id = await personUsed();
    await read(id, "setTimeout(() => location.replace('/two'), 50); 0");
    // A background tab's timers can be held back for a second or more.
    const replaced = async () => (await read(id, "document.readyState + location.pathname").catch(String)) === "complete/two";
    for (let i = 0; i < 100 && !(await replaced()); i++) await delay(100);
    assert.ok(await replaced(), "the page replaced itself");
    assert.equal(await read(id, "sessionStorage.draft"), "typed");
    await verdict("person used it, then the page replaced itself", id, "kept", MOVED);
  },
  async "second document used, then back to the first"() {
    const id = await open();
    const shows = async (want: string) => {
      const expression = "document.readyState + location.pathname + (sessionStorage.draft ?? '') + ' entries ' + history.length";
      let seen: unknown;
      for (let i = 0; i < 100; i++, await delay(100)) if ((seen = await read(id, expression).catch(String)) === want) return;
      assert.equal(seen, want);
    };
    await shows("complete/app entries 1");
    await read(id, "setTimeout(() => { location.href = '/two' }, 50); 0");
    await shows("complete/two entries 2");
    await read(id, "sessionStorage.draft = 'typed'; setTimeout(() => history.back(), 50); 0");
    await shows("complete/apptyped entries 2");
    await verdict("second document used, then back to the first", id, "kept", MOVED);
  },

  // 6. A temp cleanup can take any of the toolkit's files and leave the others.
  async "one of its files was cleaned up"() {
    const filesOf = (id: string) => readdirSync(DIR!).filter((f) => f.includes(id)).sort();
    const lose = async (what: string, use: boolean) => {
      for (let i = 0, count = 1; i < count; i++) {
        const id = await open();
        if (use) await call("evaluate_script", { target: id, expression: "window.draft = 'x'" });
        const files = filesOf(id);
        count = files.length;
        assert.ok(count, "the tab has files");
        const old = new Date(Date.now() - 4 * 86_400_000);
        for (const f of files) utimesSync(join(DIR!, f), old, old);
        await call("list_pages");
        unlinkSync(join(DIR!, files[i]!));
        await verdict(`${what}, then only ${files[i]!.replace(id, "<id>")} was lost`, id, "kept");
      }
    };
    await lose("used", true);
    await lose("not used", false);
    const id = await open();
    for (const f of filesOf(id)) utimesSync(join(DIR!, f), new Date(Date.now() - 4 * 86_400_000), new Date(Date.now() - 4 * 86_400_000));
    await verdict("control, old files and none lost", id, "closed");
  },

  async "released to stay open"() {
    const { targetId: id, lease } = await call<{ targetId: string; lease: string }>("new_page", { url: at("app"), claim: true });
    await delay(600);
    await call("release_page", { lease, close: false });
    await verdict("released to stay open", id, "kept", /released to stay open/);
    const unclaimed = await open();
    await call("release_page", { target: unclaimed, close: false });
    await verdict("released to stay open, without a lease", unclaimed, "kept");
  },
  async "tab groups on"() {
    await client.close();
    client = await connect({ CDP_TAB_GROUPS: "1" });
    const first = await open();
    await open(); // grouping this one must not count as use of the first
    await verdict("control, tab groups on", first, "closed");
  },
};

async function refusedOrKept(what: string, id: string, r: { status: number | null; text: string }): Promise<void> {
  const draft = await read(id, "draft");
  console.log(`note ${what}: exit ${r.status}, draft=${JSON.stringify(draft)}, ${r.text.slice(0, 260)}`);
  if (draft === "x") return verdict(what, id, "kept", USED);
  check(`refused: ${what}`, r.status !== 0 && /Not run: .*(touched|unused)-.*Make .* writable/s.test(r.text), r);
  await verdict(`control after "${what}", the tool never ran`, id, "closed");
}

async function personUsed(): Promise<string> {
  const id = await open();
  await activate(id);
  await raw(id, async (send) => {
    for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: 5, y: 5, button: "left", clickCount: 1 });
    await send("Runtime.evaluate", { expression: "sessionStorage.draft = 'typed'" });
  });
  await activate(await open());
  return id;
}

try {
  await call("list_tab_groups", { includeUngrouped: true }); // installs the helper
  await call("close_page", { target: await open() }); // a fresh browser can take seconds for its first tabs
  await call("close_page", { target: await open() });
  const only = process.env.ONLY?.split(";"); // case names contain commas
  for (const name of only ?? []) assert.ok(name in cases, `ONLY names no case: ${name}`);
  for (const [name, run] of Object.entries(cases)) {
    if (only && !only.includes(name)) continue;
    await run().catch((error: Error) => {
      console.log(`ERROR ${name}: ${error.message.slice(0, 300)}`);
      failures.push(name);
    });
  }
} finally {
  await client.close();
  fixture.stop(true);
}
assert.deepEqual(failures, []);
console.log("ALL PASS");
