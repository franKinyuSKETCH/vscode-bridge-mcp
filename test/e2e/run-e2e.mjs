// End-to-end test: a real VS Code (downloaded once into .vscode-test/, isolated profile) loads the
// extension, connects to the real MCP server, and the 7 tools are exercised over MCP STDIO.
// Run with: npm run test:e2e   (opens a VS Code window for ~10-20 s)
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { runTests } from "@vscode/test-electron";
import { ROOT, freePort, jsonOf, sleep, startServer, tempDir, textOf } from "../helpers.mjs";

const port = await freePort();
const tmp = tempDir("vbm-e2e-");
const tokenDir = join(tmp.dir, "token");
const signals = join(tmp.dir, "signals");
const workspace = join(tmp.dir, "workspace");
for (const d of [tokenDir, signals, workspace]) mkdirSync(d, { recursive: true });
const SAMPLE_DISK = "line one\nline two\nline three\n";
writeFileSync(join(workspace, "sample.txt"), SAMPLE_DISK);

const srv = await startServer({ port, dir: tokenDir });
const results = [];
const check = async (name, fn) => {
  await fn();
  results.push(name);
  console.log(`  ok  ${name}`);
};

let cmdN = 0;
async function host(cmd, extra = {}) {
  const n = ++cmdN;
  writeFileSync(join(signals, `cmd-${n}.json`), JSON.stringify({ cmd, ...extra }));
  const ack = join(signals, `ack-${n}.json`);
  const end = Date.now() + 30000;
  while (!existsSync(ack)) {
    if (Date.now() > end) throw new Error(`extension host did not ack ${cmd}`);
    await sleep(50);
  }
  const res = JSON.parse(readFileSync(ack, "utf8"));
  if (!res.ok) throw new Error(`host ${cmd} failed: ${res.error}`);
  return res;
}

const call = (name, args = {}) => srv.client.callTool({ name, arguments: args });
const callJson = async (name, args) => {
  const r = await call(name, args);
  assert.ok(!r.isError, `${name} failed: ${textOf(r)}`);
  return jsonOf(r);
};
const readDoc = async (args) => {
  const r = await call("read_document", args);
  assert.ok(!r.isError, textOf(r));
  const [meta, ...rest] = textOf(r).split("\n-----\n");
  return { meta: JSON.parse(meta), text: rest.join("\n-----\n") };
};

