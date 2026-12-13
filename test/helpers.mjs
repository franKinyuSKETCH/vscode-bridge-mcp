// Shared helpers for the node:test suites. Tests run against the built bundle (mcp-server/dist/index.js).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket from "ws";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SERVER = join(ROOT, "mcp-server", "dist", "index.js");
export const TOKEN_HEADER = "x-vscode-bridge-token";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export function tempDir(prefix = "vbm-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function waitForPort(port, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const ok = await new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1");
      s.once("connect", () => (s.destroy(), resolve(true)));
      s.once("error", () => resolve(false));
    });
    if (ok) return;
    await sleep(100);
  }
  throw new Error(`port ${port} never opened`);
}

/** Starts the built MCP server over STDIO with an isolated port and token folder. */
export async function startServer({ port, dir, env = {}, waitListening = true }) {
  const stderr = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, VSCODE_BRIDGE_PORT: String(port), VSCODE_BRIDGE_DIR: dir, ...env },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (d) => stderr.push(d.toString()));
  const client = new Client({ name: "vscode-bridge-mcp-tests", version: "0.0.0" });
  await client.connect(transport);
  if (waitListening) await waitForPort(port);
  return { client, transport, stderr, close: () => client.close() };
}

export function readToken(dir) {
  return readFileSync(join(dir, "token"), "utf8").trim();
}

/** Raw upgrade attempt; resolves with the HTTP status (101 = accepted). */
export function tryUpgrade(port, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers });
    ws.on("open", () => (ws.terminate(), resolve(101)));
    ws.on("unexpected-response", (_req, res) => (ws.terminate(), resolve(res.statusCode)));
    ws.on("error", () => resolve(-1));
  });
}

/**
 * A fake VS Code window. `handler(method, params)` returns the result, throws
 * {code,message} for an error, or returns the symbol NEVER to not answer.
 */
export const NEVER = Symbol("never");

export function fakeWindow({ port, token, windowId, focused = false, extra = {}, handler }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { [TOKEN_HEADER]: token } });
    const base = {
      machineName: "TESTPC",
      remoteName: "local",
      workspaceName: windowId,
      workspaceFolders: [{ name: windowId, uri: `file:///c%3A/${windowId}`, scheme: "file", path: `C:\\${windowId}` }],
      activeEditor: null,
      ...extra,
    };
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "hello", protocol: 1, windowId, focused, appName: "Fake Code", appVersion: "1.0.0", extensionVersion: "0.0.0", ...base }));
    });
    ws.on("message", async (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === "welcome") {
        resolve({
          ws,
          setFocused: (f) => ws.send(JSON.stringify({ type: "state", focused: f, ...base })),
          close: () =>
            new Promise((r) => {
              if (ws.readyState === WebSocket.CLOSED) return r();
              ws.once("close", r);
              ws.close();
            }),
        });
        return;
      }
      if (msg.type !== "request") return;
      try {
        const result = await handler(msg.method, msg.params);
        if (result === NEVER) return;
        ws.send(JSON.stringify({ type: "response", id: msg.id, ok: true, result }));
      } catch (err) {
        ws.send(JSON.stringify({ type: "response", id: msg.id, ok: false, error: { code: err.code ?? "ERR", message: err.message } }));
      }
    });
    ws.on("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.on("error", reject);
  });
}

export function textOf(result) {
  return result.content.map((c) => c.text).join("\n");
}

export function jsonOf(result) {
  return JSON.parse(textOf(result));
}
