// End-to-end test: a real VS Code (downloaded once into .vscode-test/, isolated profile) loads the
// extension, connects to the real MCP server, and the 11 tools (terminals included) are exercised over MCP STDIO.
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

  // ------------------------------------------------------------- terminals
  const win = process.platform === "win32";
  const cmd = win
    ? { fail: 'cmd /c "exit 3"', slow: "Start-Sleep -Seconds 3; echo done-late", hang: "Start-Sleep -Seconds 60", ask: "$x = Read-Host 'name'; echo \"hi $x\"" }
    : { fail: 'sh -c "exit 3"', slow: "sleep 3; echo done-late", hang: "sleep 60", ask: 'read x; echo "hi $x"' };

  await check("terminal tools are off by default (opt-in setting)", async () => {
    const r = await call("list_terminals");
    assert.equal(r.isError, true);
    assert.match(textOf(r), /TERMINAL_ACCESS_DENIED/);
  });

  await check('access "read" allows listing but not running', async () => {
    await host("terminalAccess", { value: "read" });
    await sleep(300);
    const list = await callJson("list_terminals");
    assert.equal(list.access, "read");
    const run = await call("run_in_terminal", { command: "echo nope" });
    assert.equal(run.isError, true);
    assert.match(textOf(run), /TERMINAL_ACCESS_DENIED/);
    await host("terminalAccess", { value: "readWrite" });
    await sleep(300);
  });

  let termId;
  await check("run_in_terminal: new OpenBot terminal, output and exit code 0", async () => {
    const r = await callJson("run_in_terminal", { command: "echo bridge-e2e-ok", waitSeconds: 30 });
    assert.equal(r.created, true);
    assert.equal(r.terminalName, "OpenBot");
    assert.equal(r.captured, true, `shell integration active: ${JSON.stringify(r)}`);
    assert.equal(r.status, "finished");
    assert.equal(r.exitCode, 0);
    assert.match(r.output, /bridge-e2e-ok/);
    assert.ok(!/\x1b/.test(r.output), "no escape sequences in output");
    termId = r.terminalId;
  });

  await check("run_in_terminal reuses the idle terminal and reports a failing exit code", async () => {
    const r = await callJson("run_in_terminal", { command: cmd.fail, waitSeconds: 30 });
    assert.equal(r.created, false);
    assert.equal(r.terminalId, termId);
    // PowerShell's shell integration only reports success (0) or failure (1); bash/zsh report the real code.
    assert.equal(r.exitCode, win ? 1 : 3);
  });

  let slowId;
  await check("long command: running status, TERMINAL_BUSY guard, then read_terminal waits for the end", async () => {
    const r = await callJson("run_in_terminal", { command: cmd.slow, waitSeconds: 0.5 });
    assert.equal(r.status, "running");
    slowId = r.executionId;
    const busy = await call("run_in_terminal", { command: "echo x", terminalId: termId });
    assert.equal(busy.isError, true);
    assert.match(textOf(busy), /TERMINAL_BUSY/);
    const done = await callJson("read_terminal", { executionId: slowId, waitSeconds: 20 });
    assert.equal(done.status, "finished");
    assert.equal(done.exitCode, 0);
    assert.match(done.output, /done-late/);
  });

  await check("send_terminal_input answers a prompt", async () => {
    const r = await callJson("run_in_terminal", { command: cmd.ask, terminalId: termId, waitSeconds: 1.5 });
    assert.equal(r.status, "running");
    await callJson("send_terminal_input", { terminalId: termId, text: "frank" });
    const done = await callJson("read_terminal", { executionId: r.executionId, waitSeconds: 15 });
    assert.equal(done.status, "finished");
    assert.match(done.output, /hi frank/);
  });

  await check("send_terminal_input ctrl+c stops a hanging command", async () => {
    const r = await callJson("run_in_terminal", { command: cmd.hang, terminalId: termId, waitSeconds: 1 });
    assert.equal(r.status, "running");
    await callJson("send_terminal_input", { terminalId: termId, key: "ctrl+c" });
    const done = await callJson("read_terminal", { executionId: r.executionId, waitSeconds: 15 });
    assert.equal(done.status, "finished");
  });

  await check("commands the user types are recorded too (read_terminal active)", async () => {
    await host("userTypes", { text: "echo typed-by-user" });
    const end = Date.now() + 20000;
    let last;
    for (;;) {
      const r = await callJson("read_terminal", { terminalId: "active", last: 1, waitSeconds: 5 });
      last = r.executions[0];
      if (last?.commandLine.includes("typed-by-user") && last.status === "finished") break;
      if (Date.now() > end) throw new Error(`user command not recorded: ${JSON.stringify(last)}`);
      await sleep(250);
    }
    assert.equal(last.source, "user");
    assert.match(last.output, /typed-by-user/);
    const hist = await callJson("read_terminal", { terminalId: termId, last: 10 });
    assert.ok(hist.executions.length >= 6, `history kept: ${hist.executions.length}`);
  });

  await check("list_terminals shows the agent terminal with shell integration", async () => {
    const r = await callJson("list_terminals");
    const t = r.terminals.find((x) => x.terminalId === termId);
    assert.ok(t, JSON.stringify(r));
    assert.equal(t.createdByAgent, true);
    assert.equal(t.shellIntegration, true);
    assert.equal(t.busy, false);
    assert.equal(r.activeTerminalId, termId);
  });

  await host("disposeTerminals");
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
