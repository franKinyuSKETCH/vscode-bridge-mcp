// Checks the packaged .vsix (run `npm run package` first; `npm test` does it for you).
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { ROOT } from "./helpers.mjs";

/** Minimal zip reader: central directory -> {name -> () => Buffer}. */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, "zip end-of-central-directory found");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, "central directory entry");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    entries.set(name, () => {
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const data = buf.subarray(start, start + compSize);
      return method === 0 ? data : inflateRawSync(data);
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

test(".vsix is produced and contains only the bundled extension", () => {
  const dist = join(ROOT, "dist");
  const { version } = JSON.parse(readFileSync(join(ROOT, "vscode-extension", "package.json"), "utf8"));
  const name = `openbot-vscode-bridge-${version}.vsix`;
  assert.ok(readdirSync(dist).includes(name), `${name} in ${dist}`);
  const file = join(dist, name);
  assert.ok(statSync(file).size < 2 * 1024 * 1024, ".vsix stays small");

  const zip = readZip(readFileSync(file));
  const names = [...zip.keys()];
  assert.ok(names.includes("extension.vsixmanifest"));
  assert.ok(names.includes("extension/package.json"));
  assert.ok(names.includes("extension/dist/extension.js"));
  assert.ok(!names.some((n) => n.startsWith("extension/src/")), "no TypeScript sources");
  assert.ok(!names.some((n) => n.includes("node_modules/")), "no node_modules (ws is bundled)");

  const pkg = JSON.parse(zip.get("extension/package.json")().toString("utf8"));
  assert.deepEqual(pkg.extensionKind, ["ui"], "runs on the UI side so Remote-WSL windows reach the local bridge");
  assert.ok(pkg.activationEvents.includes("onStartupFinished"));
  assert.equal(pkg.main, "./dist/extension.js");
  const access = pkg.contributes.configuration.properties["openbotBridge.terminal.access"];
  assert.equal(access.default, "off", "terminal access is opt-in");
  assert.equal(access.scope, "application", "a workspace cannot turn terminal access on");

  const js = zip.get("extension/dist/extension.js")().toString("utf8");
  assert.ok(!/require\(["']ws["']\)/.test(js), "ws is bundled, not required at runtime");
  assert.ok(!/C:\\\\Users\\\\franK|E:\\\\ROBOTS/i.test(js), "no machine-specific paths");
});

test("mcp-server bundle is a single self-contained file", () => {
  const js = readFileSync(join(ROOT, "mcp-server", "dist", "index.js"), "utf8");
  assert.ok(js.startsWith("#!/usr/bin/env node"));
  assert.ok(!/^import\s[^\n]*from\s*["'](@modelcontextprotocol|ws|zod)/m.test(js), "deps are bundled (no bare imports)");
  assert.ok(!/C:\\\\Users\\\\franK|E:\\\\ROBOTS/i.test(js), "no machine-specific paths");
});
