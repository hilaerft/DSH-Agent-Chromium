/**
 * Owns ONE Chromium-family browser process (Supermium by default) and the flat
 * CDP session registry for its tabs.
 *
 * Lifecycle rules this file exists to enforce (each one was a real failure):
 *
 *  1. ONE source of truth for "is it running". `probe()` is that source: it asks
 *     the OS whether OUR pid is alive and asks the endpoint whether it answers.
 *     No other code invents an answer, and no code trusts a cached flag.
 *  2. A CDP ACK is not a shutdown. `stop()` polls the pid until it is really
 *     gone and reports the evidence (pid gone, port closed, cookies flushed).
 *  3. The debug port is either fixed by config or discovered from
 *     DevToolsActivePort — never a hard-coded endpoint that expires.
 *  4. A state file in the profile lets a restarted host ADOPT the browser it
 *     started earlier instead of leaking an orphan process.
 *  5. Shutdown only ever targets this host's own pid tree.
 */

import { spawn, execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { CdpConnection, CdpError, pollUntil, sleep } from './cdp.js';

export const DEFAULT_CHROME_PATH = 'D:\\Program Files\\Supermium\\chrome.exe';

export const CHROME_CANDIDATES = [
  DEFAULT_CHROME_PATH,
  'C:\\Program Files\\Supermium\\chrome.exe',
  'C:\\Program Files (x86)\\Supermium\\chrome.exe',
  path.join(os.homedir(), 'AppData', 'Local', '360ChromeX', 'Chrome', 'Application', '360chromeX.exe'),
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

export function findChromeBinary(explicit) {
  if (explicit && fs.existsSync(explicit)) return explicit;
  for (const candidate of CHROME_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  return undefined;
}

/**
 * A Chromium shipped WITH the plugin rather than borrowed from the machine.
 *
 * Two places count as "bundled": a `chromium/` folder inside the package (so a
 * distribution can carry the binary) and a `chromium/` folder in the plugin's
 * data directory (so a 250 MB browser does not have to live in a 44 KB tarball).
 * Extraction tools usually nest the build one level deep, so look two levels.
 */
export function findBundledChrome(extraDirs = []) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const packageRoot = path.dirname(here);
  const dataBase = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const roots = [
    ...extraDirs.filter(Boolean),
    path.join(packageRoot, 'chromium'),
    path.join(dataBase, 'dsh-chromium', 'chromium'),
  ];

  for (const root of roots) {
    const direct = path.join(root, 'chrome.exe');
    if (fs.existsSync(direct)) return { path: direct, root };
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const nested = path.join(root, entry.name, 'chrome.exe');
      if (fs.existsSync(nested)) return { path: nested, root };
    }
  }
  return undefined;
}

/**
 * Which binary to drive: an explicit path, then a bundled build, then whatever
 * Chromium-family browser this machine happens to have.
 */
export function resolveChrome(configPath, chromiumDir) {
  if (configPath) {
    if (fs.existsSync(configPath)) return { path: configPath, source: 'config' };
    // A configured path that does not exist is a mistake worth surfacing later,
    // but keep looking so the browser still works.
  }
  const bundled = findBundledChrome(chromiumDir ? [chromiumDir] : []);
  if (bundled) return { path: bundled.path, source: 'bundled' };
  const system = findChromeBinary(undefined);
  if (system) return { path: system, source: 'system' };
  return { path: DEFAULT_CHROME_PATH, source: 'missing' };
}

export function defaultProfileDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'dsh-chromium', 'profile');
}

export function defaultDownloadDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'dsh-chromium', 'downloads');
}

/** Windows-safe liveness check that never escalates privileges. */
export function pidAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means "exists but not ours to signal" — still alive.
    return error?.code === 'EPERM';
  }
}

class Tab {
  constructor({ targetId, sessionId }) {
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.url = 'about:blank';
    this.title = '';
    this.closed = false;
  }
}

export class BrowserHost {
  constructor(options = {}) {
    this.chromePath = options.chromePath || DEFAULT_CHROME_PATH;
    this.profileDir = options.profileDir || defaultProfileDir();
    this.downloadDir = options.downloadDir || defaultDownloadDir();
    this.headless = options.headless === true;
    this.windowSize = options.windowSize || '1440,900';
    this.extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];
    /** 0 = let the browser choose and discover it; >0 = pin it. */
    this.fixedPort = Number.isFinite(options.port) ? Number(options.port) : 0;
    this.log = options.log || (() => {});

