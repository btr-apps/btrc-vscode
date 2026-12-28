// End-to-end and unit tests for the btrc VS Code extension against a real btrc-editor server: `node --test`.
// Set BTRC_EDITOR to a JSON array (e.g. '["/path/to/btrc-editor"]') or executable path to override `btrc.path`.
"use strict";

const assert = require("node:assert");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const Module = require("node:module");
const test = require("node:test");

const TRACK = [
  "//! Track: a drum track.",
  "",
  "/// A drum track.",
  "public class Track {",
  "\tpublic Vector<i64> beats = [1, 2, 3];",
  "",
  "\t/// The sum of all beats, counted from `from`.",
  "\tpublic i64 sum(i64 from) {",
  "\t\ti64 total = 0;",
  "\t\tfor (i64 at = from; at < self.beats.length; at += 1) {",
  "\t\t\ttotal += self.beats[at];",
  "\t\t}",
  "\t\treturn total;",
  "\t}",
  "}",
  "",
].join("\n");

const BEAT = [
  "//! Beat: supplies the tempo count for live reload.",
  "",
  "/// How many beats there are.",
  "public i64 count() {",
  "\treturn 2;",
  "}",
  "",
].join("\n");

const MAIN = [
  "//! Main: plays.",
  "",
  "import Drums.{Beat, Track};",
  "import Library.Core.Time.Clock;",
  "import Library.Testing.TestProgram;",
  "",
  "i32 main(Vector<string> args) {",
  "\tif (args.length > 1) {",
  "\t\treturn TestProgram.run(@tests(), args);",
  "\t}",
  "\tTrack first = Track();",
  '\tstring sign = "𝄞é"; i64 total = first.sum(1);',
  '\tConsole.print(f"{sign} {total}");',
  "\ti64 last = 0;",
  "\twhile (count() > 0) {",
  "\t\tif (count() != last) {",
  "\t\t\tlast = count();",
  '\t\t\tConsole.print(f"beat {last}");',
  "\t\t}",
  "\t\tClock.sleepMillis(5);",
  "\t}",
  "\treturn 0;",
  "}",
  "",
].join("\n");

const TESTS = [
  "//! TrackTest: checks Track.",
  "",
  "import Drums.Track;",
  "import Library.Testing.Expect;",
  "",
  "class TrackTest {",
  "\t@test void addsAll() {",
  "\t\tExpect.equal(Track().sum(0), 6);",
  "\t}",
  "",
  "\t@test void isWrong() {",
  "\t\tExpect.equal(Track().sum(0), 7);",
  "\t}",
  "}",
  "",
].join("\n");

class Range {
  constructor(line, character, endLine, endCharacter) {
    this.start = { line, character };
    this.end = { line: endLine, character: endCharacter };
  }
}

class EventEmitter {
  constructor() {
    this.listeners = new Set();
    this.event = (listener) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
  }

  fire(value) {
    for (const listener of [...this.listeners]) listener(value);
  }

  dispose() {
    this.listeners.clear();
  }
}

class WorkspaceEdit {
  constructor() {
    this.replacements = new Map();
    this.operations = [];
  }

  replace(uri, range, newText) {
    const key = uri.toString();
    if (!this.replacements.has(key)) this.replacements.set(key, []);
    this.replacements.get(key).push({ range, newText });
  }

  createFile(uri, options) { this.operations.push({ kind: "create", uri: uri.toString(), options }); }
  renameFile(oldUri, newUri, options) { this.operations.push({ kind: "rename", oldUri: oldUri.toString(), newUri: newUri.toString(), options }); }
  deleteFile(uri, options) { this.operations.push({ kind: "delete", uri: uri.toString(), options }); }
}

class SignatureHelp {
  constructor() {
    this.signatures = [];
    this.activeSignature = 0;
    this.activeParameter = 0;
  }
}

class SignatureInformation {
  constructor(label, documentation) {
    this.label = label;
    this.documentation = documentation;
    this.parameters = [];
  }
}

class ParameterInformation {
  constructor(label, documentation) {
    this.label = label;
    this.documentation = documentation;
  }
}

const made = (...names) => class {
  constructor(...values) {
    names.forEach((name, index) => { this[name] = values[index]; });
  }
};

function matchesFilter(filter, document) {
  if (!filter) return false;
  if (typeof filter === "string") return document.languageId === filter;
  if (filter.scheme && document.uri.scheme !== filter.scheme) return false;
  if (filter.language && document.languageId !== filter.language) return false;
  if (filter.pattern) {
    const target = document.uri.fsPath || document.uri.toString();
    if (filter.pattern.startsWith("**/*")) {
      return target.endsWith(filter.pattern.slice(4));
    }
    return target.endsWith(filter.pattern);
  }
  return true;
}

