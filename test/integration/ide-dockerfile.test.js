const { describe, afterEach, it, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const { resolveAdapterServer, serverContext } = require("../../spec/helpers/server-context");
const main = require("../../lib/main");
const { managedServer, stdioServer } = require("../../lib/server");
const resolveServerWithContext = (context, configuredPath) => {
  lumine.config.set(stdioServer.configuredPathKey, configuredPath);
  return resolveAdapterServer({ stdioServer }, context);
};
const resolveServer = (configuredPath, managedServer = null) =>
  resolveServerWithContext(
    serverContext({ rootPath: specDirectory, managedServer }),
    configuredPath,
  );

const FEATURES = [
  "diagnostics",
  "autocomplete",
  "hover",
  "signature",
  "definition",
  "symbols",
  "format",
  "rename",
  "codeActions",
  "semanticTokens",
];

const registerAdapter = (overrides = {}) => {
  let adapter;
  const service = {
    registerAdapter(registered) {
      adapter = registered;
      return { dispose() {} };
    },
    getSessions: () => [],
    restart: async () => {},
    ...overrides,
  };
  const disposable = main.consumeIde(service);
  return { adapter, disposable, service };
};

describe("ide-dockerfile server resolution", () => {
  afterEach(() => lumine.config.unset(stdioServer.configuredPathKey));

  it("uses a configured executable with stdio", async () => {
    const launch = await resolveServer(process.execPath);
    assert.ok(
      ((actual) =>
        actual != null &&
        isDeepStrictEqual(actual.command, process.execPath) &&
        isDeepStrictEqual(actual.args, ["--stdio"]) &&
        isDeepStrictEqual(actual.cwd, specDirectory) &&
        isDeepStrictEqual(actual.transport, "stdio"))(launch),
    );
  });

  it("launches the exact bundled server through Electron's Node runtime", async () => {
    const launch = await resolveServer("");
    const bundled = require.resolve("dockerfile-language-server-nodejs/lib/server.js");
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, [bundled, "--stdio"]);
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
    const metadata = require("dockerfile-language-server-nodejs/package.json");
    assert.equal(metadata.version, "0.15.0");
    assert.equal(metadata.dependencies["dockerfile-language-service"], "0.16.1");
  });

  it("prefers a managed install over the bundled server", async () => {
    const managed = {
      modulePath: require.resolve("../../spec/helpers/server-context"),
      version: "9.9.9",
    };
    const launch = await resolveServer("", managed);
    assert.deepEqual(launch.args, [managed.modulePath, "--stdio"]);
    // Reported in the session details, so which copy is running is visible.
    assert.equal(launch.version, "9.9.9");
    assert.equal((await resolveServer(process.execPath, managed)).command, process.execPath);
  });

  it("declares the bundled floor so uninstall falls back", () => {
    // The dependency is always present, so removing the managed copy returns to
    // a working server rather than to none.
    assert.equal(managedServer.source, "npm");
    assert.equal(managedServer.bundled, true);
    assert.equal(
      managedServer.module,
      "node_modules/dockerfile-language-server-nodejs/lib/server.js",
    );
  });
});

