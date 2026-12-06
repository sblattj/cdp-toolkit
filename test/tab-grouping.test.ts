/**
 * Who opened a tab, whether it was left open on purpose, and the opt-in grouping (#30):
 * src/origins.ts (openedBy, kept, keptWhy, group) and src/tabGrouping.ts (CDP_TAB_GROUPS).
 * The browser side is faked through setTabGroupBrowser; the live path is test/tab-grouping-smoke.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimPage, releasePage } from "../src/leases-tools.ts";
import { claimLease, markLongLivedProcess } from "../src/leases.ts";
import { listOrigins, markKept, originFile, readOrigin, recordOrigin, updateOrigin } from "../src/origins.ts";
import { closeOwnedTabs, popupsSettled, resetOwnedTabs } from "../src/ownedTabs.ts";
import { staleAgentTabs } from "../src/reap.ts";
import { newPage, selectPage } from "../src/shared-tools.ts";
import { agentGroupTitle, groupingSettled, setTabGroupBrowser, tabsMovedOut, type TabGroupBrowser } from "../src/tabGrouping.ts";
import type { AssignTabGroupArgs, AssignTabGroupResult } from "../src/tools/tab-groups.ts";
import { page, stubDriver } from "./helpers/stub-driver.ts";

const KEYS = ["CDP_ARTIFACT_DIR", "CDP_STATE_DIR", "CDP_TAB_GROUPS", "CDP_TAB_GROUP_AGENTS", "CDP_TAB_GROUP_PERSON", "CDP_AGENT_LABEL", "CDP_DENY_FOCUS", "CDP_MAX_AGENT_TABS", "CDP_CLOSE_ON_EXIT"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let dir = "";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cdp-grouping-"));
});
beforeEach(async () => {
  for (const k of KEYS) delete process.env[k];
  process.env.CDP_ARTIFACT_DIR = dir;
  process.env.CDP_STATE_DIR = join(dir, "state");
  for (const f of await readdir(dir)) await rm(join(dir, f), { recursive: true, force: true });
  resetOwnedTabs();
  markLongLivedProcess(true);
  setTabGroupBrowser();
});
afterAll(async () => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetOwnedTabs();
  markLongLivedProcess(false);
  setTabGroupBrowser();
  await rm(dir, { recursive: true, force: true });
});

const rec = (id: string) => readOrigin("chrome", id);
const settled = () => groupingSettled(5_000);

/** A browser whose groups are a map of target id to title. `hold` keeps every assign waiting. */
function fakeBrowser(answer?: (a: AssignTabGroupArgs, n: number) => AssignTabGroupResult | Promise<AssignTabGroupResult>) {
  const calls: AssignTabGroupArgs[] = [];
  const where = new Map<string, string | undefined>();
  const fake: TabGroupBrowser = {
    async assign(a) {
      calls.push(a);
      if (answer) return answer(a, calls.length);
      if (where.get(a.targetId) !== a.from) return { joined: false };
      where.set(a.targetId, a.title);
      return { joined: true };
    },
    async list() {
      const row = (id: string) => ({ tabId: 1, targetId: id, index: 0, url: "", title: "", pinned: false });
      const titles = [...new Set(where.values())].filter((t): t is string => t !== undefined);
      return {
        groupCount: titles.length,
        windows: [{
          windowId: 1, tabCount: where.size, ungrouped: 0,
          groups: titles.map((title, i) => ({ groupId: i, title, color: "grey", collapsed: false, tabs: [...where].filter(([, t]) => t === title).map(([id]) => row(id)) })),
          ungroupedTabs: [...where].filter(([, t]) => t === undefined).map(([id]) => row(id)),
        }],
      } as unknown as Awaited<ReturnType<TabGroupBrowser["list"]>>;
    },
  };
  setTabGroupBrowser(fake);
  return { calls, where };
}

