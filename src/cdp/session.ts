/**
 * A page connection carried by a flat `Target.attachToTarget` session on the
 * browser socket, for the endpoints that serve no per-target socket (see
 * ./endpoint.ts for why those exist).
 *
 * WHAT THIS IS. `SessionConnection` presents the same surface as
 * `CdpConnection` — `send`, `on`, `waitFor`, `close`, with the same
 * per-command timeout — but instead of owning a socket it owns a sessionId and
 * borrows the shared browser socket. Every tool module in the toolkit is typed
 * against that surface, so none of them has to know which one it holds. The
 * one-target-per-call guarantee is unchanged: a call attaches to the ONE
 * target it named and detaches when it is done.
 *
 * WHY FLAT SESSIONS. With `flatten: true` every message for an attached target
 * carries its `sessionId` on the same socket, so routing is a map lookup and
 * two sessions never see each other's events. The nested alternative wraps
 * each message in `Target.receivedMessageFromTarget`, which would mean
 * re-implementing correlation a second time.
 *
 * WHY THE SOCKET IS SHARED AND REFERENCE-COUNTED. Chrome mints a NEW session
 * per attach, and sessions on one socket are independent — measured: attaching
 * twice to one target yields two distinct ids, and detaching one leaves the
 * other working. So concurrent calls can and should share a single browser
 * socket. What they must not do is close it while another call is still using
 * it, hence the refcount: the socket opens on the first borrower and, after
 * the last one releases, closes (CLI, library) or waits for the next call (MCP
 * server, IDLE_SOCKET_MS).
 *
 * ALSO USED WHERE CHROME DOES SERVE PAGE SOCKETS: in the MCP server a one-shot
 * call borrows this socket instead of dialing its own (openSharedSession).
 *
 * THE WEDGED-TAB PROPERTY IS PRESERVED, and it is the reason the toolkit is
 * worth pointing at a browser with a wedged tab in it. A command to a hung
 * renderer times out in `CdpConnection.send` exactly as before — the timer is
 * per command id, not per socket — and because this transport never attaches
 * to a target it was not asked for, a wedged tab is only ever reached by a
 * call that named it.
 */
import { CdpConnection, CdpError, DEFAULT_TIMEOUT_MS } from "../client.ts";
import { currentEndpoint } from "../endpoints.ts";
import { isLongLivedProcess } from "../leases.ts";
import { detectEndpoint, forgetEndpoint } from "./endpoint.ts";

type EventHandler = (params: Record<string, unknown>, sessionId?: string) => void;

/* ----------------------------- shared browser socket ----------------------------- */

/**
 * How long the MCP server keeps an unused browser socket. Agents leave seconds to minutes between
 * calls. The idle socket has nothing attached to it, so it holds no tab awake and keeps no state.
 */
const IDLE_SOCKET_MS = 5 * 60_000;

interface SharedSocket {
  readonly key: string;
  readonly conn: CdpConnection;
  refs: number;
  idle?: ReturnType<typeof setTimeout>;
}

/** Keyed by endpoint base: named endpoints are separate browsers, so they never share a socket. */
const sockets = new Map<string, SharedSocket>();
const opening = new Map<string, Promise<SharedSocket>>();

/** Dial the browser socket of an endpoint that serves no `/json` (see ./endpoint.ts). */
async function dialDetected(): Promise<CdpConnection> {
  const { browserWsUrl } = await detectEndpoint();
  try {
    return await new CdpConnection(browserWsUrl).connect();
  } catch (error) {
    // The detection is cached, and a Chrome restart mints a new browser
    // uuid, so a URL that stopped answering may just be stale: forget it and
    // detect once more. Same URL again (CDP_BROWSER_WS, or Chrome really is
    // down) means there is nothing newer to try.
    forgetEndpoint();
    const fresh = (await detectEndpoint().catch(() => undefined))?.browserWsUrl;
    if (!fresh || fresh === browserWsUrl) throw error;
    return new CdpConnection(fresh).connect();
  }
}

/**
 * Borrow the endpoint's shared browser socket, opening it if there is none.
 *
 * `opening` deduplicates a concurrent first borrow: two calls that arrive
 * together must end up on ONE socket, not race to open two and leak the loser.
 */
async function acquireBrowserConn(dial: () => Promise<CdpConnection> = dialDetected): Promise<SharedSocket> {
  const key = currentEndpoint().base;
  for (;;) {
    const held = sockets.get(key);
    if (held?.conn.isOpen) {
      held.refs++;
      clearTimeout(held.idle);
      return held;
    }
    // The browser went away under it. Its borrowers already got "connection closed".
    if (held) retire(held);
    let pending = opening.get(key);
    if (!pending) {
      pending = dial()
        .then((conn) => {
          const socket: SharedSocket = { key, conn, refs: 0 };
          sockets.set(key, socket);
          return socket;
        })
        .finally(() => opening.delete(key));
      opening.set(key, pending);
    }
    await pending;
  }
}

