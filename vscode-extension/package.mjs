// Builds and packages the extension into <repo>/dist/openbot-vscode-bridge-<version>.vsix.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
const outDir = join(here, "..", "dist");
const out = join(outDir, `${pkg.name}-${pkg.version}.vsix`);

// A stray file named "dist" (old vsce output) would block the folder.
try {
  if (statSync(outDir).isFile()) rmSync(outDir);
} catch {
  /* missing is fine */
}
mkdirSync(outDir, { recursive: true });

execFileSync(process.execPath, [join(here, "build.mjs")], { stdio: "inherit", cwd: here });

const vsce = join(dirname(createRequire(import.meta.url).resolve("@vscode/vsce/package.json")), "vsce");
execFileSync(
  process.execPath,
  [vsce, "package", "--no-dependencies", "--allow-missing-repository", "--skip-license", "-o", out],
  { stdio: "inherit", cwd: here },
);
console.log(`vsix: ${out}`);
