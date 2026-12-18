/**
 * Browser half of `cdp install`: binary detection, debug-launch alias generation, and an
 * idempotent shell-rc append. The other half (harness/MCP config) lives in a sibling module and
 * is not this file's concern — this file only knows about browsers and shell rc files.
 *
 * Zero runtime dependencies beyond node:fs, node:fs/promises, node:os, node:path.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { windowsLocalAppData, windowsToWslPath, type WslProbe } from "../wsl.ts";

export type BrowserChoice = "arc" | "brave" | "chrome" | "edge" | "firefox" | "vivaldi" | "helium";

export interface BrowserInfo {
  choice: BrowserChoice;
  /**
   * The binary path or command name to launch. When a PATH-relative name (e.g. "google-chrome")
   * is the chosen candidate, this is returned UNRESOLVED — as the bare name, not an absolute path
   * scanned off today's PATH — so the alias stays portable and lets the shell re-resolve it against
   * PATH at invocation time rather than pinning it to wherever it happened to be found right now.
   */
  binary: string;
  found: boolean;
}

export interface AliasOptions {
  choice: BrowserChoice;
  port: number;
  aliasName?: string;
  profileDir?: string;
  /**
   * WSL mode: cdp-toolkit runs inside WSL 2 and the browser is the WINDOWS one. Pass the probe
   * (src/wsl.ts) the caller used to decide it is in WSL. The binary becomes the Windows .exe
   * seen through /mnt/c, and the profile dir a Windows path under %LOCALAPPDATA%, because a
   * Windows browser cannot keep its profile on the Linux side.
   */
  wsl?: WslProbe;
}

export interface RcAppendResult {
  rcPath: string;
  action: "created-block" | "replaced-block" | "unchanged";
}

/* ------------------------------- binary detection ------------------------------- */

/**
 * Per-choice candidate lists, built fresh on every call so env var overrides (CHROME_BIN /
 * ARC_BIN / VIVALDI_BIN / HELIUM_BIN / FIREFOX_BIN) are read live rather than captured once at module load — important for
 * tests that set/restore these env vars around a single call.
 *
 * macOS-first, Linux fallback. Order mirrors the spec: env override, then the macOS .app bundle
 * path, then PATH-relative command names. Arc is macOS-mostly, so found=false on Linux (nothing
 * in this list resolves there) is expected, not a bug.
 */
const CANDIDATE_BUILDERS: Record<BrowserChoice, () => Array<string | undefined>> = {
  chrome: () => [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "google-chrome",
    "google-chrome-stable",
    "chromium",
  ],
  arc: () => [process.env.ARC_BIN, "/Applications/Arc.app/Contents/MacOS/Arc", "arc"],
  brave: () => [
    process.env.BRAVE_BIN,
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "brave-browser",
    "brave",
  ],
  edge: () => [
    process.env.EDGE_BIN,
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "microsoft-edge",
    "microsoft-edge-stable",
  ],
  vivaldi: () => [
    process.env.VIVALDI_BIN,
    "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
    "vivaldi",
    "/usr/bin/vivaldi",
  ],
  // macOS path VERIFIED (Helium 0.22.5.1, bundle net.imput.helium). Linux names are UNVERIFIED:
  // Helium ships as an AppImage/tarball whose binary is usually `helium`.
  helium: () => [
    process.env.HELIUM_BIN,
    "/Applications/Helium.app/Contents/MacOS/Helium",
    "helium",
    "/usr/bin/helium",
  ],
  firefox: () => [
    process.env.FIREFOX_BIN,
    "/Applications/Firefox.app/Contents/MacOS/firefox",
    "firefox",
    "/usr/bin/firefox",
  ],
};

/** Scan $PATH for `cmd`. Used only to decide `found` for a bare candidate — never to rewrite it. */
function existsOnPath(cmd: string): boolean {
  const pathEnv = process.env.PATH;
  if (!pathEnv) return false;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    if (existsSync(join(dir, cmd))) return true;
  }
  return false;
}

/**
 * Mirrors the resolveBinary logic in src/bidi/launch.ts: an ABSOLUTE candidate counts only if it
 * exists on disk (otherwise a hardcoded macOS path would shadow a real PATH fallback on Linux and
 * yield a not-found result at spawn time); a bare PATH name is returned as-is, unresolved, for the
 * shell to resolve — but IS checked against $PATH here purely to set an accurate `found` flag.
 */
