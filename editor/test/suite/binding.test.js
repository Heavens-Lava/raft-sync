// This is the actual proof for milestone 2: two REAL vscode.TextDocuments,
// edited through REAL vscode.TextEditor.edit() calls (which go through the
// exact same vscode.workspace.onDidChangeTextDocument event path a human
// typing in two windows would produce), kept converged only via the
// in-process relay (no real network — that's milestone 3). Unlike
// editor/test/binding.unit.test.mjs (a FakeDocument standing in for the
// vscode API, in the same spirit as raftNode.js's SimNetwork), this test
// is what actually validates the extension.js<->binding.js wiring against
// the real editor.
const assert = require('node:assert/strict');
const vscode = require('vscode');

suite('milestone 2: real VS Code editor <-> CRDT binding', () => {
  test('two real documents converge after concurrent edits at the same position', async () => {
    const ext = vscode.extensions.getExtension('raft-sync.raft-sync-editor');
    assert.ok(ext, 'raft-sync-editor extension must be discoverable by the test host');
    const exports = await ext.activate();

    // docB opens empty: a peer joining an existing document must receive
    // its content via a real CRDT state transfer at link time, not by
    // independently containing matching-looking text from the start (see
    // editor/src/binding.js's linkInProcess doc comment for why that
    // distinction is load-bearing, not pedantic).
    const docA = await vscode.workspace.openTextDocument({ content: 'base' });
    const docB = await vscode.workspace.openTextDocument({ content: '' });
    const editorA = await vscode.window.showTextDocument(docA, vscode.ViewColumn.One);
    const editorB = await vscode.window.showTextDocument(docB, vscode.ViewColumn.Two);

    const bindingA = exports.bindDocument(docA);
    const bindingB = exports.bindDocument(docB);
    exports.linkInProcess(bindingA, bindingB);

    // Let the initial full-state handshake reach the real editor before
    // editing further.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(docB.getText(), 'base', 'linking must push the existing content into the real joining document');

    // Concurrent edits at the same position, as if typed in two real
    // windows at the same moment — a real conflict a last-writer-wins log
    // would have to drop one side of.
    await editorA.edit((builder) => builder.insert(new vscode.Position(0, 4), 'A'));
    await editorB.edit((builder) => builder.insert(new vscode.Position(0, 4), 'B'));

    // Let the relay + resulting applyEdit round-trips settle.
    await new Promise((resolve) => setTimeout(resolve, 500));

    assert.equal(docA.getText(), docB.getText(), 'the two real documents must converge');
    assert.equal(docA.getText().length, 6, 'both concurrent inserts must survive');
  });

  test('a real multi-cursor-shaped edit (batched contentChanges) is translated correctly', async () => {
    const ext = vscode.extensions.getExtension('raft-sync.raft-sync-editor');
    const exports = await ext.activate();

    const docA = await vscode.workspace.openTextDocument({ content: 'one\ntwo\nthree' });
    const docB = await vscode.workspace.openTextDocument({ content: '' });
    const editorA = await vscode.window.showTextDocument(docA, vscode.ViewColumn.One);
    await vscode.window.showTextDocument(docB, vscode.ViewColumn.Two);

    const bindingA = exports.bindDocument(docA);
    const bindingB = exports.bindDocument(docB);
    exports.linkInProcess(bindingA, bindingB);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(docB.getText(), 'one\ntwo\nthree');

    // A single edit() call with multiple insert positions produces one
    // onDidChangeTextDocument event with multiple batched contentChanges —
    // the exact shape a real multi-cursor edit produces.
    await editorA.edit((builder) => {
      builder.insert(new vscode.Position(0, 3), '!');
      builder.insert(new vscode.Position(1, 3), '!');
      builder.insert(new vscode.Position(2, 5), '!');
    });

    await new Promise((resolve) => setTimeout(resolve, 500));

    assert.equal(docA.getText(), 'one!\ntwo!\nthree!');
    assert.equal(docB.getText(), docA.getText(), 'batched multi-position edit must translate correctly to the peer');
  });
});