async function driver() {
  // Wait for the window to connect.
  const end = Date.now() + 120000;
  for (;;) {
    const r = await call("get_context");
    if (!r.isError && existsSync(join(signals, "ready"))) break;
    if (Date.now() > end) throw new Error(`VS Code never connected: ${textOf(r)}`);
    await sleep(250);
  }
  console.log("VS Code connected, running checks:");

  await check("get_context: machine/remote metadata + workspace folder", async () => {
    const ctx = await callJson("get_context");
    assert.equal(ctx.windows.length, 1);
    const w = ctx.windows[0];
    assert.equal(w.machineName, hostname());
    assert.equal(w.remoteName, "local");
    assert.equal(w.workspaceFolders.length, 1);
    assert.equal(w.workspaceFolders[0].scheme, "file");
    assert.equal(ctx.window.machineName, hostname());
  });

  let untitled;
  await check("create_untitled", async () => {
    const r = await callJson("create_untitled", { content: "hello\nworld\n", language: "markdown" });
    untitled = r.document;
    assert.equal(untitled.isUntitled, true);
    assert.equal(untitled.languageId, "markdown");
    assert.match(untitled.uri, /^untitled:/);
  });

  await check("read_document by title (untitled, unsaved)", async () => {
    const { meta, text } = await readDoc({ title: untitled.label });
    assert.equal(text, "hello\nworld\n");
    assert.equal(meta.document.isUntitled, true);
  });

  await check("edit_document replace_range", async () => {
    const r = await callJson("edit_document", { uri: untitled.uri, mode: "replace_range", startLine: 2, text: "WORLD" });
    assert.equal(r.saved, false);
    assert.equal((await readDoc({ uri: untitled.uri })).text, "hello\nWORLD\n");
  });

  await check("edit_document insert_at_cursor + replace_selection (visible editor)", async () => {
    await callJson("edit_document", { uri: untitled.uri, mode: "insert_at_cursor", text: ">> " });
    const t = (await readDoc({ uri: untitled.uri })).text;
    assert.ok(t.includes(">> "), `insert landed: ${JSON.stringify(t)}`);
    await callJson("edit_document", { uri: untitled.uri, mode: "replace_selection", text: "" });
  });

  let beforeReplaceAll;
  await check("edit_document replace_all + expectedVersion guard", async () => {
    const { meta, text } = await readDoc({ uri: untitled.uri });
    beforeReplaceAll = text;
    const bad = await call("edit_document", { uri: untitled.uri, mode: "replace_all", text: "x", expectedVersion: meta.document.version - 1 });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /VERSION_MISMATCH/);
    await callJson("edit_document", { uri: untitled.uri, mode: "replace_all", text: "all new", expectedVersion: meta.document.version });
    assert.equal((await readDoc({ uri: untitled.uri })).text, "all new");
  });

  await check("Ctrl+Z (undo) reverts the MCP edit in one step", async () => {
    const r = await host("undo", { uri: untitled.uri });
    assert.equal(r.text, beforeReplaceAll);
    const { meta } = await readDoc({ uri: untitled.uri });
    assert.equal(meta.document.isUntitled, true);
  });

  const samplePath = join(workspace, "sample.txt");
  await check("open_file (absolute Windows/OS path) with selection", async () => {
    const r = await callJson("open_file", { path: samplePath, line: 1, column: 1, endLine: 1, endColumn: 5 });
    assert.equal(r.document.isUntitled, false);
    assert.deepEqual(r.selection.start, { line: 1, column: 1 });
    assert.deepEqual(r.selection.end, { line: 1, column: 5 });
    const ctx = await callJson("get_context");
    assert.equal(ctx.selections[0].text, "line");
  });

  await check("open_file relative path + NOT_FOUND error", async () => {
    await callJson("open_file", { path: "sample.txt" });
    const missing = await call("open_file", { path: "nope/missing.txt" });
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /NOT_FOUND/);
  });

  await check("edit a real file: buffer dirty, disk untouched (never saves)", async () => {
    const r = await callJson("edit_document", { path: "sample.txt", mode: "replace_range", startLine: 2, text: "EDITED" });
    assert.equal(r.document.isDirty, true);
    assert.equal((await readDoc({ path: samplePath, startLine: 2, endLine: 2 })).text, "EDITED");
    assert.equal(readFileSync(samplePath, "utf8"), SAMPLE_DISK);
  });

  await check("list_tabs shows the untitled and the file tab", async () => {
    const r = await callJson("list_tabs");
    const tabs = r.windows[0].groups.flatMap((g) => g.tabs);
    assert.ok(tabs.some((t) => t.uri === untitled.uri && t.isUntitled));
    assert.ok(tabs.some((t) => t.uri?.endsWith("/sample.txt") && t.isDirty));
  });

  await check("get_diagnostics (document / open / all + limit)", async () => {
    const doc = await callJson("get_diagnostics", { scope: "document", path: "sample.txt" });
    assert.equal(doc.counts.error, 1);
    assert.equal(doc.items[0].message, "e2e seeded error");
    assert.equal(doc.items[0].line, 2);
    const open = await callJson("get_diagnostics", { scope: "open", minSeverity: "error" });
    assert.ok(open.items.some((i) => i.source === "e2e"));
    const all = await callJson("get_diagnostics", { scope: "all", limit: 1 });
    assert.ok(all.returned <= 1);
  });

  await host("finish");
}

let failed = false;
try {
  const driving = driver();
  const vscodeRun = runTests({
    version: "stable",
    cachePath: join(ROOT, ".vscode-test"),
    extensionDevelopmentPath: join(ROOT, "vscode-extension"),
    extensionTestsPath: join(ROOT, "test", "e2e", "suite", "index.cjs"),
    launchArgs: [
      workspace,
      "--disable-extensions",
      "--disable-workspace-trust",
      "--skip-welcome",
      "--skip-release-notes",
      `--user-data-dir=${join(tmp.dir, "user-data")}`,
      `--extensions-dir=${join(tmp.dir, "extensions")}`,
    ],
    extensionTestsEnv: {
      VSCODE_BRIDGE_PORT: String(port),
      VSCODE_BRIDGE_DIR: tokenDir,
      E2E_SIGNAL_DIR: signals,
      E2E_WORKSPACE: workspace,
    },
  });
  // If VS Code dies early, stop waiting on the driver.
  await Promise.race([driving, vscodeRun.then(() => driving)]);
  await vscodeRun;
  console.log(`\nE2E PASS: ${results.length} checks`);
} catch (err) {
  failed = true;
  console.error(`\nE2E FAIL after ${results.length} checks:`, err);
} finally {
  await srv.close().catch(() => undefined);
  try {
    tmp.cleanup();
  } catch {
    /* VS Code may still hold the profile folder for a moment; the OS temp cleaner gets it */
  }
}
process.exit(failed ? 1 : 0);