function resolveCandidate(candidates: Array<string | undefined>): { binary: string; found: boolean } {
  let lastDefined = "";
  for (const c of candidates) {
    if (!c) continue;
    lastDefined = c;
    if (c.startsWith("/")) {
      if (existsSync(c)) return { binary: c, found: true };
      continue;
    }
    if (existsOnPath(c)) return { binary: c, found: true };
  }
  return { binary: lastDefined, found: false };
}

/**
 * Windows-side candidates, as /mnt paths, for WSL mode. Chrome, Edge, Vivaldi and Firefox are
 * their installers' default locations (per-machine under Program Files, per-user under
 * %LOCALAPPDATA%). Arc and Helium are UNVERIFIED guesses: set ARC_BIN / HELIUM_BIN if they miss.
 */
function windowsCandidates(choice: BrowserChoice, wsl: WslProbe): string[] {
  const pf = "/mnt/c/Program Files";
  const pf86 = "/mnt/c/Program Files (x86)";
  const lad = windowsLocalAppData(wsl);
  const local = lad ? windowsToWslPath(lad) : undefined;
  const within = (...paths: Array<string | undefined>) => paths.filter((p): p is string => !!p);
  switch (choice) {
    case "chrome":
      return within(`${pf}/Google/Chrome/Application/chrome.exe`, `${pf86}/Google/Chrome/Application/chrome.exe`, local && `${local}/Google/Chrome/Application/chrome.exe`);
    case "brave":
      return within(`${pf}/BraveSoftware/Brave-Browser/Application/brave.exe`, local && `${local}/BraveSoftware/Brave-Browser/Application/brave.exe`);
    case "edge":
      return within(`${pf86}/Microsoft/Edge/Application/msedge.exe`, `${pf}/Microsoft/Edge/Application/msedge.exe`);
    case "vivaldi":
      return within(local && `${local}/Vivaldi/Application/vivaldi.exe`, `${pf}/Vivaldi/Application/vivaldi.exe`);
    case "firefox":
      return within(`${pf}/Mozilla Firefox/firefox.exe`, `${pf86}/Mozilla Firefox/firefox.exe`);
    case "arc":
      return within(local && `${local}/Microsoft/WindowsApps/Arc.exe`);
    case "helium":
      return within(local && `${local}/imput/Helium/Application/chrome.exe`);
  }
}

export function detectBrowser(choice: BrowserChoice, wsl?: WslProbe): BrowserInfo {
  if (wsl) {
    const override = process.env[`${choice.toUpperCase()}_BIN`];
    const candidates = [...(override ? [override] : []), ...windowsCandidates(choice, wsl)];
    const hit = candidates.find((c) => wsl.exists(c));
    return { choice, binary: hit ?? candidates[0] ?? `${choice}.exe`, found: hit !== undefined };
  }
  const { binary, found } = resolveCandidate(CANDIDATE_BUILDERS[choice]());
  return { choice, binary, found };
}

/* ------------------------------- alias generation ------------------------------- */

function defaultProfileDir(choice: BrowserChoice, wsl?: WslProbe): string {
  // WSL mode: a Windows path the Windows browser can own. %LOCALAPPDATA% is read once here
  // (cmd.exe does not run when the alias does), with C:\ as the fallback when cmd.exe is absent.
  if (wsl) return `${windowsLocalAppData(wsl) ?? "C:"}\\cdp-toolkit\\${choice}-profile`;
  // Literal $HOME (not resolved via os.homedir()) so it survives into the alias's stored text and
  // expands fresh every time the alias runs — see the two-phase alias substitution note below.
  return `$HOME/.cdp-toolkit/${choice}-profile`;
}

export function defaultAliasName(choice: BrowserChoice): string {
  return `cdp-${choice}`;
}

/**
 * The launch flags only (no binary). Chrome, Arc, Vivaldi and Helium are all Chromium-based and accept
 * Chrome's flags, so they share a shape: --remote-debugging-port plus a DEDICATED
 * --user-data-dir. The dedicated profile is required, not cosmetic — Chrome silently ignores
 * --remote-debugging-port when it hands off to an already-running instance on the default
 * profile, so the port never opens and there is no error, just a hung attach later.
 *
 * Firefox's --marionette flag is likewise required, not optional: cdp-toolkit's Firefox
 * orphan-recovery path (src/bidi/launch.ts's header comment) uses the Marionette side channel to
 * recover a dropped BiDi connection, and that recovery cannot fire without it.
 */