describe("the record", () => {
  test("says server or cli, and kept:false for a background tab", async () => {
    const { driver } = stubDriver();
    const a = await newPage(driver, {});
    markLongLivedProcess(false);
    const b = await newPage(driver, {});
    expect(await rec(a.targetId)).toMatchObject({ openedBy: "server", kept: false });
    expect(await rec(b.targetId)).toMatchObject({ openedBy: "cli", kept: false });
    expect((await rec(a.targetId))!.keptWhy).toBeUndefined();
  });
  test("a focus:true tab is kept as shown, even when focus is denied", async () => {
    const { driver } = stubDriver();
    const a = await newPage(driver, { focus: true });
    process.env.CDP_DENY_FOCUS = "1";
    const b = await newPage(driver, { focus: true });
    for (const t of [a, b]) expect(await rec(t.targetId)).toMatchObject({ kept: true, keptWhy: "shown" });
  });
  test("select_page marks the tab kept before the browser shows it", async () => {
    const { driver } = stubDriver();
    const a = await newPage(driver, {});
    const show = driver.activatePage.bind(driver);
    let atShow: unknown;
    (driver as { activatePage: typeof driver.activatePage }).activatePage = async (id) => {
      atShow = (await rec(id))?.kept;
      return show(id);
    };
    await selectPage(driver, { target: a.targetId, focus: true });
    expect(atShow).toBe(true);
    expect((await rec(a.targetId))!.keptWhy).toBe("shown");
  });
  test("release_page close:false marks it kept; a spent token does not", async () => {
    const { driver } = stubDriver();
    const a = await newPage(driver, {});
    const old = await claimLease("chrome", a.targetId, { label: "x" });
    await releasePage(driver, { lease: old.token, close: false });
    expect(await rec(a.targetId)).toMatchObject({ kept: true, keptWhy: "released" });

    const b = await newPage(driver, {});
    const spent = await claimLease("chrome", b.targetId, { label: "x" });
    await rm(join(dir, (await readdir(dir)).find((f) => f.startsWith("lease-") && f.includes(b.targetId))!));
    await claimLease("chrome", b.targetId, { label: "y" });
    await releasePage(driver, { lease: spent.token, close: false });
    expect((await rec(b.targetId))!.kept).toBe(false);
  });
  test("shown is not downgraded to released", async () => {
    await recordOrigin("chrome", "T", {});
    await markKept("chrome", "T", "shown");
    await markKept("chrome", "T", "released");
    expect((await rec("T"))!.keptWhy).toBe("shown");
  });
  test("marking a tab the toolkit did not open creates no record", async () => {
    const { driver } = stubDriver({ pages: [page("THEIRS")] });
    await selectPage(driver, { target: "THEIRS", focus: true });
    expect(await rec("THEIRS")).toBeUndefined();
  });
  test("a record that cannot be updated is removed, so the tab reads as unknown", async () => {
    await recordOrigin("chrome", "T", {});
    const lock = `${originFile("chrome", "T")}.lock`;
    await writeFile(lock, "");
    const later = new Date(Date.now() + 60_000); // never looks stale, so the wait runs out
    await utimes(lock, later, later);
    await markKept("chrome", "T", "shown");
    expect(await rec("T")).toBeUndefined();
  });
  test("a lock left by a killed process is taken over", async () => {
    await recordOrigin("chrome", "T", {});
    const lock = `${originFile("chrome", "T")}.lock`;
    await writeFile(lock, "");
    const before = new Date(Date.now() - 60_000);
    await utimes(lock, before, before);
    await markKept("chrome", "T", "released");
    expect((await rec("T"))!.kept).toBe(true);
    expect((await readdir(dir)).filter((f) => f.endsWith(".lock"))).toEqual([]);
  });
  test("concurrent updates all survive", async () => {
    await recordOrigin("chrome", "T", {});
    await Promise.all([
      updateOrigin("chrome", "T", (r) => ({ ...r, group: "lane" })),
      markKept("chrome", "T", "shown"),
      updateOrigin("chrome", "T", (r) => ({ ...r, label: `${r.label}+` })),
    ]);
    expect(await rec("T")).toMatchObject({ group: "lane", kept: true, label: `pid-${process.pid}+` });
  });
  test("an old record stays unknown, and listOrigins carries the new fields", async () => {
    const old = { backend: "chrome", targetId: "OLD", label: "x", pid: 1, createdAt: 1 };
    await writeFile(originFile("chrome", "OLD"), JSON.stringify(old));
    await recordOrigin("chrome", "NEW", { keptWhy: "shown" });
    const rows = new Map((await listOrigins()).map((r) => [r.targetId, r]));
    expect(rows.get("OLD")).toEqual(old as never);
    expect(rows.get("NEW")).toMatchObject({ openedBy: "server", kept: true, keptWhy: "shown" });
    await markKept("chrome", "OLD", "released");
    expect(await rec("OLD")).toEqual({ ...old, kept: true, keptWhy: "released" } as never);
  });
  test("a popup inherits kept from its opener", async () => {
    const { driver, firePopup } = stubDriver({ popups: true });
    const a = await newPage(driver, { focus: true });
    firePopup("POP", a.targetId);
    await popupsSettled();
    expect(await rec("POP")).toMatchObject({ kept: true, keptWhy: "shown", openedBy: "server" });
  });
});

