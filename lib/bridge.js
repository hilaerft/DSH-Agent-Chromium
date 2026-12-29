/**
 * The small HTTP bridge behind the "Agent Chromium" settings page.
 *
 * The page lives in the DSH Web client, while scanning and configuration live
 * in the Host. Exact routes under `/api/dsh-agent-chromium-settings` let the
 * browser half ask three things:
 *   - describe: what browser is resolved right now, and is the bundle carrying one;
 *   - scan: which Chromium-family browsers this machine has;
 *   - set-browser: persist a chosen exe path (or clear it) into the plugin row.
 *
 * Admission reuses the host connection decision (like other plugin bridges)
 * and, on top of it, requires a same-origin, local request. No browser is ever
 * started by these handlers.
 */

import fs from 'node:fs';
import path from 'node:path';
import { findBundledChrome, resolveChrome } from './browser.js';
import { scanChromiumBrowsers } from './scan.js';

export const BRIDGE_PREFIX = '/api/dsh-agent-chromium-settings';

const MAX_JSON_BODY_BYTES = 16 * 1024;

function writeJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_JSON_BODY_BYTES) return null;
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseAuthority(value) {
  try {
    return new URL(`http://${value}`);
  } catch {
    return null;
  }
}

function isLoopbackAddress(address) {
  const value = String(address ?? '');
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1' || /^127\./.test(value);
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true;
  const parts = hostname.split('.');
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/**
 * Host connection decision, copied from the documented plugin-bridge pattern:
 * when DSH exposes `admit()`, use it; older hosts use `requestRejection()`.
 */
export function bridgeAuthRejection(request, connection) {
  if (connection === undefined || connection === null) return 503;
  const admit = connection.admit;
  if (typeof admit === 'function') {
    try {
      const admission = admit.call(connection, request);
      if (admission && typeof admission === 'object' && 'rejection' in admission) return admission.rejection;
      if (admission && typeof admission === 'object' && 'peer' in admission) return undefined;
      return 503;
    } catch {
      return 503;
    }
  }
  const reject = connection.requestRejection;
  if (typeof reject !== 'function') return 503;
  try {
    return reject.call(connection, request) ?? undefined;
  } catch {
    return 503;
  }
}

/**
 * Requests must be same-origin and local (or match the origin the host
 * advertises). A cross-site page must not be able to steer the browser path.
 */
export function isBridgeRequestAllowed(request, origin) {
  const host = request.headers.host;
  if (typeof host !== 'string') return false;
  const hostUrl = parseAuthority(host);
  if (hostUrl === null) return false;
  if (request.headers['sec-fetch-site'] === 'cross-site') return false;
  const requestOrigin = request.headers.origin;
  if (requestOrigin !== undefined) {
    try {
      if (new URL(requestOrigin).host !== hostUrl.host) return false;
    } catch {
      return false;
    }
  }
  if (origin) {
    try {
      if (new URL(origin).host === hostUrl.host) return true;
    } catch {
      /* fall through */
    }
  }
  if (isLoopbackHostname(hostUrl.hostname)) return isLoopbackAddress(request.socket?.remoteAddress);
  const localAddress = request.socket?.localAddress;
  if (typeof localAddress === 'string' && localAddress !== '0.0.0.0' && localAddress !== '::') {
    const local = parseAuthority(localAddress.includes(':') ? `[${localAddress}]` : localAddress);
    if (local !== null && local.hostname === hostUrl.hostname) return true;
  }
  return false;
}

function cleanUserPath(raw) {
  let value = String(raw ?? '').trim();
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) value = value.slice(1, -1).trim();
  }
  return value;
}

class BridgeError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * @param {{
 *   getConfig: () => Record<string, any>,
 *   getBrowser: () => { status: () => Promise<any> },
 *   getConnection: () => unknown,
 *   getOrigin?: () => string | undefined,
 *   saveChromePath: (value: string) => Promise<void>,
 * }} options
 * @returns {Array<{kind: 'exact', path: string, handler: (req: any, res: any) => Promise<void>}>}
 */