/** Give no further borrower this socket. It closes once the current ones let go. */
function retire(socket: SharedSocket): void {
  clearTimeout(socket.idle);
  if (sockets.get(socket.key) === socket) sockets.delete(socket.key);
  if (socket.refs <= 0) socket.conn.close();
}

/**
 * Return a borrow. After the last one the MCP server keeps the socket for the next call; the CLI
 * and library callers close it at once, because an open socket would keep their process alive.
 */
function releaseBrowserConn(socket: SharedSocket): void {
  socket.refs--;
  if (socket.refs > 0) return;
  if (!isLongLivedProcess() || !socket.conn.isOpen || sockets.get(socket.key) !== socket) return retire(socket);
  socket.idle = setTimeout(() => retire(socket), IDLE_SOCKET_MS);
  (socket.idle as { unref?: () => void }).unref?.();
}

/** Close every shared browser socket: the MCP server's shutdown path, and a test seam. */
export function disposeSharedSockets(): void {
  for (const socket of [...sockets.values()]) {
    socket.refs = 0;
    retire(socket);
  }
  noSharing.clear();
}

/**
 * Run `fn` on the shared browser socket. The browser-domain counterpart of
 * client.ts's `withPage`.
 */
export async function withBrowserSocket<T>(fn: (conn: CdpConnection) => Promise<T>): Promise<T> {
  const socket = await acquireBrowserConn();
  try {
    return await fn(socket.conn);
  } finally {
    releaseBrowserConn(socket);
  }
}

/* -------------------------------- page sessions -------------------------------- */

/**
 * One attached target, shaped like a `CdpConnection`.
 *
 * Structural, not a subclass: `CdpConnection` owns a socket in its constructor
 * and this owns a sessionId, so there is no state to inherit. Callers hold
 * them through the shared `PageConnection` type below.
 */
export class SessionConnection {
  /** No command goes out any more: the caller closed this, or the browser ended the session. */
  private detached = false;
  private released = false;
  private readonly offs: Array<() => void> = [];
  private readonly pending = new Set<(e: Error) => void>();
  private readonly offDetached: () => void;

  constructor(
    private readonly browser: CdpConnection,
    readonly sessionId: string,
    private readonly opts: { timeoutMs?: number } = {},
    private readonly release: () => void = () => {},
  ) {
    // When the tab goes away Chrome closes a per-target socket but never answers a session's
    // pending commands, so fail them here instead of leaving each one to its timeout.
    this.offDetached = browser.on("Target.detachedFromTarget", (params, parentSession) => {
      if (parentSession || params.sessionId !== this.sessionId) return;
      this.detached = true;
      this.rejectPending("connection closed");
    });
  }

  private rejectPending(message: string): void {
    const waiting = [...this.pending];
    this.pending.clear();
    for (const reject of waiting) reject(new CdpError(message));
  }

