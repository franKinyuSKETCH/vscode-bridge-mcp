// Bundles the extension (and its ws dependency) into dist/extension.js.
import { build } from "esbuild";

await build({
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  minify: true,
  sourcemap: false,
  legalComments: "eof",
  // vscode is provided by the host; the two ws add-ons are optional.
  external: ["vscode", "bufferutil", "utf-8-validate"],
  logLevel: "info",
});