export function createBridgeRoutes({ getConfig, getBrowser, getConnection, getOrigin, saveChromePath }) {
  const guard = (req, res) => {
    const rejection = bridgeAuthRejection(req, getConnection());
    if (rejection !== undefined) {
      const status = typeof rejection === 'number' ? rejection : 403;
      writeJson(res, status, {
        ok: false,
        code: 'unauthorized',
        message: status === 401 || status === 403 ? 'host authentication required' : 'bridge admission unavailable',
      });
      return false;
    }
    if (!isBridgeRequestAllowed(req, getOrigin ? getOrigin() : undefined)) {
      writeJson(res, 403, { ok: false, code: 'forbidden', message: 'requests must come from the local host or a same-origin page' });
      return false;
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, code: 'method-not-allowed', message: 'method not allowed' });
      return false;
    }
    return true;
  };

  const describe = async () => {
    const config = getConfig() || {};
    const browser = getBrowser();
    const configuredPath = typeof config.chromePath === 'string' ? config.chromePath.trim() : '';
    const resolved = resolveChrome(config.chromePath, config.chromiumDir);
    const status = await browser.status().catch(() => ({
      state: 'unknown',
      running: false,
      pid: null,
      port: 0,
      version: null,
      detail: '',
    }));
    const bundled = Boolean(findBundledChrome(config.chromiumDir ? [config.chromiumDir] : []));
    return {
      configuredPath,
      configuredExists: configuredPath ? fs.existsSync(configuredPath) : null,
      resolved: {
        path: resolved.path,
        source: resolved.source,
        exists: fs.existsSync(resolved.path),
      },
      bundled,
      profileDir: typeof status.profileDir === 'string' ? status.profileDir : '',
      downloadDir: typeof status.downloadDir === 'string' ? status.downloadDir : '',
      browser: {
        state: status.state,
        running: Boolean(status.running),
        pid: status.pid ?? null,
        port: status.port ?? 0,
        version: status.version?.['Browser'] || null,
        headless: Boolean(status.headless),
      },
    };
  };

  const scan = async () => {
    const config = getConfig() || {};
    const result = await scanChromiumBrowsers({ configPath: config.chromePath, chromiumDir: config.chromiumDir });
    const resolved = resolveChrome(config.chromePath, config.chromiumDir);
    return {
      ...result,
      resolved: { path: resolved.path, source: resolved.source },
    };
  };

  const setBrowser = async (body) => {
    const config = getConfig() || {};
    const target = cleanUserPath(body?.chromePath);
    const current = typeof config.chromePath === 'string' ? config.chromePath.trim() : '';

    let next = '';
    if (target) {
      if (!/\.exe$/i.test(target)) {
        throw new BridgeError('invalid-path', '请填写 .exe 文件的完整路径。');
      }
      let stat;
      try {
        stat = fs.statSync(target);
      } catch {
        throw new BridgeError('not-found', `找不到文件：${target}`);
      }
      if (!stat.isFile()) {
        throw new BridgeError('not-a-file', `不是文件：${target}`);
      }
      next = path.resolve(target);
    }

    const same = next ? (current ? path.resolve(current) === next : false) : !current;
    if (same) return { changed: false, chromePath: next };

    try {
      await saveChromePath(next);
    } catch (error) {
      throw new BridgeError('config-rejected', String(error?.message || error), 500);
    }
    return { changed: true, chromePath: next };
  };

  const route = (name, handler) => ({
    kind: 'exact',
    path: `${BRIDGE_PREFIX}/${name}`,
    handler: async (req, res) => {
      if (!guard(req, res)) return;
      const body = await readJsonBody(req);
      if (body === null) {
        writeJson(res, 400, { ok: false, code: 'bad-request', message: 'malformed JSON body' });
        return;
      }
      try {
        writeJson(res, 200, { ok: true, value: await handler(body) });
      } catch (error) {
        if (error instanceof BridgeError) {
          writeJson(res, error.status, { ok: false, code: error.code, message: error.message });
          return;
        }
        writeJson(res, 500, { ok: false, code: 'bridge-error', message: String(error?.message || error) });
      }
    },
  });

  return [
    route('describe', () => describe()),
    route('scan', () => scan()),
    route('set-browser', (body) => setBrowser(body)),
  ];
}
