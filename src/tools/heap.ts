/**
 * heap.ts: `take_heapsnapshot` over raw CDP.
 *
 * Captures a V8 heap snapshot of a page target and writes it as a
 * `.heapsnapshot` file (the JSON format DevTools' Memory panel loads).
 *
 * CDP semantics this module relies on:
 *   - `HeapProfiler.takeHeapSnapshot` streams the snapshot back as a sequence
 *     of `HeapProfiler.addHeapSnapshotChunk` events. The command's own result
 *     does NOT carry the data; it resolves only after the final chunk has been
 *     emitted. So we subscribe to the chunk event first, append every chunk to
 *     the file as it arrives (streamFile.ts), then `await` the command; once it
 *     resolves the file holds the complete snapshot. The whole snapshot is never
 *     in memory.
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { openPage } from "../client.ts";
import { StreamFile } from "./streamFile.ts";
import type { TargetSelector } from "../types.ts";

const ARTIFACT_DIR = process.env.CDP_ARTIFACT_DIR ?? "/tmp/cdp-toolkit";

export interface TakeHeapsnapshotArgs {
  /** Page selector (defaults to the active page). */
  target?: TargetSelector;
  /** Override the output path. When relative, resolved under ARTIFACT_DIR. */
  savePath?: string;
}

export interface TakeHeapsnapshotResult {
  path: string;
  bytes: number;
  /** Number of `addHeapSnapshotChunk` events written. */
  chunks: number;
  target: { id: string; url: string; title: string };
}

/** A short, fs-safe stamp derived from the target id and the current time. */
function stamp(targetId: string): string {
  const short = targetId.slice(0, 8);
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  return `${short}-${iso}`;
}

/**
 * Take a V8 heap snapshot of the selected page and persist it as a
 * `.heapsnapshot` file under ARTIFACT_DIR (or `savePath`).
 */
export async function takeHeapsnapshot(
  args: TakeHeapsnapshotArgs = {},
): Promise<TakeHeapsnapshotResult> {
  // Its own socket, not the shared one: a snapshot can be hundreds of MB, and on a shared socket
  // every other call's reply would wait behind it.
  const { conn, target } = await openPage(args.target);
  let file: StreamFile | undefined;
  try {
    await conn.send("HeapProfiler.enable");

    await mkdir(ARTIFACT_DIR, { recursive: true });
    const path = args.savePath
      ? args.savePath.startsWith("/")
        ? args.savePath
        : join(ARTIFACT_DIR, args.savePath)
      : join(ARTIFACT_DIR, `take_heapsnapshot-${stamp(target.id)}.heapsnapshot`);
    const out = (file = new StreamFile(path));

    // Subscribe BEFORE issuing the command so we don't miss early chunks.
    let chunks = 0;
    const off = conn.on("HeapProfiler.addHeapSnapshotChunk", (params) => {
      const chunk = (params as { chunk?: unknown }).chunk;
      if (typeof chunk !== "string") return;
      chunks += 1;
      out.append(chunk);
    });

    try {
      // Resolves only after the final addHeapSnapshotChunk has fired. We grant
      // it a generous timeout: heap snapshots of large pages can take a while.
      await conn.send(
        "HeapProfiler.takeHeapSnapshot",
        { reportProgress: false, captureNumericValue: false },
        { timeoutMs: 120_000 },
      );
    } finally {
      off();
    }

    if (out.empty) throw new Error("HeapProfiler.takeHeapSnapshot produced no chunks");
    const bytes = out.finish();

    return {
      path,
      bytes,
      chunks,
      target: { id: target.id, url: target.url, title: target.title },
    };
  } finally {
    conn.close();
    file?.discard();
  }
}

/* ----------------------------------------------------------------------------
 * CDP methods/domains used:
 *   - HeapProfiler.enable
 *   - HeapProfiler.takeHeapSnapshot           (command; resolves after last chunk)
 *   - HeapProfiler.addHeapSnapshotChunk        (event; appended to the file)
 *
 * Parity gaps vs chrome-devtools-mcp `take_heapsnapshot`:
 *   - reportProgress is forced false; no incremental progress callbacks surfaced.
 *   - Returns {path,bytes,chunks,target} only; does not parse/summarize the
 *     snapshot (node counts, retained sizes); the .heapsnapshot file is for the
 *     DevTools Memory panel to load, matching the MCP tool's artifact behavior.
 * --------------------------------------------------------------------------*/
