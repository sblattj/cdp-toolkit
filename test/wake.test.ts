/**
 * sendWaking (src/cdp/wake.ts, issue #25) against a scripted in-process connection: a healthy tab,
 * a frozen tab the wake fixes, a discarded tab (both ways it shows up), a busy tab (keeps
 * waiting), and the rule that nothing here ever takes focus.
 */
import { describe, expect, test } from "bun:test";
import { CdpError } from "../src/client.ts";
import type { PageConnection } from "../src/cdp/session.ts";
import { GRACE_MS, PROBE_MS, isTabAsleepError, sendWaking } from "../src/cdp/wake.ts";

interface Tab {
  /** How the enable behaves. */
  enable: "answers" | "after-wake" | "never" | number;
  /** How a screenshot behaves: "error" = fails at once (no renderer), "hang" = never answers. */
  shot?: "error" | "hang";
  /** The current history entry's transitionType. */
  transition?: string;
  timeoutMs?: number;
}

function fakeTab(tab: Tab) {
  const sent: string[] = [];
  let wake: (() => void) | undefined;
  const timeoutMs = tab.timeoutMs ?? 15_000;
  const conn: PageConnection = {
    send<T>(method: string, _params?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<T> {
      sent.push(method);
      const never = (ms: number) =>
        new Promise<T>((_, rej) => setTimeout(() => rej(new CdpError(`'${method}' timed out after ${ms}ms`)), ms));
      const ms = opts?.timeoutMs ?? timeoutMs;
      switch (method) {
        case "Page.setWebLifecycleState":
          wake?.();
          return Promise.resolve({} as T);
        case "Page.captureScreenshot":
          return tab.shot === "error" ? Promise.reject(new CdpError("Internal error")) : never(ms);
        case "Page.getNavigationHistory":
          return Promise.resolve({ currentIndex: 0, entries: [{ transitionType: tab.transition ?? "typed" }] } as T);
      }
      if (!method.endsWith(".enable")) return Promise.resolve({} as T);
      if (tab.enable === "answers") return Promise.resolve({} as T);
      if (tab.enable === "after-wake") return new Promise<T>((res) => (wake = () => setTimeout(() => res({} as T), 10)));
      if (typeof tab.enable === "number" && tab.enable < timeoutMs) {
        const after = tab.enable;
        return new Promise<T>((res) => setTimeout(() => res({} as T), after));
      }
      return never(timeoutMs);
    },
    on: () => () => undefined,
    waitFor: () => new Promise(() => undefined),
    close: () => undefined,
  };
  return { conn, sent };
}

const FOCUS = ["Target.activateTarget", "Page.bringToFront"];
const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as Error & { code?: string; data?: { reason?: string } });

describe("sendWaking (issue #25)", () => {
  test("a healthy tab sends only the enable", async () => {
    const { conn, sent } = fakeTab({ enable: "answers" });
    await sendWaking(conn, "Runtime.enable");
    expect(sent).toEqual(["Runtime.enable"]);
  });

  test("a frozen tab is woken with Page.setWebLifecycleState {active} and the enable resolves", async () => {
    const { conn, sent } = fakeTab({ enable: "after-wake" });
    const t0 = Date.now();
    await sendWaking(conn, "Runtime.enable");
    expect(sent).toEqual(["Runtime.enable", "Page.setWebLifecycleState"]);
    expect(Date.now() - t0).toBeLessThan(PROBE_MS + GRACE_MS);
  });

  test("a discarded tab (screenshot fails at once) fails in about 1s with the reload hint", async () => {
    const { conn, sent } = fakeTab({ enable: "never", shot: "error", transition: "reload" });
    const t0 = Date.now();
    const err = await failure(sendWaking(conn, "Runtime.enable"));
    const ms = Date.now() - t0;
    expect(isTabAsleepError(err)).toBe(true);
    expect(err?.data?.reason).toBe("discarded");
    expect(err?.code).toBe("timeout");
    expect(err?.message).toContain("tab is discarded");
    expect(err?.message).toContain("navigate_page {reload: true}");
    expect(ms).toBeGreaterThanOrEqual(PROBE_MS);
    expect(ms).toBeLessThan(1500);
    expect(sent.slice(0, 2)).toEqual(["Runtime.enable", "Page.setWebLifecycleState"]);
  });

  test("a discarded tab whose screenshot hangs is caught by its rewritten history, still in about 1s", async () => {
    const { conn } = fakeTab({ enable: "never", shot: "hang", transition: "reload" });
    const t0 = Date.now();
    const err = await failure(sendWaking(conn, "Runtime.enable"));
    expect(isTabAsleepError(err)).toBe(true);
    expect(err?.data?.reason).toBe("unresponsive");
    expect(err?.message).toContain("most likely discarded");
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  test("a busy tab (history not rewritten) is not called discarded: the enable is still awaited", async () => {
    const { conn, sent } = fakeTab({ enable: 1800, shot: "hang", transition: "link" });
    const t0 = Date.now();
    await sendWaking(conn, "Runtime.enable");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1700);
    expect(sent).toContain("Page.getNavigationHistory");
  });

  test("a busy tab that never answers gets the usual timeout with a hint, not the asleep error", async () => {
    const { conn } = fakeTab({ enable: "never", shot: "hang", transition: "typed", timeoutMs: 2000 });
    const err = await failure(sendWaking(conn, "Runtime.enable"));
    expect(isTabAsleepError(err)).toBe(false);
    expect(err?.message).toContain("timed out after 2000ms");
    expect(err?.message).toContain("not answering");
  });

  test("never sends a focus-taking command", async () => {
    const tabs: Tab[] = [
      { enable: "answers" },
      { enable: "after-wake" },
      { enable: "never", shot: "error", transition: "reload" },
      { enable: "never", shot: "hang", transition: "reload" },
      { enable: 900, shot: "hang", transition: "link" },
    ];
    for (const tab of tabs) {
      const { conn, sent } = fakeTab(tab);
      await sendWaking(conn, "Page.enable").catch(() => undefined);
      expect(sent.filter((m) => FOCUS.includes(m))).toEqual([]);
    }
  });
});
