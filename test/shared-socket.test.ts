/**
 * The MCP server answers one-shot calls over one kept browser socket per endpoint instead of
 * dialing a page socket each time (src/cdp/session.ts openSharedSession). Counts sockets, so a
 * return to one dial per call fails here.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openPage, openPageForCall, withPage } from "../src/client.ts";
import { disposeSharedSockets } from "../src/cdp/session.ts";
import { isLongLivedProcess, markLongLivedProcess } from "../src/leases.ts";
import { startFakeCdp, type FakeCdpServer } from "./helpers/fake-cdp-server.ts";

const wasLongLived = isLongLivedProcess();
const savedBase = process.env.CDP_BASE;
const fakes: FakeCdpServer[] = [];
let fake: FakeCdpServer;
/** Sends an event on the browser socket itself, as Chrome does for Target.* events. */
let emitOnBrowser: (method: string, params?: unknown) => void;

async function browser(): Promise<FakeCdpServer> {
  let n = 0;
  const { fake: f } = await startFakeCdp({
    targets: [
      { id: "PAGE1", url: "https://one.test/" },
      { id: "PAGE2", url: "https://two.test/" },
    ],
    handlers: {
      "Target.attachToTarget": (_params, ctx) => {
        emitOnBrowser = ctx.emit;
        return { sessionId: `S${++n}` };
      },
      "Runtime.evaluate": () => ({ result: { type: "number", value: 2 } }),
    },
  });
  fakes.push(f);
  return f;
}

const evaluate = (target: string) =>
  withPage(target, (conn) => conn.send<{ result: { value: number } }>("Runtime.evaluate", { expression: "1+1" }));

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

beforeEach(async () => {
  fake = await browser();
  process.env.CDP_BASE = fake.base;
  markLongLivedProcess(true);
});

afterEach(async () => {
  disposeSharedSockets();
  markLongLivedProcess(wasLongLived);
  if (savedBase === undefined) delete process.env.CDP_BASE;
  else process.env.CDP_BASE = savedBase;
  for (const f of fakes.splice(0)) await f.stop();
});

