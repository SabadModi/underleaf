// One server-owned Y.Text per open project file. File permissions and persistence
// stay in the server. Rejoining clients can replay unacknowledged transactions
// while the room lives, but cannot replay an old document into a new one.
import { randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import { modifyAwarenessUpdate } from 'y-protocols/awareness';

const MAX_BYTES = 2_000_000;
const encode = (bytes) => Buffer.from(bytes).toString('base64');
const uint = (n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const normalize = (s) => s.replace(/\r\n?/g, '\n');

function check(ok) {
  if (!ok) throw new Error('Invalid collaboration update');
}

function decode(s, limit) {
  check(typeof s === 'string' && s.length > 0 && s.length <= limit);
  const bytes = Buffer.from(s, 'base64');
  check(bytes.toString('base64') === s);
  return bytes;
}

// Accept only a single client's ordered, plain-text Yjs v1 transactions.
// Validate *before* applyUpdate, which mutates the document even on failure.
// In particular, never accept embedded objects, formatting or future deletions.
function textUpdate(room, clientID, data) {
  const bytes = decode(data, 3_000_000);
  const input = decoding.createDecoder(bytes);
  const d = new Y.UpdateDecoderV1(input);
  const read = () => decoding.readVarUint(input);
  const known = (id) => Y.getState(room.doc.store, id);
  const blocks = read();
  check(blocks <= 1);
  let end = known(clientID);
  if (blocks) {
    const count = read();
    check(count > 0 && count <= 10000 && d.readClient() === clientID);
    let clock = read();
    check(clock <= end); // replays of unacknowledged edits are idempotent
    for (let n = 0; n < count; n++) {
      const info = d.readInfo();
      check((info & 63) === 4); // ContentString without a map key
      for (const flag of [128, 64]) {
        if (!(info & flag)) continue;
        const id = read();
        check(read() < (id === clientID ? clock : known(id)));
      }
      if (!(info & 192)) check(d.readParentInfo() && d.readString() === 'content');
      const str = d.readString();
      check(str.length && !/[\r\0]/.test(str));
      clock += str.length;
    }
    end = Math.max(end, clock);
  }
  const deletes = read();
  check(deletes <= 10000);
  for (let i = 0; i < deletes; i++) {
    const id = read();
    const count = read();
    check(count <= 10000);
    for (let j = 0; j < count; j++) {
      const from = read(), length = read();
      check(length > 0 && from + length <= (id === clientID ? end : known(id)));
    }
  }
  check(input.pos === bytes.length);

  // A UTF-16 code unit needs at most three UTF-8 bytes. Only decode a
  // candidate copy near the limit, so ordinary keystrokes stay incremental.
  if ((room.text.length + bytes.length) * 3 > MAX_BYTES) {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(room.doc));
    Y.applyUpdate(copy, bytes);
    const size = Buffer.byteLength(copy.getText('content').toString());
    copy.destroy();
    check(size <= MAX_BYTES);
  }
  return bytes;
}

function position({ tname, item, assoc }) {
  check(tname === 'content' && (item == null || (uint(item.client) && uint(item.clock))));
  return { type: null, tname, item: item ? { client: item.client, clock: item.clock } : null, assoc: assoc < 0 ? -1 : 0 };
}

function presence(ws, clientID, data) {
  const bytes = decode(data, 4096);
  const input = decoding.createDecoder(bytes);
  check(decoding.readVarUint(input) === 1 && decoding.readVarUint(input) === clientID);
  check(uint(decoding.readVarUint(input)));
  return modifyAwarenessUpdate(bytes, (state) => {
    if (state === null) return null;
    const user = { name: ws.name, color: ws.color };
    const c = state.cursor;
    return { user, cursor: c ? { anchor: position(c.anchor), head: position(c.head) } : null };
  });
}

// Apply a minimal splice to the last saved version. Treat disk edits as
// concurrent with any pending browser edits so neither overwrites the other.
function replaceText(text, next) {
  const old = text.toString();
  if (old === next) return;
  let start = 0, a = old.length, b = next.length;
  while (start < a && old[start] === next[start]) start++;
  while (a > start && b > start && old[a - 1] === next[b - 1]) { a--; b--; }
  if (/[\uDC00-\uDFFF]/.test(old[start])) start--;
  if (/[\uDC00-\uDFFF]/.test(old[a])) { a++; b++; }
  text.doc.transact(() => {
    text.delete(start, a - start);
    text.insert(start, next.slice(start, b));
  });
}

export function createCollab({ read, write, canRead, canWrite }) {
  const rooms = new Map();

  function send(ws, message) {
    if (ws.readyState === 1) ws.send(JSON.stringify(message));
  }

  function publish(room, message, except) {
    for (const ws of room.peers.keys()) {
      if (ws !== except && canRead(ws, room.path)) send(ws, { path: room.path, epoch: room.epoch, ...message });
    }
  }

  function create(path, content) {
    const disk = new Y.Doc(), doc = new Y.Doc();
    disk.getText('content').insert(0, normalize(content));
    const text = doc.getText('content');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(disk));
    const room = { path, doc, disk, text, epoch: randomUUID(), peers: new Map(), dirty: false };
    rooms.set(path, room);
    disk.on('update', (bytes, origin) => {
      if (origin !== doc) Y.applyUpdate(doc, bytes, disk);
    });
    doc.on('update', (bytes, origin) => {
      publish(room, { type: 'collab-update', update: encode(bytes), external: origin === disk }, origin);
    });
    return room;
  }

  function external(path, content) {
    const room = rooms.get(path);
    if (room) replaceText(room.disk.getText('content'), normalize(content));
  }

  function save(room) {
    clearTimeout(room.timer);
    if (!room.dirty) return;
    try {
      // Catch disk changes even if the filesystem watcher hasn't fired yet.
      external(room.path, read(room.path));
      const content = room.text.toString();
      if (room.disk.getText('content').toString() !== content) write(room.path, content);
      Y.applyUpdate(room.disk, Y.encodeStateAsUpdate(room.doc, Y.encodeStateVector(room.disk)), room.doc);
      room.dirty = false;
      for (const [ws, peer] of room.peers) {
        if (peer.seq != null) send(ws, { type: 'saved', path: room.path, seq: peer.seq });
        peer.seq = null;
      }
    } catch {
      publish(room, { type: 'collab-error', message: 'Could not save changes to disk.' });
    }
  }

  function flush() {
    for (const room of rooms.values()) save(room);
  }

  function remove(path) {
    const room = rooms.get(path);
    if (!room) return;
    rooms.delete(path);
    clearTimeout(room.timer);
    clearTimeout(room.expire);
    // After unlink canRead is false, but current subscribers still need to
    // lock their editor and keep a local copy of any unsaved work.
    for (const ws of room.peers.keys()) send(ws, { type: 'collab-removed', path, epoch: room.epoch });
    room.doc.destroy();
    room.disk.destroy();
  }

  function leave(room, ws) {
    const peer = room.peers.get(ws);
    if (!peer) return;
    room.peers.delete(ws);
    if (peer.cursor) {
      const update = encode(modifyAwarenessUpdate(peer.cursor, () => null));
      publish(room, { type: 'collab-awareness', update });
    }
    if (!room.peers.size) {
      save(room);
      room.expire = setTimeout(() => { if (!room.dirty) remove(room.path); }, 600_000).unref();
    }
  }

  function close(ws) {
    for (const room of rooms.values()) leave(room, ws);
  }

  function handle(ws, msg) {
    if (typeof msg?.type !== 'string' || !msg.type.startsWith('collab-')) return false;
    const { type, path, clientID } = msg;
    try {
      if (type === 'collab-flush') {
        for (const room of rooms.values()) if (room.peers.get(ws)?.seq != null) save(room);
        return true;
      }
      check(typeof path === 'string' && canRead(ws, path));
      let room = rooms.get(path);
      if (type === 'collab-open') {
        check(uint(clientID));
        const content = read(path);
        check(Buffer.byteLength(content) <= MAX_BYTES && !content.includes('\0'));
        if (!room) room = create(path, content);
        else external(path, content);
        check(clientID !== room.doc.clientID && clientID !== room.disk.clientID);
        for (const [other, peer] of room.peers) check(other === ws || peer.clientID !== clientID);
        clearTimeout(room.expire);
        if (!room.peers.has(ws)) room.peers.set(ws, { clientID });
        check(room.peers.get(ws).clientID === clientID);
        const awareness = [...room.peers.values()].filter((p) => p.cursor).map((p) => encode(p.cursor));
        send(ws, { type: 'collab-opened', path, epoch: room.epoch, content: room.text.toString(),
          update: encode(Y.encodeStateAsUpdate(room.doc)), editable: canWrite(ws, path), awareness });
        return true;
      }
      const peer = room?.peers.get(ws);
      check(peer && room.epoch === msg.epoch);
      if (type === 'collab-update') {
        check(canWrite(ws, path) && Number.isSafeInteger(msg.seq));
        const bytes = textUpdate(room, peer.clientID, msg.update);
        Y.applyUpdate(room.doc, bytes, ws);
        peer.seq = msg.seq;
        room.dirty = true;
        clearTimeout(room.timer);
        room.timer = setTimeout(() => save(room), 180);
      } else if (type === 'collab-awareness') {
        peer.cursor = presence(ws, peer.clientID, msg.update);
        publish(room, { type, update: encode(peer.cursor) }, ws);
      } else if (type === 'collab-close') leave(room, ws);
      else check(false);
    } catch {
      send(ws, { type: 'collab-error', path: typeof path === 'string' ? path : '', message: 'Unable to sync this file. Check access and reload.' });
    }
    return true;
  }

  return { handle, close, external, remove, flush };
}
