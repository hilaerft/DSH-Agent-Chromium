/**
 * Files in and out of the browser, cookies, dialogs, and the two ring buffers.
 *
 * The download path is deliberately two-lane:
 *  - `event`  — for things the browser really downloads (Content-Disposition,
 *               click-to-save). Watches Browser.downloadWillBegin/Progress and
 *               reports the finished path.
 *  - `fetch`  — for inline resources that never fire a download event (a PDF
 *               rendered by the viewer, a JSON/text body). Runs inside the page
 *               so it inherits the tab's cookies and Referer, then streams the
 *               bytes out in chunks and writes them with node:fs.
 * The old CLI channel simply had no lane at all; that is why downloads failed.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { CdpError, pollUntil, sleep } from './cdp.js';
import { evaluate, normaliseUrl, toSelector, click, navigate } from './page.js';

const FETCH_CHUNK_BYTES = 512 * 1024;

/* ------------------------------------------------------------------ download */

async function uniquePath(dir, filename) {
  const safe = String(filename || 'download').replace(/[\\/:*?"<>|]/g, '_') || 'download';
  let candidate = path.join(dir, safe);
  let n = 1;
  for (;;) {
    try {
      await fsp.access(candidate);
      const ext = path.extname(safe);
      const stem = path.basename(safe, ext);
      candidate = path.join(dir, `${stem} (${n})${ext}`);
      n += 1;
      if (n > 999) throw new CdpError('could not find a free filename in the download directory');
    } catch {
      return candidate;
    }
  }
}

export async function fetchToFile(browser, tab, url, savePath) {
  const absolute = normaliseUrl(url);
  await evaluate(
    browser,
    tab,
    `(() => { window.__dshDl = null; window.__dshDlBuf = null; return true; })()`,
  );
  const head = await evaluate(
    browser,
    tab,
    `(async () => {
      try {
        const resp = await fetch(${JSON.stringify(absolute)}, { credentials: 'include', cache: 'no-store' });
        window.__dshDl = resp;
        return {
          ok: true,
          status: resp.status,
          statusText: resp.statusText,
          contentType: resp.headers.get('content-type') || '',
          contentLength: Number(resp.headers.get('content-length') || 0),
          finalUrl: resp.url,
          redirected: resp.redirected,
        };
      } catch (error) {
        return { ok: false, error: String(error && error.message || error) };
      }
    })()`,
    { timeoutMs: 60_000 },
  );
  if (!head?.ok) {
    const raw = head?.error || 'unknown error';
    const corsLike = /failed to fetch|networkerror|cors/i.test(raw);
    throw new CdpError(
      `fetch failed for ${absolute}: ${raw}` +
        (corsLike
          ? '. An in-page fetch can only read a resource that allows it (CORS). This one is cross-origin without CORS headers, ' +
            'or redirects to a host that sends none (GitHub release assets behave this way). ' +
            'Use lane="event", which lets the browser download it instead of fetching it.'
          : ''),
    );
  }
  if (head.status >= 400) {
    throw new CdpError(`fetch returned HTTP ${head.status} ${head.statusText} for ${absolute}`);
  }

  const total = await evaluate(
    browser,
    tab,
    `(async () => {
      const buf = new Uint8Array(await window.__dshDl.arrayBuffer());
      window.__dshDlBuf = buf;
      return buf.length;
    })()`,
    { timeoutMs: 120_000 },
  );
  if (typeof total !== 'number') throw new CdpError('could not read the response body');

  const chunks = [];
  let offset = 0;
  while (offset < total) {
    const end = Math.min(offset + FETCH_CHUNK_BYTES, total);
    const part = await evaluate(
      browser,
      tab,
      `(() => {
        const u = window.__dshDlBuf;
        const slice = u.subarray(${offset}, ${end});
        let binary = '';
        const step = 8192;
        for (let i = 0; i < slice.length; i += step) {
          binary += String.fromCharCode.apply(null, slice.subarray(i, i + step));
        }
        return { b64: btoa(binary), len: slice.length };
      })()`,
      { timeoutMs: 60_000 },
    );
    if (!part?.b64 && part?.len !== 0) throw new CdpError(`chunk read failed at offset ${offset}`);
    chunks.push(Buffer.from(part.b64, 'base64'));
    offset = end;
  }
  await evaluate(browser, tab, `(() => { window.__dshDl = null; window.__dshDlBuf = null; return true; })()`).catch(() => {});

  const buffer = Buffer.concat(chunks);
  const absolutePath = path.resolve(savePath);
  await fsp.mkdir(path.dirname(absolutePath), { recursive: true });
  await fsp.writeFile(absolutePath, buffer);
  return {
    ok: true,
    lane: 'fetch',
    path: absolutePath,
    bytes: buffer.length,
    contentType: head.contentType,
    status: head.status,
    finalUrl: head.finalUrl,
    redirected: head.redirected,
  };
}

export async function downloadViaEvent(browser, tab, { url, ref, selector, savePath, timeoutMs = 120_000 } = {}) {
  await browser.ensureDownloadBehaviour();
  const before = new Set(browser.downloads.keys());

  if (ref !== undefined || selector !== undefined) {
    await click(browser, tab, { ref, selector });
  } else if (url) {
    // Navigating to a download URL aborts the navigation with ERR_ABORTED; that
    // abort IS the download starting, so it must not be treated as a failure.
    // Transient connection errors are retried, because this host's link to
    // GitHub resets or times out intermittently.
    const target = normaliseUrl(url);
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await browser.send('Page.navigate', { url: target }, tab, { timeoutMs: 45_000 });
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (/ERR_ABORTED/i.test(error?.message || '')) {
          lastError = undefined;
          break;
        }
        if (attempt < 2) await sleep(500 * (attempt + 1));
      }
    }
    if (lastError) throw lastError;

    // A navigation that lands on an error page never raises a download event;
    // report the browser's own network error instead of blaming the page.
    const landed = await evaluate(browser, tab, 'location.href').catch(() => '');
    if (String(landed).startsWith('chrome-error://')) {
      const detail = await evaluate(
        browser,
        tab,
        'document.body ? document.body.innerText.replace(/\\s+/g, " ").slice(0, 200) : ""',
      ).catch(() => '');
      return {
        ok: false,
        reason: `the browser could not load ${target}: ${String(detail || 'navigation error').trim()}`,
      };
    }
  } else {
    throw new CdpError('download needs a url, a ref, or a selector');
  }

  const started = await pollUntil(
    async () => {
      for (const [guid, record] of browser.downloads) {
        if (!before.has(guid)) return record;
      }
      return undefined;
    },
    { timeoutMs: Math.min(timeoutMs, 30_000), intervalMs: 200 },
  );
  if (!started) {
    return {
      ok: false,
      reason:
        'no download event was raised. If the page really does start a download, its control may not exist yet ' +
        '(lazy-loaded lists need a snapshot after they expand). A url that returns HTML — a 404, a login wall — ' +
        'downloads nothing either, so check the asset URL. Resources rendered inline (PDF/text/JSON) need lane "fetch".',
    };
  }

  const finished = await pollUntil(
    async () => {
      const record = browser.downloads.get(started.guid);
      if (!record) return undefined;
      if (record.state === 'completed' || record.state === 'canceled') return record;
      return undefined;
    },
    { timeoutMs, intervalMs: 250 },
  );
  if (!finished || finished.state !== 'completed') {
    return { ok: false, reason: `download did not complete (state=${finished?.state || 'unknown'})`, download: finished };
  }

  // Chromium reports state, not the final path; the file is in downloadDir under
  // the suggested name unless the page overrode it, so resolve it ourselves.
  const guess = path.join(browser.downloadDir, finished.suggestedFilename || '');
  let finalPath = finished.filePath;
  if (!finalPath) {
    try {
      const entries = await fsp.readdir(browser.downloadDir);
      const candidates = entries.filter((e) => !e.endsWith('.crdownload'));
      const exact = candidates.find((e) => e === finished.suggestedFilename);
      finalPath = path.join(browser.downloadDir, exact || candidates.sort().at(-1) || '');
    } catch {
      finalPath = guess;
    }
  }
  if (savePath && finalPath) {
    const absolute = path.resolve(savePath);
    await fsp.mkdir(path.dirname(absolute), { recursive: true });
    await fsp.copyFile(finalPath, absolute);
    await fsp.rm(finalPath, { force: true });
    finalPath = absolute;
  }
  let bytes = 0;
  try {
    bytes = (await fsp.stat(finalPath)).size;
  } catch { /* ignore */ }

  return { ok: true, lane: 'event', path: finalPath, bytes, download: finished };
}

