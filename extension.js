// VS Code extension for btrc. Connects VS Code to btrc-editor over JSON-RPC (LSP) and DAP with zero dependencies.
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const DOCUMENTS = [
  { language: "btrc", scheme: "file" },
  { scheme: "file", pattern: "**/*.btrd" },
];
const SEMANTIC_TOKEN_TYPES = ["variable", "parameter", "function", "property", "type", "decorator"];
const SEMANTIC_TOKEN_MODIFIERS = [];
const TRACE_LEVELS = new Set(["off", "messages", "verbose"]);

const NO_SUCH_METHOD = -32601;
const NOT_NEEDED = new Set([-32800, -32801]); // RequestCancelled, ContentModified
const REQUEST_FAILED = -32803; // RPCError.Refused (e.g. prepareRename / rename refusal)

const RESTARTS = 3; // max automatic restarts within RESTART_TIME
const RESTART_TIME = 180000;
const LAST_WAIT = 2000;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_MESSAGE_BYTES = 256 * 1024 * 1024;

function isExecutable(filePath) {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function editorBinaryName(platform = process.platform) {
  return platform === "win32" ? "btrc-editor.exe" : "btrc-editor";
}

function isEditorBinary(filePath) {
  const base = path.basename(filePath).toLowerCase();
  return base === "btrc-editor" || base === "btrc-editor.exe";
}

function findOnPath(name, pathEnv = process.env.PATH, platform = process.platform) {
  if (!pathEnv) return null;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = platform === "win32" && !path.extname(name)
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function parseEditorEnv(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((each) => typeof each === "string" && each.length > 0)) {
        return parsed;
      }
    } catch {
      // Fall back to treating raw value as an executable path.
    }
  }
  return [trimmed];
}

/**
 * Resolves the command and optional extra environment variables for `lsp` or `dap`.
 * Honors `BTRC_EDITOR` first, then `btrc.path` (defaulting to `btrc-build`), preferring a direct or sibling
 * `btrc-editor` binary when available so installed setups skip the Python `btrc-build` wrapper hop.
 */
function resolveCommand(mode, configuredPath, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const editorName = editorBinaryName(platform);
  const override = env.BTRC_EDITOR ? parseEditorEnv(env.BTRC_EDITOR) : null;
  if (override) {
    if (mode !== "dap") return { command: override, env: null };
    const last = override[override.length - 1];
    if (last === "dap") return { command: override, env: null };
    if (last === "lsp") return { command: [...override.slice(0, -1), "dap"], env: null };
    return { command: [...override, "dap"], env: null };
  }

  const tool = typeof configuredPath === "string" && configuredPath.trim() ? configuredPath.trim() : "btrc-build";
  const forEditor = (exe, extraEnv = null) => ({
    command: mode === "dap" ? [exe, "dap"] : [exe],
    env: extraEnv,
  });

  if (isEditorBinary(tool)) return forEditor(tool);

  const hasSeparator = tool.includes("/") || tool.includes("\\");
  if (hasSeparator) {
    const sibling = path.join(path.dirname(tool), editorName);
    if (isExecutable(sibling)) {
      const extraEnv = !env.BTRC_ENGINE && isExecutable(tool) ? { BTRC_ENGINE: JSON.stringify([tool]) } : null;
      return forEditor(sibling, extraEnv);
    }
    return { command: [tool, mode], env: null };
  }

  const lower = tool.toLowerCase();
  if (lower === "btrc-build" || lower === "btrc-build.exe") {
    const buildOnPath = findOnPath(tool, env.PATH, platform);
    if (buildOnPath) {
      const sibling = path.join(path.dirname(buildOnPath), editorName);
      if (isExecutable(sibling)) return forEditor(sibling);
    }
    const editorOnPath = findOnPath(editorName, env.PATH, platform);
    if (editorOnPath) return forEditor(editorOnPath);
  }
  return { command: [tool, mode], env: null };
}

/**
 * Incremental Content-Length framed JSON-RPC reader.
 * Buffers incoming chunks in a queue without quadratic Buffer.concat reallocations and recovers from malformed frames.
 */
class FrameReader {
  constructor(onMessage, onError) {
    this.onMessage = onMessage;
    this.onError = onError;
    this.chunks = [];
    this.chunkIndex = 0;
    this.headOffset = 0;
    this.buffered = 0;
    this.bodyLength = -1;
    this.resetHeaderScan();
  }

  resetHeaderScan() {
    this.scanChunk = this.chunkIndex;
    this.scanOffset = this.headOffset;
    this.scanState = 0;
    this.scanLen = 0;
  }

