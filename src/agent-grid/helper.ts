/**
 * The macOS overlay helper: a ~300-line Swift NSPanel program (AgentGridHelper.swift), shipped as
 * SOURCE inside the bundle and compiled with the system `swiftc` on first use.
 *
 * WHY NATIVE AND WHY COMPILED ON DEMAND. The grid must never take focus and must let clicks pass
 * through. On macOS the primitive that does exactly that is an NSPanel with .nonactivatingPanel,
 * ignoresMouseEvents and an .accessory activation policy, and the global hotkey is Carbon's
 * RegisterEventHotKey, which needs no Accessibility grant. A browser window (focus on open),
 * Electron (~100 MB) or Tauri (a Rust toolchain plus a webview just to draw JPEGs) are all
 * heavier than ~300 lines of Swift. The Command Line Tools ship `swiftc`, so no Xcode is needed,
 * and compiling locally means no unsigned prebuilt binary rides in the npm tarball.
 *
 * The binary is cached under ~/Library/Caches/cdp-toolkit/ keyed by a hash of the source, so an
 * upgrade that changes the Swift recompiles once and an unchanged one never does.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
// Bun inlines this file's text at build time (scripts/build.ts), so dist/ needs no .swift file.
import SWIFT_SOURCE from "./AgentGridHelper.swift" with { type: "text" };

export const HELPER_SOURCE: string = SWIFT_SOURCE;

export function helperCacheDir(): string {
  return process.env.CDP_AGENT_GRID_CACHE ?? join(homedir(), "Library", "Caches", "cdp-toolkit");
}

export function helperPath(): string {
  const hash = createHash("sha256").update(HELPER_SOURCE).digest("hex").slice(0, 12);
  return join(helperCacheDir(), `agent-grid-helper-${hash}`);
}

/** Path to a compiled helper, building it if needed. Throws with a fix-it message. */
export async function ensureHelper(): Promise<string> {
  if (process.platform !== "darwin") {
    throw new Error(
      "the agent grid overlay is macOS-only for now (it is a native NSPanel). The activity records and watcher are portable; see README 'Agent grid' for Linux and Windows notes.",
    );
  }
  const bin = helperPath();
  if (existsSync(bin)) return bin;
  await mkdir(helperCacheDir(), { recursive: true });
  const src = `${bin}.swift`;
  await writeFile(src, HELPER_SOURCE, "utf8");
  await new Promise<void>((resolve, reject) => {
    execFile("swiftc", ["-O", "-o", bin, src], { timeout: 180_000 }, (err, _out, stderr) => {
      if (err) {
        reject(
          new Error(
            `could not compile the agent grid helper with swiftc (${err.message.split("\n")[0]}). Install the Command Line Tools with: xcode-select --install${stderr ? `\n${String(stderr).slice(0, 2000)}` : ""}`,
          ),
        );
      } else resolve();
    });
  });
  return bin;
}