/* -------------------------------------------------------------------- upload */

export async function uploadFile(browser, tab, { ref, selector, files } = {}) {
  const list = Array.isArray(files) ? files : [files].filter(Boolean);
  if (!list.length) throw new CdpError('upload needs at least one absolute file path');
  for (const file of list) {
    await fsp.access(path.resolve(file)).catch(() => {
      throw new CdpError(`file not found on this host: ${file}`);
    });
  }
  const target = toSelector(ref ?? selector);
  const { root } = await browser.send('DOM.getDocument', { depth: -1, pierce: true }, tab);
  const { nodeId } = await browser.send('DOM.querySelector', { nodeId: root.nodeId, selector: target }, tab);
  if (!nodeId) throw new CdpError(`no element matches ${target}`);
  const { node } = await browser.send('DOM.describeNode', { nodeId }, tab);

  // `attributes` is a flat [name, value, name, value, …] array; read the real
  // type attribute instead of substring-matching the whole list, or an input
  // called `profile` would pass for a file input.
  const attributes = node.attributes || [];
  const attribute = (wanted) => {
    for (let i = 0; i + 1 < attributes.length; i += 2) {
      if (String(attributes[i]).toLowerCase() === wanted) return String(attributes[i + 1]);
    }
    return undefined;
  };
  const tag = String(node.nodeName || '').toLowerCase();
  const type = attribute('type');
  if (tag !== 'input' || String(type || '').toLowerCase() !== 'file') {
    throw new CdpError(
      `${target} resolved to <${tag}${type ? ` type="${type}"` : ''}>, not a file input — attaching files would silently do nothing. ` +
        'Point selector at the real upload control, usually input[type=file] (it is often hidden; that is fine).',
    );
  }

  await browser.send('DOM.setFileInputFiles', { nodeId, files: list.map((f) => path.resolve(f)) }, tab);
  return { ok: true, files: list.map((f) => path.resolve(f)), nodeName: node.nodeName, inputType: type };
}

