const { resolveAdapterServer, serverContext } = require("./helpers/server-context");
const main = require("../lib/main");
const { managedServer, stdioServer } = require("../lib/server");
const resolveServerWithContext = (context, configuredPath) => {
  lumine.config.set(stdioServer.configuredPathKey, configuredPath);
  return resolveAdapterServer({ stdioServer }, context);
};
const resolveServer = (configuredPath, managedServer = null) =>
  resolveServerWithContext(serverContext({ rootPath: __dirname, managedServer }), configuredPath);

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
    expect(launch).toEqual(
      jasmine.objectContaining({
        command: process.execPath,
        args: ["--stdio"],
        cwd: __dirname,
        transport: "stdio",
      }),
    );
  });

  it("launches the exact bundled server through Electron's Node runtime", async () => {
    const launch = await resolveServer("");
    const bundled = require.resolve("dockerfile-language-server-nodejs/lib/server.js");
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual([bundled, "--stdio"]);
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBe("1");
    const metadata = require("dockerfile-language-server-nodejs/package.json");
    expect(metadata.version).toBe("0.15.0");
    expect(metadata.dependencies["dockerfile-language-service"]).toBe("0.16.1");
  });

  it("prefers a managed install over the bundled server", async () => {
    const managed = {
      modulePath: require.resolve("./helpers/server-context"),
      version: "9.9.9",
    };
    const launch = await resolveServer("", managed);
    expect(launch.args).toEqual([managed.modulePath, "--stdio"]);
    // Reported in the session details, so which copy is running is visible.
    expect(launch.version).toBe("9.9.9");
    expect((await resolveServer(process.execPath, managed)).command).toBe(process.execPath);
  });

  it("declares the bundled floor so uninstall falls back", () => {
    // The dependency is always present, so removing the managed copy returns to
    // a working server rather than to none.
    expect(managedServer.source).toBe("npm");
    expect(managedServer.bundled).toBe(true);
    expect(managedServer.module).toBe(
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
    expect(adapter.id).toBe("ide-dockerfile");
    expect(adapter.displayName).toBe("Dockerfile Language Server");
    expect(adapter.grammarScopes).toEqual(["source.dockerfile"]);
    expect(adapter.sessionScope).toBe("project-root");
    expect(adapter.settingsKeyPaths).toEqual(["ide-dockerfile"]);
    expect(adapter.stdioServer.configuredPathKey).toBe("ide-dockerfile.serverPath");
    expect(adapter.stdioServer.allowShellWrapper).toBe(true);
    expect(adapter.restartKeyPaths).toBeUndefined();
    const launch = await resolveAdapterServer(adapter, serverContext({ rootPath: __dirname }));
    expect(launch.cwd).toBe(__dirname);
    expect(launch.transport).toBe("stdio");
  });

  it("keeps server settings in one canonical Docker configuration tree", () => {
    lumine.config.set("ide-dockerfile.formatter.ignoreMultilineInstructions", true);
    const all = adapter.getSettings();
    expect(all.docker.languageserver.formatter.ignoreMultilineInstructions).toBe(true);
    expect(adapter.getWorkspaceConfiguration).toBeUndefined();
  });

  it("transcribes every diagnostic severity", () => {
    lumine.config.set("ide-dockerfile.diagnostics.deprecatedMaintainer", "error");
    lumine.config.set("ide-dockerfile.diagnostics.instructionCasing", "ignore");
    const diagnostics = adapter.getSettings().docker.languageserver.diagnostics;
    expect(Object.keys(diagnostics)).toEqual([
      "deprecatedMaintainer",
      "directiveCasing",
      "emptyContinuationLine",
      "instructionCasing",
      "instructionCmdMultiple",
      "instructionEntrypointMultiple",
      "instructionHealthcheckMultiple",
      "instructionJSONInSingleQuotes",
    ]);
    expect(diagnostics.deprecatedMaintainer).toBe("error");
    expect(diagnostics.instructionCasing).toBe("ignore");
  });

  it("maps the diagnostics feature switch to ignored server checks", () => {
    lumine.config.set("ide-dockerfile.features.diagnostics", false);
    expect(
      Object.values(adapter.getSettings().docker.languageserver.diagnostics).every(
        (severity) => severity === "ignore",
      ),
    ).toBe(true);
  });

  it("preserves a grammar-scoped diagnostics override", () => {
    lumine.config.set("ide-dockerfile.features.diagnostics", false);
    lumine.config.set("ide-dockerfile.features.diagnostics", true, {
      scopeSelector: ".source.dockerfile",
    });
    expect(adapter.getSettings().docker.languageserver.diagnostics.directiveCasing).toBe("warning");
  });

  it("declares switches for exactly the shared capabilities the server advertises", () => {
    expect(Object.keys(require("../package.json").configSchema.features.properties)).toEqual(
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
    visit({ properties: require("../package.json").configSchema });
    expect(missing).toEqual([]);
  });
});

describe("ide-dockerfile feature contracts", () => {
  const definitions = require("../package.json").configSchema.features.properties;

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-dockerfile");
  });

  afterEach(async () => {
    for (const feature of FEATURES) lumine.config.unset(`ide-dockerfile.features.${feature}`);
    await lumine.packages.deactivatePackage("ide-dockerfile");
  });

  for (const feature of FEATURES) {
    it(`exposes ${feature} as an independent enabled-by-default switch`, () => {
      expect(definitions[feature].type).toBe("boolean");
      expect(definitions[feature].default).toBe(true);
      const keyPath = `ide-dockerfile.features.${feature}`;
      expect(lumine.config.get(keyPath)).toBe(true);
      lumine.config.set(keyPath, false);
      expect(lumine.config.get(keyPath)).toBe(false);
    });
  }
});

describe("ide-dockerfile shared server resolution", () => {
  afterEach(() => lumine.config.unset(stdioServer.configuredPathKey));

  it("uses the configured server without reading an invalid managed installation", async () => {
    const getManagedServer = jasmine
      .createSpy("getManagedServer")
      .and.throwError("The managed installation is corrupt.");
    const context = serverContext({ rootPath: __dirname, getManagedServer });
    const launch = await resolveServerWithContext(context, process.execPath);
    expect(launch.command).toBe(process.execPath);
    expect(launch.version).toBeUndefined();
    expect(getManagedServer).not.toHaveBeenCalled();
  });

  it("reports an invalid managed installation before considering the bundled server", async () => {
    const getManagedServer = jasmine
      .createSpy("getManagedServer")
      .and.throwError("The managed installation is corrupt.");
    const context = serverContext({ rootPath: __dirname, getManagedServer });
    await expectAsync(resolveServerWithContext(context, "")).toBeRejectedWithError(
      "The managed installation is corrupt.",
    );
    expect(getManagedServer).toHaveBeenCalledOnceWith();
  });

  it("preserves an unavailable selection as null", async () => {
    const resolver = { select: jasmine.createSpy("select").and.resolveTo(null) };
    expect(await resolveServerWithContext({ rootPath: __dirname, resolver }, "")).toBeNull();
  });
});