  compactChunks() {
    if (this.chunkIndex >= this.chunks.length) {
      this.chunks.length = 0;
      this.chunkIndex = 0;
      this.headOffset = 0;
    } else if (this.chunkIndex > 64) {
      const drop = this.chunkIndex;
      this.chunks = this.chunks.slice(drop);
      this.chunkIndex = 0;
      this.scanChunk = Math.max(0, this.scanChunk - drop);
    }
  }

  skip(length) {
    let remaining = length;
    while (remaining > 0 && this.chunkIndex < this.chunks.length) {
      const chunk = this.chunks[this.chunkIndex];
      const take = Math.min(remaining, chunk.length - this.headOffset);
      this.headOffset += take;
      this.buffered -= take;
      remaining -= take;
      if (this.headOffset === chunk.length) {
        this.headOffset = 0;
        this.chunkIndex += 1;
      }
    }
    this.compactChunks();
  }

  consume(length) {
    if (length === 0) return Buffer.alloc(0);
    const first = this.chunks[this.chunkIndex];
    if (first.length - this.headOffset >= length) {
      const slice = first.subarray(this.headOffset, this.headOffset + length);
      this.headOffset += length;
      this.buffered -= length;
      if (this.headOffset === first.length) {
        this.headOffset = 0;
        this.chunkIndex += 1;
        this.compactChunks();
      }
      return slice;
    }
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const chunk = this.chunks[this.chunkIndex];
      const take = Math.min(length - written, chunk.length - this.headOffset);
      chunk.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.headOffset += take;
      this.buffered -= take;
      if (this.headOffset === chunk.length) {
        this.headOffset = 0;
        this.chunkIndex += 1;
      }
    }
    this.compactChunks();
    return out;
  }

  findHeaderEnd() {
    const first = this.chunks[this.chunkIndex];
    if (!first) return -1;
    if (this.scanLen === 0) {
      const fast = first.indexOf("\r\n\r\n", this.headOffset);
      if (fast >= 0) return fast - this.headOffset;
      this.scanChunk = this.chunkIndex;
      this.scanOffset = Math.max(this.headOffset, first.length - 3);
      this.scanLen = this.scanOffset - this.headOffset;
      this.scanState = 0;
    }
    while (this.scanChunk < this.chunks.length) {
      const chunk = this.chunks[this.scanChunk];
      while (this.scanOffset < chunk.length) {
        const b = chunk[this.scanOffset++];
        if (this.scanState === 0) this.scanState = b === 13 ? 1 : 0;
        else if (this.scanState === 1) this.scanState = b === 10 ? 2 : (b === 13 ? 1 : 0);
        else if (this.scanState === 2) this.scanState = b === 13 ? 3 : 0;
        else if (this.scanState === 3) {
          if (b === 10) return this.scanLen - 3;
          this.scanState = b === 13 ? 1 : 0;
        }
        this.scanLen += 1;
      }
      this.scanChunk += 1;
      this.scanOffset = 0;
    }
    return -1;
  }

  push(bytes) {
    if (!bytes || bytes.length === 0) return;
    this.chunks.push(bytes);
    this.buffered += bytes.length;
    for (;;) {
      if (this.bodyLength < 0) {
        const headerEnd = this.findHeaderEnd();
        if (headerEnd < 0) {
          if (this.buffered > MAX_HEADER_BYTES) {
            this.onError("btrc: discarding oversized header without Content-Length");
            this.skip(this.buffered - 3);
            this.resetHeaderScan();
          }
          return;
        }
        const headerText = this.consume(headerEnd).toString("latin1");
        this.skip(4);
        this.resetHeaderScan();
        const match = /(?:^|\r\n)content-length[ \t]*:[ \t]*(\d+)[ \t]*(?:\r\n|$)/i.exec(headerText);
        if (!match) {
          this.onError(`btrc: ignoring message with malformed header: ${headerText.replace(/\r\n/g, " | ")}`);
          continue;
        }
        const length = Number(match[1]);
        if (!Number.isSafeInteger(length) || length < 0 || length > MAX_MESSAGE_BYTES) {
          this.onError(`btrc: ignoring message with invalid Content-Length: ${match[1]}`);
          continue;
        }
        this.bodyLength = length;
      }
      if (this.buffered < this.bodyLength) return;
      const payload = this.consume(this.bodyLength).toString("utf8");
      this.bodyLength = -1;
      this.resetHeaderScan();
      let message;
      try {
        message = JSON.parse(payload);
      } catch (error) {
        this.onError(`btrc: ignoring invalid JSON from server: ${error.message}`);
        continue;
      }
      if (message && typeof message === "object") {
        this.onMessage(message);
      }
    }
  }
}

