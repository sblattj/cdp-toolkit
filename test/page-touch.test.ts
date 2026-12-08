import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { withToolName } from "../src/agent-grid/activity.ts";
import { TOOLS } from "../src/index.ts";
import { assertLeaseOk, type LeaseBackend } from "../src/leases.ts";
import type { BrowserDriver } from "../src/driver.ts";
import { listOrigins, newTrackedPage, originIndex, readOrigin, recordOrigin, trackingSettled, updateOrigin } from "../src/origins.ts";
import { LEAVES_PAGE_ALONE, MAY_CHANGE_PAGE, mayChangePage, runsCode } from "../src/pageTouch.ts";
import { announceOpening, isUnused, markUsed, sweepMarks, UseMarkError } from "../src/useMarks.ts";

let dir = "";
const before = process.env.CDP_ARTIFACT_DIR;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cdp-touch-"));
  process.env.CDP_ARTIFACT_DIR = dir;
});
afterAll(async () => {
  if (before === undefined) delete process.env.CDP_ARTIFACT_DIR;
  else process.env.CDP_ARTIFACT_DIR = before;
  await rm(dir, { recursive: true, force: true });
});

describe("which tools may change a page", () => {
  test("every registry tool is in exactly one set, and the sets hold nothing else", () => {
    const names = Object.keys(TOOLS);
    const listed = [...LEAVES_PAGE_ALONE, ...MAY_CHANGE_PAGE];
    expect(names.filter((n) => !listed.includes(n))).toEqual([]);
    expect(listed.filter((n) => !names.includes(n))).toEqual([]);
    expect(listed.length).toBe(new Set(listed).size);
  });

  test("an unlisted tool, no tool name and evaluate_script count as a change", () => {
    expect([mayChangePage("tool_of_tomorrow"), mayChangePage(undefined), mayChangePage("evaluate_script")]).toEqual([true, true, true]);
    expect(mayChangePage("take_snapshot")).toBe(false);
  });

  test("javascript: URLs are recognized the way a browser parses them", () => {
    for (const url of ["javascript:x()", " JavaScript:x()", "java\nscript:x()", "\u0001javascript:x()"]) expect(runsCode(url)).toBe(true);
    for (const url of ["https://a.test/?javascript:x", "about:blank", "not a url", undefined]) expect(runsCode(url)).toBe(false);
  });
});

const gate = (id: string, tool: string | undefined, backend: LeaseBackend = "chrome") => {
  const run = () => assertLeaseOk(backend, id, { url: "https://a.test/" });
  return tool === undefined ? run() : withToolName(tool, run);
};
const exists = (name: string) => stat(join(dir, name)).then(() => true, () => false);
/** What close_page {ifUntouched} reads from disk: the record names the first document, and the proof exists. */
const closable = async (id: string) => typeof (await readOrigin("chrome", id))?.firstDocument === "string" && await isUnused(id);
const opening = (name: string, owner: object) => writeFile(join(dir, `opening-${name}`), JSON.stringify(owner));
const age = (name: string, ms: number) => utimes(join(dir, name), new Date(Date.now() - ms), new Date(Date.now() - ms));
const deadPid = () => spawnSync("true").pid;
async function unwritable<T>(fn: () => Promise<T>): Promise<T> {
  await chmod(dir, 0o500);
  try {
    return await fn();
  } finally {
    await chmod(dir, 0o700);
  }
}
const timed = async (fn: () => Promise<unknown>) => {
  const start = performance.now();
  await fn();
  return performance.now() - start;
};
/** A browser whose new tab is used, or anything else happens, before newPage returns. */
const fakeDriver = (id: string, during: () => Promise<unknown> = async () => undefined, firstDocument: string | undefined = "DOC") => ({
  scheme: "cdp",
  newPage: async () => { await during(); return { id, url: "https://a.test/", title: "", type: "page" }; },
  firstDocument: async () => firstDocument,
}) as unknown as BrowserDriver;
const openTab = async (id: string, during?: () => Promise<unknown>) => {
  await newTrackedPage(fakeDriver(id, during), "chrome", { url: "https://a.test/" });
  await trackingSettled();
  return (await readOrigin("chrome", id))?.firstDocument;
};

