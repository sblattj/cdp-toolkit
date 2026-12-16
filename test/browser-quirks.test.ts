// Browser quirks without hand-set env (#38). The toolkit detects Vivaldi from its own UI extension in
// the target list (Vivaldi's /json/version says only "Chrome/156", measured on 8.3 headless and
// headed) and then (a) opens hidden tabs in the MCP server with CDP_HIDDEN_TABS unset, and (b)
// reports tab groups as unsupported before installing the helper extension.
//
// Deliberately imports only modules that exist before the fix, so on the old code these tests fail
// on their assertions, not on a missing import. Each describe runs its own FakeCdpServer: a new port
// means a new webSocketDebuggerUrl, the key detection caches on.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CdpBrowserDriver } from "../src/cdp/driver.ts";
import { disposeHiddenTabs } from "../src/cdp/hiddenTabs.ts";
import { markLongLivedProcess } from "../src/leases.ts";
import { withEndpointScope, type Endpoint } from "../src/endpoints.ts";
import { trackingSettled } from "../src/origins.ts";
import { newPage } from "../src/shared-tools.ts";
import { assignTabGroup, groupTabs, listTabGroups, ungroupTabs } from "../src/tools/tab-groups.ts";
import { FakeCdpServer, type FakeTarget } from "./helpers/fake-cdp-server.ts";

/** What headless and headed Vivaldi 8.3 list besides its tabs: the extension that draws its window. */
const VIVALDI_UI: FakeTarget[] = [
  { id: "VUI1", type: "app", title: "Vivaldi", url: "chrome-extension://mpognobbkildjkofajifpdfhcoklimli/window.html" },
  { id: "VUI2", type: "app", title: "Vivaldi", url: "chrome-extension://mpognobbkildjkofajifpdfhcoklimli/main.html" },
  { id: "VSW1", type: "service_worker", title: "", url: "chrome-extension://mpognobbkildjkofajifpdfhcoklimli/background-service-worker-9d9d5c2acd2b.js" },
];
const PAGE: FakeTarget = { id: "PAGE1", type: "page", title: "Fake page", url: "https://fake.test/" };

