/**
 * streamFile.ts: write a big CDP dump to disk while it arrives, instead of holding all of it.
 *
 * The text goes to `<path>.partial-<pid>-<n>` and is renamed onto `path` by finish(), so a failed
 * capture leaves no file behind and never damages one that was already there.
 *
 * WRITES ARE SYNCHRONOUS, on purpose. They run inside the socket's message handler, so the next
 * message is not read until this one is on disk, and memory stays at one message however slow the
 * disk is. An async write would let the messages queue up in memory, which is the thing to avoid.
 *
 * append() never throws: a throw inside a socket handler reaches nobody. The first error is kept,
 * later text is dropped, and finish() throws it.
 */
import { closeSync, openSync, readlinkSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";

let counter = 0;

/** Files with a partial on disk. A tool's `finally` never runs when the process exits under it. */
const open = new Set<StreamFile>();
let exitHook = false;

function discardOnExit(file: StreamFile): void {
  open.add(file);
  if (exitHook) return;
  exitHook = true;
  process.on("exit", () => {
    for (const f of [...open]) f.discard();
  });
}

/** The file a symlink points at, even one not created yet, like the plain write this replaces. */
function throughLink(path: string): string {
  let at = path;
  for (let hops = 0; hops < 40; hops++) {
    try {
      return realpathSync(at);
    } catch {
      try {
        at = resolve(realpathSync(dirname(at)), readlinkSync(at));
      } catch {
        return at; // not a link: a new file
      }
    }
  }
  return path;
}

export class StreamFile {
  private fd: number | undefined;
  private partPath: string | undefined;
  private error: unknown;
  private failed = false;
  /** A high surrogate that ended the last piece: its other half starts the next one. */
  private carry = "";
  private written = 0;

  private readonly path: string;

  /** The directory must exist by the first append(), which is when the partial file is opened. */
  constructor(path: string) {
    this.path = throughLink(path);
  }

  /** True when no text came at all. A failed write is not "empty": finish() reports it. */
  get empty(): boolean {
    return !this.failed && this.written === 0 && this.carry === "";
  }

  append(text: string): void {
    if (this.failed || text.length === 0) return;
    let piece = this.carry + text;
    this.carry = "";
    const last = piece.charCodeAt(piece.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      this.carry = piece.slice(-1);
      piece = piece.slice(0, -1);
    }
    this.write(piece);
  }

  private write(piece: string): void {
    try {
      if (this.fd === undefined) {
        this.partPath = `${this.path}.partial-${process.pid}-${++counter}`;
        this.fd = openSync(this.partPath, "w");
        discardOnExit(this);
      }
      const buf = Buffer.from(piece, "utf8");
      let at = 0;
      while (at < buf.length) at += writeSync(this.fd, buf, at, buf.length - at);
      this.written += buf.length;
    } catch (err) {
      this.fail(err);
    }
  }

  /** Record a failure of the producer: nothing more is written and finish() throws it. */
  fail(err: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.error = err;
  }

  /** Close the file and move it to its path. Returns its size; throws the first error append() hit. */
  finish(): number {
    try {
      if (this.carry) {
        const rest = this.carry;
        this.carry = "";
        if (!this.failed) this.write(rest);
      }
      if (this.failed) throw this.error;
      if (this.fd === undefined || this.partPath === undefined) throw new Error("nothing was written");
      closeSync(this.fd);
      this.fd = undefined;
      renameSync(this.partPath, this.path);
      this.partPath = undefined;
      return this.written;
    } finally {
      this.discard();
    }
  }

  /** Drop the partial file. Safe to call at any time, and a no-op after finish(). */
  discard(): void {
    this.fail(new Error("discarded"));
    open.delete(this);
    try {
      if (this.fd !== undefined) closeSync(this.fd);
    } catch {
      /* the original error matters more */
    }
    this.fd = undefined;
    if (this.partPath !== undefined) rmSync(this.partPath, { force: true });
    this.partPath = undefined;
  }
}
