import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { withToolName } from "../src/agent-grid/activity.ts";
import { TOOLS } from "../src/index.ts";
import { assertLeaseOk, type LeaseBackend } from "../src/leases.ts";
import type { BrowserDriver } from "../src/driver.ts";
import { currentEndpoint } from "../src/endpoints.ts";
import { listOrigins, newTrackedPage, originIndex, readOrigin, recordOrigin, trackingSettled } from "../src/origins.ts";
import { LEAVES_PAGE_ALONE, MAY_CHANGE_PAGE, mayChangePage, runsCode } from "../src/pageTouch.ts";
import { markUsed, mayBeUsed, sweepMarks, UseMarkError } from "../src/useMarks.ts";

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
const marked = (id: string) => exists(`touched-${id}`);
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

describe("use marks", () => {
  afterEach(async () => {
    for (const name of await readdir(dir)) await rm(join(dir, name), { force: true, recursive: true });
  });

  test("the lease gate marks for a tool that may change the page and not for one that does not", async () => {
    await gate("READ", "take_snapshot");
    await gate("CLICK", "click");
    await gate("NEW", "tool_of_tomorrow");
    await gate("LIB", undefined);
    await gate("FOX", "click", "firefox");
    expect(await Promise.all(["READ", "CLICK", "NEW", "LIB", "FOX"].map(marked))).toEqual([false, true, true, true, false]);
  });

  test("one mark per tab, whatever the caller calls the browser", async () => {
    await gate("SAME", "click", "chrome@web");
    expect(await mayBeUsed("SAME")).toBe(true);
    expect(await mayBeUsed("OTHER")).toBe(false);
  });

  test("without a record directory there is nothing to mark, and it is not created", async () => {
    process.env.CDP_ARTIFACT_DIR = join(dir, "missing");
    try {
      await gate("X", "click");
    } finally {
      process.env.CDP_ARTIFACT_DIR = dir;
    }
    expect(await exists("missing")).toBe(false);
  });

  test("a use before the record exists still counts", async () => {
    expect(await openTab("EARLY", () => gate("EARLY", "click"))).toBe("DOC");
    expect(await mayBeUsed("EARLY")).toBe(true);
    expect(await openTab("QUIET")).toBe("DOC");
    expect(await mayBeUsed("QUIET")).toBe(false);
  });

  test("a mark that cannot be read counts as used", async () => {
    await writeFile(join(dir, "file"), "");
    process.env.CDP_ARTIFACT_DIR = join(dir, "file");
    try {
      expect(await mayBeUsed("X")).toBe(true); // ENOTDIR, not ENOENT
    } finally {
      process.env.CDP_ARTIFACT_DIR = dir;
    }
  });

  test("use that can reach any tab marks every tracked one and stops a tab being opened from being tracked", async () => {
    await openTab("A");
    await recordOrigin("chrome@web", "B", { track: true });
    await recordOrigin("chrome", "UNTRACKED", {});
    expect(await openTab("C", () => markUsed("every"))).toBeUndefined();
    expect(await Promise.all(["A", "B", "UNTRACKED"].map(marked))).toEqual([true, true, false]);
  });

  test("listings show neither the first document nor the mark", async () => {
    await openTab("LISTED");
    expect(JSON.stringify([...(await originIndex("chrome")).values()])).not.toMatch(/firstDocument|DOC|touched/);
  });
});

describe.skipIf(process.getuid?.() === 0)("a mark that cannot be written", () => {
  afterEach(async () => {
    await chmod(dir, 0o700);
    for (const name of await readdir(dir)) await rm(join(dir, name), { force: true, recursive: true });
  });

  test("refuses the tool on a tracked tab, names the file and says what to do", async () => {
    await openTab("STUCK");
    const error = await unwritable(() => gate("STUCK", "click").then(() => undefined, (e: Error) => e));
    expect(error).toBeInstanceOf(UseMarkError);
    expect(error!.message).toContain(join(dir, "touched-STUCK"));
    expect(error!.message).toContain("EACCES");
    expect(error!.message).toContain(`Make ${dir} readable and writable`);
    await gate("STUCK", "click"); // writable again
    expect(await marked("STUCK")).toBe(true);
  });

  test("changes nothing for a tab that is not tracked, already marked, or only read", async () => {
    await recordOrigin("chrome", "OLD", { label: "x" });
    await openTab("MARKED");
    await gate("MARKED", "click");
    await openTab("SEEN");
    await unwritable(async () => {
      await gate("OLD", "click");
      await gate("NORECORD", "click");
      await gate("MARKED", "click");
      await gate("SEEN", "take_snapshot");
    });
  });

  test("a record that cannot be read may be tracked, so the tool is refused", async () => {
    await openTab("DARK");
    const file = (await readdir(dir)).find((n) => n.startsWith("origin-"))!;
    await chmod(join(dir, file), 0o000);
    await expect(unwritable(() => gate("DARK", "click"))).rejects.toBeInstanceOf(UseMarkError);
  });

  test("waits for a tab that is being opened, then refuses if it became tracked", async () => {
    await opening("live", { pid: process.pid, host: hostname() });
    await recordOrigin("chrome", "SOON", { track: true });
    await age("opening-live", 3_200); // 300 ms left
    const took = await timed(() => expect(unwritable(() => gate("SOON", "click"))).rejects.toBeInstanceOf(UseMarkError));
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
    // A writable directory never looks at them.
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

  test("a mark goes only when the browser listed its tabs and this one is gone", async () => {
    const left = async (live: readonly string[]) => { await sweepMarks(live); return marked("GONE"); };
    await markUsed(["GONE", "HERE"]);
    expect(await left(["HERE"])).toBe(true); // too young
    await age("touched-GONE", 120_000);
    await age("touched-HERE", 120_000);
    expect(await left([])).toBe(true); // an empty listing proves nothing
    expect(await left(["GONE", "HERE"])).toBe(true);
    await recordOrigin("chrome@web", "GONE", { track: true });
    expect(await left(["HERE"])).toBe(true); // a record is left
    for (const name of await readdir(dir)) if (name.startsWith("origin-")) await rm(join(dir, name));
    await writeFile(join(dir, "touched-GONE"), JSON.stringify({ base: "http://127.0.0.1:1" }));
    await age("touched-GONE", 120_000);
    expect(await left(["HERE"])).toBe(true); // made on another browser
    await writeFile(join(dir, "touched-GONE"), JSON.stringify({ base: currentEndpoint().base }));
    await age("touched-GONE", 120_000);
    expect(await left(["HERE"])).toBe(false);
    expect(await marked("HERE")).toBe(true);
  });

  test("listing the records without a tab list deletes no mark", async () => {
    await markUsed(["GONE"]);
    await age("touched-GONE", 120_000);
    await listOrigins();
    expect(await marked("GONE")).toBe(true);
    await listOrigins({ liveIds: ["HERE"], liveBackend: "chrome" });
    expect(await marked("GONE")).toBe(false);
  });
});