function suite(name: string, targets: FakeTarget[], body: (ctx: {
  fake: FakeCdpServer;
  run: <T>(fn: () => Promise<T>) => Promise<T>;
  creates: () => Record<string, unknown>[];
}) => void) {
  describe(name, () => {
    // Vivaldi reports a plain Chrome product string; detection must not need anything else.
    const fake = new FakeCdpServer({ browser: "Chrome/156.0.8078.151", targets });
    let ep: Endpoint;
    let dir = "";
    const saved = { hidden: process.env.CDP_HIDDEN_TABS, browser: process.env.CDP_BROWSER, artifact: process.env.CDP_ARTIFACT_DIR, state: process.env.CDP_STATE_DIR, strict: process.env.CDP_REQUIRE_LEASE };
    beforeAll(async () => {
      await fake.start();
      ep = { name: `quirks-${name.replace(/\W+/g, "-")}`, base: fake.base, readOnly: false };
      dir = await mkdtemp(join(tmpdir(), "cdp-quirks-"));
      process.env.CDP_ARTIFACT_DIR = join(dir, "artifacts");
      process.env.CDP_STATE_DIR = join(dir, "state");
      delete process.env.CDP_REQUIRE_LEASE;
    });
    afterEach(async () => {
      await trackingSettled();
      await disposeHiddenTabs();
      markLongLivedProcess(false);
      fake.reset();
      for (const [k, v] of [["CDP_HIDDEN_TABS", saved.hidden], ["CDP_BROWSER", saved.browser]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    afterAll(async () => {
      await fake.stop();
      for (const [k, v] of [["CDP_ARTIFACT_DIR", saved.artifact], ["CDP_STATE_DIR", saved.state], ["CDP_REQUIRE_LEASE", saved.strict]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rm(dir, { recursive: true, force: true });
    });
    const run = <T>(fn: () => Promise<T>) => {
      fake.emitTargetInfoChanged = true;
      fake.handlers["Target.createTarget"] = (p: { url?: string; hidden?: boolean }) => {
        const id = `${p.hidden ? "HID" : "VIS"}${fake.targets.length + 1}`;
        fake.targets.push({ id, type: p.hidden ? "other" : "page", title: "", url: p.url ?? "about:blank" });
        return { targetId: id };
      };
      fake.handlers["Target.attachToTarget"] = (p: { targetId: string }) => ({ sessionId: `S-${p.targetId}` });
      return withEndpointScope(ep, fn);
    };
    const creates = () => fake.messagesFor("browser").filter((m) => m.method === "Target.createTarget").map((m) => m.params as Record<string, unknown>);
    body({ fake, run, creates });
  });
}

const driver = new CdpBrowserDriver();

suite("Vivaldi (detected from its UI extension)", [PAGE, ...VIVALDI_UI], ({ fake, run, creates }) => {
  for (const value of [undefined, "", "auto", "AUTO", "1", "true", "yes", "on"]) {
    test(`MCP server, CDP_HIDDEN_TABS=${JSON.stringify(value)}: new_page opens a hidden tab`, async () => {
      if (value === undefined) delete process.env.CDP_HIDDEN_TABS;
      else process.env.CDP_HIDDEN_TABS = value;
      markLongLivedProcess(true);
      const res = await run(() => newPage(driver, { url: "https://h.test/" }));
      expect(res).toEqual({ targetId: expect.stringMatching(/^HID/), url: "https://h.test/", hidden: true });
      expect(creates()).toEqual([{ url: "https://h.test/", background: true, hidden: true }]);
    });
  }

  for (const value of ["never", "0", "false", "no", "off", "NEVER"]) {
    test(`CDP_HIDDEN_TABS=${value} opts out: an ordinary background tab`, async () => {
      process.env.CDP_HIDDEN_TABS = value;
      markLongLivedProcess(true);
      const res = await run(() => newPage(driver, { url: "https://a.test/" }));
      expect(res).toEqual({ targetId: expect.stringMatching(/^VIS/), url: "https://a.test/" });
      expect(creates()).toEqual([{ url: "https://a.test/", background: true }]);
    });
  }

  test("the CLI keeps the visible path: a hidden tab would die with the process", async () => {
    delete process.env.CDP_HIDDEN_TABS;
    markLongLivedProcess(false);
    await run(() => newPage(driver, { url: "https://a.test/" }));
    expect(creates()).toEqual([{ url: "https://a.test/", background: true }]);
  });

  test("focus:true and a chrome:// page are never hidden", async () => {
    delete process.env.CDP_HIDDEN_TABS;
    markLongLivedProcess(true);
    await run(() => newPage(driver, { url: "https://f.test/", focus: true }));
    await run(() => newPage(driver, { url: "vivaldi://settings" }));
    expect(creates()).toEqual([{ url: "https://f.test/", background: false }, { url: "vivaldi://settings", background: true }]);
  });

  test("CDP_BROWSER=chromium overrides detection", async () => {
    delete process.env.CDP_HIDDEN_TABS;
    process.env.CDP_BROWSER = "chromium";
    markLongLivedProcess(true);
    await run(() => newPage(driver, { url: "https://a.test/" }));
    expect(creates()).toEqual([{ url: "https://a.test/", background: true }]);
  });

  test("tab-group tools say unsupported without installing the helper extension", async () => {
    for (const call of [() => listTabGroups({}), () => groupTabs({ targetIds: ["PAGE1"] }), () => ungroupTabs({ targetIds: ["PAGE1"] })]) {
      const err = await run(call).then(() => undefined, (e: unknown) => e);
      expect((err as Error | undefined)?.message).toMatch(/Vivaldi does not support Chrome tab groups/);
    }
    const r = await run(() => assignTabGroup({ targetId: "PAGE1", title: "agents" }));
    expect(r).toMatchObject({ joined: false, unsupported: true });
    expect(fake.messagesFor("browser").filter((m) => m.method === "Extensions.loadUnpacked")).toEqual([]);
  });
});

suite("another Chromium (Helium-like: no Vivaldi UI)", [PAGE, { id: "BG1", type: "background_page", title: "", url: "chrome-extension://aaaabbbbccccddddeeeeffffgggghhhh/bg.html" }], ({ fake, run, creates }) => {
  test("MCP server, CDP_HIDDEN_TABS unset: an ordinary background tab, as before", async () => {
    delete process.env.CDP_HIDDEN_TABS;
    markLongLivedProcess(true);
    const res = await run(() => newPage(driver, { url: "https://a.test/" }));
    expect(res).toEqual({ targetId: expect.stringMatching(/^VIS/), url: "https://a.test/" });
    expect(creates()).toEqual([{ url: "https://a.test/", background: true }]);
  });

  test("CDP_HIDDEN_TABS=always still forces hidden tabs", async () => {
    process.env.CDP_HIDDEN_TABS = "always";
    markLongLivedProcess(true);
    const res = await run(() => newPage(driver, { url: "https://h.test/" }));
    expect(res).toMatchObject({ hidden: true });
  });

  test("CDP_BROWSER=vivaldi forces the Vivaldi quirks", async () => {
    delete process.env.CDP_HIDDEN_TABS;
    process.env.CDP_BROWSER = "vivaldi";
    markLongLivedProcess(true);
    const res = await run(() => newPage(driver, { url: "https://h.test/" }));
    expect(res).toMatchObject({ hidden: true });
  });

  test("tab-group tools still go to the helper (no up-front refusal)", async () => {
    // Refused at once so the test does not wait out the worker start.
    fake.handlers["Extensions.loadUnpacked"] = () => { throw new Error("not in this fake"); };
    const err = await run(() => listTabGroups({})).then(() => undefined, (e: unknown) => e);
    expect((err as Error | undefined)?.message ?? "").not.toMatch(/Vivaldi/);
    expect(fake.messagesFor("browser").filter((m) => m.method === "Extensions.loadUnpacked").length).toBe(1);
  });
});