describe("the proof that a tab is unused", () => {
  afterEach(async () => {
    for (const name of await readdir(dir)) await rm(join(dir, name), { force: true, recursive: true });
  });

  test("a tool that may change the page deletes it, one that does not leaves it", async () => {
    for (const id of ["READ", "CLICK", "NEW", "LIB"]) await openTab(id);
    await gate("READ", "take_snapshot");
    await gate("CLICK", "click");
    await gate("NEW", "tool_of_tomorrow");
    await gate("LIB", undefined);
    expect(await Promise.all(["READ", "CLICK", "NEW", "LIB"].map(closable))).toEqual([true, false, false, false]);
  });

  test("one per tab, whatever the caller calls the browser", async () => {
    await openTab("SAME");
    await openTab("OTHER");
    await gate("SAME", "click", "chrome@web");
    expect([await closable("SAME"), await closable("OTHER")]).toEqual([false, true]);
  });

  test("without a record directory there is nothing to delete, and it is not created", async () => {
    process.env.CDP_ARTIFACT_DIR = join(dir, "missing");
    try {
      await gate("X", "click");
    } finally {
      process.env.CDP_ARTIFACT_DIR = dir;
    }
    expect(await exists("missing")).toBe(false);
  });

  test("losing any one file keeps the tab, used or not", async () => {
    const files = async (id: string) => (await readdir(dir)).filter((n) => n.includes(id)).sort();
    const kinds = ["origin-chrome-ID.json", "unused-ID"];
    for (const [i, kind] of kinds.entries()) {
      const id = `IDLE${i}`;
      await openTab(id);
      expect(await files(id)).toEqual(kinds.map((k) => k.replace("ID", id)));
      expect(await closable(id)).toBe(true);
      await rm(join(dir, kind.replace("ID", id)));
      expect(await closable(id)).toBe(false);
    }
    await openTab("USED");
    await gate("USED", "click");
    expect(await files("USED")).toEqual(["origin-chrome-USED.json"]);
    await rm(join(dir, "origin-chrome-USED.json"));
    expect(await closable("USED")).toBe(false);
  });

  test("a cleanup that takes old files never makes a used tab closable", async () => {
    await openTab("OLD");
    await openTab("IDLE");
    await gate("OLD", "click");
    for (const name of await readdir(dir)) await age(name, 4 * 86_400_000);
    await readOrigin("chrome", "OLD"); // a read renews the record only
    expect([await closable("OLD"), await closable("IDLE")]).toEqual([false, true]);
    for (const name of await readdir(dir)) if (!name.startsWith("origin-")) await rm(join(dir, name));
    expect([await closable("OLD"), await closable("IDLE")]).toEqual([false, false]);
  });

  test("a record without the proof, as an earlier build wrote it, is not enough", async () => {
    await openTab("EARLIER");
    await rm(join(dir, "unused-EARLIER"));
    await gate("EARLIER", "take_snapshot");
    expect((await readOrigin("chrome", "EARLIER"))?.firstDocument).toBe("DOC");
    expect(await closable("EARLIER")).toBe(false);
  });

  test("a use before the record exists stops the tracking", async () => {
    expect(await openTab("EARLY", () => gate("EARLY", "click"))).toBeUndefined();
    expect((await readdir(dir)).filter((n) => !n.startsWith("origin-"))).toEqual([]);
    await openTab("QUIET");
    expect(await closable("QUIET")).toBe(true);
  });

  test("a use at any step of the creation is seen", async () => {
    for (const step of [0, 1, 2, 3, 4]) {
      const id = `STEP${step}`;
      const use = async (now: number) => { if (now === step) await gate(id, "click"); };
      const opened = await announceOpening();
      await use(0);
      await opened.unused(id);
      await use(1);
      await recordOrigin("chrome", id, { track: true });
      await use(2);
      const complete = await opened.done();
      await use(3);
      await updateOrigin("chrome", id, ({ firstDocument: _, ...rec }) => (complete ? { ...rec, firstDocument: "DOC" } : rec));
      expect([step, await closable(id)]).toEqual([step, step === 4]);
    }
  });

  test("uses racing the creation: the tab is never closable after one", async () => {
    let kept = 0;
    for (let i = 0; i < 150; i++) {
      const id = `RACE${i}`;
      let use: Promise<void> | undefined;
      await newTrackedPage(fakeDriver(id, async () => {
        use = new Promise((resolve) => setTimeout(resolve, (i % 15) / 5)).then(() => gate(id, "click"));
      }), "chrome", { url: "https://a.test/" });
      await Promise.all([use, trackingSettled()]);
      if (!(await closable(id))) kept++;
    }
    expect(kept).toBe(150);
  });

  test("use of a tracked tab does not stop another one from being tracked, use of an unknown tab does", async () => {
    await openTab("KNOWN");
    await gate("KNOWN", "click");
    await openTab("A", () => gate("KNOWN", "click"));
    await openTab("B", () => gate("UNKNOWN", "click"));
    expect([await closable("A"), await closable("B")]).toEqual([true, false]);
  });

  test("a proof that cannot be read counts as used", async () => {
    await writeFile(join(dir, "file"), "");
    process.env.CDP_ARTIFACT_DIR = join(dir, "file");
    try {
      expect(await isUnused("X")).toBe(false); // ENOTDIR
    } finally {
      process.env.CDP_ARTIFACT_DIR = dir;
    }
  });

  test("use that can reach any tab counts for every tracked one and for a tab being opened", async () => {
    await openTab("A");
    await openTab("B");
    expect(await openTab("C", () => markUsed("every"))).toBeUndefined();
    expect(await Promise.all(["A", "B", "C"].map(closable))).toEqual([false, false, false]);
  });

  test("listings show neither the first document nor the proof", async () => {
    await openTab("LISTED");
    expect(JSON.stringify([...(await originIndex("chrome")).values()])).not.toMatch(/firstDocument|DOC|unused/);
  });
});

