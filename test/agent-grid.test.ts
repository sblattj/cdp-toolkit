/**
 * Agent grid (#26): tile layout math and activity detection. No browser.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutTiles } from "../src/agent-grid/layout.ts";
import {
  PID_FILE,
  THROTTLE_MS,
  activityFile,
  gridRunning,
  listActive,
  noteActivity,
  resetActivityCache,
  selectTiles,
  withToolName,
  type ActivityRecord,
} from "../src/agent-grid/activity.ts";
import { assertLeaseOk } from "../src/leases.ts";
import { recordOrigin } from "../src/origins.ts";
import { buildPlist, LAUNCH_LABEL } from "../src/agent-grid/command.ts";
import { captionFor, hostOf } from "../src/agent-grid/watcher.ts";

const SCREENS = [
  { w: 1496, h: 939 },
  { w: 1920, h: 1055 },
  { w: 2560, h: 1415 },
  { w: 1280, h: 775 },
];

describe("layoutTiles", () => {
  test("0 or invalid counts give no tiles", () => {
    expect(layoutTiles(0, SCREENS[0]!)).toEqual([]);
    expect(layoutTiles(-1, SCREENS[0]!)).toEqual([]);
    expect(layoutTiles(1.5, SCREENS[0]!)).toEqual([]);
  });

  test("one tile is half the screen wide (minus margins), anchored top-left", () => {
    for (const s of SCREENS) {
      const [t] = layoutTiles(1, s, { gap: 8 });
      expect(t!.x).toBe(8);
      expect(t!.y).toBe(8);
      // up to half the width: exactly half minus the two edge gaps, since height is not binding
      expect(t!.w).toBe(Math.floor(s.w / 2 - 16));
      expect(t!.x + t!.w).toBeLessThanOrEqual(s.w / 2);
    }
  });

  test("one tile on a very short screen is height-bound, still on the left", () => {
    const [t] = layoutTiles(1, { w: 3000, h: 400 }, { gap: 8, caption: 18, aspect: 1.6 });
    expect(t!.w).toBeLessThan(1500 - 16);
    expect(t!.y + t!.h).toBeLessThanOrEqual(400);
    expect(t!.x).toBe(8);
  });

  for (let n = 1; n <= 8; n++) {
    test(`${n} tiles: inside the left half, inside the height, no overlaps, equal size`, () => {
      for (const s of SCREENS) {
        const rects = layoutTiles(n, s);
        expect(rects).toHaveLength(n);
        for (const r of rects) {
          expect(r.x).toBeGreaterThanOrEqual(0);
          expect(r.y).toBeGreaterThanOrEqual(0);
          expect(r.x + r.w).toBeLessThanOrEqual(s.w / 2);
          expect(r.y + r.h).toBeLessThanOrEqual(s.h);
          expect(r.w).toBe(rects[0]!.w);
          expect(r.h).toBe(rects[0]!.h);
        }
        for (let i = 0; i < n; i++)
          for (let j = i + 1; j < n; j++) {
            const a = rects[i]!;
            const b = rects[j]!;
            const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
            expect(overlap).toBe(false);
          }
        // the first tile is always the top-left one
        expect(rects[0]!.x).toBe(Math.min(...rects.map((r) => r.x)));
        expect(rects[0]!.y).toBe(Math.min(...rects.map((r) => r.y)));
      }
    });
  }

  test("tiles shrink (never grow) as more appear", () => {
    for (const s of SCREENS) {
      let prev = Infinity;
      for (let n = 1; n <= 8; n++) {
        const w = layoutTiles(n, s)[0]!.w;
        expect(w).toBeLessThanOrEqual(prev);
        prev = w;
      }
      expect(layoutTiles(8, s)[0]!.w).toBeLessThan(layoutTiles(1, s)[0]!.w);
    }
  });

  test("known shapes on a 1496x939 laptop screen", () => {
    const s = SCREENS[0]!;
    const cols = (n: number) => new Set(layoutTiles(n, s).map((r) => r.x)).size;
    expect(cols(1)).toBe(1);
    expect(cols(2)).toBe(1); // two stacked half-width tiles fit the height better than side by side
    expect(cols(4)).toBe(2);
  });
});

/* ------------------------------ activity ------------------------------ */

let dir: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agrid-test-"));
  process.env.CDP_ARTIFACT_DIR = dir;
  resetActivityCache();
});
afterEach(() => {
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
  resetActivityCache();
});

const actives = () => readdirSync(dir).filter((n) => n.startsWith("agentgrid-active-"));
const turnOn = () => writeFileSync(join(dir, PID_FILE), String(process.pid));

