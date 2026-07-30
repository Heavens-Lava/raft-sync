// Pure-logic tests for the editor<->CRDT translation, using a fake
// document that mimics vscode's contract exactly: applyEdit and a real
// user keystroke both mutate content AND fire the same onChange listener
// a real vscode.workspace.onDidChangeTextDocument would — the same "prove
// the mechanism in isolation before touching the real API" role SimNetwork
// plays for raftNode.js. Firing that listener for BOTH paths matters: it's
// what actually exercises TextDocumentBinding's pending-echo suppression,
// instead of assuming the real echo away. The real vscode.TextDocument
// proof is test/suite/binding.test.js, run via @vscode/test-electron
// (npm run test:vscode).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TextDocumentBinding, linkInProcess } from '../src/binding.js';

class FakeDocument {
  constructor(content) {
    this.content = content;
    this._listeners = [];
  }

  onChange(listener) {
    this._listeners.push(listener);
  }

  _fire(contentChanges) {
    for (const listener of this._listeners) listener(contentChanges);
  }

  // Stands in for extension.js's applyEdit closure around
  // vscode.workspace.applyEdit: mutates content, then fires the change
  // event any real edit produces (including this one).
  applyEdit = async (edits) => {
    const sorted = [...edits].sort((a, b) => b.start - a.start);
    for (const { start, length, text } of sorted) {
      this.content = this.content.slice(0, start) + text + this.content.slice(start + length);
    }
    this._fire(edits.map((e) => ({ rangeOffset: e.start, rangeLength: e.length, text: e.text })));
  };

  // Simulates a real keystroke: mutates content and fires the same event a
  // real onDidChangeTextDocument listener would receive.
  type(offset, insertText, deleteLength = 0) {
    const before = this.content;
    this.content = before.slice(0, offset) + insertText + before.slice(offset + deleteLength);
    this._fire([{ rangeOffset: offset, rangeLength: deleteLength, text: insertText }]);
  }
}

function makeBinding(doc) {
  const binding = new TextDocumentBinding({
    key: 'fake://doc',
    initialContent: doc.content,
    applyEdit: doc.applyEdit,
  });
  // Mirrors extension.js: one onDidChangeTextDocument listener routes every
  // change for a document into its binding, regardless of source.
  doc.onChange((contentChanges) => binding.handleLocalChange(contentChanges));
  return binding;
}

test('a local insert is reflected in the binding\'s CRDT state', () => {
  const doc = new FakeDocument('hello');
  const binding = makeBinding(doc);

  doc.type(5, ' world');

  assert.equal(binding.getText(), 'hello world');
});

test('a local edit does not push an applyEdit call back onto its own document', () => {
  const doc = new FakeDocument('hello');
  makeBinding(doc);

  let applyEditCalls = 0;
  const original = doc.applyEdit;
  doc.applyEdit = async (edits) => { applyEditCalls += 1; return original(edits); };

  doc.type(5, '!');

  assert.equal(applyEditCalls, 0, 'a local edit with no linked peer must not trigger applyEdit on itself');
  assert.equal(doc.content, 'hello!');
});

test('linking transfers existing content to a peer that starts empty (real CRDT state transfer, not re-typing)', async () => {
  const docA = new FakeDocument('shared');
  const bindingA = makeBinding(docA);

  // docB is a peer opening this document for the first time -- it must
  // start empty and receive 'shared' via the link handshake's real state
  // transfer, not from an independent local insert of matching text.
  const docB = new FakeDocument('');
  const bindingB = makeBinding(docB);

  linkInProcess(bindingA, bindingB);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(docB.content, 'shared', 'the joining peer\'s real document must receive the existing content');
});

test('a remote edit after linking is pushed into the peer\'s document via applyEdit', async () => {
  const docA = new FakeDocument('shared');
  const bindingA = makeBinding(docA);
  const docB = new FakeDocument('');
  const bindingB = makeBinding(docB);

  linkInProcess(bindingA, bindingB);
  await new Promise((resolve) => setTimeout(resolve, 0));

  docA.type(6, ' text');

  // The relay + remote applyEdit path is async (mirrors the real
  // vscode.workspace.applyEdit being a Promise).
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(docB.content, 'shared text');
});

test('two documents converge after concurrent edits at the same position, relayed in-process', async () => {
  const docA = new FakeDocument('base');
  const bindingA = makeBinding(docA);
  const docB = new FakeDocument('');
  const bindingB = makeBinding(docB);

  linkInProcess(bindingA, bindingB);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(docB.content, 'base', 'sanity check: linking must converge both sides before either edits further');

  docA.type(4, 'A');
  docB.type(4, 'B');

  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(bindingA.getText(), bindingB.getText(), 'CRDT state must converge');
  assert.equal(docA.content, docB.content, 'the actual document content must converge, not just the CRDT model');
  assert.equal(docA.content.length, 6);
});

test('a genuine local edit landing while a remote edit is still being applied is not dropped', async () => {
  // Regression test for the boolean-flag design this replaced: suppressing
  // ALL local handling while a remote applyEdit is in flight silently
  // dropped real interleaved keystrokes. The fix (a pending-echo queue)
  // must let this one through instead of discarding it.
  const docA = new FakeDocument('base');
  const bindingA = makeBinding(docA);
  const docB = new FakeDocument('');
  const bindingB = makeBinding(docB);

  linkInProcess(bindingA, bindingB);
  await new Promise((resolve) => setTimeout(resolve, 0));

  // A's edit triggers a remote push into B; before that settles (no await
  // in between, same synchronous turn), B's own real user types too.
  docA.type(4, 'A');
  docB.type(0, '>> ');

  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(bindingA.getText(), bindingB.getText(), 'must still converge');
  assert.ok(docB.content.includes('>> '), 'the interleaved local edit on B must not have been silently dropped');
});

test('unlink stops further relay between two bindings', async () => {
  const docA = new FakeDocument('x');
  const bindingA = makeBinding(docA);
  const docB = new FakeDocument('');
  const bindingB = makeBinding(docB);

  const unlink = linkInProcess(bindingA, bindingB);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(docB.content, 'x', 'sanity check: link must converge before testing unlink');

  unlink();

  docA.type(1, 'y');
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(docA.content, 'xy');
  assert.equal(docB.content, 'x', 'unlinked binding must not receive further updates');
});