describe.skipIf(process.getuid?.() === 0)("a proof that cannot be deleted", () => {
  afterEach(async () => {
    await chmod(dir, 0o700);
    for (const name of await readdir(dir)) await rm(join(dir, name), { force: true, recursive: true });
  });

  test("refuses the tool on an unused tab, names the file and says what to do", async () => {
    await openTab("STUCK");
    const error = await unwritable(() => gate("STUCK", "click").then(() => undefined, (e: Error) => e));
    expect(error).toBeInstanceOf(UseMarkError);
    expect(error!.message).toContain(join(dir, "unused-STUCK"));
    expect(error!.message).toContain("EACCES");
    expect(error!.message).toContain(`Make ${dir} readable and writable`);
    await expect(unwritable(() => markUsed("every"))).rejects.toBeInstanceOf(UseMarkError);
    await gate("STUCK", "click"); // writable again
    expect(await closable("STUCK")).toBe(false);
  });

  test("changes nothing for a tab that is not tracked, already used, or only read", async () => {
    await recordOrigin("chrome", "OLD", { label: "x" });
    await openTab("USED");
    await gate("USED", "click");
    await openTab("SEEN");
    await unwritable(async () => {
      await gate("OLD", "click");
      await gate("NORECORD", "click");
      await gate("USED", "click");
      await gate("SEEN", "take_snapshot");
    });
  });

  test("an unreadable record does not matter: the proof goes, or the tool is refused", async () => {
    await openTab("DARK");
    await chmod(join(dir, "origin-chrome-DARK.json"), 0o000);
    await expect(unwritable(() => gate("DARK", "click"))).rejects.toBeInstanceOf(UseMarkError);
    await gate("DARK", "click");
    await chmod(join(dir, "origin-chrome-DARK.json"), 0o600);
    expect(await closable("DARK")).toBe(false);
  });

  test("a directory that cannot be listed refuses a use while the tab is being opened", async () => {
    let refused: unknown;
    await openTab("UNSEEN", async () => {
      await chmod(dir, 0o300); // files can be deleted by name, but not found
      refused = await gate("UNSEEN", "click").catch((e) => e);
      await chmod(dir, 0o700);
    });
    expect(refused).toBeInstanceOf(UseMarkError);
    expect(await closable("UNSEEN")).toBe(true); // the tool did not run
  });

  test("waits for a tab that is being opened, then refuses if it became tracked", async () => {
    await opening("live", { pid: process.pid, host: hostname() });
    await age("opening-live", 3_200); // 300 ms left
    const late = new Promise((resolve) => setTimeout(resolve, 100)).then(async () => {
      await chmod(dir, 0o700);
      await writeFile(join(dir, "unused-SOON"), "");
      await chmod(dir, 0o500);
    });
    const took = await timed(() => expect(unwritable(() => gate("SOON", "click"))).rejects.toBeInstanceOf(UseMarkError));
    await late;
    expect(took).toBeGreaterThan(150);
  });
});

