// Live text sync for code files — deliberately NOT built on RaftNode/
// PersonalDevice. Character-level concurrent edits are exactly the case
// CRDTs exist for (see README's "why not just use a CRDT" argument, which
// applies in reverse here): there's no need for a single agreed-upon log
// order, only a merge function that always converges. Raft's consensus
// machinery would be pure overhead for this content type.
//
// SyncedText is a thin wrapper over a Yjs Y.Doc/Y.Text, in the same spirit
// as RaftNode being a thin, provably-correct wrapper over the Raft paper —
// this file should stay a small seam over Yjs's actual CRDT logic, not grow
// its own merge rules. Milestone 1 only proves convergence in-process, with
// no editor and no network; encodeUpdate/applyUpdate exist now so a later
// milestone can move updates across a real transport (wsTransport.js) with
// no change to this file.

import * as Y from 'yjs';

export class SyncedText {
  constructor(docId) {
    this.docId = docId;
    this.doc = new Y.Doc();
    this.text = this.doc.getText('content');
  }

  insert(index, str) {
    this.text.insert(index, str);
  }

  delete(index, length) {
    this.text.delete(index, length);
  }

  toString() {
    return this.text.toString();
  }

  get length() {
    return this.text.length;
  }

  // Full document state, or just the changes the peer (identified by its
  // state vector) doesn't have yet if stateVector is passed.
  encodeStateAsUpdate(stateVector) {
    return Y.encodeStateAsUpdate(this.doc, stateVector);
  }

  encodeStateVector() {
    return Y.encodeStateVector(this.doc);
  }

  applyUpdate(update) {
    Y.applyUpdate(this.doc, update);
  }

  // Exchanges only the deltas each side is missing, in both directions —
  // the shape the real wire protocol will use so a full log/state dump
  // is never required to reconcile two replicas.
  static sync(a, b) {
    const updateForB = a.encodeStateAsUpdate(b.encodeStateVector());
    const updateForA = b.encodeStateAsUpdate(a.encodeStateVector());
    b.applyUpdate(updateForB);
    a.applyUpdate(updateForA);
  }
}
