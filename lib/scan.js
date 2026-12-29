/**
 * Find Chromium-family browsers installed on this machine.
 *
 * Three sources, cheapest first:
 *  - known installation paths under every fixed drive's Program Files folders
 *    and the current user's AppData (this is how Supermium and 360ChromeX are
 *    found on this host);
 *  - Windows' registry App Paths (the official Chrome/Edge/Brave installers
 *    register here);
 *  - the same candidate list the automatic resolver already uses, plus the
 *    browser the plugin itself carries.
 *
 * The scan only stats files. It never starts a browser, and a missing PowerShell
 * only costs the version column.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { CHROME_CANDIDATES, findBundledChrome } from './browser.js';

/** Folder layouts used by the browser installers, relative to a root. */
const KNOWN_BROWSERS = [
  { name: 'Google Chrome', relative: 'Google\\Chrome\\Application\\chrome.exe' },
  { name: 'Google Chrome Beta', relative: 'Google\\Chrome Beta\\Application\\chrome.exe' },
  { name: 'Google Chrome Dev', relative: 'Google\\Chrome Dev\\Application\\chrome.exe' },
  { name: 'Google Chrome Canary', relative: 'Google\\Chrome SxS\\Application\\chrome.exe' },
  { name: 'Chromium', relative: 'Chromium\\Application\\chrome.exe' },
  { name: 'Microsoft Edge', relative: 'Microsoft\\Edge\\Application\\msedge.exe' },
  { name: 'Microsoft Edge Beta', relative: 'Microsoft\\Edge Beta\\Application\\msedge.exe' },
  { name: 'Brave', relative: 'BraveSoftware\\Brave-Browser\\Application\\brave.exe' },
  { name: 'Brave Beta', relative: 'BraveSoftware\\Brave-Browser-Beta\\Application\\brave.exe' },
  { name: 'Vivaldi', relative: 'Vivaldi\\Application\\vivaldi.exe' },
  { name: 'Opera', relative: 'Opera\\launcher.exe' },
  { name: 'Supermium', relative: 'Supermium\\chrome.exe' },
  { name: '360 极速浏览器 X', relative: '360ChromeX\\Chrome\\Application\\360ChromeX.exe' },
  { name: '360 极速浏览器', relative: '360Chrome\\Chrome\\Application\\360chrome.exe' },
  { name: 'Cent Browser', relative: 'CentBrowser\\Application\\chrome.exe' },
  { name: 'Cent Browser', relative: 'CentBrowser\\Application\\centbrowser.exe' },
  { name: 'SRWare Iron', relative: 'SRWare Iron\\iron.exe' },
  { name: 'Thorium', relative: 'Thorium\\Application\\thorium.exe' },
  { name: 'Yandex Browser', relative: 'Yandex\\YandexBrowser\\Application\\browser.exe' },
  { name: 'Comodo Dragon', relative: 'Comodo\\Dragon\\dragon.exe' },
  { name: 'Epic Privacy Browser', relative: 'Epic Privacy Browser\\EpicPrivacyBrowser.exe' },
];

const KNOWN_APP_PATH_EXES = new Set([
  'chrome.exe',
  'chromium.exe',
  'msedge.exe',
  'brave.exe',
  'vivaldi.exe',
  'opera.exe',
  'launcher.exe',
  'browser.exe',
  '360chrome.exe',
  '360chromex.exe',
  'centbrowser.exe',
  'iron.exe',
  'thorium.exe',
  'dragon.exe',
  'epicprivacybrowser.exe',
  'yandexbrowser.exe',
  'supermium.exe',
]);

function run(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
      resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** Drive letters whose roots exist, starting at C: (A:/B: are usually floppies). */
function fixedDrives() {
  if (process.platform !== 'win32') return [];
  const drives = [];
  for (let code = 67; code <= 90; code += 1) {
    const letter = String.fromCharCode(code);
    if (fs.existsSync(`${letter}:\\`)) drives.push(letter);
  }
  return drives;
}

function candidateRoots() {
  const roots = new Set();
  for (const drive of fixedDrives()) {
    roots.add(`${drive}:\\Program Files`);
    roots.add(`${drive}:\\Program Files (x86)`);
  }
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  roots.add(local);
  roots.add(path.join(local, 'Programs'));
  if (process.env.ProgramFiles) roots.add(process.env.ProgramFiles);
  if (process.env['ProgramFiles(x86)']) roots.add(process.env['ProgramFiles(x86)']);
  return [...roots].filter((root) => {
    try {
      return fs.statSync(root).isDirectory();
    } catch {
      return false;
    }
  });
}

/** A readable name when only a path is known. */
export function browserNameFromPath(file) {
  const lower = String(file || '').toLowerCase().replace(/\//g, '\\');
  if (lower.includes('supermium')) return 'Supermium';
  if (lower.includes('360chromex')) return '360 极速浏览器 X';
  if (lower.includes('360chrome')) return '360 极速浏览器';
  if (lower.includes('brave')) return 'Brave';
  if (lower.includes('vivaldi')) return 'Vivaldi';
  if (lower.includes('msedge') || lower.includes('microsoft\\edge')) return 'Microsoft Edge';
  if (lower.includes('opera')) return 'Opera';
  if (lower.includes('yandex')) return 'Yandex Browser';
  if (lower.includes('centbrowser')) return 'Cent Browser';
  if (lower.includes('thorium')) return 'Thorium';
  if (lower.includes('comodo')) return 'Comodo Dragon';
  if (lower.includes('epic privacy')) return 'Epic Privacy Browser';
  if (lower.includes('chromium')) return 'Chromium';
  if (lower.includes('google\\chrome')) return 'Google Chrome';
  return path.basename(file);
}

function parseAppPaths(output) {
  const found = [];
  let exe = null;
  for (const raw of String(output).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^HKEY_/i.test(line)) {
      const match = line.match(/App Paths\\([^\\]+)\s*$/i);
      exe = match ? match[1].toLowerCase() : null;
      continue;
    }
    if (!exe) continue;
    const value = line.match(/^\(Default\)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i);
    if (value) {
      found.push({ exe, path: value[1].trim() });
      exe = null;
    }
  }
  return found;
}

async function registryAppPaths() {
  if (process.platform !== 'win32') return [];
  const keys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
  ];
  const results = await Promise.all(keys.map((key) => run('reg.exe', ['query', key, '/s'], { timeout: 6000 })));
  return results.flatMap((result) => (result.error ? [] : parseAppPaths(result.stdout)));
}

