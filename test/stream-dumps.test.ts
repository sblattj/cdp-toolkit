/**
 * Heap snapshots and traces go to disk as they arrive (src/tools/streamFile.ts). The tests look at
 * the partial file while the dump is still coming in, so a return to "gather it all, then write"
 * fails here.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeHeapsnapshot } from "../src/tools/heap.ts";
import { analyzeEvents, performanceTrace } from "../src/tools/performance.ts";
import { StreamFile } from "../src/tools/streamFile.ts";
import { startFakeCdp, type FakeCdpServer } from "./helpers/fake-cdp-server.ts";

let fake: FakeCdpServer;
let dir: string;
const ARTIFACT_DIR = process.env.CDP_ARTIFACT_DIR ?? "/tmp/cdp-toolkit";
const savedBase = process.env.CDP_BASE;
const partials = (d: string) => readdirSync(d).filter((f) => f.includes(".partial-"));
/** The partial file's size once it reaches `atLeast`, or whatever it is when the wait runs out. */
async function sizeOnDisk(d: string, mine: (f: string) => boolean, atLeast: number): Promise<number> {
  let size = 0;
  for (let i = 0; i < 200; i++) {
    const part = partials(d).find(mine);
    size = part ? statSync(join(d, part)).size : 0;
    if (size >= atLeast) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  return size;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "stream-dumps-"));
  ({ fake } = await startFakeCdp());
  process.env.CDP_BASE = fake.base;
});

afterEach(async () => {
  if (savedBase === undefined) delete process.env.CDP_BASE;
  else process.env.CDP_BASE = savedBase;
  await fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("heap snapshot", () => {
  const path = () => join(dir, "a.heapsnapshot");

  test("each chunk is on disk before the next one arrives", async () => {
    const chunks = ['{"snapshot":"', "x".repeat(1000), "é".repeat(500), '"}'];
    const onDisk: number[] = [];
    let sent = 0;
    fake.handlers["HeapProfiler.takeHeapSnapshot"] = async (_p, ctx) => {
      for (const chunk of chunks) {
        ctx.emit("HeapProfiler.addHeapSnapshotChunk", { chunk });
        sent += Buffer.byteLength(chunk);
        onDisk.push(await sizeOnDisk(dir, () => true, sent));
      }
      return {};
    };
    const r = await takeHeapsnapshot({ savePath: path() });
    expect(onDisk).toEqual([13, 1013, 2013, 2015]);
    expect(readFileSync(path(), "utf8")).toBe(chunks.join(""));
    expect(r).toMatchObject({ path: path(), bytes: 2015, chunks: 4 });
    expect(partials(dir)).toEqual([]);
  });

  test("a character split across two chunks survives", async () => {
    fake.handlers["HeapProfiler.takeHeapSnapshot"] = (_p, ctx) => {
      ctx.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: '"\ud83d' });
      ctx.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: '\ude00"' });
      return {};
    };
    const r = await takeHeapsnapshot({ savePath: path() });
    expect(readFileSync(path(), "utf8")).toBe('"\u{1f600}"');
    expect(r.bytes).toBe(6);
  });

  test("no chunks is an error and leaves an existing file alone", async () => {
    writeFileSync(path(), "old");
    await expect(takeHeapsnapshot({ savePath: path() })).rejects.toThrow("produced no chunks");
    expect(readFileSync(path(), "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["a.heapsnapshot"]);
  });

  test("a capture that fails half way leaves no file", async () => {
    fake.handlers["HeapProfiler.takeHeapSnapshot"] = async (_p, ctx) => {
      ctx.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "half" });
      expect(await sizeOnDisk(dir, () => true, 4)).toBe(4);
      throw new Error("tab crashed");
    };
    await expect(takeHeapsnapshot({ savePath: path() })).rejects.toThrow("tab crashed");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a write error is reported", async () => {
    fake.handlers["HeapProfiler.takeHeapSnapshot"] = (_p, ctx) => {
      ctx.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "x" });
      return {};
    };
    await expect(takeHeapsnapshot({ savePath: join(dir, "missing", "a") })).rejects.toThrow("ENOENT");
  });
});