/** The JSON-RPC connection to one btrc-editor server process. */
class Connection {
  constructor(command, extraEnv, folder, log, receiver, getTrace) {
    this.receiver = receiver;
    this.log = log;
    this.getTrace = getTrace;
    this.waiting = new Map();
    this.asked = 0;
    this.isEnded = false;
    this.reader = new FrameReader(
      (message) => this.take(message),
      (error) => this.log.appendLine(error),
    );
    const spawnEnv = extraEnv ? { ...process.env, ...extraEnv } : undefined;
    this.child = spawn(command[0], command.slice(1), { cwd: folder, env: spawnEnv });
    this.child.stdin.on("error", () => {}); // process ended; "close" follows
    this.child.stderr.on("data", (text) => log.append(text.toString("utf8")));
    this.child.stdout.on("data", (bytes) => this.reader.push(bytes));
    this.ended = new Promise((resolve) => {
      let settled = false;
      const done = (why) => {
        if (settled) return;
        settled = true;
        resolve(why);
      };
      this.child.on("error", done);
      this.child.on("close", (code) => done(code));
    }).then((why) => {
      this.isEnded = true;
      for (const waiter of this.waiting.values()) waiter.resolve(null);
      this.waiting.clear();
      return why;
    });
  }

  trace(direction, summary, detail) {
    const level = this.getTrace();
    if (level === "off") return;
    if (level === "verbose" && detail !== undefined) {
      this.log.appendLine(`[trace] ${direction} ${summary} ${JSON.stringify(detail)}`);
    } else {
      this.log.appendLine(`[trace] ${direction} ${summary}`);
    }
  }

  send(message) {
    if (this.isEnded || !this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return false;
    }
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
    if (typeof this.child.stdin.cork === "function") {
      this.child.stdin.cork();
      this.child.stdin.write(header);
      this.child.stdin.write(body);
      this.child.stdin.uncork();
    } else {
      this.child.stdin.write(Buffer.concat([header, body]));
    }
    return true;
  }

  notify(method, params) {
    this.trace("->", method, params);
    this.send(params === undefined ? { method } : { method, params });
  }

  /** Sends a request and resolves to the server result, or null when unavailable or cancelled. */
  ask(method, params, token, options = {}) {
    if (this.isEnded || token?.isCancellationRequested) return Promise.resolve(null);
    const id = ++this.asked;
    return new Promise((resolve, reject) => {
      const stop = token?.onCancellationRequested(() => this.notify("$/cancelRequest", { id }));
      const finish = (fn, value) => {
        stop?.dispose();
        fn(value);
      };
      this.waiting.set(id, {
        method,
        options,
        resolve: (value) => finish(resolve, value),
        reject: (error) => finish(reject, error),
      });
      this.trace("->", `${method} (#${id})`, params);
      if (!this.send(params === undefined ? { id, method } : { id, method, params })) {
        this.waiting.delete(id);
        finish(resolve, null);
      }
    });
  }

  kill() {
    if (this.isEnded) return;
    try {
      this.child.kill();
    } catch {
      // Ignore already-exited child.
    }
  }

  take(message) {
    if (message.method === undefined) {
      const waiter = this.waiting.get(message.id);
      if (!waiter) return;
      this.waiting.delete(message.id);
      if (message.error) {
        const { code, message: text } = message.error;
        this.trace("<-", `error #${message.id} (${code})`, text);
        if (NOT_NEEDED.has(code)) {
          waiter.resolve(null);
          return;
        }
        if (waiter.options.throwOnError || (waiter.options.throwRefused && code === REQUEST_FAILED)) {
          waiter.reject(new Error(text || "btrc request failed"));
          return;
        }
        this.log.appendLine(text || `btrc error ${code}`);
        waiter.resolve(null);
        return;
      }
      this.trace("<-", `result #${message.id}`, message.result);
      waiter.resolve(message.result ?? null);
      return;
    }
    this.trace("<-", message.method, message.params);
    const known = this.receiver(message.method, message.params);
    if (message.id !== undefined) {
      if (known) {
        this.send({ id: message.id, result: null });
      } else {
        this.send({
          id: message.id,
          error: { code: NO_SUCH_METHOD, message: `the editor has no '${message.method}'` },
        });
      }
    }
  }
}

const position = (each) => ({ line: each.line, character: each.character });
const rangeOut = (each) => ({ start: position(each.start), end: position(each.end) });
const rangeIn = ({ start, end }) => new vscode.Range(start.line, start.character, end.line, end.character);
const place = (document, at) => ({ textDocument: { uri: document.uri.toString() }, position: position(at) });

function toMarkdownOrText(value) {
  if (value == null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "object" && typeof value.value === "string") {
    return value.kind === "plaintext" ? value.value : new vscode.MarkdownString(value.value);
  }
  return undefined;
}

