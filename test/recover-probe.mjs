/**
 * Diagnose the profile-lock recovery path in isolation.
 *
 *   node test/recover-probe.mjs
 *
 * Expects a leftover browser holding the same profile (start one manually):
 *   "D:\Program Files\Supermium\chrome.exe" --user-data-dir=<profile> about:blank
 */

import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { BrowserHost, findChromeBinary, DEFAULT_CHROME_PATH } from '../lib/browser.js';

const profileDir = path.join(os.tmpdir(), 'dsh-chromium-plugin', 'profile');

function wmic(args) {
  return new Promise((resolve) => {
    execFile('wmic', args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolve({ error: error ? String(error.message || error) : undefined, stdout: stdout || '' });
    });
  });
}

console.log(`profile: ${profileDir}`);

const all = await wmic(['process', 'where', "name='chrome.exe'", 'get', 'ProcessId,CommandLine', '/format:csv']);
console.log(`wmic error: ${all.error || '(none)'}   bytes: ${all.stdout.length}`);
const lines = String(all.stdout).split(/\r?\n/).filter(Boolean);
console.log(`lines: ${lines.length}`);
for (const line of lines.slice(0, 6)) console.log(`  raw: ${line.slice(0, 110)}`);

const wanted = path.resolve(profileDir).toLowerCase();
const owners = [];
for (const line of lines) {
  if (!line.trim() || /^Node,/.test(line)) continue;
  if (/--type=/.test(line)) continue;
  const dir = /--user-data-dir=(?:"([^"]+)"|([^,"]+))/.exec(line);
  const pid = /,(\d+),?\s*$/.exec(line);
  if (!dir || !pid) continue;
  const resolved = path.resolve(dir[1] || dir[2] || '').toLowerCase();
  if (resolved !== wanted) continue;
  owners.push(Number(pid[1]));
}
console.log(`owners matched: ${JSON.stringify(owners)}`);

const browser = new BrowserHost({
  chromePath: findChromeBinary(DEFAULT_CHROME_PATH),
  profileDir,
  downloadDir: path.join(os.tmpdir(), 'dsh-chromium-plugin', 'downloads'),
  headless: true,
  log: (m) => console.log(`  [browser] ${m}`),
});

try {
  await browser.ensure();
  const probe = await browser.probe();
  console.log(`ensure OK → state=${probe.state} pid=${probe.pid} port=${probe.port}`);
} catch (error) {
  console.log(`ensure FAILED: ${error.message}`);
} finally {
  console.log(`events: ${JSON.stringify(browser.events, null, 2)}`);
  await browser.stop({ mode: 'force' }).catch(() => {});
}
