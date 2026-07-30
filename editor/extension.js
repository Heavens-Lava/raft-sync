// CommonJS entry point — the VS Code extension host requires `main` to be a
// CommonJS module. binding.js is ESM (to match the rest of raft-sync), so
// it's loaded here via dynamic import(), which Node/Electron supports from
// a CJS module.
const vscode = require('vscode');

async function activate(context) {
  const { TextDocumentBinding, linkInProcess } = await import('./src/binding.js');

  const bindings = new Map();

  function bindDocument(document) {
    const key = document.uri.toString();
    const existing = bindings.get(key);
    if (existing) return existing;

    const binding = new TextDocumentBinding({
      key,
      initialContent: document.getText(),
      applyEdit: async (edits) => {
        const edit = new vscode.WorkspaceEdit();
        for (const e of edits) {
          const start = document.positionAt(e.start);
          const end = document.positionAt(e.start + e.length);
          edit.replace(document.uri, new vscode.Range(start, end), e.text);
        }
        await vscode.workspace.applyEdit(edit);
      },
    });
    bindings.set(key, binding);
    return binding;
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      const binding = bindings.get(event.document.uri.toString());
      if (binding) binding.handleLocalChange(event.contentChanges);
    })
  );

  // Exposed for milestone 2's integration test. Real production wiring —
  // which files get linked, and over what transport — is milestone 3's job;
  // this milestone only has to prove the editor<->CRDT translation itself.
  return { bindDocument, linkInProcess, bindings };
}

function deactivate() {}

module.exports = { activate, deactivate };
