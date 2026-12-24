// One session of the extension with a real server, and a small stand-in for VS Code's API: `node --test`.
// BTRC_EDITOR is the server's command as a JSON list. Without it, `btrc-build lsp` runs.
"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const Module = require("node:module");
const test = require("node:test");

const TEXT = "//! Main: plays.\n\n/// Twice the `number`.\ni64 twice(i64 number) {\n\treturn number * 2;\n}\n\nvoid main() {\n\tConsole.print(f\"{twice(4)}\");\n}\n";
const command = JSON.parse(process.env.BTRC_EDITOR ?? '["btrc-build", "lsp"]');

class Range {
  constructor(line, character, endLine, endCharacter) {
    this.start = { line, character };
    this.end = { line: endLine, character: endCharacter };
  }
}

const made = (...names) => class {
  constructor(...values) {
    names.forEach((name, index) => { this[name] = values[index]; });
  }
};

/** What the extension uses of VS Code. The test calls what the extension hands over. */
function standIn(folder) {
  const heard = {};
  const on = (name) => (listener) => { heard[name] = listener; return { dispose() {} }; };
  const given = {};
  const provide = (name) => (documents, provider) => { given[name] = provider; return { dispose() {} }; };
  const errors = new Map();
  const shown = [];
  const show = (text) => { shown.push(text); return Promise.resolve(); };
  const uri = (text) => ({ toString: () => text, fsPath: text });
  const vscode = {
    Range, Diagnostic: made("range", "message", "severity"), Hover: made("contents", "range"), MarkdownString: made("value"),
    Location: made("uri", "range"), CompletionItem: made("label", "kind"), TextEdit: made("range", "newText"),
    Uri: { parse: uri },
    commands: { registerCommand: (name, run) => { given[name] = run; return { dispose() {} }; } },
    languages: {
      match: (documents, document) => Number(document.languageId === documents.language),
      createDiagnosticCollection: () => ({ set: (at, list) => errors.set(at.toString(), list), clear: () => errors.clear(), dispose() {} }),
      registerHoverProvider: provide("hover"), registerDefinitionProvider: provide("definition"),
      registerCompletionItemProvider: provide("completion"), registerDocumentFormattingEditProvider: provide("format"),
    },
    window: {
      createOutputChannel: () => ({ append: (text) => process.stderr.write(text), appendLine: (text) => process.stderr.write(`${text}\n`), dispose() {} }),
      showErrorMessage: show, showWarningMessage: show, showInformationMessage: show,
    },
    workspace: {
      isTrusted: true, textDocuments: [],
      workspaceFolders: [{ uri: { ...uri(pathToFileURL(folder).href), fsPath: folder, toString: () => pathToFileURL(folder).href }, name: "Drums" }],
      getConfiguration: () => ({ get: () => command }),
      createFileSystemWatcher: (pattern) => ({ pattern, onDidCreate: on(`create ${pattern}`), onDidChange: on(`change ${pattern}`), onDidDelete: on(`delete ${pattern}`), dispose() {} }),
      onDidGrantWorkspaceTrust: on("trust"), onDidOpenTextDocument: on("open"), onDidChangeTextDocument: on("change"), onDidCloseTextDocument: on("close"),
    },
  };
  return { vscode, heard, given, errors, shown };
}

const until = async (ready) => {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 20));
};

test("a session", { timeout: 600000 }, async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "btrc-vscode-")));
  const editor = standIn(folder);
  const load = Module._load;
  Module._load = (name, ...rest) => (name === "vscode" ? editor.vscode : load(name, ...rest));
  const extension = require("../extension.js");
  try {
    fs.writeFileSync(path.join(folder, "btrc.toml"), '[package]\nname = "Drums"\nstdlib = ["Library.Core"]\n');
    fs.writeFileSync(path.join(folder, "Main.btrc"), TEXT);
    const uri = pathToFileURL(path.join(folder, "Main.btrc")).href;
    const document = { uri: { toString: () => uri }, languageId: "btrc", version: 1, getText: () => TEXT };
    editor.vscode.workspace.textDocuments.push(document);
    const context = { subscriptions: [] };
    extension.activate(context);
    await until(() => editor.errors.has(uri));
    assert.deepStrictEqual(editor.errors.get(uri), []);
    await until(() => editor.heard["create **/*.btrc"]);

    const hover = await editor.given.hover.provideHover(document, { line: 8, character: 18 });
    assert.match(hover.contents.value, /i64 twice\(i64 number\)[^]*Twice the `number`\./);
    const target = await editor.given.definition.provideDefinition(document, { line: 8, character: 18 });
    assert.deepStrictEqual([target.uri.toString(), target.range.start], [uri, { line: 3, character: 4 }]);
    const items = await editor.given.completion.provideCompletionItems(document, { line: 8, character: 20 });
    assert.deepStrictEqual(items.map((each) => [each.label, each.kind, each.detail]), [["twice", 2, "i64 twice(i64 number)"]]);

    document.version = 2; // 4 becomes a text, behind some spaces that don't belong there
    editor.heard.change({ document, contentChanges: [{ range: new Range(8, 24, 8, 25), text: "  true" }] });
    await until(() => editor.errors.get(uri)?.length);
    const [error] = editor.errors.get(uri);
    assert.deepStrictEqual([error.severity, error.source, error.range.start.line], [0, "btrc", 8]);
    assert.match(error.code, /^E\d{4}$/);
    const edits = await editor.given.format.provideDocumentFormattingEdits(document, { tabSize: 4, insertSpaces: false });
    assert.deepStrictEqual(edits.map((each) => each.newText), [""]);

    editor.heard.close(document);
    await editor.given["btrc.restart"]();
    editor.errors.clear();
    await until(() => editor.errors.has(uri));
    assert.deepStrictEqual(editor.shown, []);
    await extension.deactivate();
  } finally {
    Module._load = load;
    fs.rmSync(folder, { recursive: true });
  }
});

test("the grammar", () => {
  const grammar = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "grammar.json"), "utf8"));
  const { keywords, types } = grammar.repository;
  for (const word of ["class", "while", "return", "import"]) assert.match(word, new RegExp(`^${keywords.match}$`));
  for (const word of ["i64", "bool", "string", "void"]) assert.match(word, new RegExp(`^${types.match}$`));
  for (const word of ["main", "true", "whiled"]) assert.doesNotMatch(word, new RegExp(`^${keywords.match}$`));
  const patterns = (each) => (Array.isArray(each) ? each : Object.values(each ?? {})).forEach((one) => {
    if (typeof one !== "object") return;
    for (const key of ["match", "begin", "end"]) if (one[key]) new RegExp(one[key]);
    if (one.include?.startsWith("#")) assert.ok(grammar.repository[one.include.slice(1)], one.include);
    patterns(one);
  });
  patterns(grammar);
});