    this.proc = null;
    this.ownedPid = null; // the pid we are responsible for (spawned OR adopted)
    this.adopted = false;
    this.port = 0;
    this.conn = null;
    this.tabs = new Map();
    this.activeTargetId = null;
    this.startedAt = 0;
    this.lastExit = null;
    this.pendingTargets = new Map();
    this.consoleRing = [];
    this.networkRing = [];
    this.downloads = new Map();
    this.lastDialog = null;
    /**
     * Who is driving. The agent yields with dsh_chromium_handoff so a human can
     * log in or clear a CAPTCHA in the real window; while yielded, every other
     * tool refuses instead of fighting the person at the mouse.
     */
    this.handoff = { active: false, since: 0, note: '', until: '' };
    /** Recent lifecycle events, so a self-healing restart is never silent. */
    this.events = [];
    /** sessionId -> targetId, for attributing console/network/dialog events. */
    this.sessionIndex = new Map();
    this.#queue = Promise.resolve();
  }

  #queue;
  #instrumented = new Set();
  #lockScope = new AsyncLocalStorage();

  get stateFile() {
    return path.join(this.profileDir, '.dsh-chromium-state.json');
  }

  /**
   * Serialize every browser mutation; CDP can interleave, our state cannot.
   *
   * Re-entrant on purpose: tool bodies already run inside the lock, and they
   * call methods (ensure, stop, resolveTab) that take it again. Without
   * re-entrancy those nested acquisitions would wait on the outer task forever.
   */
  run(task) {
    if (this.#lockScope.getStore() === this) return Promise.resolve().then(task);
    const execute = () => this.#lockScope.run(this, task);
    const next = this.#queue.then(execute, execute);
    this.#queue = next.catch(() => {});
    return next;
  }

  /* ------------------------------------------------------------ truth source */

  /**
   * THE single answer to "is the browser up?". Everything else calls this.
   * @returns {Promise<{state: string, running: boolean, pid: number|null,
   *   pidAlive: boolean, endpointAlive: boolean, port: number, version?: any,
   *   adopted: boolean, detail: string}>}
   */
  async probe() {
    const pid = this.ownedPid;
    const alive = pidAlive(pid);
    let endpointAlive = false;
    let version;
    let port = this.port;

    // If we lost the port (fresh host, adopted profile), rediscover it.
    if (!port) port = await this.#readPortFromMarker().catch(() => 0);

    if (port) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
          signal: AbortSignal.timeout(2500),
        });
        if (res.ok) {
          version = await res.json();
          endpointAlive = true;
        }
      } catch { /* endpoint down */ }
    }

    const running = Boolean(alive && endpointAlive);
    let state;
    let detail;
    if (!pid && !endpointAlive) {
      state = 'stopped';
      detail = 'no browser process and no live debugging endpoint';
    } else if (running) {
      state = 'running';
      detail = `pid ${pid} alive, endpoint on ${port} answering`;
    } else if (alive && !endpointAlive) {
      state = 'wedged';
      detail = `pid ${pid} is alive but nothing answers on port ${port || '(unknown)'}`;
    } else if (!alive && endpointAlive) {
      state = 'orphan-endpoint';
      detail = `something answers on port ${port} but our pid ${pid} is gone`;
    } else {
      state = 'exited';
      detail = `pid ${pid} exited and the endpoint is gone`;
    }

    return {
      state,
      running,
      pid,
      pidAlive: alive,
      endpointAlive,
      port: endpointAlive ? port : 0,
      version,
      adopted: this.adopted,
      detail,
    };
  }

  async #readPortFromMarker() {
    const marker = path.join(this.profileDir, 'DevToolsActivePort');
    const text = await fsp.readFile(marker, 'utf8');
    const first = text.split(/\r?\n/).filter(Boolean)[0];
    const port = Number.parseInt(first, 10);
    return Number.isFinite(port) ? port : 0;
  }

  async #cookiesMtime() {
    // Chrome >= 96 stores cookies here; older builds used Default/Cookies.
    const candidates = [
      path.join(this.profileDir, 'Default', 'Network', 'Cookies'),
      path.join(this.profileDir, 'Default', 'Cookies'),
    ];
    for (const candidate of candidates) {
      try {
        const stat = await fsp.stat(candidate);
        return { path: candidate, mtimeMs: stat.mtimeMs, bytes: stat.size };
      } catch { /* keep looking */ }
    }
    return undefined;
  }

  /* --------------------------------------------------------------- lifecycle */

  /** Bring the browser up (or adopt one we started earlier). */
  async ensure() {
    const probe = await this.probe();
    if (probe.running) {
      if (!this.conn) await this.#connectUsingProbe(probe);
      return this;
    }
    return this.run(() => this.#startOrAttach());
  }

  async #connectUsingProbe(probe) {
    if (!this.conn && probe.port) {
      this.port = probe.port;
      this.conn = await CdpConnection.connect(probe.version.webSocketDebuggerUrl, { timeoutMs: 15_000 });
      this.conn.onClose(() => { this.conn = null; });
      await this.#installBrowserLevelHandlers();
      await this.#attachExistingPages();
    }
    return this;
  }

  async #startOrAttach() {
    // Re-probe under the lock: another caller may have started it meanwhile.
    const probe = await this.probe();
    if (probe.running) {
      await this.#connectUsingProbe(probe);
      return this;
    }

    if (probe.state === 'wedged') {
      this.#note(
        'wedged-restart',
        `pid ${probe.pid} was alive but not answering on port ${probe.port || '(unknown)'}; terminated our own process and started a fresh browser (open tabs are gone)`,
        { pid: probe.pid, port: probe.port },
      );
      await this.#terminateOwnPid();
    }

    // Adopt a browser a previous host process left behind, if it is still ours.
    const adopted = await this.#tryAdopt();
    if (adopted) return this;

    await this.#launchWithRecovery();
    return this;
  }
  async #tryAdopt() {
    let state;
    try {
      state = JSON.parse(await fsp.readFile(this.stateFile, 'utf8'));
    } catch {
      return false;
    }
    if (!state?.pid || state.profileDir !== this.profileDir) return false;
    if (!pidAlive(state.pid)) {
      await fsp.rm(this.stateFile, { force: true }).catch(() => {});
      return false;
    }
    this.log(`adopting browser pid ${state.pid} on port ${state.port}`);
    const signature = this.argsSignature();
    if (state.argsSignature && state.argsSignature !== signature) {
      this.#note(
        'adopted-with-old-flags',
        'the browser was adopted from an earlier run and keeps its original launch flags; ' +
          'stop and start it to apply the current configuration',
        { pid: state.pid },
      );
    }
    this.ownedPid = state.pid;
    this.proc = null;
    this.adopted = true;
    this.port = state.port || 0;
    this.startedAt = state.startedAt || Date.now();
    const after = await this.probe();
    if (!after.running) {
      await fsp.rm(this.stateFile, { force: true }).catch(() => {});
      this.ownedPid = null;
      this.port = 0;
      return false;
    }
    await this.#connectUsingProbe(after);
    return true;
  }

  /** Stable identity of the launch arguments, so we can tell when they drift. */
  argsSignature() {
    return JSON.stringify({
      chromePath: this.chromePath,
      headless: this.headless,
      windowSize: this.windowSize,
      fixedPort: this.fixedPort,
      extraArgs: this.extraArgs,
      args: this.buildArgs().filter((a) => !a.startsWith('--user-data-dir')),
    });
  }

  buildArgs() {
    const args = [
      `--remote-debugging-port=${this.fixedPort > 0 ? this.fixedPort : 0}`,
      '--remote-allow-origins=*',
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
      '--disable-popup-blocking',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      `--window-size=${this.windowSize}`,
    ];
    // Bare `--headless` is the portable spelling: Chromium 109 runs old headless
    // for it, 132+ maps it to the new mode. `--headless=new` is silently ignored
    // by 109, which then opens a real window and looks like a broken binary.
    if (this.headless) args.push('--headless', '--disable-gpu', '--mute-audio');
    args.push(...this.extraArgs);
    args.push('about:blank');
    return args;
  }

  async #launch() {
    await fsp.mkdir(this.profileDir, { recursive: true });
    await fsp.mkdir(this.downloadDir, { recursive: true });
    if (!fs.existsSync(this.chromePath)) {
      throw new CdpError(`browser binary not found: ${this.chromePath}`);
    }

    // Our own marker, not the browser's: proves nobody else owns this profile.
    await fsp.rm(this.stateFile, { force: true }).catch(() => {});
    const devtoolsMarker = path.join(this.profileDir, 'DevToolsActivePort');
    await fsp.rm(devtoolsMarker, { force: true }).catch(() => {});

    this.log(`launching ${this.chromePath} (profile=${this.profileDir}, headless=${this.headless}, port=${this.fixedPort || 'auto'})`);
    const proc = spawn(this.chromePath, this.buildArgs(), {
      stdio: 'ignore',
      windowsHide: false,
      detached: false,
    });
    this.proc = proc;
    this.ownedPid = proc.pid ?? null;
    this.adopted = false;

    proc.on('error', (error) => this.log(`browser spawn error: ${error.message}`));
    proc.on('exit', (code, signal) => {
      this.lastExit = { code, signal, at: Date.now() };
      this.log(`browser exited code=${code} signal=${signal}`);
      try { this.conn?.close(); } catch { /* ignore */ }
      this.conn = null;
      this.tabs.clear();
      this.activeTargetId = null;
      this.#instrumented.clear();
      this.pendingTargets.clear();
    });

    const port = await this.#resolvePort(30_000);
    this.port = port;
    this.startedAt = Date.now();

    const after = await this.probe();
    if (!after.endpointAlive || !after.version?.webSocketDebuggerUrl) {
      throw new CdpError(
        `browser started (pid ${this.ownedPid}) but no CDP endpoint answered on port ${port}. ` +
          'If the profile is locked by another instance, close it or use a different profileDir.',
      );
    }

    await fsp
      .writeFile(
        this.stateFile,
        JSON.stringify(
          {
            pid: this.ownedPid,
            port,
            profileDir: this.profileDir,
            startedAt: this.startedAt,
            chromePath: this.chromePath,
            headless: this.headless,
            argsSignature: this.argsSignature(),
          },
          null,
          2,
        ),
        'utf8',
      )
      .catch(() => {});

    this.conn = await CdpConnection.connect(after.version.webSocketDebuggerUrl, { timeoutMs: 15_000 });
    this.conn.onClose(() => { this.conn = null; });

    await this.#installBrowserLevelHandlers();
    await this.#attachExistingPages();
    return this;
  }

  /** Kill one pid tree (Windows has no signals that do this reliably). */
  async #killPid(pid) {
    if (!pid) return;
    await new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    });
  }

  /**
   * Windows keeps no singleton file for a profile, so the only way to learn who
   * holds it is to read command lines. This runs only after a launch has already
   * failed, and it is what turns "another instance may be running" into a pid.
   */
  async #findProfileOwners() {
    const wanted = path.resolve(this.profileDir).toLowerCase();
    const stdout = await new Promise((resolve) => {
      execFile(
        'wmic',
        ['process', 'where', "name='chrome.exe'", 'get', 'ProcessId,CommandLine', '/format:csv'],
        { windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        (error, out) => resolve(error ? '' : out || ''),
      );
    });
    const owners = [];
    for (const line of String(stdout).split(/\r?\n/)) {
      if (!line.trim() || /^Node,/.test(line)) continue;
      if (/--type=/.test(line)) continue; // a renderer/utility, not the browser root
      // In wmic CSV the whole command line is one quoted field, so an unquoted
      // --user-data-dir value runs on into the following switches. Stop at
      // whitespace; a quoted value keeps its spaces; trim a stray closing quote.
      const dir = /--user-data-dir=(?:"([^"]+)"|([^"\s,]+))/.exec(line);
      const pid = /,(\d+),?\s*$/.exec(line);
      if (!dir || !pid) continue;
      const raw = (dir[1] || dir[2] || '').replace(/"$/, '');
      if (path.resolve(raw).toLowerCase() !== wanted) continue;
      owners.push(Number(pid[1]));
    }
    return owners;
  }

  /**
   * Launch, and if the profile turns out to be held by a leftover browser from an
   * earlier run, terminate exactly those pids and try once more. Without this a
   * single orphan wedges every later launch behind a vague error.
   */
  async #launchWithRecovery() {
    try {
      return await this.#launch();
    } catch (error) {
      const owners = await this.#findProfileOwners().catch(() => []);
      const foreign = owners.filter((pid) => pid !== this.ownedPid);
      if (foreign.length) {
        this.#note(
          'profile-locked',
          `profile is held by pid ${foreign.join(', ')} from an earlier run; terminated it and relaunched`,
          { pids: foreign },
        );
        for (const pid of foreign) await this.#killPid(pid);
        await sleep(700);
        return this.#launch();
      }
      // A cold start of a freshly downloaded 250 MB browser can outlast the port
      // wait on the first attempt (antivirus scanning the binary). One retry
      // separates that from a binary that genuinely cannot start.
      this.#note('launch-retry', `first launch produced no debugging port; retrying once (${error.message})`);
      await sleep(500);
      return this.#launch();
    }
  }

  /** Fixed port → poll it. Auto port → read the browser's DevToolsActivePort. */
  async #resolvePort(timeoutMs) {
    if (this.fixedPort > 0) {
      const ok = await pollUntil(
        async () => {
          try {
            const res = await fetch(`http://127.0.0.1:${this.fixedPort}/json/version`, {
              signal: AbortSignal.timeout(1200),
            });
            return res.ok;
          } catch {
            return false;
          }
        },
        { timeoutMs, intervalMs: 200 },
      );
      if (!ok) {
        throw new CdpError(
          `fixed debug port ${this.fixedPort} never answered within ${timeoutMs}ms ` +
            '(another process may already hold it)',
        );
      }
      return this.fixedPort;
    }
    const port = await pollUntil(
      async () => {
        try {
          const text = await fsp.readFile(path.join(this.profileDir, 'DevToolsActivePort'), 'utf8');
          const value = Number.parseInt(text.split(/\r?\n/).filter(Boolean)[0], 10);
          return Number.isFinite(value) && value > 0 ? value : undefined;
        } catch {
          return undefined;
        }
      },
      { timeoutMs, intervalMs: 150 },
    );
    if (!port) {
      throw new CdpError(
        `browser did not publish a debugging port within ${timeoutMs}ms. ` +
          'The profile may be locked by another running instance.',
      );
    }
    return port;
  }

  /**
   * Shut the browser down and PROVE it.
   *
   * mode=graceful (default): Browser.close, then poll the pid. A graceful close
   * is what flushes session cookies to disk — force-killing logs you out.
   * mode=force: skip the polite ask and terminate our own pid tree.
   *
   * Never touches a pid this host did not spawn or adopt.
   */
  async stop({ mode = 'graceful' } = {}) {
    return this.run(async () => {
      const pid = this.ownedPid;
      const port = this.port;
      const cookiesBefore = await this.#cookiesMtime();

      if (!pid && !this.conn) {
        await fsp.rm(this.stateFile, { force: true }).catch(() => {});
        return {
          ok: true,
          method: 'already-stopped',
          exited: true,
          pid: null,
          pidGone: true,
          endpoint: 'none',
          endpointClosed: true,
          cookiesFlushed: false,
          cookiesBefore,
          cookiesAfter: cookiesBefore,
          graceNote: 'no browser process and no debug endpoint — nothing was running, nothing to verify',
        };
      }

      let method = mode;
      let exited = false;

      if (mode === 'graceful' && this.conn && !this.conn.closed) {
        try {
          await this.conn.send('Browser.close', {}, { timeoutMs: 5000 });
        } catch (error) {
          this.log(`Browser.close did not ACK: ${error.message}`);
        }
        // The ACK means nothing; the pid is the only evidence that counts.
        exited = await pollUntil(async () => !pidAlive(pid), { timeoutMs: 20_000, intervalMs: 250 })
          .then((v) => Boolean(v))
          .catch(() => false);
        if (exited) method = 'graceful';
      }

      if (!exited) {
        method = 'force';
        await this.#terminateOwnPid();
        exited = await pollUntil(async () => !pidAlive(pid), { timeoutMs: 15_000, intervalMs: 250 })
          .then((v) => Boolean(v))
          .catch(() => false);
      }

      try { this.conn?.close(); } catch { /* ignore */ }
      this.conn = null;
      this.tabs.clear();
      this.activeTargetId = null;
      this.#instrumented.clear();
      this.pendingTargets.clear();
      this.proc = null;

      const endpointClosed = await pollUntil(
        async () => {
          if (!port) return true;
          try {
            await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
            return false;
          } catch {
            return true;
          }
        },
        { timeoutMs: 8000, intervalMs: 250 },
      ).catch(() => false);

      await sleep(200);
      const cookiesAfter = await this.#cookiesMtime();
      const flushed =
        Boolean(cookiesAfter) &&
        (!cookiesBefore ||
          cookiesAfter.mtimeMs !== cookiesBefore.mtimeMs ||
          cookiesAfter.bytes !== cookiesBefore.bytes);

      if (exited) {
        await fsp.rm(this.stateFile, { force: true }).catch(() => {});
        await fsp.rm(path.join(this.profileDir, 'DevToolsActivePort'), { force: true }).catch(() => {});
        this.ownedPid = null;
        this.port = 0;
        this.adopted = false;
        this.startedAt = 0;
      }

      return {
        ok: exited,
        method,
        exited,
        pidGone: !pidAlive(pid),
        endpointClosed: Boolean(endpointClosed),
        cookiesFlushed: flushed,
        cookiesBefore,
        cookiesAfter,
        graceNote: exited
          ? 'process is gone and the state file is cleared'
          : `pid ${pid} is STILL ALIVE after ${method} shutdown — investigate before relaunching`,
      };
    });
  }

  /** Terminate only our own pid tree (taskkill /T keeps no children behind). */
  async #terminateOwnPid() {
    const pid = this.ownedPid;
    if (!pid) return;
    await new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    });
    if (!pidAlive(pid) && this.proc) {
      try { this.proc.kill(); } catch { /* ignore */ }
    }
  }

  /* -------------------------------------------------------------- CDP plumbing */

  async #installBrowserLevelHandlers() {
    const conn = this.conn;
    await conn.send('Target.setDiscoverTargets', { discover: true }, { timeoutMs: 10_000 }).catch(() => {});

    conn.on('Target.targetCreated', (p) => {
      const info = p.targetInfo;
      if (!info || info.type !== 'page') return;
      if (this.tabs.has(info.targetId)) return;
      this.pendingTargets.set(info.targetId, info);
    });
    conn.on('Target.targetInfoChanged', (p) => {
      const info = p.targetInfo;
      if (!info) return;
      const tab = this.tabs.get(info.targetId);
      if (tab) {
        tab.url = info.url || tab.url;
        tab.title = info.title || tab.title;
      }
    });
    conn.on('Target.targetDestroyed', (p) => {
      const tab = this.tabs.get(p.targetId);
      if (tab) {
        tab.closed = true;
        this.tabs.delete(p.targetId);
      }
      this.pendingTargets.delete(p.targetId);
      if (this.activeTargetId === p.targetId) this.activeTargetId = null;
    });
  }

  async #attachExistingPages() {
    let list;
    try {
      list = await this.conn.send('Target.getTargets', {}, { timeoutMs: 10_000 });
    } catch {
      list = { targetInfos: [] };
    }
    const pages = (list.targetInfos || []).filter((t) => t.type === 'page');
    for (const info of pages) {
      await this.#attachTarget(info.targetId).catch(() => {});
    }
    if (!this.tabs.size) {
      await this.newTab('about:blank').catch(() => {});
    } else if (!this.activeTargetId) {
      const first = [...this.tabs.values()].find((t) => !t.closed);
      if (first) this.activeTargetId = first.targetId;
    }
  }

  async #attachTarget(targetId) {
    if (!this.conn) throw new CdpError('no CDP connection');
    const existing = this.tabs.get(targetId);
    if (existing && !existing.closed) return existing;
    const { sessionId } = await this.conn.send(
      'Target.attachToTarget',
      { targetId, flatten: true },
      { timeoutMs: 15_000 },
    );
    const tab = new Tab({ targetId, sessionId });
    this.tabs.set(targetId, tab);
    this.pendingTargets.delete(targetId);
    await this.#instrumentTab(tab);
    return tab;
  }

  async #instrumentTab(tab) {
    if (!this.conn) return;
    if (this.#instrumented.has(tab.targetId)) return;
    this.#instrumented.add(tab.targetId);
    const sid = tab.sessionId;
    const conn = this.conn;
    this.sessionIndex.set(sid, tab.targetId);
    // Bind the session once, so every entry below carries its own tab.
    const pushConsole = (entry) => this.#pushConsole(entry, sid);
    const pushNetwork = (entry) => this.#pushNetwork(entry, sid);

    await Promise.all([
      conn.send('Page.enable', {}, { sessionId: sid, timeoutMs: 10_000 }).catch((e) => this.log(`Page.enable: ${e.message}`)),
      conn.send('Runtime.enable', {}, { sessionId: sid, timeoutMs: 10_000 }).catch((e) => this.log(`Runtime.enable: ${e.message}`)),
      conn.send('Network.enable', {}, { sessionId: sid, timeoutMs: 10_000 }).catch((e) => this.log(`Network.enable: ${e.message}`)),
      conn.send('Log.enable', {}, { sessionId: sid, timeoutMs: 10_000 }).catch(() => {}),
      conn.send('DOM.enable', {}, { sessionId: sid, timeoutMs: 10_000 }).catch(() => {}),
    ]);

    conn.on('Runtime.consoleAPICalled', (p, s) => {
      if (s !== sid) return;
      pushConsole({
        kind: 'console',
        level: String(p.type || 'log'),
        text: (p.args || []).map((a) => formatRemoteObject(a)).join(' '),
        at: p.timestamp ? Math.round(p.timestamp) : Date.now(),
      });
    }, { sessionId: sid });

    conn.on('Runtime.exceptionThrown', (p, s) => {
      if (s !== sid) return;
      const d = p.exceptionDetails || {};
      pushConsole({
        kind: 'exception',
        level: 'error',
        text: d.exception?.description || d.text || 'uncaught exception',
        url: d.url,
        line: d.lineNumber,
        at: Date.now(),
      });
    }, { sessionId: sid });

    conn.on('Log.entryAdded', (p, s) => {
      if (s !== sid) return;
      const e = p.entry || {};
      pushConsole({
        kind: 'log',
        level: String(e.level || 'info'),
        text: String(e.text || ''),
        url: e.url,
        at: e.timestamp ? Math.round(e.timestamp) : Date.now(),
      });
    }, { sessionId: sid });

    conn.on('Page.javascriptDialogOpening', (p, s) => {
      if (s !== sid) return;
      this.lastDialog = {
        type: p.type,
        message: p.message,
        at: Date.now(),
        handled: false,
        targetId: tab.targetId,
        sessionId: sid,
      };
      pushConsole({ kind: 'dialog', level: 'warn', text: `${p.type}: ${p.message}`, at: Date.now() });
    }, { sessionId: sid });

    conn.on('Network.requestWillBeSent', (p, s) => {
      if (s !== sid) return;
      pushNetwork({
        phase: 'request',
        requestId: p.requestId,
        url: p.request?.url,
        method: p.request?.method,
        resourceType: p.type,
        at: Date.now(),
      });
    }, { sessionId: sid });

    conn.on('Network.responseReceived', (p, s) => {
      if (s !== sid) return;
      pushNetwork({
        phase: 'response',
        requestId: p.requestId,
        url: p.response?.url,
        status: p.response?.status,
        mimeType: p.response?.mimeType,
        at: Date.now(),
      });
    }, { sessionId: sid });

    conn.on('Network.loadingFailed', (p, s) => {
      if (s !== sid) return;
      pushNetwork({ phase: 'failed', requestId: p.requestId, error: p.errorText, at: Date.now() });
    }, { sessionId: sid });
  }

  /** Record something the caller must be able to see later. */
  #note(kind, message, extra = {}) {
    const entry = { at: Date.now(), kind, message, ...extra };
    this.events.push(entry);
    if (this.events.length > 100) this.events.splice(0, this.events.length - 100);
    try {
      this.log(`${kind}: ${message}`);
    } catch { /* a throwing logger must not break the browser */ }
    return entry;
  }

  /** Console/network entries for one tab, or for every tab when none is named. */
  entriesFor(tab) {
    const matches = (entry) => !tab || entry.targetId === tab.targetId;
    return {
      console: this.consoleRing.filter(matches),
      network: this.networkRing.filter(matches),
    };
  }

  /** Same filter, but also remove what it returns. */
  takeEntries(tab) {
    const { console: consoleEntries, network: networkEntries } = this.entriesFor(tab);
    const takenConsole = new Set(consoleEntries);
    const takenNetwork = new Set(networkEntries);
    this.consoleRing = this.consoleRing.filter((entry) => !takenConsole.has(entry));
    this.networkRing = this.networkRing.filter((entry) => !takenNetwork.has(entry));
    return { console: consoleEntries, network: networkEntries };
  }

  #pushConsole(entry, sessionId) {
    entry.sessionId = sessionId ?? null;
    entry.targetId = this.sessionIndex.get(sessionId) ?? null;
    this.consoleRing.push(entry);
    if (this.consoleRing.length > 400) this.consoleRing.splice(0, this.consoleRing.length - 400);
  }

  #pushNetwork(entry, sessionId) {
    entry.sessionId = sessionId ?? null;
    entry.targetId = this.sessionIndex.get(sessionId) ?? null;
    this.networkRing.push(entry);
    if (this.networkRing.length > 800) this.networkRing.splice(0, this.networkRing.length - 800);
  }

  /* ------------------------------------------------------------------- tabs */

  /** Public entry for attaching a tab we did not create (e.g. a popup). */
  async attachTarget(targetId) {
    await this.ensure();
    return this.#attachTarget(targetId);
  }

  /** The page target ids that exist right now, to diff against after a click. */
  async pageTargetIds() {
    await this.ensure();
    const list = await this.conn.send('Target.getTargets', {}, { timeoutMs: 10_000 }).catch(() => ({ targetInfos: [] }));
    return new Set((list.targetInfos || []).filter((t) => t.type === 'page').map((t) => t.targetId));
  }

  async listTabs() {
    await this.ensure();
    const list = await this.conn.send('Target.getTargets', {}, { timeoutMs: 10_000 });
    for (const info of (list.targetInfos || []).filter((t) => t.type === 'page')) {
      const tab = this.tabs.get(info.targetId);
      if (tab) {
        tab.url = info.url || tab.url;
        tab.title = info.title || tab.title;
      } else if (!this.pendingTargets.has(info.targetId)) {
        this.pendingTargets.set(info.targetId, info);
      }
    }
    return [...this.tabs.values()].filter((t) => !t.closed);
  }

  async newTab(url = 'about:blank') {
    await this.ensure();
    const { targetId } = await this.conn.send('Target.createTarget', { url }, { timeoutMs: 20_000 });
    const tab = await this.#attachTarget(targetId);
    tab.url = url;
    this.activeTargetId = targetId;
    return tab;
  }

  async closeTab(targetId) {
    await this.ensure();
    await this.conn.send('Target.closeTarget', { targetId }, { timeoutMs: 10_000 });
    const tab = this.tabs.get(targetId);
    if (tab) tab.closed = true;
    this.tabs.delete(targetId);
    if (this.activeTargetId === targetId) {
      const next = [...this.tabs.values()].find((t) => !t.closed);
      this.activeTargetId = next ? next.targetId : null;
    }
    return true;
  }

  async resolveTab(targetId) {
    await this.ensure();
    if (targetId) {
      const direct = this.tabs.get(targetId);
      if (direct && !direct.closed) return direct;
      const all = await this.listTabs();
      const byMatch =
        all.find((t) => t.targetId === targetId) ||
        all.find((t) => t.targetId.startsWith(targetId)) ||
        all.find((t) => (t.url || '').includes(targetId) || (t.title || '').includes(targetId));
      if (byMatch) return byMatch;
      throw new CdpError(
        `no tab matches "${targetId}"; known tabs: ${all.map((t) => t.targetId).join(', ') || '(none)'}`,
      );
    }
    if (this.activeTargetId) {
      const active = this.tabs.get(this.activeTargetId);
      if (active && !active.closed) return active;
    }
    const all = await this.listTabs();
    const first = all[0];
    if (!first) return this.newTab('about:blank');
    this.activeTargetId = first.targetId;
    return first;
  }

  async activate(tab) {
    this.activeTargetId = tab.targetId;
    try {
      await this.conn.send('Target.activateTarget', { targetId: tab.targetId }, { timeoutMs: 5000 });
    } catch { /* activation is cosmetic */ }
    return tab;
  }

  async send(method, params = {}, tab, options = {}) {
    await this.ensure();
    const t = tab || (await this.resolveTab());
    return this.conn.send(method, params, { sessionId: t.sessionId, ...options });
  }

  async ensureDownloadBehaviour() {
    await this.ensure();
    await fsp.mkdir(this.downloadDir, { recursive: true });
    const params = { behavior: 'allow', downloadPath: this.downloadDir, eventsEnabled: true };
    try {
      await this.conn.send('Browser.setDownloadBehavior', params, { timeoutMs: 10_000 });
    } catch {
      for (const tab of this.tabs.values()) {
        await this.conn
          .send('Page.setDownloadBehavior', params, { sessionId: tab.sessionId, timeoutMs: 10_000 })
          .catch(() => {});
      }
    }
    this.conn.on('Browser.downloadWillBegin', (p) => {
      this.downloads.set(p.guid, {
        guid: p.guid,
        url: p.url,
        suggestedFilename: p.suggestedFilename,
        state: 'started',
        at: Date.now(),
      });
    });
    this.conn.on('Browser.downloadProgress', (p) => {
      const record = this.downloads.get(p.guid) || { guid: p.guid };
      record.state = p.state;
      record.receivedBytes = p.receivedBytes;
      record.totalBytes = p.totalBytes;
      if (p.filePath) record.filePath = p.filePath;
      this.downloads.set(p.guid, record);
    });
  }

  /** Full, evidence-backed status snapshot. Async because probing is async. */
  async status() {
    const probe = await this.probe();
    return {
      ...probe,
      chromePath: this.chromePath,
      chromeSource: this.chromeSource,
      profileDir: this.profileDir,
      downloadDir: this.downloadDir,
      headless: this.headless,
      fixedPort: this.fixedPort,
      lastExit: this.lastExit,
      events: this.events.slice(-20),
      cookiesFile: await this.#cookiesMtime(),
      activeTargetId: this.activeTargetId,
      tabs: [...this.tabs.values()].map((t) => ({
        targetId: t.targetId,
        url: t.url,
        title: t.title,
        active: t.targetId === this.activeTargetId,
      })),
      uptimeMs: this.startedAt ? Date.now() - this.startedAt : 0,
    };
  }
}

export function formatRemoteObject(obj) {
  if (!obj) return '';
  switch (obj.type) {
    case 'string':
      return obj.value ?? '';
    case 'number':
    case 'boolean':
      return String(obj.value);
    case 'undefined':
      return 'undefined';
    case 'object':
      if (obj.subtype === 'null') return 'null';
      if (obj.preview?.properties) {
        return `{${obj.preview.properties.map((p) => `${p.name}: ${p.value}`).join(', ')}}`;
      }
      return obj.description || '[object]';
    default:
      return obj.description || obj.value || obj.type;
  }
}