describe("activity records", () => {
  test("OFF (no watcher pid file): a tool call writes nothing", async () => {
    expect(gridRunning()).toBe(false);
    await noteActivity("chrome", "T1", { url: "https://example.com/" });
    await assertLeaseOk("chrome", "T2", { url: "https://example.com/" });
    expect(readdirSync(dir)).toEqual(["touched-T2"]); // the use mark (useMarks.ts), no grid record
  });

  test("OFF: a pid file naming a dead process counts as off", async () => {
    writeFileSync(join(dir, PID_FILE), "999999");
    await noteActivity("chrome", "T1");
    expect(actives()).toEqual([]);
  });

  test("ON: assertLeaseOk (the choke point every tool resolves through) writes a record with the tool name", async () => {
    turnOn();
    process.env.CDP_AGENT_LABEL = "lane-a";
    await withToolName("click", () => assertLeaseOk("chrome", "TAB1", { url: "https://example.com/x" }));
    const recs = await listActive();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ backend: "chrome", targetId: "TAB1", label: "lane-a", tool: "click", url: "https://example.com/x", pid: process.pid });
  });

  test("ON: recordOrigin (a tab the toolkit just opened) writes a record", async () => {
    turnOn();
    process.env.CDP_AGENT_LABEL = "lane-b";
    // the tab's own lease label (or new_page's pid-N default) is not the lane name
    await recordOrigin("chrome", "NEWTAB", { label: "pid-123", now: 1 });
    const recs = await listActive();
    expect(recs.map((r) => [r.targetId, r.label])).toEqual([["NEWTAB", "lane-b"]]);
    expect(Date.now() - recs[0]!.at).toBeLessThan(5_000);
  });

  test("the lease and origin readers ignore agentgrid files", async () => {
    turnOn();
    await noteActivity("chrome", "T1");
    const { listLeases } = await import("../src/leases.ts");
    expect(await listLeases()).toEqual([]);
  });

  test("throttled: a burst of calls on one tab writes once", async () => {
    turnOn();
    const t0 = 1_000_000;
    await noteActivity("chrome", "T1", { now: t0 });
    rmSync(activityFile("chrome", "T1"));
    await noteActivity("chrome", "T1", { now: t0 + THROTTLE_MS - 1 });
    expect(actives()).toEqual([]);
    await noteActivity("chrome", "T1", { now: t0 + THROTTLE_MS });
    expect(actives()).toHaveLength(1);
  });

  test("the on/off answer is cached briefly, then re-read", () => {
    expect(gridRunning(0)).toBe(false);
    turnOn();
    expect(gridRunning(1)).toBe(false); // cached
    expect(gridRunning(5_000)).toBe(true);
  });

  test("listActive: window, newest first, reaps very old records", async () => {
    const now = 10_000_000;
    const put = (id: string, at: number) =>
      writeFileSync(activityFile("chrome", id, dir), JSON.stringify({ backend: "chrome", targetId: id, label: "x", pid: 1, at }));
    put("fresh", now - 1_000);
    put("fresher", now - 10);
    put("stale", now - 31_000);
    put("ancient", now - 400_000);
    writeFileSync(join(dir, "agentgrid-active-broken.json"), "{");
    const recs = await listActive({ now, windowMs: 30_000 });
    expect(recs.map((r) => r.targetId)).toEqual(["fresher", "fresh"]);
    expect(existsSync(activityFile("chrome", "ancient", dir))).toBe(false);
    expect(existsSync(activityFile("chrome", "stale", dir))).toBe(true);
  });
});

describe("selectTiles", () => {
  const rec = (id: string, at: number, backend = "chrome"): ActivityRecord => ({ backend, targetId: id, label: "l", pid: 1, at });

  test("filters by backend and by tabs that still exist", () => {
    const out = selectTiles({
      records: [rec("a", 3), rec("b", 2, "chrome@teams"), rec("gone", 1)],
      backend: "chrome",
      liveIds: new Set(["a", "b"]),
      previous: [],
      max: 8,
    });
    expect(out).toEqual(["a"]);
  });

  test("existing tiles keep their slot; newcomers append", () => {
    const out = selectTiles({ records: [rec("new", 9), rec("b", 5), rec("a", 4)], backend: "chrome", liveIds: new Set(["a", "b", "new"]), previous: ["a", "b"], max: 8 });
    expect(out).toEqual(["a", "b", "new"]);
  });

  test("over the cap, the least recently driven tab gives up its slot", () => {
    const out = selectTiles({ records: [rec("new", 9), rec("b", 5), rec("a", 4)], backend: "chrome", liveIds: new Set(["a", "b", "new"]), previous: ["a", "b"], max: 2 });
    expect(out).toEqual(["b", "new"]);
  });
});

describe("captions and plist", () => {
  test("caption: label · host · tool age", () => {
    expect(captionFor({ backend: "chrome", targetId: "t", label: "lane-a", pid: 1, at: 1000, tool: "click", url: "https://www.example.com/a?b" }, 3400)).toBe("lane-a · www.example.com · click 2s ago");
    expect(hostOf("about:blank")).toBe("about");
    expect(hostOf(undefined)).toBe("");
  });

  test("plist escapes and carries the env", () => {
    const p = buildPlist({ program: ["/usr/bin/node", "/x/cli.js", "agent-grid", "run"], env: { CDP_BASE: "http://127.0.0.1:9222", A: "<&>" }, log: "/tmp/l.log" });
    expect(p).toContain(`<string>${LAUNCH_LABEL}</string>`);
    expect(p).toContain("<string>agent-grid</string>");
    expect(p).toContain("<string>&lt;&amp;&gt;</string>");
    expect(p).toContain("<key>CDP_BASE</key>");
  });
});