function toHoverPart(part) {
  if (part == null) return null;
  if (typeof part === "string") return new vscode.MarkdownString(part);
  if (typeof part === "object") {
    if (typeof part.language === "string" && typeof part.value === "string") {
      return new vscode.MarkdownString(`\`\`\`${part.language}\n${part.value}\n\`\`\``);
    }
    if (typeof part.value === "string") {
      return part.kind === "plaintext" ? part.value : new vscode.MarkdownString(part.value);
    }
  }
  return null;
}

function toHoverContents(contents) {
  if (contents == null) return null;
  if (Array.isArray(contents)) {
    const parts = contents.map(toHoverPart).filter((each) => each !== null);
    return parts.length ? parts : null;
  }
  return toHoverPart(contents);
}

function toLocation(item) {
  if (!item || typeof item !== "object") return null;
  if (item.uri && item.range) return new vscode.Location(vscode.Uri.parse(item.uri), rangeIn(item.range));
  if (item.targetUri && (item.targetSelectionRange || item.targetRange)) {
    return new vscode.Location(
      vscode.Uri.parse(item.targetUri),
      rangeIn(item.targetSelectionRange ?? item.targetRange),
    );
  }
  return null;
}

function toWorkspaceEdit(raw) {
  if (!raw || typeof raw !== "object") return null;
  const edit = new vscode.WorkspaceEdit();
  if (raw.changes && typeof raw.changes === "object") {
    for (const [uri, edits] of Object.entries(raw.changes)) {
      const target = vscode.Uri.parse(uri);
      for (const each of edits ?? []) {
        edit.replace(target, rangeIn(each.range), each.newText);
      }
    }
  }
  if (Array.isArray(raw.documentChanges)) {
    for (const change of raw.documentChanges) {
      if (change?.textDocument?.uri && Array.isArray(change.edits)) {
        const target = vscode.Uri.parse(change.textDocument.uri);
        for (const each of change.edits) {
          edit.replace(target, rangeIn(each.range), each.newText);
        }
      } else if (change?.kind === "create" && change.uri && typeof edit.createFile === "function") {
        edit.createFile(vscode.Uri.parse(change.uri), change.options);
      } else if (change?.kind === "rename" && change.oldUri && change.newUri && typeof edit.renameFile === "function") {
        edit.renameFile(vscode.Uri.parse(change.oldUri), vscode.Uri.parse(change.newUri), change.options);
      } else if (change?.kind === "delete" && change.uri && typeof edit.deleteFile === "function") {
        edit.deleteFile(vscode.Uri.parse(change.uri), change.options);
      }
    }
  }
  return edit;
}

function configuredPath() {
  return vscode.workspace.getConfiguration("btrc").get("path", "btrc-build");
}

function configuredTrace() {
  const value = vscode.workspace.getConfiguration("btrc").get("trace.server", "off");
  return typeof value === "string" && TRACE_LEVELS.has(value) ? value : "off";
}

function liveTargetUri(target) {
  if (typeof target === "string" && target.length > 0) return target;
  if (target && typeof target.toString === "function") {
    const text = target.toString();
    if (text && text !== "[object Object]") return text;
  }
  const active = vscode.window.activeTextEditor?.document?.uri;
  if (active) return active.toString();
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  if (!folder) return null;
  if (typeof vscode.Uri.joinPath === "function") {
    return vscode.Uri.joinPath(folder, "btrc.toml").toString();
  }
  return `${folder.toString().replace(/\/$/, "")}/btrc.toml`;
}

/** Language client managing one btrc-editor server process for the VS Code window. */
class Client {
  constructor() {
    this.log = vscode.window.createOutputChannel("btrc");
    this.errors = vscode.languages.createDiagnosticCollection("btrc");
    this.codeLensesChanged = new vscode.EventEmitter();
    this.onDidChangeCodeLenses = this.codeLensesChanged.event;
    this.watchers = new Map();
    this.progresses = new Map();
    this.rawCompletionItems = new WeakMap();
    this.starts = [];
    this.running = null;
    this.connection = null; // set once initialize + initialized complete
    this.ready = null;
    this.trace = configuredTrace();
    this.disposed = false;
  }

  start() {
    if (this.disposed || !vscode.workspace.isTrusted) return Promise.resolve();
    this.starts.push(Date.now());
    this.ready = this.connect().catch((error) => this.log.appendLine(String(error)));
    return this.ready;
  }