  /** Send over this session. Same timeout semantics as CdpConnection.send. */
  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number; sessionId?: string } = {},
  ): Promise<T> {
    if (this.detached) return Promise.reject(new CdpError("connection not open"));
    // An explicit sessionId wins, so a caller that attached a NESTED session of
    // its own (cdp/workers.ts does this for ServiceWorker) still addresses it.
    return new Promise<T>((resolve, reject) => {
      this.pending.add(reject);
      this.browser
        .send<T>(method, params, {
          timeoutMs: opts.timeoutMs ?? this.opts.timeoutMs,
          sessionId: opts.sessionId ?? this.sessionId,
        })
        .then(resolve, reject)
        .finally(() => this.pending.delete(reject));
    });
  }

  /**
   * Subscribe, filtered to THIS session.
   *
   * The filter is what makes one socket behave like many: the browser socket
   * carries every attached target's events, and a handler registered here must
   * see only its own. An event with no sessionId is browser-level (a
   * `Target.*` notification) and is delivered too, matching what a per-target
   * socket shows.
   */
  on(method: string, handler: EventHandler): () => void {
    const off = this.browser.on(method, (params, sessionId) => {
      if (sessionId && sessionId !== this.sessionId) return;
      handler(params, sessionId);
    });
    this.offs.push(off);
    return off;
  }

  waitFor<P = Record<string, unknown>>(
    method: string,
    predicate?: (params: P) => boolean,
    timeoutMs = this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  ): Promise<P> {
    return new Promise<P>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new CdpError(`waitFor('${method}') timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const off = this.on(method, (params) => {
        if (!predicate || predicate(params as P)) {
          clearTimeout(timer);
          off();
          resolve(params as P);
        }
      });
    });
  }

  /**
   * Detach and return the socket borrow.
   *
   * Named `close` because that is the method every tool module already calls in
   * its `finally`. The detach is fire-and-forget: the borrow must be returned
   * even when the target died first, and a failed detach on a target that is
   * already gone is not a caller's problem.
   */
  close(): void {
    if (this.released) return;
    this.released = true;
    this.offDetached();
    for (const off of this.offs) off();
    this.offs.length = 0;
    if (!this.detached) {
      this.detached = true;
      this.rejectPending("closed by caller");
      void this.browser.send("Target.detachFromTarget", { sessionId: this.sessionId }).catch(() => {
        /* target already gone */
      });
    }
    this.release();
  }
}

/**
 * What every tool module actually holds: a `CdpConnection` when the endpoint
 * serves per-target sockets, a `SessionConnection` when it does not.
 *
 * AN INTERFACE, NOT A UNION, on purpose. A union of the two classes would make
 * every tool module narrow before it could send, for a distinction none of them
 * cares about. This is the surface they were already using — four methods —
 * so both implementations satisfy it structurally and `withPage` hands over
 * whichever one the transport produced.
 */
export interface PageConnection {
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number; sessionId?: string },
  ): Promise<T>;
  on(method: string, handler: EventHandler): () => void;
  waitFor<P = Record<string, unknown>>(
    method: string,
    predicate?: (params: P) => boolean,
    timeoutMs?: number,
  ): Promise<P>;
  close(): void;
}

async function attach(socket: SharedSocket, targetId: string, opts: { timeoutMs?: number }, attachMs?: number): Promise<SessionConnection> {
  try {
    const { sessionId } = await socket.conn.send<{ sessionId?: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
      { timeoutMs: attachMs ?? opts.timeoutMs },
    );
    if (!sessionId) throw new CdpError(`Target.attachToTarget returned no sessionId for ${targetId}`);
    return new SessionConnection(socket.conn, sessionId, opts, () => releaseBrowserConn(socket));
  } catch (e) {
    releaseBrowserConn(socket);
    throw e;
  }
}

/** Attach to one target and wrap the session. The caller closes it. */
export async function openSession(
  targetId: string,
  opts: { timeoutMs?: number } = {},
): Promise<SessionConnection> {
  return attach(await acquireBrowserConn(), targetId, opts);
}

/* ---------------------- sharing on endpoints with page sockets ---------------------- */

/** Bound on opening the shared socket and on attaching. Past it the call dials its own socket. */
const SHARE_STEP_MS = 2_000;
/** How long an endpoint whose browser socket failed is left alone before it is tried again. */
const SHARE_RETRY_MS = 60_000;
const noSharing = new Map<string, number>();

/**
 * Open the browser socket within `ms`, URL lookup included: every call that starts meanwhile waits
 * on this one dial. The bound is a race and not the connection's own timeout, which would become
 * the default for every command later sent on the socket. A socket still opening then is closed.
 */
async function dialWithin(ms: number, browserWsUrl: () => Promise<string>): Promise<CdpConnection> {
  let late = false;
  let conn: CdpConnection | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dial = (async () => {
    const url = await browserWsUrl();
    if (late) throw new CdpError("browser socket opened too late");
    conn = new CdpConnection(url);
    return conn.connect();
  })();
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      reject(new CdpError(`browser socket did not open within ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([dial, bound]);
  } catch (e) {
    conn?.close(); // still connecting, or refused: nobody else will close it
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A session for ONE call on the endpoint's kept browser socket, or undefined when the caller should
 * dial the target's own socket instead. MCP server only: a one-shot process gains nothing.
 *
 * WHY A SESSION PER CALL AND NOT A KEPT SOCKET PER TAB. A DevTools connection carries state: enabled
 * domains, overrides, object handles. On a kept page socket a second Runtime.enable replays no
 * execution contexts (measured), which the `context` parameter depends on, and the idle connection
 * would keep the tab's workers from being evicted. A new session starts clean and its detach clears
 * the same things closing a page socket does.
 *
 * Attaching changes nothing in the page, so any failure here is safe to answer with a fresh dial,
 * and errors about a missing target keep the wording they always had.
 */
export async function openSharedSession(
  targetId: string,
  browserWsUrl: () => Promise<string>,
  opts: { timeoutMs?: number } = {},
): Promise<SessionConnection | undefined> {
  if (!isLongLivedProcess()) return undefined;
  const key = currentEndpoint().base;
  if ((noSharing.get(key) ?? 0) > Date.now()) return undefined;
  let socket: SharedSocket;
  try {
    socket = await acquireBrowserConn(() => dialWithin(SHARE_STEP_MS, browserWsUrl));
  } catch {
    noSharing.set(key, Date.now() + SHARE_RETRY_MS);
    return undefined;
  }
  try {
    return await attach(socket, targetId, opts, Math.min(opts.timeoutMs ?? SHARE_STEP_MS, SHARE_STEP_MS));
  } catch (e) {
    // An unknown target can also mean the socket still reaches a browser that was replaced, so do
    // not hand it out again. It closes, and with it any session attached after the bound, once the
    // calls still on it end. Any other refusal would only repeat, so leave the endpoint alone too.
    retire(socket);
    if (!/no target with given id/i.test(String(e))) noSharing.set(key, Date.now() + SHARE_RETRY_MS);
    return undefined;
  }
}
