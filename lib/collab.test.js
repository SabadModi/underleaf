import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { createCollab } from './collab.js';

const encode = (u) => Buffer.from(u).toString('base64');
const decode = (s) => Buffer.from(s, 'base64');
const path = 'main.tex';

function project(initial = 'body') {
  const disk = { content: initial, writes: 0 };
  const sync = createCollab({
    read: () => disk.content,
    write: (_, content) => {
      if (disk.locked) throw new Error('Read-only disk');
      disk.content = content;
      disk.writes++;
    },
    canRead: (_, p) => p === path,
    canWrite: (ws) => ws.role !== 'viewer',
  });
  function open(role = 'editor') {
    const doc = new Y.Doc(), text = doc.getText('content');
    const messages = [];
    const ws = { role, name: role, color: '#112233', readyState: 1, send: (s) => messages.push(JSON.parse(s)) };
    const join = () => sync.handle(ws, { type: 'collab-open', path, clientID: doc.clientID });
    join();
    const init = messages.shift();
    assert.equal(init.type, 'collab-opened');
    const send = (msg) => sync.handle(ws, { path, epoch: init.epoch, ...msg });
    Y.applyUpdate(doc, decode(init.update));
    let seq = 0;
    function edit(fn) {
      let update;
      doc.once('update', (u) => { update = encode(u); });
      doc.transact(() => fn(text));
      const msg = { type: 'collab-update', update, seq: ++seq };
      send(msg);
      return msg;
    }
    function receive() {
      for (const m of messages) {
        if (m.type === 'collab-update') Y.applyUpdate(doc, decode(m.update));
      }
      return text.toString();
    }
    return { doc, text, ws, messages, init, join, send, edit, receive };
  }
  return { disk, sync, open };
}

test('concurrent edits converge, save once, and replay safely on reconnect', () => {
  const { disk, sync, open } = project();
  const a = open('owner'), b = open(), viewer = open('viewer');
  const pending = a.edit(t => t.insert(0, 'A'));
  b.edit(t => t.insert(0, 'B'));
  assert.equal(disk.writes, 0);
  assert.equal(a.receive(), b.receive());
  assert.match(viewer.receive(), /^(AB|BA)body$/);
  a.send({ type: 'collab-flush' });
  assert.equal(disk.content, viewer.receive());
  for (const peer of [a, b]) assert.deepEqual(peer.messages.at(-1), { type: 'saved', path, seq: 1 });

  sync.close(a.ws);
  a.join();
  assert.equal(a.messages.at(-1).epoch, a.init.epoch);
  a.send(pending);
  sync.flush();
  assert.equal(disk.writes, 1);
  assert.equal(a.messages.at(-1).type, 'saved');
});

test('external edits merge with pending writes even before watcher fires', () => {
  const { disk, sync, open } = project('first\r\n😀');
  const a = open();
  assert.equal(a.text.toString(), 'first\n😀');
  a.edit(t => t.insert(0, 'local '));
  disk.content = 'first\r\n😃';
  sync.flush();
  assert.equal(a.messages[0].external, true);
  assert.equal(disk.content, 'local first\n😃');
  assert.equal(a.receive(), disk.content);
  disk.content = 'changed';
  sync.external(path, disk.content);
  assert.equal(a.receive(), disk.content);
  assert.equal(open().text.toString(), disk.content);
});

test('a failed write does not acknowledge edits, and a retry saves them', () => {
  const { disk, sync, open } = project();
  const a = open();
  disk.locked = true;
  a.edit(t => t.delete(0, 1));
  sync.flush();
  assert.equal(a.messages.at(-1).type, 'collab-error');
  disk.locked = false;
  sync.flush();
  assert.equal(a.messages.at(-1).type, 'saved');
  assert.equal(disk.content, 'ody');
});

test('rejects unauthorized, malformed, rich text, oversized and stale updates', () => {
  const { disk, sync, open } = project();
  const viewer = open('viewer');
  assert.equal(viewer.init.editable, false);
  viewer.edit(t => t.insert(0, 'no'));
  assert.equal(viewer.messages.at(-1).type, 'collab-error');
  const a = open();
  a.send({ type: 'collab-open', path: 'private.tex', clientID: a.doc.clientID });
  a.send({ type: 'collab-update', update: 'invalid', seq: 1 });
  a.send({ type: 'collab-update', update: encode([1, 1, 0]), seq: 1 });
  a.edit(t => t.insertEmbed(0, { image: 'x' }));
  assert.equal(a.messages.length, 4);
  assert.ok(a.messages.every(m => m.type === 'collab-error'));
  const b = open();
  b.edit(t => t.insert(0, 'é'.repeat(1_000_000)));
  assert.equal(b.messages.at(-1).type, 'collab-error');
  const c = open();
  sync.remove(path);
  c.join();
  assert.notEqual(c.messages.at(-1).epoch, c.init.epoch);
  c.edit(t => t.delete(0, 1));
  assert.equal(c.messages.at(-1).type, 'collab-error');
  sync.flush();
  assert.equal(disk.writes, 0);
  assert.equal(open().text.toString(), 'body');
});

test('awareness uses server identity and disconnect removes the cursor', (t) => {
  const { sync, open } = project();
  const a = open(), b = open('viewer');
  const from = new Awareness(a.doc), to = new Awareness(b.doc);
  t.after(() => { from.destroy(); to.destroy(); });
  const pos = Y.createRelativePositionFromTypeIndex(a.text, 1);
  from.setLocalState({ user: { name: 'owner', color: 'bad' }, cursor: { anchor: pos, head: pos } });
  const msg = { type: 'collab-awareness', update: encode(encodeAwarenessUpdate(from, [a.doc.clientID])) };
  a.send(msg);
  const apply = () => applyAwarenessUpdate(to, decode(b.messages.at(-1).update));
  apply();
  const state = to.getStates().get(a.doc.clientID);
  assert.deepEqual(state.user, { name: a.ws.name, color: a.ws.color });
  assert.equal(Y.createAbsolutePositionFromRelativePosition(state.cursor.head, b.doc).index, 1);
  assert.equal(open().init.awareness.length, 1);
  b.send(msg);
  assert.equal(b.messages.at(-1).type, 'collab-error');
  sync.close(a.ws);
  apply();
  assert.ok(!to.getStates().has(a.doc.clientID));
});