  async connect() {
    this.trace = configuredTrace();
    const resolved = resolveCommand("lsp", configuredPath());
    const folders = vscode.workspace.workspaceFolders ?? [];
    const connection = new Connection(
      resolved.command,
      resolved.env,
      folders[0]?.uri.fsPath,
      this.log,
      (method, params) => this.take(method, params),
      () => this.trace,
    );
    this.running = connection;
    connection.ended.then((why) => this.end(connection, resolved.command, why));
    const can = await connection.ask("initialize", {
      processId: process.pid,
      clientInfo: { name: "vscode-btrc", version: "0.2.0" },
      rootUri: folders[0]?.uri.toString() ?? null,
      workspaceFolders: folders.map((each) => ({ uri: each.uri.toString(), name: each.name })),
      trace: this.trace,
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        window: { workDoneProgress: true },
        workspace: {
          didChangeWatchedFiles: { dynamicRegistration: true },
          codeLens: { refreshSupport: true },
        },
        textDocument: {
          hover: { contentFormat: ["markdown", "plaintext"] },
          completion: {
            completionItem: {
              documentationFormat: ["markdown", "plaintext"],
              resolveSupport: { properties: ["documentation"] },
            },
          },
          signatureHelp: {
            signatureInformation: {
              documentationFormat: ["markdown", "plaintext"],
              parameterInformation: { labelOffsetSupport: false },
            },
          },
          rename: { prepareSupport: true },
          semanticTokens: {
            requests: { range: true, full: false },
            tokenTypes: SEMANTIC_TOKEN_TYPES,
            tokenModifiers: SEMANTIC_TOKEN_MODIFIERS,
            formats: ["relative"],
          },
          publishDiagnostics: { versionSupport: true },
        },
      },
    });
    if (can === null || this.running !== connection || this.disposed) {
      if (!connection.isEnded) connection.kill();
      return;
    }
    connection.notify("initialized", {});
    this.connection = connection;
    vscode.workspace.textDocuments.forEach((each) => this.open(each));
  }

  /** Handles unexpected server termination, auto-restarting only in trusted workspaces. */
  end(connection, command, why) {
    if (this.running !== connection) return;
    this.connection = this.running = null;
    this.clear();
    if (this.disposed || !vscode.workspace.isTrusted) return;
    if (why?.code === "ENOENT") {
      const button = "Open Settings";
      vscode.window.showErrorMessage(
        `btrc: cannot find '${command[0]}'. Set 'btrc.path' to the path of btrc-build or btrc-editor.`,
        button,
      ).then((chosen) => {
        if (chosen === button) vscode.commands.executeCommand("workbench.action.openSettings", "btrc.path");
      });
    } else if (this.starts.filter((each) => each > Date.now() - RESTART_TIME).length > RESTARTS) {
      vscode.window.showErrorMessage("btrc: the language server stopped repeatedly. See the 'btrc' output channel.");
    } else {
      this.start();
    }
  }

  async stop() {
    const connection = this.running;
    this.connection = this.running = null;
    this.ready = null;
    this.clear();
    if (!connection || connection.isEnded) return;
    const late = setTimeout(() => connection.kill(), LAST_WAIT);
    try {
      await Promise.race([connection.ask("shutdown"), connection.ended]);
      if (!connection.isEnded) connection.notify("exit");
      await connection.ended;
    } finally {
      clearTimeout(late);
    }
  }

  async dispose() {
    this.disposed = true;
    await this.stop();
    this.codeLensesChanged.dispose();
  }

  clear() {
    this.errors.clear();
    for (const group of this.watchers.values()) {
      group.forEach((each) => each.dispose());
    }
    this.watchers.clear();
    for (const entry of this.progresses.values()) {
      entry.done = true;
      entry.cancelSub?.dispose();
      entry.resolve?.();
    }
    this.progresses.clear();
  }

  updateTrace() {
    const next = configuredTrace();
    if (next === this.trace) return;
    this.trace = next;
    this.notify("$/setTrace", { value: next });
  }

  async restart() {
    await this.stop();
    this.starts = [];
    if (!this.disposed && vscode.workspace.isTrusted) {
      await this.start();
    }
  }

  /** Handles a server-initiated request or notification. Returns whether the method is handled. */
  take(method, params) {
    if (method === "textDocument/publishDiagnostics") {
      const diagnostics = (params?.diagnostics ?? []).map((each) => {
        const severity = Math.min(3, Math.max(0, (each.severity ?? 1) - 1));
        const error = new vscode.Diagnostic(rangeIn(each.range), each.message, severity);
        if (each.code !== undefined && each.code !== "") error.code = each.code;
        error.source = each.source || "btrc";
        return error;
      });
      this.errors.set(vscode.Uri.parse(params.uri), diagnostics);
      return true;
    }
    if (method === "window/showMessage") {
      const { window } = vscode;
      const show = params?.type === 1 ? window.showErrorMessage
        : params?.type === 2 ? window.showWarningMessage
          : window.showInformationMessage;
      if (params?.message) show(params.message);
      return true;
    }
    if (method === "window/logMessage") {
      const text = params?.message ?? "";
      if (text.endsWith("\n")) this.log.append(text);
      else this.log.appendLine(text);
      return true;
    }
    if (method === "client/registerCapability") {
      for (const reg of params?.registrations ?? []) {
        if (reg.method === "workspace/didChangeWatchedFiles") {
          this.registerWatchers(reg.id, reg.registerOptions?.watchers ?? []);
        }
      }
      return true;
    }
    if (method === "client/unregisterCapability") {
      for (const unreg of params?.unregisterations ?? []) {
        const existing = this.watchers.get(unreg.id);
        if (existing) {
          existing.forEach((each) => each.dispose());
          this.watchers.delete(unreg.id);
        }
      }
      return true;
    }
    if (method === "workspace/codeLens/refresh") {
      this.codeLensesChanged.fire();
      return true;
    }
    if (method === "window/workDoneProgress/create") {
      return true;
    }
    if (method === "$/progress") {
      this.handleProgress(params);
      return true;
    }
    if (method === "$/logTrace") {
      if (this.trace !== "off" && params?.message) {
        this.log.appendLine(`[trace] ${params.message}`);
        if (this.trace === "verbose" && params.verbose) this.log.appendLine(params.verbose);
      }
      return true;
    }
    return false;
  }

  handleProgress(params) {
    if (!params || params.token === undefined || !params.value) return;
    const key = String(params.token);
    const value = params.value;
    if (value.kind === "begin") {
      const previous = this.progresses.get(key);
      if (previous) {
        previous.done = true;
        previous.cancelSub?.dispose();
        previous.resolve?.();
        this.progresses.delete(key);
      }
      const entry = { progress: null, resolve: null, cancelSub: null, pending: [], done: false };
      this.progresses.set(key, entry);
      if (typeof vscode.window.withProgress !== "function") return;
      const location = value.cancellable
        ? vscode.ProgressLocation.Notification
        : (vscode.ProgressLocation.Window ?? vscode.ProgressLocation.Notification);
      Promise.resolve(vscode.window.withProgress(
        { location, title: value.title || "btrc", cancellable: Boolean(value.cancellable) },
        (progress, cancelToken) => new Promise((resolve) => {
          entry.progress = progress;
          entry.resolve = resolve;
          if (value.message !== undefined || value.percentage !== undefined) {
            progress.report({ message: value.message, increment: value.percentage });
          }
          for (const report of entry.pending.splice(0)) {
            progress.report(report);
          }
          if (value.cancellable && cancelToken?.onCancellationRequested) {
            entry.cancelSub = cancelToken.onCancellationRequested(() => {
              this.notify("window/workDoneProgress/cancel", { token: params.token });
            });
          }
          if (entry.done) {
            entry.cancelSub?.dispose();
            resolve();
          }
        }),
      )).catch(() => {});
      return;
    }
    const entry = this.progresses.get(key);
    if (!entry) return;
    if (value.kind === "report") {
      const update = { message: value.message, increment: value.percentage };
      if (entry.progress) entry.progress.report(update);
      else entry.pending.push(update);
    } else if (value.kind === "end") {
      this.progresses.delete(key);
      if (value.message !== undefined && entry.progress) {
        entry.progress.report({ message: value.message });
      }
      entry.done = true;
      entry.cancelSub?.dispose();
      entry.resolve?.();
    }
  }

  registerWatchers(id, specs) {
    const existing = this.watchers.get(id);
    if (existing) existing.forEach((each) => each.dispose());
    const created = [];
    for (const spec of specs) {
      const pattern = typeof spec.globPattern === "string" ? spec.globPattern : spec.globPattern?.pattern;
      if (!pattern) continue;
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      const tell = (type) => (uri) => this.notify("workspace/didChangeWatchedFiles", {
        changes: [{ uri: uri.toString(), type }],
      });
      watcher.onDidCreate(tell(1));
      watcher.onDidChange(tell(2));
      watcher.onDidDelete(tell(3));
      created.push(watcher);
    }
    this.watchers.set(id, created);
  }

  notify(method, params) {
    this.connection?.notify(method, params);
  }

  async ask(method, params, token, options) {
    await this.ready;
    return this.connection?.ask(method, params, token, options) ?? null;
  }

  isDocument(document) {
    return vscode.languages.match(DOCUMENTS, document) > 0;
  }

  open(document) {
    if (!this.isDocument(document)) return;
    const { uri, languageId, version } = document;
    this.notify("textDocument/didOpen", {
      textDocument: { uri: uri.toString(), languageId: languageId || "btrc", version, text: document.getText() },
    });
  }

  change({ document, contentChanges }) {
    if (!contentChanges.length || !this.isDocument(document)) return;
    this.notify("textDocument/didChange", {
      textDocument: { uri: document.uri.toString(), version: document.version },
      contentChanges: contentChanges.map((each) => (
        each.range ? { range: rangeOut(each.range), text: each.text } : { text: each.text }
      )),
    });
  }

  save(document) {
    if (!this.isDocument(document)) return;
    this.notify("textDocument/didSave", { textDocument: { uri: document.uri.toString() } });
  }

  close(document) {
    if (!this.isDocument(document)) return;
    this.notify("textDocument/didClose", { textDocument: { uri: document.uri.toString() } });
  }

  executeCommand(command, args = []) {
    return this.ask("workspace/executeCommand", { command, arguments: args }, undefined, { throwOnError: true });
  }

  async provideHover(document, at, token) {
    const found = await this.ask("textDocument/hover", place(document, at), token);
    if (!found) return null;
    const contents = toHoverContents(found.contents);
    if (!contents) return null;
    return new vscode.Hover(contents, found.range ? rangeIn(found.range) : undefined);
  }

  async provideDefinition(document, at, token) {
    const found = await this.ask("textDocument/definition", place(document, at), token);
    if (!found) return null;
    if (Array.isArray(found)) return found.map(toLocation).filter(Boolean);
    return toLocation(found);
  }

  async provideCompletionItems(document, at, token) {
    const found = await this.ask("textDocument/completion", place(document, at), token);
    if (!found) return [];
    const list = Array.isArray(found) ? found : (Array.isArray(found.items) ? found.items : []);
    const items = list.map((each) => {
      const kind = typeof each.kind === "number" ? each.kind - 1 : undefined; // VS Code CompletionItemKind is 0-based
      const item = new vscode.CompletionItem(each.label, kind);
      if (each.detail !== undefined) item.detail = each.detail;
      if (each.sortText !== undefined) item.sortText = each.sortText;
      if (each.filterText !== undefined) item.filterText = each.filterText;
      if (each.insertText !== undefined) item.insertText = each.insertText;
      if (each.documentation !== undefined) item.documentation = toMarkdownOrText(each.documentation);
      this.rawCompletionItems.set(item, each);
      return item;
    });
    if (!Array.isArray(found) && typeof vscode.CompletionList === "function") {
      return new vscode.CompletionList(items, Boolean(found.isIncomplete));
    }
    return items;
  }

  async resolveCompletionItem(item, token) {
    const raw = this.rawCompletionItems.get(item);
    if (!raw || !raw.data || ("of" in raw.data && raw.data.of == null)) return item;
    const resolved = await this.ask("completionItem/resolve", raw, token);
    if (!resolved) return item;
    if (resolved.documentation !== undefined) item.documentation = toMarkdownOrText(resolved.documentation);
    if (resolved.detail !== undefined) item.detail = resolved.detail;
    return item;
  }

  async provideSignatureHelp(document, at, token) {
    const found = await this.ask("textDocument/signatureHelp", place(document, at), token);
    if (!found || !Array.isArray(found.signatures) || !found.signatures.length) return null;
    const help = new vscode.SignatureHelp();
    help.activeSignature = found.activeSignature ?? 0;
    help.activeParameter = found.activeParameter ?? 0;
    help.signatures = found.signatures.map((sig) => {
      const info = new vscode.SignatureInformation(sig.label, toMarkdownOrText(sig.documentation));
      info.parameters = (sig.parameters ?? []).map(
        (param) => new vscode.ParameterInformation(param.label, toMarkdownOrText(param.documentation)),
      );
      return info;
    });
    return help;
  }

  async provideReferences(document, at, context, token) {
    const params = {
      ...place(document, at),
      context: { includeDeclaration: Boolean(context?.includeDeclaration) },
    };
    const found = await this.ask("textDocument/references", params, token);
    return (found ?? []).map(toLocation).filter(Boolean);
  }

  async prepareRename(document, at, token) {
    const found = await this.ask("textDocument/prepareRename", place(document, at), token, { throwRefused: true });
    if (!found) return null;
    if (found.range) {
      return found.placeholder !== undefined
        ? { range: rangeIn(found.range), placeholder: found.placeholder }
        : rangeIn(found.range);
    }
    if (found.start && found.end) return rangeIn(found);
    return null;
  }

  async provideRenameEdits(document, at, newName, token) {
    const params = { ...place(document, at), newName };
    const found = await this.ask("textDocument/rename", params, token, { throwRefused: true });
    return toWorkspaceEdit(found);
  }

  async provideDocumentFormattingEdits(document, options, token) {
    const params = { textDocument: { uri: document.uri.toString() }, options };
    const found = await this.ask("textDocument/formatting", params, token);
    return (found ?? []).map((each) => new vscode.TextEdit(rangeIn(each.range), each.newText));
  }

  async provideDocumentRangeSemanticTokens(document, range, token) {
    const params = { textDocument: { uri: document.uri.toString() }, range: rangeOut(range) };
    const found = await this.ask("textDocument/semanticTokens/range", params, token);
    if (!found || !Array.isArray(found.data)) return null;
    return new vscode.SemanticTokens(new Uint32Array(found.data), found.resultId);
  }

  async provideCodeLenses(document, token) {
    const found = await this.ask("textDocument/codeLens", { textDocument: { uri: document.uri.toString() } }, token);
    return (found ?? []).map((each) => new vscode.CodeLens(
      rangeIn(each.range),
      each.command
        ? { title: each.command.title, command: each.command.command, arguments: each.command.arguments }
        : undefined,
    ));
  }
}

