// Only the local owner can discover a running shared session. Never put the
// terminal-capable address inside the project or any shared folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

function sessionFile(root) {
  const runtime = '/run/user/' + process.getuid();
  const base = fs.existsSync(runtime) ? runtime : path.join(os.homedir(), '.local/state');
  const dir = path.join(base, 'underleaf', 'sessions');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077)) {
    throw new Error('Underleaf session directory must be private');
  }
  return path.join(dir, createHash('sha256').update(root).digest('hex') + '.json');
}

// Browser command lines can be visible to other users on the lab host.
// Give Chrome a private local redirect file instead of the terminal token.
export function browserEntry(root, url) {
  const file = sessionFile(root) + '.html';
  const tmp = file + '.' + process.pid;
  const html = '<!doctype html><meta name="referrer" content="no-referrer"><script>location.replace(' +
    JSON.stringify(url).replaceAll('<', '\\u003c') + ')</script>';
  fs.writeFileSync(tmp, html, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
  return pathToFileURL(file).href;
}

function forget(file) {
  fs.unlinkSync(file);
  fs.rmSync(file + '.html', { force: true });
}

export function rememberSession(root, url, pid = process.pid) {
  const file = sessionFile(root);
  const tmp = file + '.' + process.pid;
  const record = JSON.stringify({ pid, url });
  fs.writeFileSync(tmp, record, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
  return () => {
    try {
      if (fs.readFileSync(file, 'utf8') === record) forget(file);
    } catch {}
  };
}

export function runningSession(root) {
  if (process.platform !== 'linux') return null;
  try {
    const file = sessionFile(root);
    const { pid, url } = JSON.parse(fs.readFileSync(file, 'utf8'));
    try { process.kill(pid, 0); }
    catch (e) {
      if (e.code === 'ESRCH') forget(file);
      return null;
    }
    return url;
  } catch { return null; }
}