describe("leftovers", () => {
  afterEach(async () => {
    await chmod(dir, 0o700);
    for (const name of await readdir(dir)) await rm(join(dir, name), { force: true, recursive: true });
  });

  test.skipIf(process.getuid?.() === 0)("an opening file of a dead process, or an old one, makes nobody wait", async () => {
    await opening("dead", { pid: deadPid(), host: hostname() });
    await opening("old", { pid: process.pid, host: hostname() });
    await age("opening-old", 5_000);
    await opening("elsewhere", { pid: 1, host: "another-host" });
    await age("opening-elsewhere", 5_000);
    expect(await timed(() => unwritable(() => gate("T", "click")))).toBeLessThan(500);
    // With a writable directory nobody waits for them.
    await opening("live", { pid: process.pid, host: hostname() });
    expect(await timed(() => gate("T2", "click"))).toBeLessThan(500);
  });

  test("an opening file never makes a tab closable: without its own, a new tab is not tracked", async () => {
    await opening("dead", { pid: deadPid(), host: hostname() });
    const dropOwn = async () => {
      for (const name of await readdir(dir)) if (name.startsWith("opening-") && name !== "opening-dead") await rm(join(dir, name));
    };
    expect(await openTab("LOST", dropOwn)).toBeUndefined();
    expect(await openTab("FINE")).toBe("DOC");
    expect((await readdir(dir)).filter((n) => n.startsWith("opening-"))).toEqual(["opening-dead"]);
  });

  test("a tab whose process died before it knew the first document stays untracked for good", async () => {
    await recordOrigin("chrome", "HALF", { track: true });
    expect((await readOrigin("chrome", "HALF"))?.firstDocument).toBeNull();
  });

  test("a proof is cleaned up only when its tab is gone and no record is left", async () => {
    const left = async (live: readonly string[]) => { await sweepMarks(live); return exists("unused-GONE"); };
    await openTab("GONE");
    await openTab("HERE");
    await age("unused-GONE", 120_000);
    await age("unused-HERE", 120_000);
    expect(await left(["HERE"])).toBe(true); // a record is left
    await rm(join(dir, "origin-chrome-GONE.json"));
    expect(await left(["GONE", "HERE"])).toBe(true);
    await age("unused-GONE", 0);
    expect(await left(["HERE"])).toBe(true); // too young
    await age("unused-GONE", 120_000);
    expect(await left(["HERE"])).toBe(false);
    expect(await closable("HERE")).toBe(true);
  });

  test("listing the records cleans up only with a tab list", async () => {
    await openTab("GONE");
    await age("unused-GONE", 120_000);
    await listOrigins();
    expect(await closable("GONE")).toBe(true);
    await listOrigins({ liveIds: ["HERE"], liveBackend: "chrome" });
    expect(await readdir(dir)).toEqual([]);
  });
});
