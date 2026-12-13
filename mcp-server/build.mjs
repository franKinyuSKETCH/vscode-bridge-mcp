// Bundles the MCP server into a single self-contained ESM file: dist/index.js.
// No node_modules are needed at runtime.
import { build } from "esbuild";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/index.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  sourcemap: false,
  legalComments: "eof",
  // ws tries these optional native add-ons and falls back to pure JS.
  external: ["bufferutil", "utf-8-validate"],
  define: { __SERVER_VERSION__: JSON.stringify(pkg.version) },
  banner: {
    js: [
      "#!/usr/bin/env node",
      "import { createRequire as __bridgeCreateRequire } from 'node:module';",
      "const require = __bridgeCreateRequire(import.meta.url);",
    ].join("\n"),
  },
  logLevel: "info",
});
