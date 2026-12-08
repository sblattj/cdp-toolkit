/** Run with: CHROME_BIN=... bash test/guarded-close-smoke.sh inspect-page-close-state-smoke */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { TOOLS } from "../src/index.ts";
import { BASE, openBrowser, withPage } from "../src/client.ts";

declare const Bun: {
  serve(opts: { hostname: string; port: number; fetch(req: Request): Response | Promise<Response> }): { port: number; stop(): void };
};

assert.match(BASE, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.notEqual(new URL(BASE).port, "9222");
assert.ok(process.env.CDP_ARTIFACT_DIR && process.env.CDP_STATE_DIR, "Run via guarded-close-smoke.sh");

function interactivePdf(): string {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /NeedAppearances true /DA (/Helv 12 Tf 0 g) /DR << /Font << /Helv 6 0 R >> >> >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /MediaBox [0 0 500 500] /Annots [5 0 R] >>",
    "<< /Length 0 >>\nstream\n\nendstream",
    "<< /Type /Annot /Subtype /Widget /FT /Tx /T (Name) /V () /DA (/Helv 12 Tf 0 g) /Rect [10 400 250 430] /P 3 0 R /F 4 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  return body + `xref\n0 7\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Root 1 0 R /Size 7 >>\nstartxref\n${body.length}\n%%EOF\n`;
}

const fixtures: Record<string, { html: string; blockers: string[] }> = {
  article: { html: "<article><h1>Article</h1><p>Static content</p></article>", blockers: [] },
  search: { html: "<form><input type=search><button>Search</button></form><main><a href=/article>Result</a></main>", blockers: [] },
  form: { html: "<input id=input value=original>", blockers: [] },
  app: { html: '<main id="app"></main><script>document.querySelector("#app").textContent = "Application"</script>', blockers: ["scripted-page"] },
  pdf: { html: "", blockers: ["embedded-document"] },
  shadow: { html: "<section><template shadowrootmode=closed><input value=private></template></section>", blockers: ["author-closed-shadow"] },
  frame: { html: "<iframe src=/article></iframe>", blockers: ["embedded-document"] },
  editor: { html: "<div contenteditable>Draft</div>", blockers: ["editor"] },
  detached: { html: '<script>addEventListener("beforeunload", e => e.preventDefault()); document.currentScript.remove()</script>', blockers: ["unload-listener"] },
};

const limits = [
  "script-history", "workers", "timers", "transfers", "downloads", "isolated-world-unload-listeners",
  "off-dom-media", "web-audio", "edit-context", "form-associated-custom-elements",
];

const fixture = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) => {
    const name = new URL(req.url).pathname.slice(1);
    if (name === "xhtml") return new Response(
      '<h:html xmlns:h="http://www.w3.org/1999/xhtml"><h:head><h:title>Fixture</h:title></h:head><h:body><h:script>void 0</h:script></h:body></h:html>',
      { headers: { "content-type": "application/xhtml+xml" } },
    );
    if (name === "css-editor") return new Response(`<!doctype html>
      <style>.edit { -webkit-user-modify: read-write; }</style><div class=edit>Draft</div>`, {
      headers: { "content-type": "text/html" },
    });
    if (name === "css-plain-editor") return new Response(`<!doctype html>
      <div><template shadowrootmode=open><p style="-webkit-user-modify: read-write-plaintext-only">Draft</p></template></div>`, {
      headers: { "content-type": "text/html" },
    });
    if (name === "controlled") return new Response(`<!doctype html>
      <input value=original><script>document.querySelector('input').oninput = (event) => {
        event.target.defaultValue = event.target.value;
      };</script>`, { headers: { "content-type": "text/html" } });
    if (name === "controls") return new Response(`<!doctype html>
      <input id=text value=original><input id=check type=checkbox><input id=file type=file>
      <input type=radio name=g checked><input type=radio name=g checked>
      <input type=color><input type=range><input type=date value=invalid><input type=number value=invalid>
      <textarea id=textarea>original</textarea>
      <select id=select><option disabled>Unavailable</option><option>Default</option><option>Alternate</option></select>
      <div id=host><template shadowrootmode=open><input id=shadow value=original></template></div>
      <canvas id=canvas width=8 height=8></canvas><video id=media muted playsinline></video>`,
      { headers: { "content-type": "text/html" } },
    );
    if (name === "pdf") return new Response(interactivePdf(), { headers: { "content-type": "application/pdf" } });
    return new Response(`<!doctype html><title>Fixture</title>${fixtures[name]?.html ?? ""}`, {
      headers: { "content-type": "text/html" },
    });
  },
});
const url = (name: string) => `http://127.0.0.1:${fixture.port}/${name}`;
const client = new Client({ name: "inspect-page-close-state-smoke", version: "0.0.0" });
const mcp = fileURLToPath(new URL("../src/mcp.ts", import.meta.url));
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
const INSPECT = "inspect_page_close_state";

