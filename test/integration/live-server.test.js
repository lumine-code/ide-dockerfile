const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const os = require("os");
const path = require("path");
const main = require("../../lib/main");
const {
  LiveLspClient,
  fileUri,
  position,
  replaceOnce,
} = require("../../spec/helpers/live-lsp-client");

const registerAdapter = () => {
  let adapter;
  const disposable = main.consumeIde({
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
  });
  return { adapter, disposable };
};

describe("ide-dockerfile bundled server", () => {
  let adapter, client, disposable, rootPath, source, uri;

  beforeEach(
    async () => {
      await lumine.packages.activatePackage("ide-dockerfile");
      ({ adapter, disposable } = registerAdapter());
      rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ide-dockerfile-live-"));
      const filePath = path.join(rootPath, "Dockerfile");
      source = fs.readFileSync(path.join(specDirectory, "fixtures", "drive", "Dockerfile"), "utf8");
      fs.writeFileSync(filePath, source);
      fs.writeFileSync(path.join(rootPath, "package.json"), "{}\n");
      uri = fileUri(filePath);
      client = new LiveLspClient(adapter, rootPath);
    },
    { timeout: 30000 },
  );

  afterEach(
    async () => {
      await client.stop();
      disposable.dispose();
      await fs.promises.rm(rootPath, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
      await lumine.packages.deactivatePackage("ide-dockerfile");
    },
    { timeout: 30000 },
  );

  it("advertises every Dockerfile protocol feature", { timeout: 30000 }, async () => {
    const { capabilities } = await client.start();
    assert.deepEqual(client.launch.args, [
      require.resolve("dockerfile-language-server-nodejs/lib/server.js"),
      "--stdio",
    ]);
    assert.equal(client.launch.cwd, rootPath);
    assert.equal(capabilities.textDocumentSync, 2);
    assert.equal(capabilities.completionProvider.resolveProvider, true);
    assert.deepEqual(capabilities.completionProvider.triggerCharacters, ["=", " ", "$", "-"]);
    assert.equal(capabilities.codeActionProvider, true);
    assert.equal(capabilities.documentFormattingProvider, true);
    assert.equal(capabilities.documentRangeFormattingProvider, true);
    assert.deepEqual(capabilities.documentOnTypeFormattingProvider, {
      firstTriggerCharacter: "\\",
      moreTriggerCharacter: ["`"],
    });
    assert.equal(capabilities.hoverProvider, true);
    assert.equal(capabilities.documentSymbolProvider, true);
    assert.equal(capabilities.documentHighlightProvider, true);
    assert.equal(capabilities.renameProvider.prepareProvider, true);
    assert.equal(capabilities.definitionProvider, true);
    assert.deepEqual(capabilities.signatureHelpProvider.triggerCharacters, [
      "-",
      "[",
      ",",
      " ",
      "=",
    ]);
    assert.equal(capabilities.documentLinkProvider.resolveProvider, true);
    assert.ok(capabilities.semanticTokensProvider.legend.tokenTypes.includes("variable"));
    assert.ok(capabilities.semanticTokensProvider.legend.tokenModifiers.includes("deprecated"));
    assert.equal(capabilities.foldingRangeProvider, true);
    assert.ok(
      capabilities.executeCommandProvider.commands.includes("docker.command.convertToUppercase"),
    );
  });

  it(
    "exercises every advertised feature and document lifecycle route",
    { timeout: 30000 },
    async () => {
      await client.start();
      client.open(uri, "dockerfile", source);
      const diagnostics = await client.waitFor(
        () => client.messages("textDocument/publishDiagnostics").at(-1)?.params.diagnostics,
        "initial diagnostics",
      );
      assert.deepEqual(
        diagnostics.map(({ code }) => code),
        [0, 45, 49],
      );
      assert.deepEqual(
        diagnostics.map(({ severity }) => severity),
        [2, 2, 2],
      );
      assert.deepEqual(diagnostics[1].tags, [2]);

      const completions = await client.request("textDocument/completion", {
        textDocument: { uri },
        position: position(6, 0),
        context: { triggerKind: 1 },
      });
      assert.ok(completions.map(({ data }) => data).includes("RUN"));
      const run = completions.find(({ data }) => data === "RUN");
      const resolvedCompletion = await client.request("completionItem/resolve", run);
      assert.ok(resolvedCompletion.documentation.value.includes("Execute any commands"));

      const hover = await client.request("textDocument/hover", {
        textDocument: { uri },
        position: position(0, 2),
      });
      assert.ok(hover.contents.value.includes("baseImage"));
      assert.ok(hover.contents.value.includes("Online documentation"));

      const symbols = await client.request("textDocument/documentSymbol", {
        textDocument: { uri },
      });
      assert.deepEqual(
        symbols.map(({ name }) => name),
        ["from", "MAINTAINER", "ARG", "ENV", "WORKDIR", "COPY", "RUN", "CMD"],
      );
      assert.equal(symbols[1].deprecated, true);

      const highlights = await client.request("textDocument/documentHighlight", {
        textDocument: { uri },
        position: position(3, 15),
      });
      assert.equal(highlights.length, 4);
      assert.deepEqual(
        highlights.map(({ kind }) => kind),
        [3, 3, 2, 2],
      );

      const definition = await client.request("textDocument/definition", {
        textDocument: { uri },
        position: position(3, 15),
      });
      assert.equal(definition.uri, uri);
      assert.deepEqual(definition.range.start, position(2, 4));

      const prepared = await client.request("textDocument/prepareRename", {
        textDocument: { uri },
        position: position(3, 15),
      });
      assert.deepEqual(prepared, { start: position(3, 14), end: position(3, 22) });
      const rename = await client.request("textDocument/rename", {
        textDocument: { uri },
        position: position(3, 15),
        newName: "ROOT",
      });
      assert.equal(rename.changes[uri].length, 4);
      assert.equal(
        rename.changes[uri].every(({ newText }) => newText === "ROOT"),
        true,
      );

      const formatting = await client.request("textDocument/formatting", {
        textDocument: { uri },
        options: { tabSize: 2, insertSpaces: true },
      });
      assert.deepEqual(formatting, [
        { range: { start: position(7, 0), end: position(7, 0) }, newText: "  " },
      ]);
      const rangeFormatting = await client.request("textDocument/rangeFormatting", {
        textDocument: { uri },
        range: { start: position(6, 0), end: position(7, 13) },
        options: { tabSize: 2, insertSpaces: true },
      });
      assert.deepEqual(rangeFormatting, formatting);
      const onType = await client.request("textDocument/onTypeFormatting", {
        textDocument: { uri },
        position: position(7, 0),
        ch: "\\",
        options: { tabSize: 2, insertSpaces: true },
      });
      assert.deepEqual(onType, []);

      const signature = await client.request("textDocument/signatureHelp", {
        textDocument: { uri },
        position: position(8, 6),
        context: { triggerKind: 1, isRetrigger: false },
      });
      assert.equal(signature.signatures.length, 2);
      assert.ok(signature.signatures[0].label.includes("executable"));

      const links = await client.request("textDocument/documentLink", {
        textDocument: { uri },
      });
      assert.equal(links.length, 1);
      const resolvedLink = await client.request("documentLink/resolve", links[0]);
      assert.ok(resolvedLink.target.includes("hub.docker.com"));

      const semantic = await client.request("textDocument/semanticTokens/full", {
        textDocument: { uri },
      });
      assert.ok(semantic.data.length > 100);
      const folding = await client.request("textDocument/foldingRange", {
        textDocument: { uri },
      });
      assert.deepEqual(folding, [
        { startLine: 6, endLine: 7, startCharacter: 16, endCharacter: 13 },
      ]);

      const actions = await client.request("textDocument/codeAction", {
        textDocument: { uri },
        range: diagnostics[0].range,
        context: { diagnostics },
      });
      assert.equal(actions[0].command, "docker.command.convertToUppercase");
      await client.request("workspace/executeCommand", {
        command: actions[0].command,
        arguments: actions[0].arguments,
      });
      await client.waitFor(() => client.appliedEdits.length, "workspace edit after command");
      assert.equal(client.appliedEdits.length, 1);
      assert.equal(client.appliedEdits[0].edit.documentChanges[0].edits[0].newText, "FROM");

      let fixed = replaceOnce(source, "from", "FROM");
      fixed = replaceOnce(fixed, "MAINTAINER Example <example@example.com>\n");
      fixed = replaceOnce(fixed, "CMD ['sh']", 'CMD ["sh"]');
      client.change(uri, fixed);
      await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .find(({ params }) => params.uri === uri && params.diagnostics.length === 0),
        "cleared diagnostics after didChange",
      );
      client.closeDocument(uri);
    },
  );

  it("applies live diagnostic and formatter configuration", { timeout: 30000 }, async () => {
    lumine.config.set("ide-dockerfile.diagnostics.instructionCasing", "error");
    lumine.config.set("ide-dockerfile.formatter.ignoreMultilineInstructions", true);
    await client.start();
    client.open(uri, "dockerfile", source);
    const diagnostics = await client.waitFor(
      () => client.messages("textDocument/publishDiagnostics").at(-1)?.params.diagnostics,
      "configured diagnostics",
    );
    assert.equal(diagnostics[0].severity, 1);
    assert.deepEqual(
      await client.request("textDocument/formatting", {
        textDocument: { uri },
        options: { tabSize: 2, insertSpaces: true },
      }),
      [],
    );

    lumine.config.set("ide-dockerfile.features.diagnostics", false);
    client.notify("workspace/didChangeConfiguration", {
      settings: adapter.getSettings(),
    });
    await client.waitFor(
      () =>
        client
          .messages("textDocument/publishDiagnostics")
          .find(({ params }) => params.uri === uri && params.diagnostics.length === 0),
      "disabled diagnostics",
    );
  });
});
