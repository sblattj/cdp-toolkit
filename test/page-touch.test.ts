import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withToolName } from "../src/agent-grid/activity.ts";
import { TOOLS } from "../src/index.ts";
import { assertLeaseOk } from "../src/leases.ts";
import { originIndex, readOrigin, recordOrigin } from "../src/origins.ts";
import { LEAVES_PAGE_ALONE, MAY_CHANGE_PAGE, mayChangePage, runsCode } from "../src/pageTouch.ts";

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

describe("the mark on the origin record", () => {
  const mark = async (id: string, tool: string | undefined) => {
    await recordOrigin("chrome", id, { label: "x", untouched: true });
    const gate = () => assertLeaseOk("chrome", id, { url: "https://a.test/" });
    await (tool === undefined ? gate() : withToolName(tool, gate));
    return (await readOrigin("chrome", id))?.untouched;
  };

  test("the lease gate sets it for a tool that may change the page and leaves it for one that does not", async () => {
    expect(await mark("READ", "take_snapshot")).toBe(true);
    expect(await mark("CLICK", "click")).toBe(false);
    expect(await mark("NEW", "tool_of_tomorrow")).toBe(false);
    expect(await mark("LIB", undefined)).toBe(false);
  });

  test("a record without it stays as it was, and listings never show it", async () => {
    await recordOrigin("chrome", "OLD", { label: "x" });
    const old = await readOrigin("chrome", "OLD");
    await withToolName("click", () => assertLeaseOk("chrome", "OLD", { url: "https://a.test/" }));
    expect(await readOrigin("chrome", "OLD")).toEqual(old!);
    expect(JSON.stringify([...(await originIndex("chrome")).values()])).not.toContain("untouched\":");
  });

  test("a mark that cannot be written leaves no record that says untouched", async () => {
    await recordOrigin("chrome", "STUCK", { label: "x", untouched: true });
    await chmod(dir, 0o500);
    try {
      await withToolName("click", () => assertLeaseOk("chrome", "STUCK", { url: "https://a.test/" }));
      expect((await readOrigin("chrome", "STUCK"))?.untouched).not.toBe(true);
    } finally {
      await chmod(dir, 0o700);
    }
  });
});