type Inspection = {
  targetId: string | null; documentId: string | null; active: boolean | "unknown";
  blockers: string[]; unknown: Array<{ field: string; reason: string }>; notObserved: string[];
};
type Tab = { targetId: string; lease?: string };

async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const res = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
  assert.ok(!res.isError, JSON.stringify(res.content));
  return JSON.parse(res.content.map(({ text }) => text).join("")) as T;
}

async function open(name: string, claim = false): Promise<Tab> {
  const tab = await call<Tab>("new_page", { claim, url: url(name) });
  for (let attempt = 0; attempt < 50; attempt++) {
    const state = await evaluate<[string, string]>(tab, "[location.href, document.readyState]").catch(() => undefined);
    if (state?.[0] === url(name) && state[1] === "complete") return tab;
    await delay(50);
  }
  throw new Error("Fixture did not finish loading: " + name);
}

const inspect = (tab: Tab) => call<Inspection>(INSPECT, { target: tab.targetId, lease: tab.lease });
const evaluate = <T>(tab: Tab, expression: string) => call<T>("evaluate_script", { target: tab.targetId, lease: tab.lease, expression });
const pass = (description: string) => console.log(`PASS ${description}`);
const isolatedVisibility = (tab: Tab) => withPage(tab.targetId, async (conn) => {
  const { frameTree } = await conn.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
  const { executionContextId } = await conn.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: frameTree.frame.id });
  const { result } = await conn.send<{ result: { value: string } }>("Runtime.evaluate", {
    expression: "document.visibilityState", contextId: executionContextId, throwOnSideEffect: true, returnByValue: true,
  });
  return result.value;
});