/**
 * Run a process with no inherited pipes. Windows PowerShell on this host
 * produces its output and then waits for a pipe that never closes, so the
 * version query writes to a temp file and this helper ignores stdio entirely.
 */
function runQuiet(file, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { windowsHide: true, stdio: 'ignore' });
    } catch (error) {
      resolve({ error });
      return;
    }
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ error });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      finish(new Error('timed out'));
    }, timeoutMs);
    child.once('error', finish);
    child.once('exit', (code, signal) => {
      finish(code === 0 ? undefined : new Error(`exited with ${code ?? signal}`));
    });
  });
}

/**
 * FileVersion for a batch of executables. One PowerShell invocation for all of
 * them; failures only remove the version column, not the candidate.
 */
export async function readFileVersions(paths) {
  const versions = new Map();
  if (process.platform !== 'win32' || paths.length === 0) return versions;
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const shell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const outputFile = path.join(
    os.tmpdir(),
    `dsh-agent-chromium-versions-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
  );
  const quoted = paths.map((file) => `'${String(file).replace(/'/g, "''")}'`).join(',');
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    `$paths=@(${quoted})`,
    '$lines=@()',
    'foreach($p in $paths){',
    '  try {',
    '    $v=(Get-Item -LiteralPath $p -ErrorAction Stop).VersionInfo;',
    "    if($v -and $v.FileVersion){ $lines += ('V=' + $v.FileVersion) } else { $lines += 'V=' }",
    "  } catch { $lines += 'V=' }",
    '}',
    `Set-Content -LiteralPath '${outputFile.replace(/'/g, "''")}' -Value $lines -Encoding ASCII`,
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const shellPath = fs.existsSync(shell) ? shell : 'powershell.exe';
  try {
    await runQuiet(shellPath, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], 10000);
    const text = await fsp.readFile(outputFile, 'utf8');
    const lines = text
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .filter((line) => line.startsWith('V='));
    if (lines.length === paths.length) {
      paths.forEach((file, index) => {
        const version = lines[index].slice(2).trim();
        if (version) versions.set(file, version);
      });
    }
  } catch {
    /* no versions; the scan still lists paths */
  } finally {
    await fsp.rm(outputFile, { force: true }).catch(() => {});
  }
  return versions;
}

/**
 * @param {{ configPath?: string, chromiumDir?: string }} options
 * @returns {Promise<{ candidates: Array<{name: string, path: string, kind: string, version: string|null}>,
 *   bundledAvailable: boolean }>}
 */
export async function scanChromiumBrowsers({ configPath = '', chromiumDir = '' } = {}) {
  const found = new Map();

  const add = (name, file, kind) => {
    if (!file) return;
    let absolute;
    try {
      absolute = path.resolve(String(file));
      if (!fs.statSync(absolute).isFile()) return;
    } catch {
      return;
    }
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    if (found.has(key)) return;
    found.set(key, { name: name || browserNameFromPath(absolute), path: absolute, kind, version: null });
  };

  // 1. The binary this plugin would use by itself (package or sidecar).
  const bundled = findBundledChrome(chromiumDir ? [chromiumDir] : []);
  if (bundled) add('内置 Chromium', bundled.path, 'bundled');

  // 2. An explicit path from the plugin row.
  if (configPath) add(browserNameFromPath(configPath), configPath, 'configured');

  // 3. The resolver's own fallback list.
  for (const candidate of CHROME_CANDIDATES) add(browserNameFromPath(candidate), candidate, 'detected');

  // 4. Well-known installer layouts under every drive.
  for (const root of candidateRoots()) {
    for (const entry of KNOWN_BROWSERS) {
      add(entry.name, path.join(root, entry.relative), 'detected');
    }
  }

  // 5. Windows' App Paths registry.
  for (const entry of await registryAppPaths()) {
    if (!KNOWN_APP_PATH_EXES.has(entry.exe)) continue;
    add(browserNameFromPath(entry.path), entry.path, 'detected');
  }

  const candidates = [...found.values()];
  const versions = await readFileVersions(candidates.map((candidate) => candidate.path));
  for (const candidate of candidates) {
    if (versions.has(candidate.path)) candidate.version = versions.get(candidate.path);
  }

  const rank = { bundled: 0, configured: 1, detected: 2 };
  candidates.sort((a, b) => {
    const byKind = (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9);
    if (byKind !== 0) return byKind;
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  return { candidates, bundledAvailable: Boolean(bundled) };
}
