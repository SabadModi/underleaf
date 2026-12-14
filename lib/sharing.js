import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { isIPv4 } from 'node:net';

// Never fall back to a LAN or wildcard listener when Tailscale isn't connected.
export function tailscaleAddress() {
  try {
    const ip = execFileSync('tailscale', ['ip', '-4'], { encoding: 'utf8', timeout: 5000 }).trim();
    if (isIPv4(ip) && isTailnetIP(ip) && os.networkInterfaces().tailscale0?.some(n => n.address === ip)) return ip;
  } catch {}
  throw new Error('Connect Tailscale on this Linux host first, or use --collab for loopback only.');
}

export function isTailnetIP(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 100 && b >= 64 && b < 128;
}

export const token = () => crypto.randomBytes(24).toString('hex');
const paper = /\.(tex|ltx|bib|md|markdown)$/i;
const resources = /\.(sty|cls|bst|bbx|cbx|clo|def|tikz|pgf|txt|csv|dat|png|jpe?g|gif|webp|svg|pdf|eps|otf|ttf)$/i;
const agentInstructions = /(^|\/)(AGENTS(\.override)?|CLAUDE(\.local)?|GEMINI)\.md$/i;
export const shareable = file => !agentInstructions.test(file) && (paper.test(file) || resources.test(file));
export const editable = (role, file) => role === 'owner' || (role === 'editor' && paper.test(file));

// Also check at use time. The file list may be stale after a rename or a symlink replacement.
export function regularFile(root, file) {
  try {
    const abs = path.join(root, file);
    if (!abs.startsWith(root + path.sep) || fs.realpathSync.native(abs) !== abs) return false;
    const st = fs.lstatSync(abs);
    return st.isFile() && st.nlink === 1;
  } catch { return false; }
}

const guestMessages = new Set(['hello', 'rename', 'open', 'collab-open', 'collab-close', 'collab-awareness',
  'sync-forward', 'sync-backward', 'sync-range', 'link-from-pdf', 'link-from-source']);
export function permitted(role, type) {
  return role === 'owner' || guestMessages.has(type) ||
    (role === 'editor' && ['collab-update', 'collab-flush', 'compile'].includes(type));
}

// Owner and named links each represent one person. A reusable general link
// distinguishes browsers, independently of per-tab Yjs client IDs.
const colors = ['#ecc36f', '#87bcff', '#f397ac', '#86d9b3', '#c8a1ff', '#ff9c6a'];
function displayName(value) {
  if (typeof value !== 'string') throw new Error('Enter a name.');
  const name = value.normalize('NFC').trim().replace(/\s+/gu, ' ');
  if (!name || name.length > 32 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name))
    throw new Error('Use a name between 1 and 32 characters.');
  return name;
}

export function invitations(clients) {
  const general = new Map();
  const named = new Map();
  const browsers = new Map();
  let serial = 0;
  function person(role, name, assigned = false) {
    return { id: crypto.randomUUID(), role, name, color: colors[serial++ % colors.length], assigned };
  }
  const owner = person('owner', 'Owner');
  function identify(ws, browserId) {
    if (ws.user) return;
    if (ws.role === 'owner') ws.user = owner;
    else if (named.has(ws.linkKey)) ws.user = named.get(ws.linkKey);
    else {
      const members = browsers.get(ws.linkKey);
      const id = typeof browserId === 'string' && /^[a-f0-9]{32}$/.test(browserId) ? browserId : crypto.randomUUID();
      if (!members.has(id)) {
        const label = ws.role === 'viewer' ? 'Viewer' : 'Editor';
        members.set(id, person(ws.role, label + ' ' + (members.size + 1)));
      }
      ws.user = members.get(id);
    }
    ws.name = ws.user.name;
    ws.color = ws.user.color;
  }
  function list() {
    return {
      links: Object.fromEntries(general),
      invites: Array.from(named, ([key, user]) => ({ key, ...user })),
    };
  }
  function roleOf(key) {
    for (const [role, value] of general) if (key === value) return role;
    return named.get(key)?.role;
  }
  function notifyOwners() {
    const status = JSON.stringify({ type: 'invitations', ...list() });
    for (const c of clients) if (c.role === 'owner' && c.readyState === 1) c.send(status);
  }
  function rename(ws, { id, name }) {
    const user = id === undefined ? ws.user : [...clients].find(c => c.user?.id === id)?.user;
    if (!user || (ws.role !== 'owner' && (user !== ws.user || user.assigned))) throw new Error('Cannot rename this person.');
    changeName(user, name);
  }
  function changeName(user, name) {
    user.name = displayName(name);
    for (const c of clients) if (c.user === user && c.readyState === 1) {
      c.name = user.name;
      c.send(JSON.stringify({ type: 'identity', user }));
    }
    if (user.assigned) notifyOwners();
  }
  function update({ role, enabled, key, name }) {
    if (typeof enabled !== 'boolean') throw new Error('Choose a link action.');
    if (key !== undefined) {
      const user = named.get(key);
      if (!user) throw new Error('That invitation is no longer active.');
      if (enabled) return changeName(user, name);
      named.delete(key);
    } else {
      if (!['viewer', 'editor'].includes(role)) throw new Error('Choose viewer or editor');
      if (enabled && name !== undefined) {
        named.set(token(), person(role, displayName(name), true));
      } else if (enabled && !general.has(role)) {
        const link = token();
        general.set(role, link);
        browsers.set(link, new Map());
      } else if (!enabled) {
        key = general.get(role);
        general.delete(role);
        browsers.delete(key);
      }
    }
    if (!enabled && key) for (const c of clients) if (c.linkKey === key) c.close(4003, 'Link revoked');
    notifyOwners();
  }
  return { list, roleOf, update, identify, rename };
}