try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [mcp], env }));
  const article = await open("article");
  const noHelper = await inspect(article);
  assert.ok(noHelper.documentId);
  assert.equal(noHelper.active, "unknown");
  assert.deepEqual(noHelper.unknown.map(({ field }) => field), ["active"], JSON.stringify(noHelper));
  assert.deepEqual(noHelper.blockers, []);
  pass("without a running helper only browser activation is unknown");

  await call("list_tab_groups", { includeUngrouped: true });
  for (const [name, expected] of Object.entries(fixtures)) {
    const tab = name === "article" ? article : await open(name, name === "form");
    const stateExpression = "[document.documentElement.outerHTML, document.querySelector('input')?.value, history.length, document.visibilityState, navigator.userActivation.hasBeenActive, window.scrollY]";
    const before = await evaluate<unknown>(tab, stateExpression);
    const result = await inspect(tab);
    assert.equal(result.targetId, tab.targetId, name);
    assert.ok(result.documentId, name + JSON.stringify(result));
    assert.equal(result.active, false, name + JSON.stringify(result));
    assert.deepEqual(result.blockers, expected.blockers, name + JSON.stringify(result));
    assert.deepEqual(result.unknown, [], name + JSON.stringify(result));
    assert.deepEqual(await evaluate<unknown>(tab, stateExpression), before, name);
    pass(`${name}: ${result.blockers.join(", ") || "no observed blockers"}; state unchanged`);
    if (name === "form") {
      const denied = await client.callTool({ name: INSPECT, arguments: { target: tab.targetId, lease: "invalid" } });
      assert.equal(denied.isError, true);
      assert.match(JSON.stringify(denied), /lease/i);
      const again = await call<Inspection>("call_tool", { name: INSPECT, arguments: { target: tab.targetId, lease: tab.lease } });
      assert.deepEqual(again, result);
      pass("lease enforcement and call_tool use the same inspection");
    }
  }

  for (const name of ["css-editor", "css-plain-editor"]) {
    const tab = await open(name);
    const state = await inspect(tab);
    assert.deepEqual(state.blockers, ["editor"], name + JSON.stringify(state));
    assert.deepEqual(state.unknown, []);
    pass(`${name}: computed CSS editability is observed`);
  }

  const controlled = await open("controlled");
  await call("click", { target: controlled.targetId, selector: "input" });
  await call("type_text", { target: controlled.targetId, selector: "input", text: "draft" });
  assert.equal(await evaluate(controlled, "document.querySelector('input').defaultValue.includes('draft')"), true);
  assert.deepEqual((await inspect(controlled)).blockers, ["scripted-page"]);
  pass("scripted-page remains the only finding when an input handler copies typed text into the default");

  const typo = { target: article.targetId, bogus: 1 };
  for (const [name, args] of [
    [INSPECT, typo],
    ["call_tool", { name: INSPECT, arguments: typo }],
    ["call_tool", { name: INSPECT, arguments: { target: article.targetId }, bogus: 1 }],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /unknown argument.*bogus/);
  }
  await assert.rejects(() => TOOLS.inspect_page_close_state(typo), /unknown argument.*bogus/);
  const badFlag = spawnSync(process.execPath, [cli, INSPECT, "--target", article.targetId, "--bogus=1"], {
    env, encoding: "utf8", timeout: 4_000,
  });
  assert.equal(badFlag.status, 1);
  assert.match(badFlag.stderr, /unknown argument.*bogus/);
  pass("direct MCP, call_tool, CLI and library reject unknown inspection arguments");

  const controls = await open("controls");
  assert.deepEqual((await inspect(controls)).blockers, []);
  for (const [kind, dirty, restore] of [
    ["text", "text.value = 'private draft'", "text.value = text.defaultValue"],
    ["checkbox", "check.checked = true", "check.checked = check.defaultChecked"],
    ["select", "select.selectedIndex = 2", "select.selectedIndex = 1"],
    ["textarea", "textarea.value = 'private draft'", "textarea.value = textarea.defaultValue"],
    ["open shadow text", "host.shadowRoot.querySelector('input').value = 'private draft'", "host.shadowRoot.querySelector('input').value = 'original'"],
    ["file", "const files = new DataTransfer(); files.items.add(new File(['contents'], 'private.txt')); file.files = files.files", "file.value = ''"],
  ]) {
    await evaluate(controls, `(() => { ${dirty}; return true; })()`);
    const state = await inspect(controls);
    assert.deepEqual(state.blockers, ["changed-form-control"], kind + JSON.stringify(state));
    assert.deepEqual(state.unknown, []);
    assert.doesNotMatch(JSON.stringify(state), /private|contents|original/);
    await evaluate(controls, `(() => { ${restore}; return true; })()`);
    assert.deepEqual((await inspect(controls)).blockers, [], kind);
    pass(`${kind} change is observed without revealing its contents and resets to clean`);
  }

  await evaluate(controls, `(async () => {
    canvas.getContext('2d').fillRect(0, 0, 8, 8);
    media.srcObject = canvas.captureStream(10);
    await media.play();
    return true;
  })()`);
  assert.equal(await evaluate(controls, "media.paused"), false);
  assert.deepEqual((await inspect(controls)).blockers, ["playing-media"]);
  await evaluate(controls, "media.pause(); true");
  assert.deepEqual((await inspect(controls)).blockers, []);
  pass("playing video is observed and paused video clears the observation");

  const xhtml = await open("xhtml");
  assert.deepEqual((await inspect(xhtml)).blockers, ["scripted-page"]);
  pass("a namespace-qualified XHTML script is observed");

  assert.deepEqual(noHelper.notObserved, limits);
  assert.deepEqual((await inspect(article)).notObserved, limits);
  pass("inherent observation limits appear with both complete and incomplete inspection");

  const first = await inspect(article);
  await call("navigate_page", { target: article.targetId, reload: true });
  const fresh = JSON.parse(execFileSync(process.execPath, [cli, INSPECT, "--target", article.targetId], { env, encoding: "utf8", timeout: 4000 })) as Inspection;
  assert.equal(fresh.targetId, first.targetId);
  assert.ok(fresh.documentId && fresh.documentId !== first.documentId);
  assert.deepEqual(fresh.unknown, []);
  pass("CLI reports a new document identity after same-address reload");

  const browser = await openBrowser();
  try {
    assert.equal(await isolatedVisibility(article), "hidden");
    assert.equal((await inspect(article)).active, false);
    assert.equal(await isolatedVisibility(article), "hidden");
    pass("background tab stays hidden in an isolated world across inspection");

    await browser.send("Target.activateTarget", { targetId: article.targetId });
    assert.equal((await inspect(article)).active, true);
    const { windowId } = await browser.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId: article.targetId });
    const front = await browser.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", newWindow: true });
    try {
      const frontWindow = await browser.send<{ windowId: number }>("Browser.getWindowForTarget", front);
      assert.notEqual(frontWindow.windowId, windowId);
      await browser.send("Target.activateTarget", front);
      const behind = await isolatedVisibility(article);
      assert.equal((await inspect(article)).active, true);
      assert.equal(await isolatedVisibility(article), behind);
      pass(`after activating a different headless window original tab stays active; isolated visibility stays ${behind}`);
    } finally {
      await browser.send("Target.closeTarget", front);
    }

    await browser.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
    assert.equal(await isolatedVisibility(article), "hidden");
    assert.equal((await inspect(article)).active, true);
    assert.equal(await isolatedVisibility(article), "hidden");
    pass("minimized window's active tab stays hidden in the isolated world and active at browser level");
    await browser.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
  } finally {
    browser.close();
  }

  const missing = await inspect({ targetId: "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF" });
  assert.equal(missing.documentId, null);
  assert.equal(missing.active, "unknown");
  assert.equal(missing.unknown.length, 6);
  assert.ok(missing.unknown.every(({ reason }) => reason.includes("no target with id")));
  assert.deepEqual(missing.notObserved, limits);
  const badIndex = await inspect({ targetId: "index:9999999" });
  assert.ok(badIndex.unknown.every(({ reason }) => reason.includes("no page target at index 9999999")));
  const badUrl = await inspect({ targetId: "url:https://example.invalid/unmatched" });
  assert.ok(badUrl.unknown.every(({ reason }) => reason === "No page URL matches the supplied selector."));
  assert.doesNotMatch(JSON.stringify(badUrl), /example\.invalid/);
  pass("missing target and unmatched selectors report the actual reason without returning a URL");

  const deniedId = "B0000000000000000000000000000000";
  let stallListing = false;
  const debuggerDenied = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async (request) => {
      const address = new URL(request.url);
      if (address.pathname !== "/json/list") return new Response("Debugger refused", { status: 403 });
      if (stallListing) await delay(7_000, undefined, { signal: request.signal }).catch(() => undefined);
      return Response.json([{
        id: deniedId, type: "page", url: "about:blank", title: "",
        webSocketDebuggerUrl: `ws://${address.host}/devtools/page/${deniedId}`,
      }]);
    },
  });
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, INSPECT, "--target", deniedId], {
      env: { ...env, CDP_BASE: `http://127.0.0.1:${debuggerDenied.port}` }, encoding: "utf8", timeout: 4000,
    });
    const result = JSON.parse(stdout) as Inspection;
    assert.equal(result.documentId, null);
    assert.equal(result.unknown.length, 6);
    assert.ok(result.unknown.every(({ reason }) => reason.includes("debugger connection")));
    pass("debugger attach refusal reports explicit unknowns");

    stallListing = true;
    const stalled = await promisify(execFile)(process.execPath, [cli, INSPECT, "--target", deniedId], {
      env: { ...env, CDP_BASE: `http://127.0.0.1:${debuggerDenied.port}` }, encoding: "utf8", timeout: 4000,
    });
    const expired = JSON.parse(stalled.stdout) as Inspection;
    assert.equal(expired.unknown.length, 6);
    assert.ok(expired.unknown.every(({ reason }) => reason.includes("deadline")));
    pass("CLI returns by the inspection deadline while target discovery is stalled");
  } finally {
    debuggerDenied.stop();
  }

  const page = await open("article");
  await withPage(page.targetId, async (conn) => {
    await conn.send("Page.enable");
    const opening = conn.waitFor("Page.javascriptDialogOpening", undefined, 3_000);
    await conn.send("Runtime.evaluate", { expression: "setTimeout(() => alert('existing dialog'), 0)" });
    await opening;
    try {
      const start = Date.now();
      const result = await inspect(page);
      assert.equal(result.documentId, null);
      assert.equal(result.unknown.length, 6);
      assert.ok(Date.now() - start < 3_500);
    } finally {
      await conn.send("Page.handleJavaScriptDialog", { accept: false });
    }
    pass("modal limits inspection to unknown within the deadline and stays open for the original session");
  });
} finally {
  await client.close();
  fixture.stop();
}
