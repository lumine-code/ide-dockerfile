const { resolveAdapterServer, serverContext } = require("./server-context");
const childProcess = require("child_process");
const { createRequire } = require("node:module");
const path = require("path");
const { pathToFileURL } = require("url");

const requireIde = createRequire(
  path.join(lumine.packages.resolvePackagePath("ide"), "package.json"),
);
const { configurationContext, workspaceConfiguration } = requireIde(
  "./lib/workspace-configuration",
);
const { createMessageConnection, StreamMessageReader, StreamMessageWriter } =
  requireIde("vscode-jsonrpc/node");

const TIMEOUT_MS = 10000;

const withTimeout = (promise, label, timeout = TIMEOUT_MS) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeout}ms`)), timeout);
    }),
  ]).finally(() => clearTimeout(timer));
};

const capabilities = () => ({
  workspace: {
    applyEdit: true,
    configuration: true,
    workspaceFolders: true,
    workspaceEdit: {
      documentChanges: true,
      resourceOperations: ["create", "rename", "delete"],
    },
    didChangeWatchedFiles: {
      dynamicRegistration: true,
      relativePatternSupport: true,
    },
  },
  textDocument: {
    synchronization: { dynamicRegistration: false, didSave: true },
    completion: {
      dynamicRegistration: true,
      contextSupport: true,
      completionItem: {
        snippetSupport: true,
        documentationFormat: ["markdown", "plaintext"],
        resolveSupport: {
          properties: ["documentation", "detail", "additionalTextEdits", "command"],
        },
      },
    },
    hover: {
      dynamicRegistration: true,
      contentFormat: ["markdown", "plaintext"],
    },
    signatureHelp: { dynamicRegistration: true },
    definition: { dynamicRegistration: true, linkSupport: true },
    references: { dynamicRegistration: true },
    documentHighlight: { dynamicRegistration: true },
    documentSymbol: {
      dynamicRegistration: true,
      hierarchicalDocumentSymbolSupport: true,
    },
    documentLink: { dynamicRegistration: true, tooltipSupport: true },
    foldingRange: {
      dynamicRegistration: true,
      lineFoldingOnly: false,
      rangeLimit: 5000,
    },
    formatting: { dynamicRegistration: true },
    rangeFormatting: { dynamicRegistration: true },
    rename: { dynamicRegistration: true, prepareSupport: true },
    codeAction: { dynamicRegistration: true, dataSupport: true },
    semanticTokens: {
      dynamicRegistration: true,
      requests: { range: true, full: { delta: true } },
      tokenTypes: [],
      tokenModifiers: [],
      formats: ["relative"],
    },
    publishDiagnostics: {
      relatedInformation: true,
      tagSupport: { valueSet: [1, 2] },
      versionSupport: true,
      codeDescriptionSupport: true,
      dataSupport: true,
    },
  },
  window: { workDoneProgress: true, showDocument: { support: true } },
  general: { positionEncodings: ["utf-16"] },
});

class LiveLspClient {
  constructor(adapter, rootPath) {
    this.adapter = adapter;
    this.rootPath = rootPath;
    this.notifications = [];
    this.registrations = [];
    this.appliedEdits = [];
    this.stderr = "";
  }

  configurationContext() {
    return configurationContext(this.rootPath, this.launch, this.session);
  }

  configuration(items) {
    return workspaceConfiguration(this.adapter, items, this.configurationContext());
  }

  async start() {
    const launch = await resolveAdapterServer(
      this.adapter,
      serverContext({ rootPath: this.rootPath }),
    );
    this.launch = launch;
    this.child = childProcess.spawn(launch.command, launch.args || [], {
      cwd: launch.cwd || this.rootPath,
      env: { ...process.env, ...(launch.env || {}) },
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", (chunk) => (this.stderr += chunk.toString()));
    this.connection = createMessageConnection(
      new StreamMessageReader(this.child.stdout),
      new StreamMessageWriter(this.child.stdin),
      {
        error: (message) => (this.stderr += `${message}\n`),
        warn: (message) => (this.stderr += `${message}\n`),
        info() {},
        log() {},
      },
    );
    this.connection.onNotification((method, params) => this.notifications.push({ method, params }));
    this.connection.onRequest("workspace/configuration", ({ items }) => this.configuration(items));
    this.connection.onRequest("client/registerCapability", ({ registrations }) => {
      this.registrations.push(...registrations);
      return null;
    });
    this.connection.onRequest("client/unregisterCapability", ({ unregistrations = [] }) => {
      const ids = new Set(unregistrations.map(({ id }) => id));
      this.registrations = this.registrations.filter(({ id }) => !ids.has(id));
      return null;
    });
    this.connection.onRequest("workspace/workspaceFolders", () => this.workspaceFolders);
    this.connection.onRequest("workspace/applyEdit", ({ label, edit }) => {
      this.appliedEdits.push({ label, edit });
      return { applied: true };
    });
    this.connection.onRequest("window/workDoneProgress/create", () => null);
    this.connection.onRequest("window/showDocument", () => ({ success: true }));
    this.connection.listen();

    const rootUri = pathToFileURL(this.rootPath).href;
    this.workspaceFolders = [{ uri: rootUri, name: path.basename(this.rootPath) }];
    this.initializeResult = await this.request("initialize", {
      processId: process.pid,
      clientInfo: {
        name: "Lumine adapter integration specs",
        version: "1.0.0",
      },
      rootUri,
      workspaceFolders: this.workspaceFolders,
      capabilities: capabilities(),
      initializationOptions: await this.adapter.getInitializationOptions?.({
        rootPath: this.rootPath,
        rootUri,
      }),
    });
    this.connection.sendNotification("initialized", {});
    const settings = (await this.adapter.getSettings?.(this.configurationContext())) ?? {};
    this.connection.sendNotification("workspace/didChangeConfiguration", {
      settings,
    });
    return this.initializeResult;
  }

  request(method, params, timeout) {
    return withTimeout(
      this.connection.sendRequest(method, params),
      `${this.adapter.displayName} ${method}; stderr: ${this.stderr}`,
      timeout,
    );
  }

  notify(method, params) {
    return this.connection.sendNotification(method, params);
  }

  open(uri, languageId, text, version = 1) {
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version, text },
    });
  }

  change(uri, text, version = 2) {
    this.notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
  }

  closeDocument(uri) {
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  messages(method) {
    return this.notifications.filter((message) => message.method === method);
  }

  async waitFor(check, label, timeout = TIMEOUT_MS) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`${label} timed out; stderr: ${this.stderr}`);
  }

  async stop() {
    if (!this.connection) return;
    try {
      await withTimeout(this.connection.sendRequest("shutdown"), "shutdown", 2000);
      this.connection.sendNotification("exit");
    } catch {
      this.child?.kill();
    }
    await Promise.race([
      new Promise((resolve) => this.child.once("exit", resolve)),
      new Promise((resolve) =>
        setTimeout(() => {
          this.child.kill();
          resolve();
        }, 1000),
      ),
    ]);
    this.connection.dispose();
  }
}

exports.LiveLspClient = LiveLspClient;

// Edit a fixture and refuse to carry on when the search text is not there.
// String#replace returns the subject untouched when it matches nothing, so a
// fixture that has drifted — or that git rewrote on the way to the worktree —
// leaves the document unchanged and the spec waits out its timeout for a
// revalidation the server had no reason to publish. Fail at the edit, where the
// reason is still legible.
exports.replaceOnce = (source, search, replacement = "") => {
  if (!source.includes(search)) {
    throw new Error(`Fixture does not contain ${JSON.stringify(search)}`);
  }
  return source.replace(search, replacement);
};

exports.fileUri = (filePath) => pathToFileURL(filePath).href;
exports.position = (line, character) => ({ line, character });
exports.positionParams = (uri, line, character) => ({
  textDocument: { uri },
  position: { line, character },
});
