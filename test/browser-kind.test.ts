// Browser detection (#38): classification from the target list, the per-run cache, failures.
import { afterEach, describe, expect, test } from "bun:test";
import { classifyBrowser, detectBrowser, resetBrowserDetection, VIVALDI_UI_EXTENSION_ID, type DetectDeps } from "../src/cdp/browserKind.ts";
import { hiddenTabsMode } from "../src/cdp/hiddenTabs.ts";

const VIVALDI = [
  { url: "about:blank" },
  { url: `chrome-extension://${VIVALDI_UI_EXTENSION_ID}/window.html` },
  { url: `chrome-extension://${VIVALDI_UI_EXTENSION_ID}/main.html` },
];
const HELIUM = [{ url: "about:blank" }, { url: "chrome-extension://aaaabbbbccccddddeeeeffffgggghhhh/bg.html" }];

function deps(state: { key: string; targets: Array<{ url?: string }>; fail?: "key" | "targets" }) {
  const calls = { key: 0, targets: 0 };
  const d: DetectDeps = {
    scope: () => "http://127.0.0.1:1",
    async runKey() {
      calls.key++;
      if (state.fail === "key") throw new Error("down");
      return state.key;
    },
    async targets() {
      calls.targets++;
      if (state.fail === "targets") throw new Error("down");
      return state.targets;
    },
  };
  return { d, calls };
}

const saved = process.env.CDP_BROWSER;
afterEach(() => {
  resetBrowserDetection();
  if (saved === undefined) delete process.env.CDP_BROWSER;
  else process.env.CDP_BROWSER = saved;
});

describe("classifyBrowser", () => {
  test("Vivaldi's UI extension names Vivaldi, with hidden tabs and no tab groups", () => {
    expect(classifyBrowser(VIVALDI)).toEqual({ name: "vivaldi", via: "ui-extension", quirks: { hiddenTabs: true, tabGroups: false } });
  });
  test("anything else is a plain Chromium with no quirks", () => {
    expect(classifyBrowser(HELIUM)).toEqual({ name: "chromium", via: "default", quirks: { hiddenTabs: false, tabGroups: true } });
    expect(classifyBrowser([])).toMatchObject({ name: "chromium" });
  });
  test("the id must be the extension's origin, not a substring elsewhere in a URL", () => {
    expect(classifyBrowser([{ url: `https://example.test/?q=chrome-extension://${VIVALDI_UI_EXTENSION_ID}/window.html` }])).toMatchObject({ name: "chromium" });
  });
});

describe("detectBrowser", () => {
  test("one target listing per browser run", async () => {
    delete process.env.CDP_BROWSER;
    const state = { key: "ws://x/devtools/browser/run-1", targets: VIVALDI };
    const { d, calls } = deps(state);
    expect((await detectBrowser(d))?.name).toBe("vivaldi");
    expect((await detectBrowser(d))?.name).toBe("vivaldi");
    expect(calls.targets).toBe(1);
  });

  test("a restart (new webSocketDebuggerUrl) on the same port detects again", async () => {
    delete process.env.CDP_BROWSER;
    const state = { key: "ws://x/devtools/browser/run-1", targets: VIVALDI };
    const { d, calls } = deps(state);
    expect((await detectBrowser(d))?.name).toBe("vivaldi");
    Object.assign(state, { key: "ws://x/devtools/browser/run-2", targets: HELIUM });
    expect((await detectBrowser(d))?.name).toBe("chromium");
    expect(calls.targets).toBe(2);
  });

  test("a failure answers undefined and is not cached", async () => {
    delete process.env.CDP_BROWSER;
    const state: { key: string; targets: Array<{ url?: string }>; fail?: "key" | "targets" } = { key: "k", targets: VIVALDI, fail: "targets" };
    const { d } = deps(state);
    expect(await detectBrowser(d)).toBeUndefined();
    state.fail = "key";
    expect(await detectBrowser(d)).toBeUndefined();
    delete state.fail;
    expect((await detectBrowser(d))?.name).toBe("vivaldi");
  });

  test("CDP_BROWSER overrides without touching the browser; other values mean detect", async () => {
    const { d, calls } = deps({ key: "k", targets: HELIUM });
    process.env.CDP_BROWSER = " Vivaldi ";
    expect(await detectBrowser(d)).toEqual({ name: "vivaldi", via: "env", quirks: { hiddenTabs: true, tabGroups: false } });
    process.env.CDP_BROWSER = "chromium";
    expect((await detectBrowser(d))?.via).toBe("env");
    expect(calls.key + calls.targets).toBe(0);
    process.env.CDP_BROWSER = "auto";
    expect(await detectBrowser(d)).toMatchObject({ name: "chromium", via: "default" });
  });
});

describe("hiddenTabsMode", () => {
  const savedHidden = process.env.CDP_HIDDEN_TABS;
  afterEach(() => {
    if (savedHidden === undefined) delete process.env.CDP_HIDDEN_TABS;
    else process.env.CDP_HIDDEN_TABS = savedHidden;
  });
  const cases: Array<[string | undefined, string]> = [
    [undefined, "auto"], ["", "auto"], ["auto", "auto"], ["1", "auto"], ["true", "auto"], ["yes", "auto"], ["on", "auto"], ["junk", "auto"],
    ["always", "always"], [" ALWAYS ", "always"],
    ["never", "never"], ["0", "never"], ["false", "never"], ["no", "never"], ["off", "never"], ["Never", "never"],
  ];
  for (const [value, mode] of cases) {
    test(`${JSON.stringify(value)} -> ${mode}`, () => {
      if (value === undefined) delete process.env.CDP_HIDDEN_TABS;
      else process.env.CDP_HIDDEN_TABS = value;
      expect(hiddenTabsMode()).toBe(mode);
    });
  }
});