/* ------------------------------------------------------------------- cookies */

export async function getCookies(browser, tab, { urls, domain } = {}) {
  const params = {};
  if (urls) params.urls = Array.isArray(urls) ? urls : [urls];
  let result;
  try {
    result = await browser.send('Storage.getCookies', {}, tab, { timeoutMs: 10_000 });
  } catch {
    result = await browser.send('Network.getCookies', params, tab, { timeoutMs: 10_000 });
  }
  let cookies = result.cookies || [];
  if (domain) {
    // Accept "example.com", ".example.com" and "example.com:8080" alike.
    const wanted = String(domain).replace(/^\./, '').replace(/:\d+$/, '');
    cookies = cookies.filter((c) => {
      const host = String(c.domain || '').replace(/^\./, '');
      return host === wanted || host.endsWith(`.${wanted}`) || wanted.endsWith(`.${host}`);
    });
  }
  if (urls) {
    const wanted = (Array.isArray(urls) ? urls : [urls]).map((u) => u);
    if (wanted.length) {
      cookies = cookies.filter((c) =>
        wanted.some((u) => {
          try {
            const host = new URL(u).hostname;
            return host === c.domain.replace(/^\./, '') || host.endsWith(c.domain);
          } catch {
            return true;
          }
        }),
      );
    }
  }
  return { ok: true, count: cookies.length, cookies };
}