describe("ide-dockerfile adapter", () => {
  let adapter;
  let disposable;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-dockerfile");
    ({ adapter, disposable } = registerAdapter());
  });

  afterEach(async () => {
    disposable.dispose();
    await lumine.packages.deactivatePackage("ide-dockerfile");
  });

  it("registers the Dockerfile grammar as a project-scoped stdio server", async () => {
    assert.equal(adapter.id, "ide-dockerfile");
    assert.equal(adapter.displayName, "Dockerfile Language Server");
    assert.deepEqual(adapter.grammarScopes, ["source.dockerfile"]);
    assert.equal(adapter.sessionScope, "project-root");
    assert.deepEqual(adapter.settingsKeyPaths, ["ide-dockerfile"]);
    assert.equal(adapter.stdioServer.configuredPathKey, "ide-dockerfile.serverPath");
    assert.equal(adapter.stdioServer.allowShellWrapper, true);
    assert.equal(adapter.restartKeyPaths, undefined);
    const launch = await resolveAdapterServer(adapter, serverContext({ rootPath: specDirectory }));
    assert.equal(launch.cwd, specDirectory);
    assert.equal(launch.transport, "stdio");
  });

  it("keeps server settings in one canonical Docker configuration tree", () => {
    lumine.config.set("ide-dockerfile.formatter.ignoreMultilineInstructions", true);
    const all = adapter.getSettings();
    assert.equal(all.docker.languageserver.formatter.ignoreMultilineInstructions, true);
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });

  it("transcribes every diagnostic severity", () => {
    lumine.config.set("ide-dockerfile.diagnostics.deprecatedMaintainer", "error");
    lumine.config.set("ide-dockerfile.diagnostics.instructionCasing", "ignore");
    const diagnostics = adapter.getSettings().docker.languageserver.diagnostics;
    assert.deepEqual(Object.keys(diagnostics), [
      "deprecatedMaintainer",
      "directiveCasing",
      "emptyContinuationLine",
      "instructionCasing",
      "instructionCmdMultiple",
      "instructionEntrypointMultiple",
      "instructionHealthcheckMultiple",
      "instructionJSONInSingleQuotes",
    ]);
    assert.equal(diagnostics.deprecatedMaintainer, "error");
    assert.equal(diagnostics.instructionCasing, "ignore");
  });

  it("maps the diagnostics feature switch to ignored server checks", () => {
    lumine.config.set("ide-dockerfile.features.diagnostics", false);
    assert.equal(
      Object.values(adapter.getSettings().docker.languageserver.diagnostics).every(
        (severity) => severity === "ignore",
      ),
      true,
    );
  });

  it("preserves a grammar-scoped diagnostics override", () => {
    lumine.config.set("ide-dockerfile.features.diagnostics", false);
    lumine.config.set("ide-dockerfile.features.diagnostics", true, {
      scopeSelector: ".source.dockerfile",
    });
    assert.equal(
      adapter.getSettings().docker.languageserver.diagnostics.directiveCasing,
      "warning",
    );
  });

  it("declares switches for exactly the shared capabilities the server advertises", () => {
    assert.deepEqual(
      Object.keys(require("../../package.json").configSchema.features.properties),
      FEATURES,
    );
  });

  it("describes every titled configuration setting", () => {
    const missing = [];
    const visit = (value, keyPath = "") => {
      if (value?.title && !value.description) missing.push(keyPath);
      for (const [key, child] of Object.entries(value?.properties || {}))
        visit(child, keyPath ? `${keyPath}.${key}` : key);
    };
    visit({ properties: require("../../package.json").configSchema });
    assert.deepEqual(missing, []);
  });
});

describe("ide-dockerfile feature contracts", () => {
  const definitions = require("../../package.json").configSchema.features.properties;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-dockerfile");
  });

  afterEach(async () => {
    for (const feature of FEATURES) lumine.config.unset(`ide-dockerfile.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-dockerfile");
  });

  for (const feature of FEATURES) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      assert.equal(definitions[feature].type, "boolean");
      assert.equal(definitions[feature].default, true);
      const keyPath = `ide-dockerfile.features.${feature}`;
      assert.equal(lumine.config.get(keyPath), true);
      lumine.config.set(keyPath, false);
      assert.equal(lumine.config.get(keyPath), false);
    });
  }
});

describe("ide-dockerfile shared server resolution", () => {
  afterEach(() => lumine.config.unset(stdioServer.configuredPathKey));

  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    const launch = await resolveServerWithContext(context, process.execPath);
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.version, undefined);
    assert.equal(getManagedServer.mock.callCount(), 0);
  });

  it("reports an invalid managed installation before considering the bundled server", async () => {
    const getManagedServer = mock.fn(() => {
      throw new Error("The managed installation is corrupt.");
    });
    const context = serverContext({ rootPath: specDirectory, getManagedServer });
    await assert.rejects(resolveServerWithContext(context, ""), {
      message: "The managed installation is corrupt.",
    });
    assert.deepEqual(
      getManagedServer.mock.calls.map((call) => call.arguments),
      [[]],
    );
  });

  it("preserves an unavailable selection as null", async () => {
    const resolver = { select: mock.fn(async () => null) };
    assert.equal(await resolveServerWithContext({ rootPath: specDirectory, resolver }, ""), null);
  });
});