let client = null;

function activate(context) {
  client = new Client();
  const { commands, debug, languages, workspace } = vscode;
  const semanticLegend = new vscode.SemanticTokensLegend(SEMANTIC_TOKEN_TYPES, SEMANTIC_TOKEN_MODIFIERS);
  const start = () => (workspace.isTrusted ? client.start() : Promise.resolve());

  context.subscriptions.push(
    client.log,
    client.errors,
    client.codeLensesChanged,
    commands.registerCommand("btrc.restart", () => client.restart()),
    commands.registerCommand("btrc.live", async (target) => {
      const uri = liveTargetUri(target);
      if (!uri) {
        vscode.window.showErrorMessage("btrc: open a file in a btrc package to run live reload.");
        return null;
      }
      return client.executeCommand("btrc.live", [uri]);
    }),
    commands.registerCommand("btrc.stopLive", () => client.executeCommand("btrc.stopLive", [])),
    commands.registerCommand("btrc.runTest", async (target) => {
      if (!target) return null;
      const result = await client.executeCommand("btrc.runTest", [target]);
      if (result) {
        const label = target.name || `line ${target.line}`;
        if (result.needs) {
          client.log.appendLine(`${label}: skipped (needs ${result.needs})`);
        } else {
          client.log.appendLine(`${label}: ${result.passed ? "passed" : "failed"} (${result.millis ?? 0} ms)`);
          if (result.output) client.log.appendLine(result.output);
        }
      }
      return result;
    }),
    workspace.onDidGrantWorkspaceTrust(start),
    workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("btrc.trace.server")) client.updateTrace();
      if (event.affectsConfiguration("btrc.path")) client.restart();
    }),
    workspace.onDidOpenTextDocument((each) => client.open(each)),
    workspace.onDidChangeTextDocument((each) => client.change(each)),
    workspace.onDidSaveTextDocument((each) => client.save(each)),
    workspace.onDidCloseTextDocument((each) => client.close(each)),
    languages.registerHoverProvider(DOCUMENTS, client),
    languages.registerDefinitionProvider(DOCUMENTS, client),
    languages.registerCompletionItemProvider(DOCUMENTS, client, ".", "@"),
    languages.registerSignatureHelpProvider(DOCUMENTS, client, "(", ","),
    languages.registerReferenceProvider(DOCUMENTS, client),
    languages.registerRenameProvider(DOCUMENTS, client),
    languages.registerDocumentFormattingEditProvider(DOCUMENTS, client),
    languages.registerDocumentRangeSemanticTokensProvider(DOCUMENTS, client, semanticLegend),
    languages.registerCodeLensProvider(DOCUMENTS, client),
    debug.registerDebugAdapterDescriptorFactory("btrc", {
      createDebugAdapterDescriptor() {
        if (!workspace.isTrusted) {
          throw new Error("btrc: debugging requires a trusted workspace.");
        }
        const resolved = resolveCommand("dap", configuredPath());
        const options = resolved.env ? { env: resolved.env } : undefined;
        return new vscode.DebugAdapterExecutable(resolved.command[0], resolved.command.slice(1), options);
      },
    }),
  );
  start();
}

async function deactivate() {
  const current = client;
  client = null;
  if (current) await current.dispose();
}

module.exports = {
  activate,
  deactivate,
  _internal: {
    FrameReader,
    resolveCommand,
    toHoverContents,
    toLocation,
    toWorkspaceEdit,
    DOCUMENTS,
    SEMANTIC_TOKEN_TYPES,
  },
};