export async function setCookie(browser, tab, { name, value, url, domain, path: cookiePath, secure, httpOnly, sameSite, expires } = {}) {
  if (!name) throw new CdpError('setCookie needs a name');
  const params = { name, value: String(value ?? '') };
  if (url) params.url = url;
  if (domain) params.domain = domain;
  if (cookiePath) params.path = cookiePath;
  if (secure !== undefined) params.secure = Boolean(secure);
  if (httpOnly !== undefined) params.httpOnly = Boolean(httpOnly);
  if (sameSite) params.sameSite = sameSite;
  if (expires !== undefined) params.expires = Number(expires);
  const result = await browser.send('Network.setCookie', params, tab, { timeoutMs: 10_000 });
  return { ok: Boolean(result.success), result };
}

export async function deleteCookies(browser, tab, { name, domain, url, clearAll = false } = {}) {
  if (clearAll) {
    await browser.send('Storage.clearCookies', {}, tab, { timeoutMs: 10_000 }).catch(async () => {
      await browser.send('Network.clearBrowserCookies', {}, tab, { timeoutMs: 10_000 });
    });
    return { ok: true, cleared: 'all' };
  }
  if (!name) throw new CdpError('deleteCookies needs a name, or clearAll:true');
  const params = { name };
  if (domain) params.domain = domain;
  if (url) params.url = url;
  await browser.send('Network.deleteCookies', params, tab, { timeoutMs: 10_000 });
  return { ok: true, deleted: name };
}

/* ------------------------------------------------------------------- dialogs */

export async function handleDialog(browser, tab, { accept = true, promptText } = {}) {
  const known = browser.lastDialog && !browser.lastDialog.handled ? browser.lastDialog : null;
  const params = { accept: Boolean(accept) };
  if (promptText !== undefined) params.promptText = String(promptText);
  try {
    await browser.send('Page.handleJavaScriptDialog', params, tab, { timeoutMs: 10_000 });
  } catch (error) {
    // "No dialog is showing" is an answer, not a failure: report it plainly so
    // the caller does not retry a call that has nothing to settle.
    if (/no dialog/i.test(error?.message || '')) {
      return { ok: true, settled: false, text: 'no JavaScript dialog was open on this tab; nothing to settle' };
    }
    throw error;
  }
  if (browser.lastDialog) browser.lastDialog.handled = true;
  return {
    ok: true,
    settled: true,
    accept: Boolean(accept),
    dialog: known ? { type: known.type, message: known.message, targetId: known.targetId } : undefined,
  };
}

/* -------------------------------------------------------------- ring buffers */

/**
 * Console and network buffers, scoped to one tab.
 *
 * Entries carry the targetId of the tab that produced them, so `op=drain` on
 * tab A never consumes tab B's log. Passing no tab reads every tab merged,
 * which is what the descriptions promise.
 */
export function drainConsole(browser, { tab, drain = true } = {}) {
  if (drain) return browser.takeEntries(tab).console;
  return browser.entriesFor(tab).console;
}

export function drainNetwork(browser, { tab, drain = true } = {}) {
  if (drain) return browser.takeEntries(tab).network;
  return browser.entriesFor(tab).network;
}

export function formatConsoleEntry(entry) {
  const time = new Date(entry.at).toISOString().slice(11, 23);
  const where = entry.url ? ` (${entry.url}${entry.line !== undefined ? `:${entry.line + 1}` : ''})` : '';
  return `${time} ${String(entry.level || 'log').padEnd(7)} ${entry.kind === 'exception' ? 'EXCEPTION ' : ''}${entry.text}${where}`;
}

export function formatNetworkEntry(entry) {
  if (entry.phase === 'response') {
    return `${entry.requestId.slice(0, 8)}  ${String(entry.status).padEnd(4)} ${entry.mimeType || ''}  ${entry.url}`;
  }
  if (entry.phase === 'failed') {
    return `${entry.requestId.slice(0, 8)}  FAIL ${entry.error}`;
  }
  return `${entry.requestId.slice(0, 8)}  ${(entry.method || 'GET').padEnd(6)} ${entry.url}`;
}

export { sleep };