describe("group titles", () => {
  test("label, else CDP_AGENT_LABEL, else the shared group; never a pid label, never the person's title", () => {
    expect(agentGroupTitle("lane-a")).toBe("lane-a");
    expect(agentGroupTitle("pid-123")).toBe("agents");
    process.env.CDP_TAB_GROUP_AGENTS = "bots";
    expect(agentGroupTitle(undefined)).toBe("bots");
    process.env.CDP_AGENT_LABEL = "lane-env";
    expect(agentGroupTitle(`pid-${process.pid}`)).toBe("lane-env");
    process.env.CDP_TAB_GROUP_PERSON = "Reader";
    expect(agentGroupTitle("Reader")).toBeUndefined();
  });
});

describe("grouping on open", () => {
  test("is off by default: the browser is never asked", async () => {
    const b = fakeBrowser();
    const { driver } = stubDriver();
    const a = await newPage(driver, { label: "lane" });
    await settled();
    expect(b.calls).toEqual([]);
    expect((await rec(a.targetId))!.group).toBeUndefined();
  });

  describe("with CDP_TAB_GROUPS=1", () => {
    beforeEach(() => {
      process.env.CDP_TAB_GROUPS = "1";
      process.env.CDP_TAB_GROUP_PERSON = "Reader";
    });

    test("a background tab joins its lane's group, a focus:true tab the person's", async () => {
      fakeBrowser();
      const { driver } = stubDriver();
      const a = await newPage(driver, { label: "lane" });
      const b = await newPage(driver, { label: "lane", focus: true });
      await settled();
      expect((await rec(a.targetId))!.group).toBe("lane");
      expect((await rec(b.targetId))!.group).toBe("Reader");
    });
    test("new_page does not wait for it, and a failing helper does not fail it", async () => {
      let release = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const b = fakeBrowser(async () => {
        await gate;
        throw new Error("helper died");
      });
      const { driver } = stubDriver();
      const a = await newPage(driver, { label: "lane" }); // would hang here if it waited
      release();
      await settled();
      expect(b.calls.length).toBe(3);
      expect(await rec(a.targetId)).toMatchObject({ kept: false });
      expect((await rec(a.targetId))!.group).toBeUndefined();
    });
    test("an unsupported browser is asked once, then left alone", async () => {
      const b = fakeBrowser(() => ({ joined: false, unsupported: true }));
      const { driver } = stubDriver();
      await newPage(driver, {});
      await newPage(driver, {});
      await settled();
      expect(b.calls.length).toBe(1);
    });
    test("firefox and a claimed tab of the person's are never grouped", async () => {
      const b = fakeBrowser();
      await newPage(stubDriver({ scheme: "bidi" }).driver, {});
      const { driver } = stubDriver({ pages: [page("THEIRS")] });
      await claimPage(driver, { targetId: "THEIRS" } as never);
      await selectPage(driver, { target: "THEIRS", focus: true }).catch(() => undefined);
      await settled();
      expect(b.calls).toEqual([]);
    });
    test("a tab shown later moves to the person's group, unless the person moved it first", async () => {
      const b = fakeBrowser();
      const { driver } = stubDriver();
      const a = await newPage(driver, { label: "lane" });
      const c = await newPage(driver, { label: "lane" });
      await settled();
      b.where.set(c.targetId, undefined); // dragged out
      await selectPage(driver, { target: a.targetId, focus: true });
      await selectPage(driver, { target: c.targetId, focus: true });
      await settled();
      expect(b.where.get(a.targetId)).toBe("Reader");
      expect(b.where.get(c.targetId)).toBeUndefined();
      expect(await rec(a.targetId)).toMatchObject({ group: "Reader", kept: true });
    });
    test("shown while its grouping is pending: ends in the person's group, still kept", async () => {
      const where = new Map<string, string>();
      let started = () => {};
      let release = () => {};
      const inFlight = new Promise<void>((r) => (started = r));
      const gate = new Promise<void>((r) => (release = r));
      fakeBrowser(async (a, n) => {
        if (n === 1) {
          started();
          await gate;
        }
        where.set(a.targetId, a.title);
        return { joined: true };
      });
      const { driver } = stubDriver();
      const a = await newPage(driver, { label: "lane" });
      await inFlight;
      await selectPage(driver, { target: a.targetId, focus: true });
      release();
      await settled();
      expect(where.get(a.targetId)).toBe("Reader");
      expect(await rec(a.targetId)).toMatchObject({ kept: true, keptWhy: "shown", group: "Reader" });
    });
    test("shown by ANOTHER process while this one is grouping it: this one moves it on", async () => {
      const b = fakeBrowser(async (a, n) => {
        if (n === 1) await markKept("chrome", a.targetId, "shown"); // on disk only: no job is queued here
        return { joined: true };
      });
      const { driver } = stubDriver();
      const a = await newPage(driver, { label: "lane" });
      await settled();
      expect(b.calls.map((c) => [c.title, c.from])).toEqual([["lane", undefined], ["Reader", "lane"]]);
      expect(await rec(a.targetId)).toMatchObject({ kept: true, group: "Reader" });
    });
    test("released while its grouping is pending: the late group write keeps kept:true", async () => {
      let started = () => {};
      let release = () => {};
      const inFlight = new Promise<void>((r) => (started = r));
      const gate = new Promise<void>((r) => (release = r));
      fakeBrowser(async () => {
        started();
        await gate;
        return { joined: true };
      });
      const { driver } = stubDriver();
      const a = await newPage(driver, { label: "lane" });
      await inFlight;
      const l = await claimLease("chrome", a.targetId, { label: "lane" });
      await releasePage(driver, { lease: l.token, close: false });
      release();
      await settled();
      expect(await rec(a.targetId)).toMatchObject({ kept: true, keptWhy: "released", group: "lane" });
    });
    test("a popup of a dragged-out tab loses its record, so nothing closes it", async () => {
      fakeBrowser((a) => (a.opener === undefined ? { joined: true } : { joined: false, openerOut: true }));
      const { driver, firePopup, closed } = stubDriver({ popups: true });
      const a = await newPage(driver, { label: "lane" });
      firePopup("POP", a.targetId);
      await popupsSettled();
      await settled();
      expect(await rec("POP")).toBeUndefined();
      await closeOwnedTabs(driver);
      expect(closed).not.toContain("POP");
    });
  });
});

