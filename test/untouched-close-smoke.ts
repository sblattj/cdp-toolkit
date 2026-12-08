/** Run with: CHROME_BIN=... bash test/guarded-close-smoke.sh untouched-close-smoke */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { BASE, listTargets, openBrowser } from "../src/client.ts";
import { TOOLS } from "../src/index.ts";
import { isUnused } from "../src/useMarks.ts";

declare const Bun: {
  serve(opts: { hostname: string; port: number; fetch(req: Request): Response | Promise<Response> }): { port: number; stop(): void };
};

assert.match(BASE, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.notEqual(new URL(BASE).port, "9222");
assert.ok(process.env.CDP_ARTIFACT_DIR && process.env.CDP_STATE_DIR, "Run via guarded-close-smoke.sh");

// A controlled input: the page copies every edit into the default, so the form check alone misses it.
const APP = `<!doctype html><title>app</title><input id=i><button id=b>b</button><input id=f type=file><script>
  i.oninput = () => i.setAttribute("value", i.value); addEventListener("beforeunload", () => {});</script>`;
const pages: Record<string, string> = {
  app: APP,
  prefilled: "<!doctype html><input value=text>",
  editor: "<!doctype html><div contenteditable>x</div>",
  frame: "<!doctype html><iframe src=/app></iframe>",
  post: "<!doctype html><form id=f method=post action=/result></form><script>f.submit()</script>",
  moved: "<!doctype html><script>location.replace('/app')</script>",
};
const fixture = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch: (req) => new Response(pages[new URL(req.url).pathname.slice(1)] ?? APP, { headers: { "content-type": "text/html" } }),
});
const at = (name: string) => `http://127.0.0.1:${fixture.port}/${name}`;

type Closed = { closed: string; success: boolean; status?: string; reason?: string };
const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
const server = fileURLToPath(new URL("../src/mcp.ts", import.meta.url));
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const client = new Client({ name: "untouched-close-smoke", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env }));
async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
  if (res.isError) throw new Error(res.content[0]!.text);
  return JSON.parse(res.content[0]!.text) as T;
}
const NOT_READ = /^(Could not be determined|Whether the tab is active could not|The first document in the tab is not recorded yet)/;
const pass = (what: string) => console.log(`PASS ${what}`);
const alive = async (id: string) => (await listTargets()).some((t) => t.id === id);
/** The browser sometimes reports "reload" for a new tab, which keeps it. Such a tab can't serve as an unused one. */
const open = async (name = "app") => {
  for (let retry = 1; ; retry++) {
    const { targetId } = await call<{ targetId: string }>("new_page", { url: at(name) });
    await delay(300);
    const { entries } = await withRaw(targetId, (send) => send<{ entries: Array<{ transitionType?: string }> }>("Page.getNavigationHistory"));
    if (entries[0]?.transitionType !== "reload") return targetId;
    assert.ok(retry <= 5, "every new tab reads as reloaded");
    console.log(`RETRY ${retry} the new tab reads as reloaded`);
    await call("close_page", { target: targetId });
  }
};
const inspect = async (target: string) => {
  for (let retry = 1; ; retry++) {
    const { documentId, unknown } = await call<{ documentId: string | null; unknown: unknown[] }>("inspect_page_close_state", { target });
    if (documentId !== null) return documentId;
    assert.ok(retry <= 3, `inspection: ${JSON.stringify(unknown)}`);
    console.log(`RETRY ${retry} inspection ran out of time`);
  }
};

async function kept(what: string, id: string, documentId: string, reason: RegExp): Promise<void> {
  let res = await call<Closed>("close_page", { target: id, ifUntouched: documentId });
  for (let retry = 1; retry <= 5 && !res.success && NOT_READ.test(res.reason ?? "") && !reason.test(res.reason ?? ""); retry++) {
    console.log(`RETRY ${retry} ${what}: ${JSON.stringify(res)}`);
    await delay(250);
    res = await call<Closed>("close_page", { target: id, ifUntouched: documentId });
  }
  assert.equal(res.success, false, `${what}: ${JSON.stringify(res)}`);
  assert.equal(res.status, "kept", `${what}: ${JSON.stringify(res)}`);
  assert.match(res.reason ?? "", reason, what);
  assert.ok(await alive(id), `${what}: still open`);
  pass(`kept: ${what} (${res.reason})`);
  await call("close_page", { target: id });
}
type CloseArgs = { target: string; ifUntouched: string };
async function closes(
  what: string, id: string, documentId: string,
  close = (args: CloseArgs) => call<Closed>("close_page", args),
): Promise<void> {
  const args = { target: id, ifUntouched: documentId };
  let res = await close(args);
  // On a busy machine a read can run out of time, which keeps the tab. Only that is retried.
  for (let retry = 1; retry <= 5 && !res.success && NOT_READ.test(res.reason ?? ""); retry++) {
    console.log(`RETRY ${retry} ${what}: ${JSON.stringify(res)}`);
    await delay(250);
    res = await close(args);
  }
  assert.equal(res.success, true, `${what}: ${JSON.stringify(res)}`);
  assert.equal(await alive(id), false, `${what}: gone`);
  pass(`closed: ${what}`);
}