function makeUri(text) {
  const isFile = text.startsWith("file://");
  let fsPath = text;
  if (isFile) {
    try {
      fsPath = decodeURIComponent(new URL(text).pathname);
    } catch {
      fsPath = text;
    }
  }
  return {
    scheme: isFile ? "file" : text.split(":")[0] || "file",
    fsPath,
    toString: () => text,
  };
}

/** Minimal VS Code API stand-in recording every provider, command, diagnostic, progress, and debug registration. */
function standIn(folder, options = {}) {
  const settings = { path: "btrc-build", "trace.server": "off", ...(options.settings ?? {}) };
  const heard = {};
  const on = (name) => (listener) => { heard[name] = listener; return { dispose() {} }; };
  const given = {};
  const triggers = {};
  const provide = (name) => (documents, provider, ...extra) => {
    given[name] = provider;
    triggers[name] = extra;
    return { dispose() {} };
  };
  const errors = new Map();
  const shown = [];
  const logs = [];
  const progressEvents = [];
  const show = (text) => { shown.push(text); return Promise.resolve(); };
  const workspace = {
    isTrusted: options.isTrusted ?? true,
    textDocuments: [],
    workspaceFolders: folder ? [{ uri: makeUri(pathToFileURL(folder).href), name: path.basename(folder) }] : [],
    getConfiguration: () => ({
      get: (key, fallback) => (settings[key] !== undefined ? settings[key] : fallback),
    }),
    createFileSystemWatcher: (pattern) => ({
      pattern,
      onDidCreate: on(`create ${pattern}`),
      onDidChange: on(`change ${pattern}`),
      onDidDelete: on(`delete ${pattern}`),
      dispose() {},
    }),
    onDidGrantWorkspaceTrust: on("trust"),
    onDidChangeConfiguration: on("config"),
    onDidOpenTextDocument: on("open"),
    onDidChangeTextDocument: on("change"),
    onDidSaveTextDocument: on("save"),
    onDidCloseTextDocument: on("close"),
  };
  const vscode = {
    Range,
    EventEmitter,
    WorkspaceEdit,
    SignatureHelp,
    SignatureInformation,
    ParameterInformation,
    Diagnostic: made("range", "message", "severity"),
    Hover: made("contents", "range"),
    MarkdownString: made("value"),
    Location: made("uri", "range"),
    CompletionItem: made("label", "kind"),
    CompletionList: made("items", "isIncomplete"),
    TextEdit: made("range", "newText"),
    SemanticTokensLegend: made("tokenTypes", "tokenModifiers"),
    SemanticTokens: made("data", "resultId"),
    CodeLens: made("range", "command"),
    DebugAdapterExecutable: made("command", "args", "options"),
    ProgressLocation: { Window: 10, Notification: 15 },
    Uri: {
      parse: makeUri,
      joinPath: (base, ...segments) => makeUri(`${base.toString().replace(/\/$/, "")}/${segments.join("/")}`),
    },
    commands: {
      registerCommand: (name, run) => { given[name] = run; return { dispose() {} }; },
      executeCommand: () => Promise.resolve(),
    },
    debug: {
      registerDebugAdapterDescriptorFactory: (type, factory) => {
        given[`debug:${type}`] = factory;
        return { dispose() {} };
      },
    },
    languages: {
      match: (selector, document) => {
        const list = Array.isArray(selector) ? selector : [selector];
        return list.some((each) => matchesFilter(each, document)) ? 10 : 0;
      },
      createDiagnosticCollection: () => ({
        set: (at, list) => errors.set(at.toString(), list),
        clear: () => errors.clear(),
        dispose() {},
      }),
      registerHoverProvider: provide("hover"),
      registerDefinitionProvider: provide("definition"),
      registerCompletionItemProvider: provide("completion"),
      registerSignatureHelpProvider: provide("signatureHelp"),
      registerReferenceProvider: provide("references"),
      registerRenameProvider: provide("rename"),
      registerDocumentFormattingEditProvider: provide("format"),
      registerDocumentRangeSemanticTokensProvider: provide("semanticTokensRange"),
      registerCodeLensProvider: provide("codeLens"),
    },
    window: {
      activeTextEditor: null,
      createOutputChannel: () => ({
        append: (text) => { logs.push(text); },
        appendLine: (text) => { logs.push(`${text}\n`); },
        dispose() {},
      }),
      showErrorMessage: show,
      showWarningMessage: show,
      showInformationMessage: show,
      withProgress: (opts, task) => {
        const record = { ...opts, reports: [], ended: false };
        progressEvents.push(record);
        const progress = { report: (update) => record.reports.push(update) };
        const cancelEmitter = new EventEmitter();
        record.cancel = () => cancelEmitter.fire();
        const cancelToken = { isCancellationRequested: false, onCancellationRequested: cancelEmitter.event };
        return Promise.resolve(task(progress, cancelToken)).finally(() => {
          record.ended = true;
          cancelEmitter.dispose();
        });
      },
    },
    workspace,
  };
  return { vscode, heard, given, triggers, errors, shown, logs, progressEvents, settings };
}

