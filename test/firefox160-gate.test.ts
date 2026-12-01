/**
 * #27: the live-Firefox gate must never run a Firefox binary nobody opted into, and must read a macOS
 * bundle's version from its Info.plist instead of executing it (an exec of a never-opened app pops
 * Gatekeeper's first-open dialog in front of the user). The fake binary below records every exec in a
 * marker file, so "not executed" is observed, not assumed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleMajor, firefoxMajor } from "./helpers/firefox160.ts";

const root = mkdtempSync(join(tmpdir(), "ff160-gate-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fakeApp(version: string): { bin: string; marker: string } {
  const app = join(root, `Firefox-${version}.app`, "Contents");
  mkdirSync(join(app, "MacOS"), { recursive: true });
  writeFileSync(
    join(app, "Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict>\n<key>CFBundleShortVersionString</key>\n<string>${version}</string>\n</dict></plist>\n`,
  );
  const marker = join(root, `ran-${version}`);
  const bin = join(app, "MacOS", "firefox");
  writeFileSync(bin, `#!/bin/sh\ntouch '${marker}'\necho "Mozilla Firefox 999.0"\n`);
  chmodSync(bin, 0o755);
  return { bin, marker };
}

describe("firefox160 gate (#27)", () => {
  test("a bundle's version comes from Info.plist, and the binary is never executed", () => {
    const { bin, marker } = fakeApp("153.0.3");
    expect(bundleMajor(bin)).toBe(153);
    expect(firefoxMajor(bin)).toBe(153);
    expect(existsSync(marker)).toBe(false);
  });

  test("a bundle with an unparseable plist is still never executed", () => {
    const { bin, marker } = fakeApp("x");
    writeFileSync(join(bin, "..", "..", "Info.plist"), "bplist00\u0000binary");
    expect(firefoxMajor(bin)).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  test("control: a non-bundle binary IS probed with --version (the marker check can fail)", () => {
    const dir = join(root, "bare");
    mkdirSync(dir, { recursive: true });
    const marker = join(root, "ran-bare");
    const bin = join(dir, "firefox");
    writeFileSync(bin, `#!/bin/sh\ntouch '${marker}'\necho "Mozilla Firefox 161.0"\n`);
    chmodSync(bin, 0o755);
    expect(bundleMajor(bin)).toBeNull();
    expect(firefoxMajor(bin)).toBe(161);
    expect(existsSync(marker)).toBe(true);
  });

  test("with FIREFOX_BIN unset the gate is closed and nothing is discovered or run", () => {
    const env = { ...process.env };
    delete env.FIREFOX_BIN;
    const r = Bun.spawnSync(
      [process.execPath, "-e", 'const m = await import("./test/helpers/firefox160.ts"); console.log(JSON.stringify([m.FIREFOX_BIN, m.HAVE_FIREFOX_160]))'],
      { env, cwd: join(import.meta.dir, "..") },
    );
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString().trim())).toEqual(["", false]);
  });
});
