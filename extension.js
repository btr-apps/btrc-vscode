// The VS Code extension of btrc. It starts the language server, which is a program of the compiler, and passes messages
// between that and the editor: JSON-RPC with a `Content-Length` header, as the language server protocol has it.
"use strict";

const { spawn } = require("node:child_process");
const vscode = require("vscode");

const DOCUMENTS = { language: "btrc", scheme: "file" };
const NO_SUCH_METHOD = -32601;
const NOT_NEEDED = [-32800, -32801]; // the editor took the question back, or the text has changed since
const RESTARTS = 3; // how often a server that ended by itself is started again
const RESTART_TIME = 180000; // within this many milliseconds
const LAST_WAIT = 2000; // how long the server may take to end

/** The messages to and from one server process. */
class Connection {
  constructor(command, folder, log, receiver) {
    this.receiver = receiver;
    this.log = log;
    this.waiting = new Map();
    this.asked = 0;
    this.received = Buffer.alloc(0);
    this.child = spawn(command[0], command.slice(1), { cwd: folder });
    this.child.stdin.on("error", () => {}); // it ended: "close" follows
    this.child.stderr.on("data", (text) => log.append(text.toString()));
    this.child.stdout.on("data", (bytes) => this.receive(bytes));
    this.ended = new Promise((resolve) => {
      this.child.on("error", resolve);
      this.child.on("close", (code) => resolve(code));
    }).then((why) => {
      this.waiting.forEach((resolve) => resolve(null));
      this.waiting.clear();
      return why;
    });
  }

  send(message) {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
    this.child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
  }

  notify(method, params) {
    this.send({ method, params });
  }

  /** The server's answer, or null if it has none. */
  ask(method, params, token) {
    const id = ++this.asked;
    return new Promise((resolve) => {
      const stop = token?.onCancellationRequested(() => this.notify("$/cancelRequest", { id }));
      this.waiting.set(id, (answer) => {
        stop?.dispose();
        resolve(answer);
      });
      this.send({ id, method, params });
    });
  }

  receive(bytes) {
    this.received = Buffer.concat([this.received, bytes]);
    for (;;) {
      const end = this.received.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(/content-length: *(\d+)/i.exec(this.received.toString("latin1", 0, end))[1]);
      if (this.received.length < end + 4 + length) return;
      const message = JSON.parse(this.received.toString("utf8", end + 4, end + 4 + length));
      this.received = this.received.subarray(end + 4 + length);
      this.take(message);
    }
  }

  take(message) {
    if (message.method === undefined) {
      if (message.error && !NOT_NEEDED.includes(message.error.code)) this.log.appendLine(message.error.message);
      this.waiting.get(message.id)?.(message.result ?? null);
      this.waiting.delete(message.id);
      return;
    }
    const known = this.receiver(message.method, message.params);
    if (message.id !== undefined) {
      const error = { code: NO_SUCH_METHOD, message: `the editor has no '${message.method}'` };
      this.send(known ? { id: message.id, result: null } : { id: message.id, error });
    }
  }
}

const position = (each) => ({ line: each.line, character: each.character });
const rangeOut = (each) => ({ start: position(each.start), end: position(each.end) });
const rangeIn = ({ start, end }) => new vscode.Range(start.line, start.character, end.line, end.character);
const place = (document, at) => ({ textDocument: { uri: document.uri.toString() }, position: position(at) });

/** The server for this window: it runs from the first file of btrc on. */
class Client {
  constructor() {
    this.log = vscode.window.createOutputChannel("btrc");
    this.errors = vscode.languages.createDiagnosticCollection("btrc");
    this.watchers = [];
    this.starts = [];
    this.connection = null; // what runs, from the moment that it has said what it can do
    this.ready = null;
  }

  start() {
    this.starts.push(Date.now());
    this.ready = this.connect().catch((error) => this.log.appendLine(String(error)));
    return this.ready;
  }