function loadExtension(mockVscode) {
  const extPath = require.resolve("../extension.js");
  delete require.cache[extPath];
  const prevLoad = Module._load;
  Module._load = (name, ...rest) => (name === "vscode" ? mockVscode : prevLoad(name, ...rest));
  try {
    return require("../extension.js");
  } finally {
    Module._load = prevLoad;
  }
}

const until = async (ready, timeoutMs = 30000, label = "condition") => {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

function makeExecutable(filePath) {
  fs.writeFileSync(filePath, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(filePath, 0o755);
}

test("command resolution", () => {
  const editor = standIn(null);
  const { _internal: { resolveCommand } } = loadExtension(editor.vscode);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "btrc-resolve-")));
  try {
    // BTRC_EDITOR overrides (JSON array with lsp, direct editor, plain string)
    assert.deepStrictEqual(
      resolveCommand("lsp", "btrc-build", { env: { BTRC_EDITOR: '["/opt/btrc-editor"]' } }),
      { command: ["/opt/btrc-editor"], env: null },
    );
    assert.deepStrictEqual(
      resolveCommand("dap", "btrc-build", { env: { BTRC_EDITOR: '["/opt/btrc-editor"]' } }),
      { command: ["/opt/btrc-editor", "dap"], env: null },
    );
    assert.deepStrictEqual(
      resolveCommand("dap", "btrc-build", { env: { BTRC_EDITOR: '["/opt/btrc-build", "lsp"]' } }),
      { command: ["/opt/btrc-build", "dap"], env: null },
    );
    assert.deepStrictEqual(
      resolveCommand("lsp", "btrc-build", { env: { BTRC_EDITOR: "/opt/btrc-editor" } }),
      { command: ["/opt/btrc-editor"], env: null },
    );

    // Direct btrc-editor in btrc.path
    assert.deepStrictEqual(
      resolveCommand("lsp", "/nix/bin/btrc-editor", { env: { PATH: "" } }),
      { command: ["/nix/bin/btrc-editor"], env: null },
    );
    assert.deepStrictEqual(
      resolveCommand("dap", "/nix/bin/btrc-editor", { env: { PATH: "" } }),
      { command: ["/nix/bin/btrc-editor", "dap"], env: null },
    );

    // Explicit btrc-build path with sibling btrc-editor
    const withSibling = path.join(tmp, "with-sibling");
    fs.mkdirSync(withSibling);
    const buildWithSib = path.join(withSibling, "btrc-build");
    const editorWithSib = path.join(withSibling, "btrc-editor");
    makeExecutable(buildWithSib);
    makeExecutable(editorWithSib);
    assert.deepStrictEqual(
      resolveCommand("lsp", buildWithSib, { env: { PATH: "" } }),
      { command: [editorWithSib], env: { BTRC_ENGINE: JSON.stringify([buildWithSib]) } },
    );
    assert.deepStrictEqual(
      resolveCommand("dap", buildWithSib, { env: { PATH: "" } }),
      { command: [editorWithSib, "dap"], env: { BTRC_ENGINE: JSON.stringify([buildWithSib]) } },
    );

    // Explicit btrc-build path without sibling btrc-editor
    const buildOnly = path.join(tmp, "build-only");
    fs.mkdirSync(buildOnly);
    const soloBuild = path.join(buildOnly, "btrc-build");
    makeExecutable(soloBuild);
    assert.deepStrictEqual(
      resolveCommand("lsp", soloBuild, { env: { PATH: "" } }),
      { command: [soloBuild, "lsp"], env: null },
    );
    assert.deepStrictEqual(
      resolveCommand("dap", soloBuild, { env: { PATH: "" } }),
      { command: [soloBuild, "dap"], env: null },
    );

    // Default "btrc-build" with only btrc-editor on PATH (NixOS profile setup)
    const editorOnly = path.join(tmp, "editor-only");
    fs.mkdirSync(editorOnly);
    const soloEditor = path.join(editorOnly, "btrc-editor");
    makeExecutable(soloEditor);
    assert.deepStrictEqual(
      resolveCommand("lsp", "btrc-build", { env: { PATH: editorOnly } }),
      { command: [soloEditor], env: null },
    );
    assert.deepStrictEqual(
      resolveCommand("dap", "btrc-build", { env: { PATH: editorOnly } }),
      { command: [soloEditor, "dap"], env: null },
    );

    // Default "btrc-build" with sibling btrc-editor on PATH
    assert.deepStrictEqual(
      resolveCommand("lsp", "btrc-build", { env: { PATH: withSibling } }),
      { command: [editorWithSib], env: null },
    );

    // Fallback when neither is on PATH
    assert.deepStrictEqual(
      resolveCommand("lsp", "btrc-build", { env: { PATH: "" } }),
      { command: ["btrc-build", "lsp"], env: null },
    );
    assert.deepStrictEqual(
      resolveCommand("dap", "btrc-build", { env: { PATH: "" } }),
      { command: ["btrc-build", "dap"], env: null },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("framing edge cases", () => {
  const editor = standIn(null);
  const { _internal: { FrameReader } } = loadExtension(editor.vscode);
  const frame = (obj, extraHeaders = "") => {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    return Buffer.concat([Buffer.from(`${extraHeaders}Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
  };

  // 1-byte chunks, multi-byte UTF-8, multiple headers, mixed case
  const received = [];
  const errors = [];
  const reader = new FrameReader((msg) => received.push(msg), (err) => errors.push(err));
  const utf8Body = Buffer.from(JSON.stringify({ id: 1, text: "𝄞é 日本語" }), "utf8");
  const combined = Buffer.concat([
    Buffer.from(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: ${utf8Body.length}\r\n\r\n`, "ascii"),
    utf8Body,
    frame({ id: 2, ok: true }),
  ]);
  for (let i = 0; i < combined.length; i += 1) {
    reader.push(combined.subarray(i, i + 1));
  }
  assert.deepStrictEqual(received, [{ id: 1, text: "𝄞é 日本語" }, { id: 2, ok: true }]);
  assert.deepStrictEqual(errors, []);

  // Malformed headers, invalid Content-Length, malformed JSON, and oversized junk all recover cleanly
  received.length = 0;
  errors.length = 0;
  reader.push(Buffer.from("X-No-Length: 12\r\n\r\n", "ascii"));
  reader.push(Buffer.from("Content-Length: nope\r\n\r\n", "ascii"));
  reader.push(Buffer.from("Content-Length: 999999999999999999999\r\n\r\n", "ascii"));
  reader.push(Buffer.from("Content-Length: 5\r\n\r\n{bad!", "ascii"));
  reader.push(frame({ id: 3, recovered: true }));
  assert.deepStrictEqual(received, [{ id: 3, recovered: true }]);
  assert.strictEqual(errors.length, 4);

  // Oversized unterminated header does not blow up memory and recovers when a valid frame arrives
  received.length = 0;
  errors.length = 0;
  reader.push(Buffer.alloc(70 * 1024, 0x41));
  reader.push(Buffer.from("\r\n\r\n", "ascii"));
  reader.push(frame({ id: 4, afterJunk: true }));
  assert.deepStrictEqual(received, [{ id: 4, afterJunk: true }]);
  assert.ok(errors.length >= 1);

  // Many small chunks forming a large (~2 MB) payload complete quickly without quadratic copies
  received.length = 0;
  errors.length = 0;
  const big = { id: 5, blob: "x".repeat(2 * 1024 * 1024) };
  const bigFrame = frame(big);
  const started = Date.now();
  for (let off = 0; off < bigFrame.length; off += 1024) {
    reader.push(bigFrame.subarray(off, Math.min(off + 1024, bigFrame.length)));
  }
  const elapsed = Date.now() - started;
  assert.strictEqual(received.length, 1);
  assert.strictEqual(received[0].blob.length, 2 * 1024 * 1024);
  assert.deepStrictEqual(errors, []);
  assert.ok(elapsed < 2000, `expected linear framing under 2000ms, took ${elapsed}ms`);
});

test("value converters and untrusted workspace guard", async () => {
  const editor = standIn(null, { isTrusted: false });
  const extension = loadExtension(editor.vscode);
  const { toHoverContents, toLocation, toWorkspaceEdit } = extension._internal;

  // Hover shapes: MarkupContent, plaintext, string, MarkedString, array
  assert.strictEqual(toHoverContents({ kind: "markdown", value: "**hi**" }).value, "**hi**");
  assert.strictEqual(toHoverContents({ kind: "plaintext", value: "plain" }), "plain");
  assert.strictEqual(toHoverContents("raw").value, "raw");
  assert.strictEqual(toHoverContents({ language: "btrc", value: "i64 x" }).value, "```btrc\ni64 x\n```");
  const arr = toHoverContents([{ language: "btrc", value: "void f()" }, "docs"]);
  assert.strictEqual(arr.length, 2);
  assert.strictEqual(arr[0].value, "```btrc\nvoid f()\n```");
  assert.strictEqual(arr[1].value, "docs");

  // Location and LocationLink
  const loc = toLocation({ uri: "file:///a.btrc", range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } } });
  assert.strictEqual(loc.uri.toString(), "file:///a.btrc");
  const link = toLocation({
    targetUri: "file:///b.btrc",
    targetRange: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } },
    targetSelectionRange: { start: { line: 0, character: 4 }, end: { line: 0, character: 8 } },
  });
  assert.strictEqual(link.uri.toString(), "file:///b.btrc");
  assert.deepStrictEqual(link.range.start, { line: 0, character: 4 });

  // WorkspaceEdit supporting both changes and documentChanges
  const edit = toWorkspaceEdit({
    changes: { "file:///a.btrc": [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "A" }] },
    documentChanges: [
      {
        textDocument: { uri: "file:///b.btrc", version: 1 },
        edits: [{ range: { start: { line: 2, character: 0 }, end: { line: 2, character: 3 } }, newText: "B" }],
      },
      { kind: "create", uri: "file:///c.btrc" },
    ],
  });
  assert.strictEqual(edit.replacements.get("file:///a.btrc")[0].newText, "A");
  assert.strictEqual(edit.replacements.get("file:///b.btrc")[0].newText, "B");
  assert.strictEqual(edit.operations[0].kind, "create");

  // Untrusted workspace must not start the server or allow DAP launch
  const context = { subscriptions: [] };
  extension.activate(context);
  await editor.given["btrc.restart"]();
  assert.throws(() => editor.given["debug:btrc"].createDebugAdapterDescriptor(), /trusted workspace/);
  await extension.deactivate();
});

