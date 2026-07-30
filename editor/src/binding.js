// Milestone 2: the real editor<->CRDT translation layer.
//
// This is the risky part flagged when this track was planned: VS Code
// reports edits as a batch of {rangeOffset, rangeLength, text} changes per
// keystroke/multi-cursor edit, and applying a remote CRDT update back into
// the editor must not re-trigger this same listener (an infinite echo).
// Loop prevention here uses two different mechanisms for the two
// directions, because they're asynchronous in different ways:
//
//   - local edit -> Yjs: tagged with LOCAL_ORIGIN inside doc.transact(), so
//     the Y.Text observer below can synchronously recognize "this change
//     came from the edit I'm about to (or just did) forward" and skip
//     re-applying it to the editor. Safe because transact() and its
//     observer callbacks run synchronously in the same tick.
//
//   - remote Yjs update -> editor: vscode.workspace.applyEdit() is async
//     and vscode gives back no origin tag on the resulting
//     onDidChangeTextDocument event, so a naive "block all local handling
//     while a remote edit is in flight" boolean was tried first and
//     rejected: a real local keystroke landing in that window would be
//     silently dropped, not just delayed — actual data loss, caught by
//     test/binding.unit.test.mjs's convergence test failing in a way that
//     wasn't a timing fluke (docA/docB content diverged from what their
//     Y models agreed on, meaning a real edit never reached Yjs at all).
//     Fixed by tracking exactly which contentChanges we're expecting
//     vscode to echo back for each remote edit we apply (_pendingEchoes),
//     and only suppressing an incoming change that matches the head of
//     that queue — anything else is treated as a genuine local edit even
//     while a remote apply is outstanding.
//
// TextDocumentBinding doesn't import `vscode` directly so it stays testable
// without a real extension host; extension.js supplies applyEdit as a
// closure over the real vscode.workspace.applyEdit call.

import * as Y from 'yjs';
import { SyncedText } from '../../src/textDoc.js';

export const LOCAL_ORIGIN = Symbol('local-edit');
const RELAY_ORIGIN = Symbol('relayed-update');

export class TextDocumentBinding {
  constructor({ key, initialContent = '', applyEdit }) {
    this.key = key;
    this.applyEdit = applyEdit; // async ({start, length, text}[]) => Promise<void>
    this.synced = new SyncedText(key);
    if (initialContent) this.synced.insert(0, initialContent);
    this._pendingEchoes = []; // FIFO queue of contentChanges we expect vscode to echo back

    this.synced.text.observe((event, transaction) => {
      if (transaction.origin === LOCAL_ORIGIN) return;
      this._pushRemoteDeltaToEditor(event.delta);
    });
  }

  // Feed changes from vscode.workspace.onDidChangeTextDocument here, for
  // events belonging to this binding's document. contentChanges must be
  // applied in the order VS Code reports them, using rangeOffset/
  // rangeLength directly against the evolving buffer — the same assumption
  // Yjs's own y-monaco binding makes about VS Code/Monaco's change ordering.
  handleLocalChange(contentChanges) {
    if (this._matchesPendingEcho(contentChanges)) {
      this._pendingEchoes.shift();
      return;
    }
    this.synced.doc.transact(() => {
      for (const change of contentChanges) {
        if (change.rangeLength > 0) this.synced.delete(change.rangeOffset, change.rangeLength);
        if (change.text.length > 0) this.synced.insert(change.rangeOffset, change.text);
      }
    }, LOCAL_ORIGIN);
  }

  _matchesPendingEcho(contentChanges) {
    const expected = this._pendingEchoes[0];
    if (!expected || expected.length !== contentChanges.length) return false;
    return expected.every((e, i) => {
      const actual = contentChanges[i];
      return e.rangeOffset === actual.rangeOffset && e.rangeLength === actual.rangeLength && e.text === actual.text;
    });
  }

  async _pushRemoteDeltaToEditor(delta) {
    const edits = [];
    let index = 0; // walks positions in the document as it exists *before* this delta
    for (const op of delta) {
      if (typeof op.retain === 'number') {
        index += op.retain;
      } else if (typeof op.delete === 'number') {
        edits.push({ start: index, length: op.delete, text: '' });
        index += op.delete;
      } else if (typeof op.insert === 'string') {
        edits.push({ start: index, length: 0, text: op.insert });
      }
    }
    if (edits.length === 0) return;

    this._pendingEchoes.push(edits.map((e) => ({ rangeOffset: e.start, rangeLength: e.length, text: e.text })));
    await this.applyEdit(edits);
  }

  getText() {
    return this.synced.toString();
  }
}

// No real transport yet (that's milestone 3) — this wires two bindings'
// Y.Docs directly in-process so the editor<->CRDT translation above can be
// proven with two real vscode.TextDocuments today. RELAY_ORIGIN stops each
// side's applied update from bouncing back to the side it came from.
//
// Linking does a one-time full-state handshake first (same shape as
// SyncedText.sync in milestone 1) before wiring the ongoing incremental
// relay. This isn't optional: a peer joining an existing document must
// receive its content via a real CRDT state transfer here, not by
// independently inserting matching-looking text into its own fresh Y.Doc.
// Two replicas that each locally typed the same string end up with
// distinct item identities under the hood — a real bug hit while building
// this, where a later incremental update from one side referenced origin
// items the other side never had, so it silently failed to integrate.
export function linkInProcess(bindingA, bindingB) {
  const updateForB = Y.encodeStateAsUpdate(bindingA.synced.doc, Y.encodeStateVector(bindingB.synced.doc));
  Y.applyUpdate(bindingB.synced.doc, updateForB, RELAY_ORIGIN);
  const updateForA = Y.encodeStateAsUpdate(bindingB.synced.doc, Y.encodeStateVector(bindingA.synced.doc));
  Y.applyUpdate(bindingA.synced.doc, updateForA, RELAY_ORIGIN);

  const offA = bindingA.synced.doc.on('update', (update, origin) => {
    if (origin === RELAY_ORIGIN) return;
    Y.applyUpdate(bindingB.synced.doc, update, RELAY_ORIGIN);
  });
  const offB = bindingB.synced.doc.on('update', (update, origin) => {
    if (origin === RELAY_ORIGIN) return;
    Y.applyUpdate(bindingA.synced.doc, update, RELAY_ORIGIN);
  });

  return function unlink() {
    bindingA.synced.doc.off('update', offA);
    bindingB.synced.doc.off('update', offB);
  };
}
