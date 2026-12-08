/** Live controls for close_page through stdio MCP, call_tool, and the CLI.
 * Run via guarded-close-smoke.sh, which owns and cleans up the test browser. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { BASE, CdpConnection, listTargets, openBrowser, openPage } from "../src/client.ts";
import { TOOLS } from "../src/index.ts";
import { readLease, withLeaseScope } from "../src/leases.ts";

declare const Bun: {
  serve(opts: { hostname: string; port: number; fetch(req: Request): Response }): { port: number; stop(): void };
};

assert.match(BASE, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.notEqual(new URL(BASE).port, "9222");
assert.ok(process.env.CDP_ARTIFACT_DIR && process.env.CDP_STATE_DIR, "Run via guarded-close-smoke.sh");
const fixture = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) => {
    const route = new URL(req.url).pathname;
    const handler = route === "/dirty"
      ? "event.preventDefault(); event.returnValue = '';"
      : route === "/slow-unload"
      ? "testUnload('entered'); const stop = Date.now() + 6000; while (Date.now() < stop) {}"
      : route === "/slow-cancel" ? "const stop = Date.now() + 4500; while (Date.now() < stop) {} event.preventDefault();" : "";
    const script = handler ? `addEventListener('beforeunload', event => { ${handler} });` : "";
    return new Response(`<p>Guarded close fixture</p><input id="draft"><script>
      document.querySelector('input').addEventListener('input', event => window.trustedInput = event.isTrusted);
      ${script}
      </script>`, { headers: { "content-type": "text/html" } });
  },
});

const client = new Client({ name: "guarded-close-smoke", version: "0.0.0" });
const mcpPath = fileURLToPath(new URL("../src/mcp.ts", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
type Tab = { targetId: string; lease?: string };
type Close = { closed: string; success: boolean; status?: string; reason?: string; leaseReleased?: boolean };
const guarded = { respectBeforeUnload: true };
const tabArgs = (tab: Tab) => ({ target: tab.targetId, ...(tab.lease ? { lease: tab.lease } : {}) });
const present = async (targetId: string) => (await listTargets()).some((target) => target.id === targetId);
const pass = (message: string) => console.log(`PASS ${message}`);

async function rpc(name: string, args: Record<string, unknown>, connection = client) {
  const res = await connection.callTool({ name, arguments: args });
  const body = res as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: body.isError, text: body.content.map((part) => part.text).join("") };
}

async function tool<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const res = await rpc(name, args);
  assert.ok(!res.isError, `${name}: ${res.text}`);
  return JSON.parse(res.text) as T;
}

async function open(path: string, claim = true): Promise<Tab> {
  const tab = await tool<Tab>("new_page", { claim, url: `http://127.0.0.1:${fixture.port}${path}` });
  await tool("wait_for", { ...tabArgs(tab), text: "Guarded close fixture", timeoutMs: 3_000 });
  return tab;
}

const evaluate = <T>(tab: Tab, expression: string) => tool<T>("evaluate_script", { ...tabArgs(tab), expression });

async function dirty(tab: Tab): Promise<void> {
  await tool("click", { ...tabArgs(tab), selector: "#draft" });
  await tool("type_text", { ...tabArgs(tab), selector: "#draft", text: "unsaved draft" });
  assert.deepEqual(
    await evaluate(tab, "[document.querySelector('input').value, navigator.userActivation.hasBeenActive, window.trustedInput]"),
    ["unsaved draft", true, true],
  );
}

async function keepsLease(tab: Tab, nonce: string | undefined): Promise<void> {
  assert.ok(nonce, "fixture did not have a live lease before attempting close");
  assert.equal((await readLease("chrome", tab.targetId))?.nonce, nonce);
}

async function closeWithLateAlert(answerBeforeDeadline: boolean): Promise<void> {
  const tab = await open("/clean");
  const observer = (await openPage(tab.targetId, { lease: tab.lease })).conn;
  const originalSend = CdpConnection.prototype.send;
  try {
    await observer.send("Page.enable");
    const shown = observer.waitFor("Page.javascriptDialogOpening", undefined, 3_000);
    const alertShown = Promise.withResolvers<void>();
    const allowDispatch = Promise.withResolvers<void>();
    CdpConnection.prototype.send = async function<T>(method: string, params?: Record<string, unknown>, options?: { timeoutMs?: number; sessionId?: string }) {
      if (method !== "Page.close") return originalSend.call(this, method, params, options) as Promise<T>;
      await observer.send("Runtime.evaluate", { expression: "setTimeout(() => alert('late dialog'), 0)" });
      await shown;
      alertShown.resolve();
      if (answerBeforeDeadline) await allowDispatch.promise;
      return originalSend.call(this, method, params, options) as Promise<T>;
    };
    let finished = false;
    const pending = withLeaseScope(tab.lease, () => TOOLS.close_page({ ...tabArgs(tab), ...guarded }))
      .then((result) => result as Close)
      .finally(() => { finished = true; });
    await Promise.race([alertShown.promise, pending]);
    if (answerBeforeDeadline) {
      await delay(150);
      const returnedEarly = finished;
      await observer.send("Page.handleJavaScriptDialog", { accept: false });
      allowDispatch.resolve();
      const result = await pending;
      assert.equal(returnedEarly, false, "the close returned before anyone answered the late alert");
      assert.ok(result.success || result.status === "unconfirmed", JSON.stringify(result));
      if (result.success) assert.equal(await present(tab.targetId), false);
      pass("late alert answered before the deadline reconciles without returning a stale dialog");
    } else {
      const result = await pending;
      assert.equal(result.success, true, JSON.stringify(result));
      assert.equal(await present(tab.targetId), false);
      assert.equal(await readLease("chrome", tab.targetId), undefined);
      pass("late alert followed by exact target destruction confirms close and releases its lease");
    }
  } finally {
    CdpConnection.prototype.send = originalSend;
    observer.close();
    if (await present(tab.targetId)) {
      // The target can disappear between listing and force-close after Page.close.
      await tool("close_page", tabArgs(tab)).catch(async (error: unknown) => {
        if (await present(tab.targetId)) throw error;
      });
    }
  }
}

try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [mcpPath], env }));
  const schema = (await client.listTools()).tools.find((tool) => tool.name === "close_page")?.inputSchema;
  assert.equal((schema?.properties?.respectBeforeUnload as { type: string } | undefined)?.type, "boolean");
  pass("direct MCP advertises the boolean");

  const clean = await open("/clean");
  const history = await evaluate<[number, string]>(clean, "(() => { history.pushState({}, '', '#second'); return [history.length, document.visibilityState]; })()");
  assert.ok(history[0] >= 2);
  assert.equal(history[1], "hidden");
  assert.deepEqual(await tool("close_page", { ...tabArgs(clean), ...guarded }), {
    closed: clean.targetId, success: true, leaseReleased: true,
  });
  assert.equal(await present(clean.targetId), false);
  assert.equal(await readLease("chrome", clean.targetId), undefined);
  pass("direct MCP closes the clean background tab with multiple entries and releases its lease after destruction");

  const protectedTab = await open("/dirty");
  await dirty(protectedTab);
  const nonce = (await readLease("chrome", protectedTab.targetId))?.nonce;
  const denied = await rpc("close_page", { target: protectedTab.targetId, lease: clean.lease, ...guarded });
  assert.ok(denied.isError);
  assert.match(denied.text, /lease token.*target/i);
  assert.equal(await present(protectedTab.targetId), true);
  await keepsLease(protectedTab, nonce);
  pass("wrong lease leaves the tab and the original lease");

  const refused = await tool<Close>("call_tool", { name: "close_page", arguments: { ...tabArgs(protectedTab), ...guarded } });
  assert.equal(refused.success, false);
  assert.equal(refused.status, "canceled");
  assert.equal(refused.leaseReleased, false);
  assert.equal(await present(protectedTab.targetId), true);
  assert.equal(await evaluate(protectedTab, "document.querySelector('input').value"), "unsaved draft");
  await keepsLease(protectedTab, nonce);
  pass("call_tool dismisses beforeunload and leaves the exact tab usable with its trusted input and lease");

  const competing = await Promise.all([1, 2].map(() => tool<Close>("close_page", { ...tabArgs(protectedTab), ...guarded })));
  assert.ok(competing.some(({ status }) => status === "canceled"));
  assert.ok(competing.every(({ status }) => status === "canceled" || status === "unconfirmed"), JSON.stringify(competing));
  assert.equal(await present(protectedTab.targetId), true);
  await keepsLease(protectedTab, nonce);
  pass("overlapping guarded closes reconcile after the same beforeunload prompt is answered");

  assert.deepEqual(await tool("close_page", tabArgs(protectedTab)), {
    closed: protectedTab.targetId, success: true, leaseReleased: true,
  });
  // A plain close answers when Chrome has accepted it, which can be just before the tab is gone.
  for (let i = 0; i < 40 && await present(protectedTab.targetId); i++) await delay(50);
  assert.equal(await present(protectedTab.targetId), false);
  assert.equal(await readLease("chrome", protectedTab.targetId), undefined);
  pass("omitting the option force-closes the same dirty tab and releases its lease");

  const gone = await rpc("close_page", { target: protectedTab.targetId, ...guarded });
  assert.ok(gone.isError);
  assert.match(gone.text, /no target with id/);
  assert.equal(await present(protectedTab.targetId), false);
  pass("an already-gone target is reported as missing");

  const cliTab = await open("/dirty", false);
  await dirty(cliTab);
  const cli = JSON.parse(execFileSync(process.execPath, [
    cliPath, "close_page", "--target", cliTab.targetId, "--respectBeforeUnload=true",
  ], { encoding: "utf8", timeout: 8_000 })) as Close;
  assert.equal(cli.status, "canceled");
  assert.equal(await evaluate(cliTab, "document.querySelector('input').value"), "unsaved draft");
  pass("CLI boolean flag preserves a dirty tab and leaves it responsive");
  const typo = { ...tabArgs(cliTab), respectBeforeunload: true };
  for (const [name, args] of [
    ["close_page", typo],
    ["call_tool", { name: "close_page", arguments: typo }],
    ["call_tool", { name: "close_page", arguments: tabArgs(cliTab), respectBeforeUnload: true }],
  ] as const) {
    const invalid = await rpc(name, args);
    assert.ok(invalid.isError);
    assert.match(invalid.text, /unknown argument.*respectBeforeUnload/i);
    assert.match(invalid.text, /respectBeforeUnload/);
  }
  await assert.rejects(
    async () => TOOLS.close_page(typo as Parameters<typeof TOOLS.close_page>[0]),
    /unknown argument.*respectBeforeUnload/,
  );
  for (const extra of ["--respectBeforeunload=true", "respectBeforeUnload=true"]) {
    const invalid = spawnSync(process.execPath, [cliPath, "close_page", "--target", cliTab.targetId, extra], { encoding: "utf8", timeout: 4_000 });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /respectBeforeUnload/);
  }
  assert.equal(await present(cliTab.targetId), true);
  pass("direct MCP, call_tool, CLI and library reject unknown arguments and name respectBeforeUnload");
  await tool("close_page", tabArgs(cliTab));
  await closeWithLateAlert(false);
  await closeWithLateAlert(true);

  const modal = await open("/clean");
  const modalNonce = (await readLease("chrome", modal.targetId))?.nonce;
  const hung = await open("/clean");
  const hungNonce = (await readLease("chrome", hung.targetId))?.nonce;
  // openPage passes the token explicitly in this process (the MCP process owns it).
  const modalPage = (await openPage(modal.targetId, { lease: modal.lease })).conn;
  try {
    await modalPage.send("Page.enable");
    const opening = modalPage.waitFor("Page.javascriptDialogOpening", undefined, 3_000);
    await modalPage.send("Runtime.evaluate", { expression: "setTimeout(() => alert('existing dialog'), 0)" });
    await opening;
    const refused = await tool<Close>("close_page", { ...tabArgs(modal), ...guarded });
    assert.equal(refused.success, false);
    assert.match(refused.reason ?? "", /dialog/i);
    assert.equal(await present(modal.targetId), true);
    await keepsLease(modal, modalNonce);
    // Dismiss from the original observer. If the tool handled it, this throws.
    await modalPage.send("Page.handleJavaScriptDialog", { accept: false });
    assert.equal(await evaluate(modal, "1 + 1"), 2);
    pass("already-open alert survives guarded close and remains answerable on its original session");
  } finally {
    modalPage.close();
  }

  const hungPage = (await openPage(hung.targetId, { lease: hung.lease })).conn;
  try {
    await hungPage.send("Runtime.enable");
    await hungPage.send("Runtime.addBinding", { name: "testHung" });
    const entered = hungPage.waitFor("Runtime.bindingCalled", undefined, 3_000);
    await hungPage.send("Runtime.evaluate", {
      expression: "setTimeout(() => { testHung('entered'); const stop = Date.now() + 2500; while (Date.now() < stop) {} }, 0)",
    });
    await entered;
    const started = performance.now();
    const refused = await tool<Close>("close_page", { ...tabArgs(hung), ...guarded });
    assert.equal(refused.status, "not-requested");
    assert.match(refused.reason ?? "", /unresponsive/);
    assert.ok(performance.now() - started < 2_500);
    assert.equal(await present(hung.targetId), true);
    await keepsLease(hung, hungNonce);
    assert.equal(await evaluate(hung, "2 + 2"), 4);
    assert.equal(await present(hung.targetId), true);
    pass("hung renderer is refused before Page.close and remains open after it recovers");
  } finally {
    hungPage.close();
  }

  const slow = await open("/slow-unload");
  await dirty(slow);
  const slowNonce = (await readLease("chrome", slow.targetId))?.nonce;
  const browser = await openBrowser();
  await browser.send("Target.setDiscoverTargets", { discover: true });
  const { browserContextId } = await browser.send<{ browserContextId: string }>("Target.createBrowserContext");
  const unrelated = await browser.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId });
  const slowObserver = (await openPage(slow.targetId, { lease: slow.lease })).conn;
  let result: Close;
  try {
    await slowObserver.send("Runtime.enable");
    await slowObserver.send("Runtime.addBinding", { name: "testUnload" });
    const entered = slowObserver.waitFor("Runtime.bindingCalled", undefined, 3_000);
    const pending = tool<Close>("close_page", { ...tabArgs(slow), ...guarded });
    await entered;
    const destroyed = browser.waitFor("Target.targetDestroyed", (event) => event.targetId === unrelated.targetId, 2_500);
    await browser.send("Target.closeTarget", unrelated);
    await destroyed;
    result = await pending;
  } finally {
    slowObserver.close();
    await browser.send("Target.disposeBrowserContext", { browserContextId }).finally(() => browser.close());
  }
  assert.equal(result.success, false, JSON.stringify(result));
  assert.equal(result.status, "unconfirmed");
  assert.match(result.reason ?? "", /may still finish/);
  assert.equal(await present(slow.targetId), true);
  await keepsLease(slow, slowNonce);
  pass("unrelated destruction cannot confirm the slow close; deadline leaves the exact target and lease present");

  for (let attempt = 0; attempt < 50 && await present(slow.targetId); attempt++) await delay(100);
  assert.equal(await present(slow.targetId), false);
  const recheck = await rpc("close_page", { ...tabArgs(slow), ...guarded });
  assert.ok(recheck.isError);
  assert.match(recheck.text, /no target with id/);
  pass("Chromium completes the same close later and a repeat reports the target missing");

  const slowCancel = await open("/slow-cancel");
  await dirty(slowCancel);
  const slowCancelNonce = (await readLease("chrome", slowCancel.targetId))?.nonce;
  const slowCancelResult = await tool<Close>("close_page", { ...tabArgs(slowCancel), ...guarded });
  assert.equal(slowCancelResult.status, "unconfirmed");
  assert.equal(await present(slowCancel.targetId), true);
  await delay(2_500);
  assert.equal(await present(slowCancel.targetId), true);
  await keepsLease(slowCancel, slowCancelNonce);
  pass("a slow handler can prevent the close after the tool returns unconfirmed");
  await tool("close_page", tabArgs(slowCancel));

  const firefoxEndpoint = `ws://127.0.0.1:${fixture.port}/not-a-bidi-endpoint`;
  const firefox = new Client({ name: "guarded-close-firefox-smoke", version: "0.0.0" });
  try {
    await firefox.connect(new StdioClientTransport({
      command: process.execPath, args: [mcpPath, "--browser", "firefox", "--connect", firefoxEndpoint], env,
    }));
    for (const [name, args] of [
      ["close_page", { target: "active", ...guarded }],
      ["call_tool", { name: "close_page", arguments: { target: "active", ...guarded } }],
    ] as const) {
      const refusal = await rpc(name, args, firefox);
      assert.ok(refusal.isError);
      assert.match(refusal.text, /respectBeforeUnload is not supported on Firefox/);
    }
    const refusal = spawnSync(process.execPath, [
      cliPath, "--browser", "firefox", "--connect", firefoxEndpoint, "close_page", "--target", "active", "--respectBeforeUnload",
    ], { encoding: "utf8", timeout: 3_000 });
    assert.equal(refusal.status, 1);
    assert.match(refusal.stderr, /respectBeforeUnload is not supported on Firefox/);
    pass("Firefox direct MCP, call_tool and CLI reject the option before opening a BiDi session");
  } finally {
    await firefox.close();
  }

  const versionBrowser = await openBrowser();
  try {
    const version = await versionBrowser.send<{ product: string }>("Browser.getVersion");
    console.log(`Browser ${version.product}`);
  } finally {
    versionBrowser.close();
  }
} finally {
  await client.close();
  fixture.stop();
}
