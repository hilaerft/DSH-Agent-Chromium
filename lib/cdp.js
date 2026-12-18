/**
 * Minimal, dependency-free Chrome DevTools Protocol client.
 *
 * Uses the WebSocket that ships with Node >= 22 (global `WebSocket`), so the
 * plugin needs zero npm dependencies and no vendored browser runtime.
 *
 * Design notes:
 *  - Everything is session-aware. Flat-mode sessions (`Target.attachToTarget`
 *    with `flatten: true`) multiplex every tab over ONE WebSocket, so a request
 *    is only unambiguous when it carries its own `sessionId`. The registry here
 *    keeps that mapping explicitly instead of assuming "the current tab".
 *  - Events are matched by (method, sessionId) pair, with `sessionId: undefined`
 *    acting as a wildcard, and waiters are per-call promises rather than a shared
 *    queue, so concurrent waits cannot steal each other's events.
 */

export class CdpError extends Error {
  constructor(message, { method, code, data, sessionId } = {}) {
    super(message);
    this.name = 'CdpError';
    this.method = method;
    this.code = code;
    this.data = data;
    this.sessionId = sessionId;
  }
}

const DEFAULT_CALL_TIMEOUT_MS = 60_000;

export class CdpConnection {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #listeners = new Set();
  #closeHandlers = new Set();
  #closed = false;

  constructor(ws) {
    this.#ws = ws;
  }

  static async connect(wsUrl, { timeoutMs = 15_000 } = {}) {
    if (typeof WebSocket !== 'function') {
      throw new CdpError(
        `global WebSocket is unavailable (node ${process.version}); dsh-chromium needs Node >= 22`,
      );
    }
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        reject(new CdpError(`CDP WebSocket open timed out after ${timeoutMs}ms: ${wsUrl}`));
      }, timeoutMs);
      const onOpen = () => { clearTimeout(timer); resolve(); };
      const onError = (ev) => {
        clearTimeout(timer);
        const detail = ev?.message || ev?.error?.message || 'unknown error';
        reject(new CdpError(`CDP WebSocket failed to open (${detail}): ${wsUrl}`));
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
    });

    const conn = new CdpConnection(ws);
    ws.addEventListener('message', (ev) => conn.#dispatch(ev.data));
    ws.addEventListener('close', () => conn.#handleClose());
    ws.addEventListener('error', () => conn.#handleClose());
    return conn;
  }

  get closed() {
    return this.#closed;
  }

  #handleClose() {
    if (this.#closed) return;
    this.#closed = true;
    const err = new CdpError('CDP connection closed');
    for (const [, entry] of this.#pending) entry.reject(err);
    this.#pending.clear();
    for (const fn of this.#closeHandlers) {
      try { fn(); } catch { /* ignore */ }
    }
    this.#closeHandlers.clear();
  }

  #dispatch(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.id !== null) {
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      if (msg.error) {
        entry.reject(
          new CdpError(`${entry.method}: ${msg.error.message ?? 'CDP error'}`, {
            method: entry.method,
            code: msg.error.code,
            data: msg.error.data,
            sessionId: entry.sessionId,
          }),
        );
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }
    if (!msg.method) return;
    for (const listener of [...this.#listeners]) {
      if (listener.method !== msg.method) continue;
      if (listener.sessionId !== undefined && listener.sessionId !== msg.sessionId) continue;
      if (msg.sessionId !== undefined && listener.onlySession && listener.sessionId === undefined) continue;
      try {
        listener.handler(msg.params ?? {}, msg.sessionId);
      } catch {
        // A throwing listener must not take the protocol down.
      }
      if (listener.once) this.#listeners.delete(listener);
    }
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {{sessionId?: string, timeoutMs?: number}} [options]
   */
  send(method, params = {}, { sessionId, timeoutMs = DEFAULT_CALL_TIMEOUT_MS } = {}) {
    if (this.#closed) {
      return Promise.reject(new CdpError(`CDP connection is closed (${method})`, { method, sessionId }));
    }
    const id = this.#nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CdpError(`CDP call timed out after ${timeoutMs}ms: ${method}`, { method, sessionId }));
      }, timeoutMs);

      this.#pending.set(id, {
        method,
        sessionId,
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });

      try {
        this.#ws.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new CdpError(`CDP send failed (${method}): ${error?.message ?? error}`, { method, sessionId }));
      }
    });
  }

  /**
   * Subscribe to an event. Returns an unsubscribe function.
   * @param {string} method
   * @param {(params: Record<string, unknown>, sessionId?: string) => void} handler
   */
  on(method, handler, { sessionId, once = false } = {}) {
    const listener = { method, handler, sessionId, once, onlySession: false };
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onClose(handler) {
    this.#closeHandlers.add(handler);
    return () => this.#closeHandlers.delete(handler);
  }

  /**
   * Resolve with the next matching event, or reject on timeout.
   * @param {string} method
   * @param {{sessionId?: string, timeoutMs?: number, predicate?: (params: any) => boolean}} [options]
   */
  waitEvent(method, { sessionId, timeoutMs = 30_000, predicate } = {}) {
    return new Promise((resolve, reject) => {
      let off = () => {};
      const timer = setTimeout(() => {
        off();
        reject(new CdpError(`timed out after ${timeoutMs}ms waiting for ${method}`));
      }, timeoutMs);
      off = this.on(method, (params, eventSessionId) => {
        if (predicate && !predicate(params)) return;
        clearTimeout(timer);
        off();
        resolve({ params, sessionId: eventSessionId });
      }, { sessionId });
      const offClose = this.onClose(() => {
        clearTimeout(timer);
        off();
        offClose();
        reject(new CdpError(`CDP connection closed while waiting for ${method}`));
      });
    });
  }

  close() {
    try { this.#ws.close(); } catch { /* ignore */ }
    this.#handleClose();
  }
}

/** Poll `fn` until it returns a truthy value or the deadline passes. */
export async function pollUntil(fn, { timeoutMs = 10_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      if (lastError) throw lastError;
      return undefined;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