describe("StreamFile", () => {
  test("writes through a symlink and keeps it", () => {
    writeFileSync(join(dir, "real"), "old");
    symlinkSync(join(dir, "real"), join(dir, "link"));
    const f = new StreamFile(join(dir, "link"));
    f.append("new");
    expect(f.finish()).toBe(3);
    expect(readFileSync(join(dir, "real"), "utf8")).toBe("new");
    expect(readdirSync(dir).sort()).toEqual(["link", "real"]);
  });

  test("creates the file a dangling symlink points at", () => {
    // Through a symlinked directory, where ".." means the real parent and not the one in the path.
    mkdirSync(join(dir, "deep", "real"), { recursive: true });
    symlinkSync(join(dir, "deep", "real"), join(dir, "alias"));
    symlinkSync("../later", join(dir, "alias", "link"));
    const f = new StreamFile(join(dir, "alias", "link"));
    f.append("new");
    f.finish();
    expect(readFileSync(join(dir, "deep", "later"), "utf8")).toBe("new");
    expect(readdirSync(join(dir, "deep", "real"))).toEqual(["link"]);
  });

  test("a process that exits mid-dump leaves no partial file", () => {
    const script = `
      const { StreamFile } = await import(${JSON.stringify(join(import.meta.dir, "../src/tools/streamFile.ts"))});
      const { readdirSync } = await import("node:fs");
      new StreamFile(process.argv[1] + "/a").append("x");
      console.log(readdirSync(process.argv[1]).length);
      process.exit(0);
    `;
    const r = spawnSync(process.execPath, ["-e", script, dir], { encoding: "utf8" });
    expect(r.stdout.trim()).toBe("1");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("discard removes the partial file and stops later writes", () => {
    const f = new StreamFile(join(dir, "a"));
    f.append("x");
    f.discard();
    f.append("y");
    expect(readdirSync(dir)).toEqual([]);
    expect(() => f.finish()).toThrow("discarded");
  });
});

describe("trace", () => {
  const events = [
    { name: "navigationStart", ts: 1000 },
    { name: "firstContentfulPaint", ts: 51_000, args: { t: 'q"é\u{1f600}' } },
    { name: "RunTask", ts: 60_000, dur: 90_000 },
    { name: "LayoutShift", ts: 70_000, args: { data: { score: 0.1 } } },
    { ph: "M" },
  ];
  const trace = (batches: unknown[][]) => {
    fake.handlers["Tracing.end"] = (_p, ctx) => {
      setTimeout(() => {
        for (const value of batches) ctx.emit("Tracing.dataCollected", { value });
        ctx.emit("Tracing.tracingComplete");
      }, 5);
      return {};
    };
    return performanceTrace({ durationMs: 1 });
  };

  test("the file and metrics equal the ones built from the whole array", async () => {
    const r = await trace([events.slice(0, 2), [], events.slice(2)]);
    try {
      const whole = JSON.stringify({ traceEvents: events, metadata: { source: "cdp-toolkit" } });
      expect(readFileSync(r.path, "utf8")).toBe(whole);
      expect(r.bytes).toBe(Buffer.byteLength(whole));
      expect(r.events).toBe(5);
      expect(r.metrics).toEqual(analyzeEvents(events));
      expect(r.metrics.metrics.fcpMs).toBe(50);
    } finally {
      rmSync(r.path, { force: true });
    }
  });

  test("an empty trace is still a valid file", async () => {
    const r = await trace([]);
    try {
      expect(readFileSync(r.path, "utf8")).toBe('{"traceEvents":[],"metadata":{"source":"cdp-toolkit"}}');
      expect(r.events).toBe(0);
    } finally {
      rmSync(r.path, { force: true });
    }
  });

  test("events reach the disk batch by batch", async () => {
    const sizes: number[] = [];
    const mine = (f: string) => f.startsWith("trace-") && f.includes(`.partial-${process.pid}-`);
    fake.handlers["Tracing.end"] = (_p, ctx) => {
      void (async () => {
        for (let i = 0; i < 3; i++) {
          ctx.emit("Tracing.dataCollected", { value: [{ name: `e${i}` }] });
          sizes.push(await sizeOnDisk(ARTIFACT_DIR, mine, (sizes.at(-1) ?? 0) + 1));
        }
        ctx.emit("Tracing.tracingComplete");
      })();
      return {};
    };
    const r = await performanceTrace({ durationMs: 1 });
    rmSync(r.path, { force: true });
    expect(sizes[0]).toBeGreaterThan(0);
    expect(sizes[1]).toBeGreaterThan(sizes[0]!);
    expect(sizes[2]).toBeGreaterThan(sizes[1]!);
  });
});
