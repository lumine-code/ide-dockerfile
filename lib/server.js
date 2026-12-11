const serverModule = "dockerfile-language-server-nodejs/lib/server.js";

exports.managedServer = {
  source: "npm",
  displayName: "Dockerfile Language Server",
  packages: ["dockerfile-language-server-nodejs"],
  module: `node_modules/${serverModule}`,
  bundled: true,
};

exports.stdioServer = {
  configuredPathKey: "ide-dockerfile.serverPath",
  bundledModule: () => require.resolve(serverModule),
  args: ["--stdio"],
  allowShellWrapper: true,
};
