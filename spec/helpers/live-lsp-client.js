const { resolveAdapterServer, serverContext } = require("./server-context");
const path = require("path");
const { pathToFileURL } = require("url");

const { LspTestClient } = require(
  path.join(lumine.packages.resolvePackagePath("ide"), "spec", "helpers", "live-lsp-client"),
);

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

class LiveLspClient extends LspTestClient {
  constructor(adapter, rootPath) {
    super(adapter, rootPath, { shutdownTimeout: 2000 });
    this.registrations = [];
    this.appliedEdits = [];
  }

  async start() {
    const launch = await resolveAdapterServer(
      this.adapter,
      serverContext({ rootPath: this.rootPath }),
    );
    this.connect(launch);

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
