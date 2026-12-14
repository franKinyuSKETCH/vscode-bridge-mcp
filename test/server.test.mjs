import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { after, before, describe, test } from "node:test";
import {
  NEVER,
  TOKEN_HEADER,
  fakeWindow,
  freePort,
  jsonOf,
  readToken,
  sleep,
  startServer,
  tempDir,
  textOf,
  tryUpgrade,
} from "./helpers.mjs";

const EXPECTED_TOOLS = [
  "create_untitled",
  "edit_document",
  "get_context",
  "get_diagnostics",
  "list_tabs",
  "list_terminals",
  "open_file",
  "read_document",
  "read_terminal",
  "run_in_terminal",
  "send_terminal_input",
];

describe("vscode-bridge-mcp server", () => {
  let port;
  let tmp;
  let srv;
  let token;

  before(async () => {
    port = await freePort();
    tmp = tempDir();
    srv = await startServer({ port, dir: tmp.dir, env: { VSCODE_BRIDGE_TIMEOUT_MS: "1500" } });
    token = readToken(tmp.dir);
  });

  after(async () => {
    await srv?.close();
    tmp?.cleanup();
  });

  test("MCP over STDIO: initialize and exactly the 11 tools", async () => {
    assert.equal(srv.client.getServerVersion()?.name, "vscode-bridge-mcp");
    const { tools } = await srv.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), EXPECTED_TOOLS);
    for (const t of tools) {
      assert.equal(t.inputSchema.type, "object", `${t.name} has an object schema`);
      assert.ok(t.description && t.description.length < 600, `${t.name} has a short description`);
    }
  });

  test("token file is created with 64 hex chars", () => {
    assert.match(token, /^[a-f0-9]{64}$/);
  });

  test("friendly error when no VS Code window is connected", async () => {
    const res = await srv.client.callTool({ name: "get_context", arguments: {} });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /NO_WINDOW/);
    assert.match(textOf(res), /No VS Code window is connected/);
  });

  test("rejects WebSocket upgrade without token (401)", async () => {
    assert.equal(await tryUpgrade(port, {}), 401);
  });

  test("rejects WebSocket upgrade with a wrong token (401)", async () => {
    assert.equal(await tryUpgrade(port, { [TOKEN_HEADER]: "0".repeat(64) }), 401);
  });

  test("rejects WebSocket upgrade carrying an Origin header, even with a valid token (403)", async () => {
    assert.equal(await tryUpgrade(port, { [TOKEN_HEADER]: token, Origin: "https://evil.example" }), 403);
    assert.equal(await tryUpgrade(port, { [TOKEN_HEADER]: token, Origin: "null" }), 403);
  });

  test("rejects a non-loopback Host header (DNS rebinding guard, 403)", async () => {
    assert.equal(await tryUpgrade(port, { [TOKEN_HEADER]: token, Host: `evil.example:${port}` }), 403);
  });

  test("accepts a valid token (101)", async () => {
    assert.equal(await tryUpgrade(port, { [TOKEN_HEADER]: token }), 101);
  });

  test("plain HTTP gets 404 and nothing else", async () => {
    const status = await new Promise((resolve) => {
      http.get({ host: "127.0.0.1", port, path: "/" }, (res) => (res.resume(), resolve(res.statusCode))).on("error", () => resolve(-1));
    });
    assert.equal(status, 404);
  });

  test("listens only on 127.0.0.1 (not reachable on a LAN address)", async (t) => {
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((i) => i && i.family === "IPv4" && !i.internal);
    if (!lan) return t.skip("no non-loopback IPv4 address on this machine");
    const reached = await new Promise((resolve) => {
      const s = net.connect({ host: lan.address, port, timeout: 1500 });
      s.once("connect", () => (s.destroy(), resolve(true)));
      s.once("error", () => resolve(false));
      s.once("timeout", () => (s.destroy(), resolve(false)));
    });
    assert.equal(reached, false, `port ${port} must not answer on ${lan.address}`);
  });

  test("multi-window routing: focused window by default, explicit windowId, most recently focused fallback", async () => {
    const echo = (id) => async (method) => ({ from: id, method });
    const a = await fakeWindow({ port, token, windowId: "win-a", focused: false, handler: echo("win-a") });
    const b = await fakeWindow({ port, token, windowId: "win-b", focused: true, handler: echo("win-b") });
    try {
      let r = jsonOf(await srv.client.callTool({ name: "get_context", arguments: {} }));
      assert.equal(r.from, "win-b", "focused window wins");
      assert.equal(r.windowId, "win-b");
      assert.equal(r.windows.length, 2);

      r = jsonOf(await srv.client.callTool({ name: "get_context", arguments: { windowId: "win-a" } }));
      assert.equal(r.from, "win-a", "explicit windowId wins");

      // Focus moves to A.
      b.setFocused(false);
      await sleep(30);
      a.setFocused(true);
      await sleep(150);
      r = jsonOf(await srv.client.callTool({ name: "get_context", arguments: {} }));
      assert.equal(r.from, "win-a", "newly focused window wins");

      // Nobody focused (user is in another app): most recently focused wins.
      a.setFocused(false);
      await sleep(150);
      r = jsonOf(await srv.client.callTool({ name: "get_context", arguments: {} }));
      assert.equal(r.from, "win-a", "most recently focused window wins");

      const unknown = await srv.client.callTool({ name: "get_context", arguments: { windowId: "nope" } });
      assert.equal(unknown.isError, true);
      assert.match(textOf(unknown), /UNKNOWN_WINDOW/);
      assert.match(textOf(unknown), /win-a/);

      // list_tabs without windowId asks every window.
      const tabs = jsonOf(await srv.client.callTool({ name: "list_tabs", arguments: {} }));
      assert.deepEqual(tabs.windows.map((w) => w.from).sort(), ["win-a", "win-b"]);
      assert.ok(tabs.windows.every((w) => w.machineName === "TESTPC" && w.remoteName === "local"));

      // A closes: B takes over.
      await a.close();
      await sleep(100);
      r = jsonOf(await srv.client.callTool({ name: "get_context", arguments: {} }));
      assert.equal(r.from, "win-b");
    } finally {
      await a.close().catch(() => undefined);
      await b.close().catch(() => undefined);
    }
  });

  test("remote (WSL) metadata is exposed in window summaries", async () => {
    const w = await fakeWindow({
      port,
      token,
      windowId: "win-wsl",
      focused: true,
      extra: { remoteName: "wsl", remoteAuthority: "wsl+archlinux" },
      handler: async () => ({ ok: true }),
    });
    try {
      const r = jsonOf(await srv.client.callTool({ name: "get_context", arguments: {} }));
      const me = r.windows.find((x) => x.windowId === "win-wsl");
      assert.equal(me.remoteName, "wsl");
      assert.equal(me.remoteAuthority, "wsl+archlinux");
      assert.equal(me.machineName, "TESTPC");
    } finally {
      await w.close();
    }
  });

  test("errors from VS Code are returned as MCP tool errors", async () => {
    const w = await fakeWindow({
      port,
      token,
      windowId: "win-err",
      focused: true,
      handler: async () => {
        throw Object.assign(new Error('"x.ts" is not open in this VS Code window.'), { code: "NOT_OPEN" });
      },
    });
    try {
      const res = await srv.client.callTool({ name: "read_document", arguments: { path: "x.ts" } });
      assert.equal(res.isError, true);
      assert.match(textOf(res), /NOT_OPEN/);
    } finally {
      await w.close();
    }
  });

  test("read_document returns metadata then the raw text", async () => {
    const w = await fakeWindow({
      port,
      token,
      windowId: "win-read",
      focused: true,
      handler: async (method, params) => {
        assert.equal(method, "read_document");
        assert.equal(params.title, "Untitled-1");
        return { document: { uri: "untitled:Untitled-1", isUntitled: true }, startLine: 1, endLine: 2, text: "hello\nworld" };
      },
    });
    try {
      const text = textOf(await srv.client.callTool({ name: "read_document", arguments: { title: "Untitled-1" } }));
      const [meta, body] = text.split("\n-----\n");
      assert.equal(JSON.parse(meta).document.uri, "untitled:Untitled-1");
      assert.equal(body, "hello\nworld");
    } finally {
      await w.close();
    }
  });

  test("a window that never answers produces a TIMEOUT error", async () => {
    const w = await fakeWindow({ port, token, windowId: "win-slow", focused: true, handler: async () => NEVER });
    try {
      const res = await srv.client.callTool({ name: "get_context", arguments: {} });
      assert.equal(res.isError, true);
      assert.match(textOf(res), /TIMEOUT/);
    } finally {
      await w.close();
    }
  });

  test("terminal tools forward their params and get a longer timeout from waitSeconds", async () => {
    const seen = [];
    const w = await fakeWindow({
      port,
      token,
      windowId: "win-term",
      focused: true,
      handler: async (method, params) => {
        seen.push({ method, params });
        // Slower than VSCODE_BRIDGE_TIMEOUT_MS (1500) but inside waitSeconds + margin.
        if (method === "run_in_terminal") await sleep(2500);
        return { executionId: "x-1", status: "finished", exitCode: 0, output: "hi" };
      },
    });
    try {
      const run = await srv.client.callTool({ name: "run_in_terminal", arguments: { command: "echo hi", waitSeconds: 5 } });
      assert.notEqual(run.isError, true, textOf(run));
      const r = jsonOf(run);
      assert.equal(r.windowId, "win-term");
      assert.equal(r.output, "hi");
      assert.equal(r.exitCode, 0);
      assert.deepEqual(seen[0], { method: "run_in_terminal", params: { command: "echo hi", waitSeconds: 5 } });

      await srv.client.callTool({ name: "read_terminal", arguments: { executionId: "x-1", waitSeconds: 1 } });
      assert.deepEqual(seen[1], { method: "read_terminal", params: { executionId: "x-1", waitSeconds: 1 } });

      await srv.client.callTool({ name: "send_terminal_input", arguments: { terminalId: "t-1", key: "ctrl+c" } });
      assert.deepEqual(seen[2], { method: "send_terminal_input", params: { terminalId: "t-1", key: "ctrl+c" } });

      const bad = await srv.client.callTool({ name: "send_terminal_input", arguments: { key: "alt+f4" } });
      assert.equal(bad.isError, true, "unknown keys are rejected by the schema");
      assert.equal(seen.length, 3);
    } finally {
      await w.close();
    }
  });

  test("terminal access errors from VS Code come back as tool errors", async () => {
    const w = await fakeWindow({
      port,
      token,
      windowId: "win-term-off",
      focused: true,
      handler: async () => {
        throw Object.assign(new Error('setting openbotBridge.terminal.access is "off"'), { code: "TERMINAL_ACCESS_DENIED" });
      },
    });
    try {
      const res = await srv.client.callTool({ name: "list_terminals", arguments: {} });
      assert.equal(res.isError, true);
      assert.match(textOf(res), /TERMINAL_ACCESS_DENIED/);
    } finally {
      await w.close();
    }
  });

  test("a reconnect with the same windowId replaces the old connection", async () => {
    const first = await fakeWindow({ port, token, windowId: "win-dup", focused: true, handler: async () => ({ v: 1 }) });
    const second = await fakeWindow({ port, token, windowId: "win-dup", focused: true, handler: async () => ({ v: 2 }) });
    try {
      await sleep(100);
      const r = jsonOf(await srv.client.callTool({ name: "get_context", arguments: { windowId: "win-dup" } }));
      assert.equal(r.v, 2);
      assert.equal(r.windows.filter((x) => x.windowId === "win-dup").length, 1);
    } finally {
      await second.close();
      await first.close().catch(() => undefined);
    }
  });
});