describe("closers respect the record", () => {
  test("server exit closes a tab still in its group, not one dragged out or kept by another server", async () => {
    process.env.CDP_TAB_GROUPS = "1";
    const b = fakeBrowser();
    const { driver, closed } = stubDriver();
    const still = await newPage(driver, { label: "lane" });
    const out = await newPage(driver, { label: "lane" });
    const kept = await newPage(driver, { label: "lane" });
    await settled();
    b.where.set(out.targetId, undefined);
    await markKept("chrome", kept.targetId, "shown"); // on disk only, as another server would
    const r = await closeOwnedTabs(driver);
    expect(closed).toEqual([still.targetId]);
    expect(r.kept).toEqual([kept.targetId]);
    expect(r.skipped).toEqual([{ targetId: out.targetId, reason: "moved-out" }]);
  });
  test("unreadable groups count as moved out; a row with no group is not judged", async () => {
    setTabGroupBrowser({ assign: async () => ({ joined: false }), list: async () => Promise.reject(new Error("down")) });
    expect([...(await tabsMovedOut([{ targetId: "A", group: "lane" }, { targetId: "B" }]))]).toEqual(["A"]);
  });
  test("the stale-tab reaper skips a kept tab", () => {
    const lease = { backend: "chrome", targetId: "T", label: "x", pid: 1, createdAt: 1, lastUsedAt: 1, ttlMs: 1, pidAlive: false, stale: "dead-pid" } as const;
    const run = (kept: boolean) =>
      staleAgentTabs({
        backend: "chrome", livePageIds: ["T"], leases: [lease], now: 10, reapGraceMs: 1,
        origins: new Map([["T", { backend: "chrome", targetId: "T", label: "x", pid: 1, createdAt: 1, kept }]]),
      }).length;
    expect([run(false), run(true)]).toEqual([1, 0]);
  });
});
