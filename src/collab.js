import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { keymap } from '@codemirror/view';

import { fromBase64 as decode, toBase64 as encode } from 'lib0/buffer';

// One Y.Doc per open file. Keep unacknowledged local edits through network
// interruptions and replay them only against the same server document.
export class SharedFile {
  constructor(path, send, onEdit, clientID) {
    this.doc = new Y.Doc();
    if (clientID !== undefined) this.doc.clientID = clientID;
    this.text = this.doc.getText('content');
    this.awareness = new Awareness(this.doc);
    this.awareness.setLocalState(null);
    this.pending = new Map();
    this.seq = 0;
    this.path = path;
    this.send = send;
    this.doc.on('update', (bytes, origin) => {
      if (origin === this || !this.editable) return;
      const msg = { type: 'collab-update', path, epoch: this.epoch, update: encode(bytes), seq: ++this.seq };
      this.pending.set(msg.seq, msg);
      onEdit();
      if (this.online) send(msg);
    });
    this.awareness.on('update', (_, origin) => {
      if (!this.online || origin !== 'local') return;
      const update = encode(encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
      send({ type: 'collab-awareness', path, epoch: this.epoch, update });
    });
  }

  open() {
    return { type: 'collab-open', path: this.path, clientID: this.doc.clientID };
  }

  sync(m, user, editable) {
    this.user = user;
    this.editable = editable;
    this.epoch = m.epoch;
    this.apply(m);
    for (const update of m.awareness || []) this.presence({ update, epoch: m.epoch });
    this.online = true;
    for (const msg of this.pending.values()) this.send(msg);
    if (this.awareness.getLocalState()) this.awareness.setLocalStateField('user', user);
  }

  apply(m) {
    if (m.epoch === this.epoch) Y.applyUpdate(this.doc, decode(m.update), this);
  }

  presence(m) {
    if (m.epoch === this.epoch) applyAwarenessUpdate(this.awareness, decode(m.update), this);
  }

  saved(seq) {
    for (const n of this.pending.keys()) if (n <= seq) this.pending.delete(n);
  }

  rename(user) {
    this.user = user;
    const state = this.awareness.getLocalState();
    if (!state) return;
    // y-codemirror compares cursor widgets by color only. Remove the old
    // widget before republishing the same selection with its new label.
    this.awareness.setLocalState(null);
    this.awareness.setLocalState({ ...state, user });
  }

  activate(active) {
    this.awareness.setLocalState(active ? { user: this.user } : null);
  }

  extensions() {
    // Only the local user's transactions should enter their undo history.
    return [
      yCollab(this.text, this.awareness, { undoManager: this.editable ? new Y.UndoManager(this.text) : false }),
      this.editable ? keymap.of(yUndoManagerKeymap) : [],
    ];
  }

  // The editor's view plugin is detached for background files. Review actions
  // on them must still go through Yjs so peers receive the same small edit.
  replace({ from, to, insert }) {
    if (!this.editable) return;
    this.doc.transact(() => {
      if (to > from) this.text.delete(from, to - from);
      if (insert) this.text.insert(from, insert);
    });
  }

  destroy() {
    this.online = false;
    this.doc.destroy();
  }
}