  async connect() {
    const command = vscode.workspace.getConfiguration("btrc").get("command");
    const folders = vscode.workspace.workspaceFolders ?? [];
    const connection = new Connection(command, folders[0]?.uri.fsPath, this.log, (method, params) => this.take(method, params));
    this.running = connection;
    connection.ended.then((why) => this.end(connection, command, why));
    const can = await connection.ask("initialize", {
      processId: process.pid,
      rootUri: folders[0]?.uri.toString() ?? null,
      workspaceFolders: folders.map((each) => ({ uri: each.uri.toString(), name: each.name })),
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        workspace: { didChangeWatchedFiles: { dynamicRegistration: true } },
      },
    });
    if (can === null) return;
    connection.notify("initialized", {});
    this.connection = connection;
    vscode.workspace.textDocuments.forEach((each) => this.open(each));
  }

  /** The process of `connection` is gone: starts another one, unless it was wanted or happens again and again. */
  end(connection, command, why) {
    if (this.running !== connection) return;
    this.connection = this.running = null;
    this.clear();
    if (why?.code === "ENOENT") {
      const button = "Open Settings";
      vscode.window.showErrorMessage(`btrc: there is no program '${command[0]}'. Set 'btrc.command' to its path.`, button).then(
        (chosen) => chosen === button && vscode.commands.executeCommand("workbench.action.openSettings", "btrc.command"));
    } else if (this.starts.filter((each) => each > Date.now() - RESTART_TIME).length > RESTARTS) {
      vscode.window.showErrorMessage("btrc: the language server ended again and again. The output 'btrc' has its messages.");
    } else {
      this.start();
    }
  }

  async stop() {
    const connection = this.running;
    this.connection = this.running = null;
    this.clear();
    if (!connection) return;
    const late = setTimeout(() => connection.child.kill(), LAST_WAIT);
    await connection.ask("shutdown");
    connection.notify("exit");
    await connection.ended;
    clearTimeout(late);
  }

  clear() {
    this.errors.clear();
    this.watchers.splice(0).forEach((each) => each.dispose());
  }

  /** A message that the server began. Returns whether the editor knows it. */
  take(method, params) {
    if (method === "textDocument/publishDiagnostics") {
      this.errors.set(vscode.Uri.parse(params.uri), params.diagnostics.map((each) => {
        const error = new vscode.Diagnostic(rangeIn(each.range), each.message, (each.severity ?? 1) - 1);
        error.code = each.code;
        error.source = "btrc";
        return error;
      }));
    } else if (method === "window/showMessage") {
      const { window } = vscode;
      (params.type === 1 ? window.showErrorMessage : params.type === 2 ? window.showWarningMessage
        : window.showInformationMessage)(params.message);
    } else if (method === "window/logMessage") {
      this.log.appendLine(params.message);
    } else if (method === "client/registerCapability") {
      params.registrations.filter((each) => each.method === "workspace/didChangeWatchedFiles")
        .forEach((each) => each.registerOptions.watchers.forEach((one) => this.watch(one.globPattern)));
    } else {
      return method.startsWith("$/");
    }
    return true;
  }

  watch(pattern) {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const tell = (type) => (uri) => this.notify("workspace/didChangeWatchedFiles", { changes: [{ uri: uri.toString(), type }] });
    watcher.onDidCreate(tell(1));
    watcher.onDidChange(tell(2));
    watcher.onDidDelete(tell(3));
    this.watchers.push(watcher);
  }

  notify(method, params) {
    this.connection?.notify(method, params);
  }

  async ask(method, params, token) {
    await this.ready;
    return this.connection?.ask(method, params, token) ?? null;
  }

  open(document) {
    if (!vscode.languages.match(DOCUMENTS, document)) return;
    const { uri, languageId, version } = document;
    this.notify("textDocument/didOpen", { textDocument: { uri: uri.toString(), languageId, version, text: document.getText() } });
  }

  change({ document, contentChanges }) {
    if (!contentChanges.length || !vscode.languages.match(DOCUMENTS, document)) return;
    this.notify("textDocument/didChange", {
      textDocument: { uri: document.uri.toString(), version: document.version },
      contentChanges: contentChanges.map((each) => ({ range: rangeOut(each.range), text: each.text })),
    });
  }

  close(document) {
    if (!vscode.languages.match(DOCUMENTS, document)) return;
    this.notify("textDocument/didClose", { textDocument: { uri: document.uri.toString() } });
  }

  async provideHover(document, at, token) {
    const found = await this.ask("textDocument/hover", place(document, at), token);
    return found && new vscode.Hover(new vscode.MarkdownString(found.contents.value), found.range && rangeIn(found.range));
  }

  async provideDefinition(document, at, token) {
    const found = await this.ask("textDocument/definition", place(document, at), token);
    return found && new vscode.Location(vscode.Uri.parse(found.uri), rangeIn(found.range));
  }

  async provideCompletionItems(document, at, token) {
    return ((await this.ask("textDocument/completion", place(document, at), token)) ?? []).map((each) => {
      const item = new vscode.CompletionItem(each.label, each.kind - 1); // VS Code counts the kinds from 0
      item.detail = each.detail;
      item.sortText = each.sortText;
      return item;
    });
  }

  async provideDocumentFormattingEdits(document, options, token) {
    const params = { textDocument: { uri: document.uri.toString() }, options };
    return ((await this.ask("textDocument/formatting", params, token)) ?? [])
      .map((each) => new vscode.TextEdit(rangeIn(each.range), each.newText));
  }
}

let client = null;

function activate(context) {
  client = new Client();
  const { commands, languages, workspace } = vscode;
  const start = () => workspace.isTrusted && client.start();
  context.subscriptions.push(
    client.log, client.errors,
    commands.registerCommand("btrc.restart", async () => {
      await client.stop();
      client.starts = [];
      await start();
    }),
    workspace.onDidGrantWorkspaceTrust(start),
    workspace.onDidOpenTextDocument((each) => client.open(each)),
    workspace.onDidChangeTextDocument((each) => client.change(each)),
    workspace.onDidCloseTextDocument((each) => client.close(each)),
    languages.registerHoverProvider(DOCUMENTS, client),
    languages.registerDefinitionProvider(DOCUMENTS, client),
    languages.registerCompletionItemProvider(DOCUMENTS, client, "."),
    languages.registerDocumentFormattingEditProvider(DOCUMENTS, client));
  start();
}

const deactivate = () => client?.stop();

module.exports = { activate, deactivate };