try {
  // No helper yet, so nothing can say which tab is active.
  const early = await open();
  await kept("active tab unknown without the helper", early, await inspect(early), /active/);
  await call("list_tab_groups", { includeUngrouped: true }); // installs the helper

  let documentId: string;
  let id = await open();
  await closes("an untouched scripted page with an unload listener", id, await inspect(id));

  id = await open();
  await call("take_snapshot", { target: id });
  await call("take_screenshot", { target: id });
  await closes("a page that was only read", id, await inspect(id));

  id = await open();
  await call("navigate_page", { target: id, url: at("two") });
  await kept("a page that was navigated", id, await inspect(id), /tool that may change/);

  id = await open();
  documentId = await inspect(id);
  await closes("library call", id, documentId, async (args) => await TOOLS.close_page(args) as Closed);
  id = await open();
  documentId = await inspect(id);
  await closes("CLI call", id, documentId, async (args) =>
    JSON.parse(execFileSync(process.execPath, [cli, "close_page", "--target", args.target, "--ifUntouched", args.ifUntouched], { env, encoding: "utf8" })) as Closed);
  id = await open();
  documentId = await inspect(id);
  await closes("through call_tool", id, documentId, (args) => call<Closed>("call_tool", { name: "close_page", arguments: args }));

  const helper = async () => (await listTargets()).find((t) => t.type === "service_worker" && t.url.startsWith("chrome-extension://"));
  // After Target.closeTarget, Chrome 158 on Linux still listed the worker. The ServiceWorker domain needs a page session.
  const stopHelper = async (pageId: string) => {
    const conn = await openBrowser();
    try {
      const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId: pageId, flatten: true });
      await conn.send("ServiceWorker.enable", {}, { sessionId });
      await conn.send("ServiceWorker.stopAllWorkers", {}, { sessionId });
      for (let i = 0; i < 100 && await helper(); i++) await delay(50);
    } finally {
      conn.close();
    }
  };
  id = await open();
  documentId = await inspect(id);
  assert.ok(await helper(), "the helper runs before it is stopped");
  await stopHelper(id);
  assert.equal(await helper(), undefined, "the helper is asleep");
  const asleep = await call<{ active: unknown }>("inspect_page_close_state", { target: id });
  assert.equal(asleep.active, "unknown", "the inspection alone does not wake it");
  await closes("with the helper asleep at the start", id, documentId);

  const tools: Array<[string, Record<string, unknown>]> = [
    ["click", { selector: "#b" }],
    ["fill", { selector: "#i", value: "typed" }],
    ["type_text", { selector: "#i", text: "typed" }],
    ["press_key", { key: "a" }],
    ["hover", { selector: "#b" }],
    ["upload_file", { selector: "#f", files: [cli] }],
    ["evaluate_script", { expression: "window.draft = 'only in memory'" }],
    ["navigate_page", { url: "javascript:void(window.draft='x')" }],
  ];
  for (const [tool, args] of tools) {
    id = await open();
    const documentId = await inspect(id);
    await call(tool, { target: id, ...args }).catch((error: Error) => console.log(`note ${tool}: ${error.message.slice(0, 120)}`));
    await kept(`after ${tool}`, id, documentId, /tool that may change/);
  }

  id = await open();
  const stale = await inspect(id);
  await withRaw(id, (send) => send("Page.reload"));
  await delay(400);
  await kept("another document", id, stale, /no longer shows/);
  id = await open();
  await kept("a document id that was never this tab's", id, stale, /navigated since/);

  for (const [name, reason] of [["prefilled", /holds text/], ["editor", /editor/], ["frame", /embedded-document/]] as const) {
    id = await open(name);
    await kept(name, id, await inspect(id), reason);
  }

  // A page that leaves at once can be gone before the toolkit's first look, which then records the next
  // document as the first. That is a race, so the record is set to its bad outcome here.
  for (const [name, path] of [["post", "/result"], ["moved", "/app"]] as const) {
    id = await open(name);
    for (let i = 0; i < 40 && !(await listTargets()).some((t) => t.id === id && new URL(t.url).pathname === path); i++) await delay(50);
    documentId = await inspect(id);
    const file = join(process.env.CDP_ARTIFACT_DIR!, `origin-chrome-${id}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), firstDocument: documentId }));
    await kept(`${name}: the page went on by itself`, id, documentId, name === "post" ? /submitted form/ : /another page/);
  }

  // A form result that was reloaded over the debugger no longer reads as one.
  id = await open("post");
  for (let i = 0; i < 40 && !(await listTargets()).some((t) => t.id === id && new URL(t.url).pathname === "/result"); i++) await delay(50);
  const posted = await inspect(id);
  await withRaw(id, (send) => send("Page.reload"));
  for (let i = 0; i < 40 && (documentId = await inspect(id)) === posted; i++) await delay(50);
  assert.notEqual(documentId, posted, "the form result was reloaded");
  const reloaded = join(process.env.CDP_ARTIFACT_DIR!, `origin-chrome-${id}.json`);
  writeFileSync(reloaded, JSON.stringify({ ...JSON.parse(readFileSync(reloaded, "utf8")), firstDocument: documentId }));
  await kept("post: the form result was reloaded", id, documentId, /may have been reloaded/);

  // Another debugger client: no record, so the browser's own signals have to catch it.
  id = await open();
  documentId = await inspect(id);
  await withRaw(id, async (send) => {
    await send("Runtime.evaluate", { expression: "i.focus()" });
    for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "a", text: type === "keyDown" ? "a" : undefined });
    await send("Runtime.evaluate", { expression: "i.value = ''; i.oninput()" });
  });
  assert.equal(await isUnused(id), true);
  await kept("input from another client, field empty again", id, documentId, /on screen or received input/);

  id = await open();
  documentId = await inspect(id);
  await withRaw(id, (send) => send("Runtime.evaluate", { expression: "i.value = 'x'; i.oninput()" }));
  assert.equal(await isUnused(id), true);
  await kept("controlled field filled by another client", id, documentId, /holds text/);

  const browser = await openBrowser();
  id = await open();
  documentId = await inspect(id);
  await browser.send("Target.activateTarget", { targetId: id });
  await delay(300);
  await kept("the active tab", id, documentId, /active tab/);

  id = await open();
  documentId = await inspect(id);
  await browser.send("Target.activateTarget", { targetId: id });
  await delay(300);
  const other = await open();
  await browser.send("Target.activateTarget", { targetId: other });
  await delay(300);
  await kept("a tab that was on screen once", id, documentId, /on screen/);

  const { targetId: foreign } = await browser.send<{ targetId: string }>("Target.createTarget", { url: at("app"), background: true });
  await delay(300);
  await kept("a tab the toolkit did not open", foreign, await inspect(foreign), /no record/);
  browser.close();

  // The page changes after the full inspection and before the close.
  id = await open();
  documentId = await inspect(id);
  const { closeRespectingBeforeUnload } = await import("../src/cdp/guardedClose.ts");
  const { whyKept, whyKeptNow } = await import("../src/cdp/untouchedClose.ts");
  assert.equal(await whyKept(id, documentId), undefined);
  await withRaw(id, (send) => send("Runtime.evaluate", { expression: "i.value = 'late'; i.oninput()" }));
  const late = await closeRespectingBeforeUnload(id, (send) => whyKeptNow(send, id, documentId));
  assert.deepEqual(late, { success: false, status: "kept", reason: "A text field on the page holds text." });
  assert.ok(await alive(id));
  pass("kept: a change between the inspection and the close");

  // The history can't be read, or doesn't say how the page was loaded.
  id = await open();
  documentId = await inspect(id);
  const history: Array<[string, () => Promise<unknown>]> = [
    ["fails", () => Promise.reject(new Error("no history"))],
    ["is empty", async () => ({ entries: [] })],
    ["has no type", async () => ({ entries: [{}] })],
    ["has an unknown type", async () => ({ entries: [{ transitionType: "new_kind" }] })],
  ];
  const withHistory = (read?: () => Promise<unknown>) => closeRespectingBeforeUnload(id, (send) => whyKeptNow(
    (method, params) => (read && method === "Page.getNavigationHistory" ? read() as Promise<never> : send(method, params)), id, documentId));
  for (const [what, read] of history) {
    const res = await withHistory(read);
    assert.equal(res.success ? "closed" : res.status, "kept", `history ${what}: ${JSON.stringify(res)}`);
    assert.ok(await alive(id), `history ${what}: still open`);
    pass(`kept: the history ${what} (${res.success ? "" : res.reason})`);
  }
  assert.deepEqual(await withHistory(), { success: true });
  pass("closed: the same tab with its real history");
} finally {
  await client.close();
  fixture.stop();
}

/** A debugger session that goes around the toolkit's gate, as another client would. */
async function withRaw<T>(targetId: string, fn: (send: <R>(method: string, params?: Record<string, unknown>) => Promise<R>) => Promise<T>): Promise<T> {
  const conn = await openBrowser();
  try {
    const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    return await fn((method, params = {}) => conn.send(method, params, { sessionId }));
  } finally {
    conn.close();
  }
}
