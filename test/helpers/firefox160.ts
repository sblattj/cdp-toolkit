/**
 * Gate for live Firefox 160+ tests: an EXPLICIT FIREFOX_BIN whose version is 160 or newer.
 *
 * Opt-in only (#27). A Firefox that merely exists in /Applications is never picked up, and nothing
 * here runs a binary nobody asked for. Running the macOS app (even `firefox --version`) on a Mac where
 * it was never opened makes Gatekeeper show its first-open dialog in front of the user, and
 * the dialog outlives the exec's timeout. `bun test` imports this module from five files, so an
 * implicit probe ran on every test run. To run the live layer locally:
 *   FIREFOX_BIN=/Applications/Firefox.app/Contents/MacOS/firefox bun test
 * A bare `firefox` on PATH (a CI runner's stub) is not used either: it can take longer than the launch
 * timeout to open its debug port on a cold start, and a runner image that ships an older Firefox fails
 * every 160-only feature.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Version from the enclosing macOS bundle's Info.plist (`X.app/Contents/MacOS/bin` ->
 * `X.app/Contents/Info.plist`), read as a file: no exec, so no Gatekeeper prompt. Null when `bin`
 * is not inside a bundle or the plist has no CFBundleShortVersionString.
 */
export function inBundle(bin: string): boolean {
  return dirname(bin).endsWith(join(".app", "Contents", "MacOS"));
}

export function bundleMajor(bin: string): number | null {
  if (!inBundle(bin)) return null;
  const macos = dirname(bin);
  try {
    const plist = readFileSync(join(dirname(macos), "Info.plist"), "utf8");
    const m = /<key>CFBundleShortVersionString<\/key>\s*<string>(\d+)/.exec(plist);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Major version of an explicitly chosen binary. Inside a macOS bundle: the plist only, never an exec
 * (an unreadable or binary plist gives null, which the gate treats as "trust the explicit choice").
 * Outside a bundle: `--version`.
 */
export function firefoxMajor(bin: string): number | null {
  if (inBundle(bin)) return bundleMajor(bin);
  if (!existsSync(bin)) return null;
  try {
    const out = execFileSync(bin, ["--version"], { timeout: 10_000, encoding: "utf8" });
    const m = /(\d+)\.\d+/.exec(out);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/** The explicitly configured Firefox, or "" (live tests skip). Never a discovered install. */
export const FIREFOX_BIN = process.env.FIREFOX_BIN ?? "";
const major = FIREFOX_BIN ? firefoxMajor(FIREFOX_BIN) : null;
/** True when FIREFOX_BIN names a Firefox 160+ binary. Unknown version: trust the explicit choice. */
export const HAVE_FIREFOX_160 = Boolean(FIREFOX_BIN) && (major === null || major >= 160);