test("full LSP and DAP session against real btrc-editor", { timeout: 600000 }, async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "btrc-vscode-")));
  const editor = standIn(folder);
  const extension = loadExtension(editor.vscode);
  try {
    fs.writeFileSync(path.join(folder, "btrc.toml"), '[package]\nname = "Drums"\nstdlib = ["Library.Core", "Library.Testing"]\n');
    fs.writeFileSync(path.join(folder, "Track.btrc"), TRACK);
    fs.writeFileSync(path.join(folder, "Beat.btrc"), BEAT);
    fs.writeFileSync(path.join(folder, "Main.btrc"), MAIN);
    fs.writeFileSync(path.join(folder, "TrackTest.btrc"), TESTS);

    const uriOf = (name) => pathToFileURL(path.join(folder, name)).href;
    const docOf = (name, text, languageId = "btrc") => ({
      uri: makeUri(uriOf(name)),
      languageId,
      version: 1,
      getText: () => text,
    });

    const mainUri = uriOf("Main.btrc");
    const trackUri = uriOf("Track.btrc");
    const testUri = uriOf("TrackTest.btrc");
    const beatUri = uriOf("Beat.btrc");
    const mainDoc = docOf("Main.btrc", MAIN);
    const testDoc = docOf("TrackTest.btrc", TESTS);
    const beatDoc = docOf("Beat.btrc", BEAT);
    editor.vscode.workspace.textDocuments.push(mainDoc);
    editor.vscode.window.activeTextEditor = { document: mainDoc };

    const context = { subscriptions: [] };
    extension.activate(context);

    // Check provider trigger characters and semantic token legend
    assert.deepStrictEqual(editor.triggers.completion, [".", "@"]);
    assert.deepStrictEqual(editor.triggers.signatureHelp, ["(", ","]);
    assert.deepStrictEqual(editor.triggers.semanticTokensRange[0].tokenTypes, [
      "variable", "parameter", "function", "property", "type", "decorator",
    ]);
    assert.deepStrictEqual(editor.triggers.semanticTokensRange[0].tokenModifiers, []);

    // Startup diagnostics + dynamic file watcher registration
    await until(() => editor.errors.has(mainUri), 60000, "initial diagnostics");
    assert.deepStrictEqual(editor.errors.get(mainUri), []);
    await until(() => editor.heard["create **/*.btrc"], 15000, "file watcher registration");

    // Line 11 in MAIN: `\tstring sign = "𝄞é"; i64 total = first.sum(1);`
    // Column of `sum` in UTF-16 units: \t(1) + `string sign = "`(15) + 𝄞(2) + é(1) + `"; i64 total = first.`(21) = 40
    const sumLine = 11;
    const sumCol = 40;

    // Hover behind UTF-16 surrogate pair
    const hover = await editor.given.hover.provideHover(mainDoc, { line: sumLine, character: sumCol });
    assert.match(hover.contents.value, /i64 Track\.sum\(i64 from\)[^]*The sum of all beats/);
    assert.deepStrictEqual(hover.range.start, { line: sumLine, character: sumCol });

    // Definition
    const target = await editor.given.definition.provideDefinition(mainDoc, { line: sumLine, character: sumCol });
    assert.deepStrictEqual([target.uri.toString(), target.range.start], [trackUri, { line: 7, character: 12 }]);

    // Completion + completionItem/resolve
    const items = await editor.given.completion.provideCompletionItems(mainDoc, { line: sumLine, character: sumCol });
    assert.deepStrictEqual(items.map((each) => [each.label, each.kind, each.detail]), [
      ["beats", 4, "Vector<i64>"],
      ["sum", 2, "i64 sum(i64 from)"],
    ]);
    const resolvedSum = await editor.given.completion.resolveCompletionItem(items[1]);
    assert.match(resolvedSum.documentation.value, /The sum of all beats/);

    // Signature help inside `first.sum(1)`
    const sigHelp = await editor.given.signatureHelp.provideSignatureHelp(mainDoc, { line: sumLine, character: sumCol + 4 });
    assert.strictEqual(sigHelp.activeSignature, 0);
    assert.strictEqual(sigHelp.activeParameter, 0);
    assert.strictEqual(sigHelp.signatures[0].label, "i64 sum(i64 from)");
    assert.strictEqual(sigHelp.signatures[0].parameters[0].label, "i64 from");

    // References (with and without declaration)
    const refsWithDecl = await editor.given.references.provideReferences(
      mainDoc, { line: sumLine, character: sumCol }, { includeDeclaration: true },
    );
    assert.deepStrictEqual(refsWithDecl.map((each) => each.uri.toString()), [mainUri, trackUri, testUri, testUri]);
    const refsOnlyUses = await editor.given.references.provideReferences(
      mainDoc, { line: sumLine, character: sumCol }, { includeDeclaration: false },
    );
    assert.deepStrictEqual(refsOnlyUses.map((each) => each.uri.toString()), [mainUri, testUri, testUri]);

    // Prepare rename + rename + refusal error propagation
    const prepared = await editor.given.rename.prepareRename(mainDoc, { line: sumLine, character: sumCol + 1 });
    assert.strictEqual(prepared.placeholder, "sum");
    assert.deepStrictEqual(prepared.range.start, { line: sumLine, character: sumCol });
    await assert.rejects(
      () => editor.given.rename.prepareRename(mainDoc, { line: sumLine, character: 3 }),
      /isn't yours to change/,
    );
    const renameEdit = await editor.given.rename.provideRenameEdits(mainDoc, { line: sumLine, character: sumCol }, "added");
    assert.strictEqual(renameEdit.replacements.get(mainUri)[0].newText, "added");
    assert.strictEqual(renameEdit.replacements.get(trackUri)[0].newText, "added");
    assert.strictEqual(renameEdit.replacements.get(testUri).length, 2);
    assert.ok(renameEdit.replacements.get(testUri).every((each) => each.newText === "added"));
    await assert.rejects(
      () => editor.given.rename.provideRenameEdits(mainDoc, { line: sumLine, character: 26 }, "sign"),
      /Main\.btrc:12:/,
    );

    // Semantic tokens range
    const tokens = await editor.given.semanticTokensRange.provideDocumentRangeSemanticTokens(
      mainDoc, new Range(sumLine, 0, sumLine, 46),
    );
    assert.ok(tokens.data instanceof Uint32Array);
    const tuples = [];
    for (let i = 0; i < tokens.data.length; i += 5) tuples.push([...tokens.data.slice(i, i + 5)]);
    assert.deepStrictEqual(tuples, [
      [sumLine, 1, 6, 4, 0], // string (type = 4)
      [0, 7, 4, 0, 0],       // sign (variable = 0)
      [0, 18, 5, 0, 0],      // total (variable = 0)
      [0, 8, 5, 0, 0],       // first (variable = 0)
      [0, 6, 3, 2, 0],       // sum (function = 2)
    ]);

    // Incremental didChange, diagnostics, and in-process formatting
    mainDoc.version = 2; // replace `1` in `first.sum(1)` with `  true` (bad spacing + type error)
    editor.heard.change({
      document: mainDoc,
      contentChanges: [{ range: new Range(sumLine, sumCol + 4, sumLine, sumCol + 5), text: "  true" }],
    });
    await until(() => editor.errors.get(mainUri)?.length > 0, 15000, "diagnostic on edit");
    const [diag] = editor.errors.get(mainUri);
    assert.deepStrictEqual([diag.severity, diag.source, diag.range.start.line], [0, "btrc", sumLine]);
    assert.match(diag.code, /^E\d{4}$/);

    const fmtEdits = await editor.given.format.provideDocumentFormattingEdits(mainDoc, { tabSize: 4, insertSpaces: false });
    assert.deepStrictEqual(fmtEdits.map((each) => each.newText), ["\n\ti64 total = first.sum("]);

    // Restore Main.btrc so builds for tests and live reload succeed cleanly
    mainDoc.version = 3;
    editor.heard.change({
      document: mainDoc,
      contentChanges: [{ range: new Range(sumLine, sumCol + 4, sumLine, sumCol + 10), text: "1" }],
    });
    await until(() => editor.errors.get(mainUri)?.length === 0, 15000, "cleared diagnostics");

    // CodeLens + workspace/executeCommand (btrc.runTest) + workspace/codeLens/refresh + WorkDoneProgress
    let lensRefreshes = 0;
    editor.given.codeLens.onDidChangeCodeLenses(() => { lensRefreshes += 1; });
    editor.heard.open(testDoc);
    const lenses = await editor.given.codeLens.provideCodeLenses(testDoc);
    assert.deepStrictEqual(lenses.map((each) => [each.command.title, each.command.command, each.command.arguments[0].name]), [
      ["Run", "btrc.runTest", "TrackTest.TrackTest.addsAll"],
      ["Run", "btrc.runTest", "TrackTest.TrackTest.isWrong"],
    ]);

    const passed = await editor.given["btrc.runTest"](lenses[0].command.arguments[0]);
    assert.strictEqual(passed.passed, true);
    await until(() => lensRefreshes >= 1, 10000, "codeLens refresh");
    const testProgress = editor.progressEvents.find((each) => each.title === "TrackTest.TrackTest.addsAll");
    assert.ok(testProgress, "expected workDoneProgress for test run");
    assert.strictEqual(testProgress.ended, true);
    assert.ok(testProgress.reports.some((r) => r.message === "passed"));

    const lensesAfterPass = await editor.given.codeLens.provideCodeLenses(testDoc);
    assert.strictEqual(lensesAfterPass[0].command.title, "\u2713 Run again");

    const failed = await editor.given["btrc.runTest"](lenses[1].command.arguments[0]);
    assert.strictEqual(failed.passed, false);
    assert.match(failed.output, /expected 7, got 6/);
    await until(() => editor.errors.get(testUri)?.length > 0, 10000, "test failure diagnostic");
    const lensesAfterFail = await editor.given.codeLens.provideCodeLenses(testDoc);
    assert.strictEqual(lensesAfterFail[1].command.title, "\u2717 Run again");

    // Live reload: btrc.live + didSave + window/logMessage + btrc.stopLive
    editor.heard.open(beatDoc);
    await editor.given["btrc.live"]();
    await until(() => editor.logs.join("").includes("beat 2"), 60000, "live initial beat 2");
    fs.writeFileSync(path.join(folder, "Beat.btrc"), BEAT.replace("return 2;", "return 3;"));
    editor.heard.save(beatDoc);
    await until(() => editor.logs.join("").includes("beat 3"), 30000, "live reloaded beat 3");
    await editor.given["btrc.stopLive"]();
    const liveProgress = editor.progressEvents.find((each) => each.title === path.basename(folder));
    assert.ok(liveProgress, "expected workDoneProgress for live reload");
    await until(() => liveProgress.ended, 15000, "live progress ended");

    // .btrd document support
    const specPath = path.join(folder, "Rules.btrd");
    fs.writeFileSync(specPath, "// grammar note\n");
    const btrdDoc = docOf("Rules.btrd", "// grammar note\n", "btrd");
    assert.ok(editor.vscode.languages.match(extension._internal.DOCUMENTS, btrdDoc) > 0);
    editor.heard.open(btrdDoc);
    editor.heard.save(btrdDoc);
    editor.heard.close(btrdDoc);

    // Trace setting change forwards $/setTrace and logs $/logTrace timings
    editor.logs.length = 0;
    editor.settings["trace.server"] = "messages";
    editor.heard.config({ affectsConfiguration: (section) => section === "btrc.trace.server" });
    await editor.given.hover.provideHover(mainDoc, { line: sumLine, character: sumCol });
    await until(() => editor.logs.some((line) => line.includes("[trace]") && line.includes("ms")), 10000, "server trace log");
    editor.settings["trace.server"] = "off";
    editor.heard.config({ affectsConfiguration: (section) => section === "btrc.trace.server" });

    // DAP descriptor factory + real btrc-editor dap initialize/disconnect handshake
    const dapExec = editor.given["debug:btrc"].createDebugAdapterDescriptor();
    assert.ok(dapExec.args.includes("dap"));
    await new Promise((resolve, reject) => {
      const dap = spawn(dapExec.command, dapExec.args, {
        cwd: folder,
        env: dapExec.options?.env ? { ...process.env, ...dapExec.options.env } : process.env,
      });
      const dapMessages = [];
      const dapReader = new extension._internal.FrameReader(
        (msg) => dapMessages.push(msg),
        (err) => reject(new Error(err)),
      );
      dap.stdout.on("data", (chunk) => dapReader.push(chunk));
      dap.on("error", reject);
      const sendDap = (msg) => {
        const body = Buffer.from(JSON.stringify(msg), "utf8");
        dap.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
        dap.stdin.write(body);
      };
      sendDap({ seq: 1, type: "request", command: "initialize", arguments: { adapterID: "btrc" } });
      const timer = setInterval(() => {
        const initResp = dapMessages.find((m) => m.type === "response" && m.command === "initialize");
        if (initResp) {
          clearInterval(timer);
          try {
            assert.strictEqual(initResp.success, true);
            assert.strictEqual(initResp.body.supportsConfigurationDoneRequest, true);
            sendDap({ seq: 2, type: "request", command: "disconnect", arguments: {} });
          } catch (err) {
            dap.kill();
            reject(err);
          }
        }
      }, 20);
      dap.on("close", (code) => {
        clearInterval(timer);
        if (code === 0) resolve();
        else reject(new Error(`btrc-editor dap exited with code ${code}`));
      });
    });

    // Restart + clean shutdown
    editor.heard.close(testDoc);
    editor.heard.close(beatDoc);
    editor.heard.close(mainDoc);
    await editor.given["btrc.restart"]();
    editor.errors.clear();
    await until(() => editor.errors.has(mainUri), 30000, "diagnostics after restart");
    assert.deepStrictEqual(editor.shown, []);
    await extension.deactivate();
  } finally {
    await extension.deactivate();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("grammar, manifest, and language rules", () => {
  const root = path.join(__dirname, "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.deepStrictEqual(pkg.contributes.languages[0].extensions, [".btrc", ".btrd"]);
  assert.strictEqual(pkg.contributes.configuration.properties["btrc.path"].default, "btrc-build");
  assert.strictEqual(pkg.contributes.configuration.properties["btrc.path"].scope, "machine-overridable");
  assert.strictEqual(pkg.contributes.configuration.properties["btrc.trace.server"].default, "off");
  assert.strictEqual(pkg.capabilities.untrustedWorkspaces.supported, "limited");
  assert.deepStrictEqual(pkg.capabilities.untrustedWorkspaces.restrictedConfigurations, ["btrc.path"]);
  assert.strictEqual(pkg.contributes.debuggers[0].type, "btrc");
  assert.strictEqual(pkg.contributes.debuggers[0].configurationAttributes.launch.properties.env.type, "object");
  assert.deepStrictEqual(pkg.contributes.commands.map((c) => c.command), ["btrc.live", "btrc.stopLive", "btrc.restart"]);

  const rules = JSON.parse(fs.readFileSync(path.join(root, "language.json"), "utf8"));
  assert.strictEqual(rules.comments.lineComment, "//");
  assert.deepStrictEqual(rules.brackets, [["{", "}"], ["[", "]"], ["(", ")"]]);

  const grammar = JSON.parse(fs.readFileSync(path.join(root, "grammar.json"), "utf8"));
  const wordPatterns = new Map(
    grammar.repository.words.patterns.filter((each) => each.name && each.match).map((each) => [each.name, each.match]),
  );
  const controlRe = new RegExp(`^${wordPatterns.get("keyword.control.btrc")}$`);
  const storageTypeRe = new RegExp(`^${wordPatterns.get("storage.type.btrc")}$`);
  const builtinTypeRe = new RegExp(`^${wordPatterns.get("storage.type.builtin.btrc")}$`);

  for (const word of ["while", "return", "if", "switch"]) assert.match(word, controlRe);
  for (const word of ["class", "struct", "enum", "import"]) assert.match(word, storageTypeRe);
  for (const word of ["i64", "bool", "string", "void"]) assert.match(word, builtinTypeRe);
  for (const word of ["main", "true", "whiled"]) assert.doesNotMatch(word, controlRe);

  const checkPatterns = (node) => (Array.isArray(node) ? node : Object.values(node ?? {})).forEach((each) => {
    if (!each || typeof each !== "object") return;
    for (const key of ["match", "begin", "end"]) {
      if (each[key]) new RegExp(each[key]);
    }
    if (each.include?.startsWith("#")) {
      assert.ok(grammar.repository[each.include.slice(1)], `missing repository entry ${each.include}`);
    }
    checkPatterns(each);
  });
  checkPatterns(grammar);
});
