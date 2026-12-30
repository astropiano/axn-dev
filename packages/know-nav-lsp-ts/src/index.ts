import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { CodeNavigator } from "@axn-dev/core";
import { makeLspNavigator } from "@axn-dev/nav-lsp-core";

/**
 * Code navigator "lsp-ts" — callers, callees, implementations and references
 * for TypeScript/JavaScript over typescript-language-server (stdio).
 *
 * The server ships as a dependency, so the navigator works in npm-global
 * installs without anything on PATH. Priority -10 keeps ripwire the default
 * where both serve a file; reach this engine explicitly via
 * `know find … --then <query> --engine lsp`.
 */
function serverCli(): string {
  const require = createRequire(import.meta.url);
  const pkgJson = require.resolve("typescript-language-server/package.json");
  return join(dirname(pkgJson), "lib", "cli.mjs");
}

export const navigator: CodeNavigator = makeLspNavigator({
  name: "lsp-ts",
  command: () => [process.execPath, serverCli(), "--stdio"],
  rootMarkers: ["pnpm-workspace.yaml", ".git", "tsconfig.json", "jsconfig.json", "package.json"],
  languageIds: {
    ".ts": "typescript",
    ".tsx": "typescriptreact",
    ".js": "javascript",
    ".jsx": "javascriptreact",
  },
  warmupMs: 2500,
  retryWaitMs: 2500,
});

export default navigator;