export function browserLaunchArgs(o: AliasOptions): string[] {
  const profileDir = o.profileDir ?? defaultProfileDir(o.choice, o.wsl);
  if (o.choice === "firefox") {
    return ["--remote-debugging-port", String(o.port), "--marionette", "--no-remote", "--profile", profileDir];
  }
  return [`--remote-debugging-port=${o.port}`, `--user-data-dir=${profileDir}`];
}

/** Quote only if needed: wrapping a plain token in quotes is harmless but unquoted-with-a-space breaks word splitting. */
function shellQuoteIfSpaced(token: string): string {
  return /\s/.test(token) ? `"${token}"` : token;
}

/**
 * WSL mode's flags carry Windows paths, whose backslashes the shell would eat unquoted. Inside
 * double quotes bash keeps `\U`, `\A` and the like as written, so `--flag=C:\x` becomes
 * `--flag="C:\x"` (and a bare path argument just `"C:\x"`).
 */
function shellQuoteWindowsArg(token: string): string {
  if (!/[\\\s]/.test(token)) return token;
  const eq = token.indexOf("=");
  if (token.startsWith("--") && eq !== -1) return `${token.slice(0, eq + 1)}"${token.slice(eq + 1)}"`;
  return `"${token}"`;
}

/**
 * A single `alias name='<binary> <flags>'` line. The whole value is wrapped in single quotes (so
 * it is stored literally, unexpanded, when the alias is DEFINED); the binary is additionally
 * double-quoted when it contains a space (the macOS "Google Chrome.app" / future spaced paths),
 * because shell alias substitution is a two-phase process — text substitution first, then a fresh
 * parse of the substituted text — so the inner double quotes and the bare $HOME in the profile
 * dir both take effect correctly at every INVOCATION of the alias, not at definition time.
 */
export function aliasLine(o: AliasOptions): string {
  const name = o.aliasName ?? defaultAliasName(o.choice);
  const { binary } = detectBrowser(o.choice, o.wsl);
  const flags = browserLaunchArgs(o).map((a) => (o.wsl ? shellQuoteWindowsArg(a) : a));
  const parts = [o.wsl ? `"${binary}"` : shellQuoteIfSpaced(binary), ...flags];
  // A ' in the value (a Windows user named O'Brien) would end the single-quoted alias early.
  return `alias ${name}='${parts.join(" ").replace(/'/g, "'\\''")}'`;
}

/* ------------------------------- shell rc detection ------------------------------- */

export function detectShellRc(): string {
  const shell = process.env.SHELL ?? "";
  if (shell.endsWith("zsh")) return join(homedir(), ".zshrc");
  if (shell.endsWith("bash")) return join(homedir(), ".bashrc");
  return join(homedir(), process.platform === "darwin" ? ".zshrc" : ".bashrc");
}

/* ------------------------------- idempotent rc append ------------------------------- */

const MARKER_START = "# >>> cdp-toolkit alias >>>";
const MARKER_END = "# <<< cdp-toolkit alias <<<";

function ensureTrailingNewline(s: string): string {
  return s.endsWith("\n") ? s : `${s}\n`;
}

/**
 * Idempotently write ONE marker block into rcPath, replacing its body in place on re-runs rather
 * than accumulating duplicates. The wizard owns composing aliasBlockBody (e.g. joining several
 * browsers' alias lines with "\n") — this function only manages the single marker block, so
 * calling it again with a fuller body updates the same block rather than adding a second one.
 */
export async function appendAliasToRc(rcPath: string, aliasBlockBody: string): Promise<RcAppendResult> {
  let existing = "";
  try {
    existing = await readFile(rcPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  const block = `${MARKER_START}\n${aliasBlockBody}\n${MARKER_END}`;

  const startIdx = existing.indexOf(MARKER_START);
  const endIdx = existing.indexOf(MARKER_END);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const endOfEndLine = existing.indexOf("\n", endIdx);
    const before = existing.slice(0, startIdx);
    const after = endOfEndLine === -1 ? "" : existing.slice(endOfEndLine + 1);
    const existingBlock = existing.slice(startIdx, endOfEndLine === -1 ? existing.length : endOfEndLine);

    if (existingBlock === block) {
      return { rcPath, action: "unchanged" };
    }

    const next = ensureTrailingNewline(`${before}${block}\n${after}`);
    await writeFile(rcPath, next, "utf8");
    return { rcPath, action: "replaced-block" };
  }

  await mkdir(dirname(rcPath), { recursive: true });
  const sep = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
  const next = `${existing}${sep}${block}\n`;
  await writeFile(rcPath, next, "utf8");
  return { rcPath, action: "created-block" };
}