describe("shared browser socket", () => {
  test("many calls on two tabs open one socket, each on its own session", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await evaluate("PAGE1")).result.value).toBe(2);
      await evaluate("PAGE2");
    }
    expect(fake.sockets).toEqual(["browser"]);
    const sessions = fake.messages.filter((m) => m.method === "Runtime.evaluate").map((m) => m.sessionId);
    expect(new Set(sessions).size).toBe(20);
    await until(() => fake.messages.filter((m) => m.method === "Target.detachFromTarget").length === 20);
  });

  test("calls that start together share one socket", async () => {
    await Promise.all(Array.from({ length: 8 }, () => evaluate("PAGE1")));
    expect(fake.sockets).toEqual(["browser"]);
  });

  test("a one-shot process dials the page and leaves nothing open", async () => {
    markLongLivedProcess(false);
    await evaluate("PAGE1");
    await evaluate("PAGE1");
    expect(fake.sockets).toEqual(["PAGE1", "PAGE1"]);
    await until(() => fake.openSockets === 0);
  });

  test("openPage keeps its own socket", async () => {
    const { conn } = await openPage("PAGE1");
    conn.close();
    expect(fake.sockets).toEqual(["PAGE1"]);
  });

  test("a worker keeps its own socket", async () => {
    fake.targets.push({ id: "W1", type: "service_worker", url: "https://one.test/sw.js" });
    const { conn } = await openPageForCall("worker:sw.js");
    conn.close();
    expect(fake.sockets).toEqual(["W1"]);
  });

  test("two endpoints never share a socket", async () => {
    await evaluate("PAGE1");
    const other = await browser();
    process.env.CDP_BASE = other.base;
    await evaluate("PAGE1");
    expect(fake.sockets).toEqual(["browser"]);
    expect(other.sockets).toEqual(["browser"]);
  });

  test("a tab closing mid-call fails that call at once and not its neighbour", async () => {
    let answer: (() => void) | undefined;
    fake.handlers["Runtime.evaluate"] = () =>
      new Promise((resolve) => {
        answer = () => resolve({ result: { type: "number", value: 2 } });
      });
    const doomed = await openPageForCall("PAGE1");
    const neighbour = await openPageForCall("PAGE2");
    const lost = doomed.conn.send("Runtime.evaluate").catch((e: Error) => e.message);
    await until(() => answer !== undefined);
    emitOnBrowser("Target.detachedFromTarget", { sessionId: "S1", targetId: "PAGE1" });
    expect(await lost).toContain("connection closed");
    expect(await doomed.conn.send("Page.enable").catch((e: Error) => e.message)).toContain("connection not open");
    await neighbour.conn.send("Page.enable");
    doomed.conn.close();
    neighbour.conn.close();
    expect(fake.sockets).toEqual(["browser"]);
  });

  test("close() rejects what is still pending, and closing twice is harmless", async () => {
    fake.handlers["Runtime.evaluate"] = () => new Promise(() => {});
    const { conn } = await openPageForCall("PAGE1");
    const lost = conn.send("Runtime.evaluate").catch((e: Error) => e.message);
    conn.close();
    conn.close();
    expect(await lost).toContain("closed by caller");
    await withPage("PAGE2", (c) => c.send("Page.enable"));
    expect(fake.sockets).toEqual(["browser"]);
  });

  test("a restarted browser gets a new socket", async () => {
    let asked = false;
    fake.handlers["Page.reload"] = () => new Promise(() => void (asked = true));
    const { conn } = await openPageForCall("PAGE1");
    const lost = conn.send("Page.reload").catch((e: Error) => e.message);
    await until(() => asked);
    const port = Number(new URL(fake.base).port);
    await fake.stop();
    expect(await lost).toContain("connection closed");
    conn.close();
    await fake.start(port);
    await evaluate("PAGE1");
    expect(fake.sockets).toEqual(["browser", "browser"]);
  });

  test("a refused attach falls back to the page's own socket", async () => {
    fake.handlers["Target.attachToTarget"] = () => {
      throw new Error("Not allowed");
    };
    expect((await evaluate("PAGE1")).result.value).toBe(2);
    await evaluate("PAGE1");
    // The refusal is remembered: the second call does not try the browser socket again.
    expect(fake.sockets).toEqual(["browser", "PAGE1", "PAGE1"]);
    await until(() => fake.openSockets === 0);
  });

  test("a slow command keeps the normal timeout, not the bound on opening the socket", async () => {
    fake.handlers["Runtime.evaluate"] = async () => {
      await new Promise((r) => setTimeout(r, 2_300));
      return { result: { type: "number", value: 2 } };
    };
    expect((await evaluate("PAGE1")).result.value).toBe(2);
    expect(fake.sockets).toEqual(["browser"]);
  });

  test("a browser that never says where its socket is delays calls once, not forever", async () => {
    fake.hangHttp.add("/json/version");
    const started = performance.now();
    await Promise.all([evaluate("PAGE1"), evaluate("PAGE2")]);
    expect(performance.now() - started).toBeLessThan(4_500);
    await evaluate("PAGE1");
    expect(fake.sockets.sort()).toEqual(["PAGE1", "PAGE1", "PAGE2"]);
    expect(fake.requests.filter((r) => r.path === "/json/version").length).toBe(1);
  });

  test("an attach that never answers falls back", async () => {
    fake.handlers["Target.attachToTarget"] = () => new Promise(() => {});
    expect((await evaluate("PAGE1")).result.value).toBe(2);
    expect(fake.sockets).toEqual(["browser", "PAGE1"]);
    await until(() => fake.openSockets === 0);
  });

  test("an endpoint without a browser socket is asked once, then left alone", async () => {
    fake.failHttp["/json/version"] = Infinity;
    await evaluate("PAGE1");
    const asked = fake.requests.filter((r) => r.path === "/json/version").length;
    await evaluate("PAGE1");
    expect(fake.sockets).toEqual(["PAGE1", "PAGE1"]);
    expect(fake.requests.filter((r) => r.path === "/json/version").length).toBe(asked);
  });

  test("shutdown closes the kept socket", async () => {
    await evaluate("PAGE1");
    expect(fake.openSockets).toBe(1);
    disposeSharedSockets();
    await until(() => fake.openSockets === 0);
  });
});
