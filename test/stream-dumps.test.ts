/**
 * Heap snapshots and traces go to disk as they arrive (src/tools/streamFile.ts). The tests look at
 * the partial file while the dump is still coming in, so a return to "gather it all, then write"
 * fails here.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
const pause = (ms = 40) => new Promise((r) => setTimeout(r, ms));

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
    fake.handlers["HeapProfiler.takeHeapSnapshot"] = async (_p, ctx) => {
      for (const chunk of chunks) {
        ctx.emit("HeapProfiler.addHeapSnapshotChunk", { chunk });
        await pause();
        const [part] = partials(dir);
        onDisk.push(part ? statSync(join(dir, part)).size : 0);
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
      await pause();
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
    fake.handlers["Tracing.end"] = (_p, ctx) => {
      void (async () => {
        for (let i = 0; i < 3; i++) {
          ctx.emit("Tracing.dataCollected", { value: [{ name: `e${i}` }] });
          await pause();
          sizes.push(partialTraceSize());
        }
        ctx.emit("Tracing.tracingComplete");
      })();
      return {};
    };
    const partialTraceSize = () => {
      const part = partials(ARTIFACT_DIR).find((f) => f.startsWith("trace-") && f.includes(`.partial-${process.pid}-`));
      return part ? statSync(join(ARTIFACT_DIR, part)).size : 0;
    };
    const r = await performanceTrace({ durationMs: 1 });
    rmSync(r.path, { force: true });
    expect(sizes[0]).toBeGreaterThan(0);
    expect(sizes[1]).toBeGreaterThan(sizes[0]!);
    expect(sizes[2]).toBeGreaterThan(sizes[1]!);
  });
});
