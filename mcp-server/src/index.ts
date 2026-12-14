import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DEFAULT_PORT, type BridgeMethod } from "../../shared/protocol.js";
import { readOrCreateToken, tokenPath } from "../../shared/token.js";
import { Bridge, BridgeError, SERVER_VERSION, summarize } from "./bridge.js";

const log = (msg: string) => process.stderr.write(`[vscode-bridge-mcp] ${msg}\n`);

function parsePort(raw: string | undefined): number {
  if (!raw) return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    log(`invalid VSCODE_BRIDGE_PORT "${raw}", using ${DEFAULT_PORT}`);
    return DEFAULT_PORT;
  }
  return n;
}

const port = parsePort(process.env.VSCODE_BRIDGE_PORT);
const timeoutRaw = Number(process.env.VSCODE_BRIDGE_TIMEOUT_MS);
const requestTimeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 15000;

let cachedToken = readOrCreateToken();
const bridge = new Bridge({
  port,
  requestTimeoutMs,
  log,
  token: () => {
    // Re-read on each handshake so a deleted/rotated token file heals itself.
    cachedToken = readOrCreateToken();
    return cachedToken;
  },
});

// ------------------------------------------------------------------ helpers

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const json = (value: unknown): string => JSON.stringify(value, null, 1);

function ok(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function fail(err: unknown): ToolResult {
  const e = err instanceof BridgeError ? err : new BridgeError("ERROR", (err as Error)?.message ?? String(err));
  return { content: [{ type: "text", text: `Error [${e.code}]: ${e.message}` }], isError: true };
}

async function call(windowId: string | undefined, method: BridgeMethod, params: Record<string, unknown>, timeoutMs?: number) {
  const conn = bridge.pick(windowId);
  const result = await bridge.request(conn, method, params, timeoutMs);
  return { conn, result };
}

/** Removes undefined keys so the payload stays small. */
function clean<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

const windowIdArg = z
  .string()
  .optional()
  .describe("Target VS Code window (from get_context/list_tabs). Default: the focused or most recently focused window.");
const uriArg = z
  .string()
  .optional()
  .describe('Document URI: "untitled:Untitled-1", "file:///c%3A/x.ts" or "vscode-remote://wsl%2Barch/home/u/x.ts".');
const pathArg = z
  .string()
  .optional()
  .describe("Path of an open document: Windows (C:\\x.ts), POSIX (/home/u/x.ts, for WSL/remote windows) or relative to a workspace folder.");
const titleArg = z.string().optional().describe('Tab title, e.g. "Untitled-1" or "index.ts".');
const line = z.number().int().min(1);

// -------------------------------------------------------------------- tools

const server = new McpServer(
  { name: "vscode-bridge-mcp", version: SERVER_VERSION },
  {
    instructions:
      "Live access to the user's open VS Code windows through the OpenBot VS Code Bridge extension. " +
      "Works on unsaved and untitled tabs; edits are undoable with Ctrl+Z and never saved to disk. " +
      "Lines and columns are 1-based. Start with get_context. " +
      "Terminal tools (list_terminals, run_in_terminal, read_terminal, send_terminal_input) work only when the user enabled " +
      "openbotBridge.terminal.access; commands run in a visible terminal the user can watch.",
  },
);

server.registerTool(
  "get_context",
  {
    title: "Get VS Code context",
    description:
      "Connected VS Code windows plus the active editor of the target window: URI, title, language, dirty/untitled state, " +
      "line count, cursor(s) and selected text with 1-based line/column ranges.",
    inputSchema: {
      windowId: windowIdArg,
      contextLines: z.number().int().min(0).max(50).optional().describe("Also return N lines around the primary selection (default 0)."),
      maxChars: z.number().int().min(100).max(500000).optional().describe("Max characters of selected text returned (default 20000)."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ windowId, contextLines, maxChars }) => {
    try {
      const { conn, result } = await call(windowId, "get_context", clean({ contextLines, maxChars }));
      return ok(json({ windowId: conn.windowId, windows: bridge.summaries(), ...(result as object) }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "list_tabs",
  {
    title: "List VS Code tabs",
    description:
      "All open tabs in every editor group (including unsaved untitled tabs) with label, URI, language, line count, " +
      "dirty/active/pinned state. Without windowId, lists every connected window.",
    inputSchema: { windowId: windowIdArg },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ windowId }) => {
    try {
      const targets = windowId ? [bridge.pick(windowId)] : bridge.allWindows();
      const results = await Promise.allSettled(targets.map((c) => bridge.request(c, "list_tabs", {})));
      const windows = targets.map((c, i) => {
        const r = results[i];
        return r.status === "fulfilled"
          ? { ...summarize(c), ...(r.value as object) }
          : { ...summarize(c), error: (r.reason as Error).message };
      });
      return ok(json({ windows }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "read_document",
  {
    title: "Read open document",
    description:
      "Reads the live in-memory text of an open tab (default: active editor), including unsaved changes and untitled tabs. " +
      "Optional 1-based startLine/endLine and line numbers.",
    inputSchema: {
      windowId: windowIdArg,
      uri: uriArg,
      path: pathArg,
      title: titleArg,
      startLine: line.optional(),
      endLine: line.optional(),
      lineNumbers: z.boolean().optional().describe('Prefix each line with "N| " (default false).'),
      maxChars: z.number().int().min(100).max(2000000).optional().describe("Max characters returned (default 200000)."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ windowId, ...params }) => {
    try {
      const { conn, result } = await call(windowId, "read_document", clean(params));
      const { text, ...meta } = result as { text: string } & Record<string, unknown>;
      return ok(`${json({ windowId: conn.windowId, ...meta })}\n-----\n${text}`);
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "edit_document",
  {
    title: "Edit open document",
    description:
      "Edits an open tab live (including untitled/unsaved ones) as one undoable step (Ctrl+Z works). Never saves to disk. " +
      "Modes: replace_selection and insert_at_cursor use the primary selection/cursor of a visible editor; " +
      "replace_range needs startLine (startColumn default 1, endLine default startLine, endColumn default end of line); " +
      "replace_all replaces the whole text. Columns are 1-based UTF-16 offsets.",
    inputSchema: {
      windowId: windowIdArg,
      uri: uriArg,
      path: pathArg,
      title: titleArg,
      mode: z.enum(["replace_selection", "replace_range", "insert_at_cursor", "replace_all"]),
      text: z.string().describe("New text (use \\n for new lines)."),
      startLine: line.optional(),
      startColumn: line.optional(),
      endLine: line.optional(),
      endColumn: line.optional(),
      expectedVersion: z.number().int().optional().describe("Fail if the document version changed (version comes from read_document)."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ windowId, ...params }) => {
    try {
      const { conn, result } = await call(windowId, "edit_document", clean(params));
      return ok(json({ windowId: conn.windowId, ...(result as object) }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "create_untitled",
  {
    title: "Create untitled tab",
    description: "Opens a new unsaved (untitled) tab with optional content and language, and returns its URI and title.",
    inputSchema: {
      windowId: windowIdArg,
      content: z.string().optional(),
      language: z.string().optional().describe('VS Code language id, e.g. "markdown", "typescript" (default plaintext).'),
      preserveFocus: z.boolean().optional().describe("Keep keyboard focus where it is (default false)."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ windowId, ...params }) => {
    try {
      const { conn, result } = await call(windowId, "create_untitled", clean(params));
      return ok(json({ windowId: conn.windowId, ...(result as object) }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "open_file",
  {
    title: "Open file in VS Code",
    description:
      "Opens an existing file in the editor: full URI (file://, vscode-remote://), Windows path, POSIX path or path relative " +
      "to a workspace folder. In a WSL window, Windows paths are mapped to /mnt/<drive>/... " +
      "optionally moving the cursor to line/column or selecting line..endLine.",
    inputSchema: {
      windowId: windowIdArg,
      path: z.string(),
      line: line.optional(),
      column: line.optional(),
      endLine: line.optional(),
      endColumn: line.optional(),
      preview: z.boolean().optional().describe("Open as a preview tab (default false)."),
      preserveFocus: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ windowId, ...params }) => {
    try {
      const { conn, result } = await call(windowId, "open_file", clean(params));
      return ok(json({ windowId: conn.windowId, ...(result as object) }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "get_diagnostics",
  {
    title: "Get diagnostics (Problems)",
    description:
      "Errors and warnings from the Problems panel. scope: active (default), document (needs uri/path/title), " +
      "open (all open tabs) or all (everything VS Code knows).",
    inputSchema: {
      windowId: windowIdArg,
      scope: z.enum(["active", "document", "open", "all"]).optional(),
      uri: uriArg,
      path: pathArg,
      title: titleArg,
      minSeverity: z.enum(["error", "warning", "info", "hint"]).optional().describe("Lowest severity to include (default hint = all)."),
      limit: z.number().int().min(1).max(1000).optional().describe("Max items (default 100)."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ windowId, ...params }) => {
    try {
      const { conn, result } = await call(windowId, "get_diagnostics", clean(params));
      return ok(json({ windowId: conn.windowId, ...(result as object) }));
    } catch (err) {
      return fail(err);
    }
  },
);

// ---------------------------------------------------------------- terminals

const terminalIdArg = z
  .string()
  .optional()
  .describe('Terminal id from list_terminals (e.g. "t-2"), its exact name, or "active" for the focused terminal.');
const outputMaxChars = z
  .number()
  .int()
  .min(100)
  .max(500000)
  .optional()
  .describe("Max characters of output per command; the end of the output is kept (default 20000).");
/** Extra time the window may need on top of waitSeconds (shell integration startup, I/O). */
const TERMINAL_MARGIN_MS = 15000;

server.registerTool(
  "list_terminals",
  {
    title: "List VS Code terminals",
    description:
      "Terminals of a VS Code window: id, name, active, shell integration, cwd, busy, and the last command with its status " +
      "and exit code. Also returns the access level the user allowed (off, read, readWrite).",
    inputSchema: { windowId: windowIdArg },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ windowId }) => {
    try {
      const { conn, result } = await call(windowId, "list_terminals", {});
      return ok(json({ windowId: conn.windowId, ...(result as object) }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "run_in_terminal",
  {
    title: "Run command in VS Code terminal",
    description:
      "Runs a shell command in a visible VS Code terminal so the user can watch, then returns its output and exit code. " +
      'By default reuses an idle "OpenBot" terminal (or creates one); pass terminalId to use another one (e.g. "active"). ' +
      "Refuses a terminal that is still running something. If the command takes longer than waitSeconds, returns " +
      'status "running" and an executionId: follow it with read_terminal. Needs openbotBridge.terminal.access = readWrite. ' +
      "In a Remote-WSL window the command runs in WSL.",
    inputSchema: {
      windowId: windowIdArg,
      command: z.string().min(1).describe("Command line to run, e.g. \"cmake --build build\" or \"python main.py\"."),
      terminalId: terminalIdArg,
      newTerminal: z.boolean().optional().describe("Always open a new terminal (default false)."),
      name: z.string().optional().describe('Name of a new terminal (default "OpenBot").'),
      cwd: z.string().optional().describe("Working folder of a new terminal (ignored for existing ones; add cd to the command instead)."),
      shellPath: z.string().optional().describe("Shell executable for a new terminal (default: the user's default profile)."),
      waitSeconds: z.number().min(0).max(600).optional().describe("How long to wait for the command to finish (default 20)."),
      maxChars: outputMaxChars,
      show: z.boolean().optional().describe("Reveal the terminal panel without taking focus (default true)."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async ({ windowId, ...params }) => {
    try {
      const waitMs = (params.waitSeconds ?? 20) * 1000;
      const { conn, result } = await call(windowId, "run_in_terminal", clean(params), waitMs + TERMINAL_MARGIN_MS);
      return ok(json({ windowId: conn.windowId, ...(result as object) }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "read_terminal",
  {
    title: "Read VS Code terminal output",
    description:
      "Reads commands recorded in a terminal (including the ones the user typed) with their output and exit code. " +
      "Pass executionId to follow one command (from run_in_terminal), or terminalId plus last=N for the latest N commands " +
      '(default: the active terminal, last 1). waitSeconds waits for a running command to finish. Needs access "read".',
    inputSchema: {
      windowId: windowIdArg,
      terminalId: terminalIdArg,
      executionId: z.string().optional().describe('Execution id, e.g. "x-7".'),
      last: z.number().int().min(1).max(30).optional().describe("How many recent commands to return (default 1)."),
      waitSeconds: z.number().min(0).max(600).optional().describe("Wait up to N seconds for the command to finish (default 0)."),
      maxChars: outputMaxChars,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ windowId, ...params }) => {
    try {
      const waitMs = (params.waitSeconds ?? 0) * 1000;
      const { conn, result } = await call(windowId, "read_terminal", clean(params), waitMs + TERMINAL_MARGIN_MS);
      return ok(json({ windowId: conn.windowId, ...(result as object) }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "send_terminal_input",
  {
    title: "Send input to VS Code terminal",
    description:
      "Types text into a terminal (answering a prompt, feeding a REPL) and/or sends a key: ctrl+c stops the running command. " +
      'Output is not returned: use read_terminal. Needs access "readWrite".',
    inputSchema: {
      windowId: windowIdArg,
      terminalId: terminalIdArg,
      text: z.string().optional().describe("Text to type."),
      addNewLine: z.boolean().optional().describe("Press Enter after the text (default true)."),
      key: z.enum(["ctrl+c", "ctrl+d", "ctrl+z", "enter", "escape", "tab", "up", "down"]).optional().describe("Key to send after the text."),
      show: z.boolean().optional().describe("Reveal the terminal panel without taking focus (default true)."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async ({ windowId, ...params }) => {
    try {
      const { conn, result } = await call(windowId, "send_terminal_input", clean(params));
      return ok(json({ windowId: conn.windowId, ...(result as object) }));
    } catch (err) {
      return fail(err);
    }
  },
);

// -------------------------------------------------------------------- start

bridge.start();
log(`v${SERVER_VERSION} starting (port ${port}, token file ${tokenPath()})`);

const transport = new StdioServerTransport();
await server.connect(transport);

const shutdown = async () => {
  await bridge.stop().catch(() => undefined);
  process.exit(0);
};
process.stdin.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
