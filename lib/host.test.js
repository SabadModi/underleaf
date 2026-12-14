import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import * as Y from 'yjs';

const server = fileURLToPath(new URL('../server.js', import.meta.url));

async function ownerLink(child) {
  for await (const line of createInterface({ input: child.stdout })) {
    const match = line.match(/http:\/\/127\.0\.0\.1:\d+\/#t=\w+/);
    if (match) return new URL(match[0]);
  }
  throw new Error('Missing owner link');
}

const hostOptions = { skip: process.platform !== 'linux', timeout: 15000 };
async function temporaryHost(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'underleaf-host-'));
  const a = path.join(root, 'first'), b = path.join(root, 'second');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  fs.writeFileSync(path.join(a, 'main.tex'), 'first');
  fs.writeFileSync(path.join(a, 'private.py'), 'owner only');
  fs.writeFileSync(path.join(a, 'AGENTS.md'), 'private agent instructions');
  fs.writeFileSync(path.join(a, 'theme.sty'), 'read only');
  fs.writeFileSync(path.join(a, '.private.tex'), 'hidden');
  fs.writeFileSync(path.join(b, 'main.tex'), 'second');
  fs.symlinkSync(path.join(b, 'main.tex'), path.join(a, 'link.tex'));
  fs.linkSync(path.join(a, 'private.py'), path.join(a, 'alias.tex'));

  // Exercise the real terminal path with a harmless, short-lived stand-in.
  const child = spawn(process.execPath, [server, a, b, '--collab', '--port', '0', '--no-open'], {
    env: { ...process.env, HOME: root, UNDERLEAF_TECTONIC: '/bin/true', UNDERLEAF_CLAUDE: '/bin/echo', UNDERLEAF_CODEX: '/bin/echo' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const clients = [];
  t.after(async () => {
    for (const ws of clients) ws.terminate();
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const url = await ownerLink(child);
  const raw = (key, file) => fetch(url.origin + '/raw?' + new URLSearchParams({ t: key, p: file }));
  async function connect(key, browserId) {
    const ws = new WebSocket('ws://' + url.host + '/ws?t=' + key, { origin: url.origin });
    clients.push(ws);
    const seen = [];
    ws.on('message', s => seen.push(JSON.parse(s)));
    await once(ws, 'open');
    function ask(type, expect, fields = {}) {
      return new Promise(resolve => {
        function receive(data) {
          const message = JSON.parse(data);
          if (message.type !== expect) return;
          ws.off('message', receive);
          resolve(message);
        }
        ws.on('message', receive);
        ws.send(JSON.stringify({ type, ...fields }));
      });
    }
    const init = await ask('hello', 'init', { browserId });
    return { ws, ask, seen, init };
  }
  return { a, b, raw, connect, url };
}

test('shared project links restrict files, editing, terminals and access after revocation',
  hostOptions, async (t) => {
    const { a, b, raw, connect, url } = await temporaryHost(t);

    const owner = await connect(url.hash.slice(3));
    assert.equal(owner.init.role, 'owner');
    assert.deepEqual((await owner.ask('shared-files', 'shared-files')).files, ['main.tex', 'theme.sty']);
    const [first, second] = owner.init.projects;
    assert.equal(await (await raw(second.key, 'main.tex')).text(), 'second');

    const invite = async (role, enabled) => (await owner.ask('invitation', 'invitations', { role, enabled })).links[role];
    const viewKey = await invite('viewer', true), editKey = await invite('editor', true);
    const viewer = await connect(viewKey), editor = await connect(editKey);
    assert.equal(viewer.init.role, 'viewer');
    assert.equal(editor.init.role, 'editor');
    for (const guest of [viewer, editor]) {
      assert.deepEqual(guest.init.files, ['main.tex', 'theme.sty']);
      assert.equal(guest.init.projects, undefined);
      assert.equal(guest.init.links, undefined);
      assert.deepEqual(guest.init.agents, []);
      await guest.ask('term-start', 'toast');
      await guest.ask('term-in', 'toast', { data: 'ignored' });
      await guest.ask('invitation', 'toast', { role: 'editor', enabled: true });
      await guest.ask('save', 'toast', { path: 'main.tex', content: 'ignored' });
      await guest.ask('open', 'toast', { path: '../second/main.tex' });
    }
    assert.equal(await (await raw(viewKey, 'main.tex')).text(), 'first');
    for (const f of ['../second/main.tex', 'link.tex', 'alias.tex', 'AGENTS.md', '.private.tex', 'private.py', '.underleaf/.gitignore']) {
      assert.equal((await raw(editKey, f)).status, 404);
    }
    await owner.ask('term-start', 'term-out', { cols: 80, rows: 24 });
    for (const guest of [viewer, editor]) {
      await guest.ask('hello', 'init'); // all preceding broadcasts have now arrived
      assert.ok(!guest.seen.some(m => m.type.startsWith('term-')));
      assert.ok(!JSON.stringify(guest.seen).includes(first.key));
      assert.ok(!JSON.stringify(guest.seen).includes(second.key));
    }

    const doc = new Y.Doc();
    const file = { path: 'main.tex', clientID: doc.clientID };
    const readOnly = await viewer.ask('collab-open', 'collab-opened', { ...file, clientID: new Y.Doc().clientID });
    assert.equal(readOnly.editable, false);
    const editable = await editor.ask('collab-open', 'collab-opened', file);
    assert.equal(editable.editable, true);
    const style = await editor.ask('collab-open', 'collab-opened', { ...file, path: 'theme.sty' });
    assert.equal(style.editable, false);
    Y.applyUpdate(doc, Buffer.from(editable.update, 'base64'));
    let update;
    doc.once('update', bytes => { update = Buffer.from(bytes).toString('base64'); });
    doc.getText('content').insert(5, '!');
    const payload = { path: file.path, epoch: readOnly.epoch, seq: 1, update };
    await viewer.ask('collab-update', 'toast', payload);
    await editor.ask('collab-update', 'collab-error', { ...payload, path: 'theme.sty', epoch: style.epoch });
    assert.equal(fs.readFileSync(path.join(a, 'main.tex'), 'utf8'), 'first');
    await editor.ask('collab-update', 'saved', payload);
    await viewer.ask('hello', 'init');
    assert.ok(viewer.seen.some(m => m.type === 'collab-update' && m.path === 'main.tex'));
    const closed = once(viewer.ws, 'close');
    await invite('viewer', false);
    assert.equal((await closed)[0], 4003);
    assert.equal((await raw(viewKey, 'main.tex')).status, 401);

    assert.equal(fs.readFileSync(path.join(a, 'main.tex'), 'utf8'), 'first!');
    assert.equal(fs.readFileSync(path.join(a, 'theme.sty'), 'utf8'), 'read only');
    assert.equal(fs.readFileSync(path.join(b, 'main.tex'), 'utf8'), 'second');
  });

const browserA = 'a'.repeat(32), browserB = 'b'.repeat(32);

test('named links keep one identity across devices and revoke independently', hostOptions, async t => {
  const { connect, raw, url } = await temporaryHost(t);
  const ownerKey = url.hash.slice(3);
  const owner = await connect(ownerKey);
  const invite = fields => owner.ask('invitation', 'invitations', { role: 'editor', enabled: true, ...fields });
  const generic = (await invite()).links.editor;
  const ada = (await invite({ name: 'Ada' })).invites[0];
  const list = (await invite({ name: 'Grace' })).invites;
  const grace = list.find(person => person.name === 'Grace');
  assert.equal(list.length, 2);
  assert.ok(ada.id && grace.id && ada.id !== grace.id);
  assert.equal(new Set([generic, ada.key, grace.key]).size, 3);
  assert.deepEqual((await connect(ownerKey)).init.invites, list);

  const tab = await connect(ada.key, browserA), phone = await connect(ada.key, browserB);
  const other = await connect(grace.key, browserA), anonymous = await connect(generic, browserA);
  assert.equal(tab.init.user.id, ada.id);
  assert.equal(tab.init.user.name, 'Ada');
  assert.equal(tab.init.user.role, 'editor');
  assert.deepEqual(phone.init.user, tab.init.user);
  assert.equal(other.init.user.id, grace.id);
  await tab.ask('rename', 'toast', { name: 'Not Ada' });
  await tab.ask('invitation', 'toast', { key: grace.key, enabled: false });
  await tab.ask('invitation', 'toast', { role: 'editor', enabled: true, name: 'Extra' });

  const renamed = await owner.ask('invitation', 'invitations', { key: ada.key, name: 'Ada L', enabled: true });
  const updated = renamed.invites.find(p => p.id === ada.id);
  assert.equal(updated.key, ada.key);
  assert.equal(updated.name, 'Ada L');
  for (const guest of [tab, phone, other, anonymous]) {
    await guest.ask('open', 'opened', { path: 'main.tex' }); // wait for earlier broadcasts
    assert.equal(guest.init.invites, undefined);
    assert.ok(!guest.seen.some(m => m.type === 'invitations'));
    const wire = JSON.stringify(guest.seen);
    for (const token of [ownerKey, generic, ada.key, grace.key, browserA, browserB]) assert.ok(!wire.includes(token));
  }
  for (const guest of [tab, phone]) {
    assert.deepEqual(guest.seen.findLast(m => m.type === 'identity').user, { ...guest.init.user, name: 'Ada L' });
  }
  const people = tab.seen.findLast(m => m.type === 'presence').people;
  assert.equal(people.filter(p => p.id === ada.id).length, 1);
  const closed = [once(tab.ws, 'close'), once(phone.ws, 'close')];
  const after = await owner.ask('invitation', 'invitations', { key: ada.key, enabled: false });
  assert.deepEqual(after.invites, [grace]);
  assert.equal(after.links.editor, generic);
  for (const event of closed) assert.equal((await event)[0], 4003);
  assert.equal((await raw(ada.key, 'main.tex')).status, 401);
  for (const guest of [other, anonymous]) {
    assert.equal((await guest.ask('open', 'opened', { path: 'main.tex' })).content, 'first');
  }
});

test('owner and unnamed identities persist, presence deduplicates tabs and names stay scoped to a link', hostOptions, async t => {
  const { connect, url } = await temporaryHost(t);
  const ownerKey = url.hash.slice(3);
  const owner = await connect(ownerKey, browserA);
  const { user: host } = await owner.ask('rename', 'identity', { name: 'Alex' });
  assert.deepEqual(host, { ...owner.init.user, name: 'Alex' });
  assert.deepEqual((await connect(ownerKey, browserB)).init.user, host);

  await owner.ask('invitation', 'invitations', { role: 'viewer', enabled: true });
  const { links } = await owner.ask('invitation', 'invitations', { role: 'editor', enabled: true });
  const guest = await connect(links.viewer, browserA);
  const { user } = await guest.ask('rename', 'identity', { name: 'Sam' });
  assert.deepEqual(user, { ...guest.init.user, name: 'Sam' });
  const duplicate = await connect(links.viewer, browserA);
  assert.deepEqual(duplicate.init.user, user);
  const elsewhere = await connect(links.viewer, browserB);
  const editor = await connect(links.editor, browserA);
  const ids = [host.id, user.id, elsewhere.init.user.id, editor.init.user.id];
  assert.equal(new Set(ids).size, 4);
  await guest.ask('rename', 'toast', { id: host.id, name: 'Someone else' });
  owner.ws.send(JSON.stringify({ type: 'rename', id: user.id, name: 'Sam Lee' }));
  await owner.ask('shared-files', 'shared-files');
  const people = owner.seen.findLast(m => m.type === 'presence').people;
  assert.deepEqual(people.map(p => p.id).sort(), ids.sort());
  assert.equal(people.find(p => p.id === host.id).name, 'Alex');
  assert.equal(people.find(p => p.id === user.id).name, 'Sam Lee');
  await Promise.all([guest, duplicate].map(({ ws }) => {
    const done = once(ws, 'close');
    ws.close();
    return done;
  }));
  const fresh = await connect(links.viewer, browserA);
  assert.deepEqual(fresh.init.user, { ...user, name: 'Sam Lee' });
});

test('a local launch discovers Chrome and joins the existing owner session', {
  skip: process.platform !== 'linux', timeout: 12000,
}, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'underleaf-launch-'));
  const root = path.join(tmp, 'project');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'main.tex'), 'start');
  const env = { ...process.env, HOME: tmp, PATH: tmp + ':' + process.env.PATH, UNDERLEAF_TECTONIC: '/bin/true' };
  delete env.UNDERLEAF_BROWSER;
  // Use PATH discovery, just like the desktop launcher, without opening a GUI.
  fs.writeFileSync(path.join(tmp, 'google-chrome'), '#!/bin/sh\necho "$1" > "$HOME/opened"\n', { mode: 0o700 });
  const child = spawn(process.execPath, [server, root, '--collab', '--no-open'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const url = await ownerLink(child);
  const local = spawn(process.execPath, [server, root], { env, stdio: 'ignore', timeout: 4000 });
  const [status] = await once(local, 'exit');
  assert.equal(status, 0);
  const file = path.join(tmp, 'opened');
  for (let i = 0; !fs.existsSync(file) && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 20));
  const arg = fs.readFileSync(file, 'utf8').trim();
  assert.match(arg, /^--app=file:/);
  const entry = fileURLToPath(arg.slice('--app='.length));
  assert.equal(fs.statSync(entry).mode & 0o777, 0o600);
  assert.ok(fs.readFileSync(entry, 'utf8').includes(url.href));
  assert.equal(fs.existsSync(path.join(root, '.underleaf', 'main.pdf')), false);
});
