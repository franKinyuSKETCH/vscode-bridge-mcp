import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { DEFAULT_PORT } from "../../shared/protocol.js";
import { readOrCreateToken } from "../../shared/token.js";
import { BridgeClient, type BridgeStatus } from "./client.js";
import { handle, windowState } from "./handlers.js";
import { initTerminals } from "./terminals.js";

let client: BridgeClient | undefined;

function configuredPort(): number {
  const env = Number(process.env.VSCODE_BRIDGE_PORT);
  if (Number.isInteger(env) && env > 0 && env < 65536) return env;
  const port = vscode.workspace.getConfiguration("openbotBridge").get<number>("port", DEFAULT_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

function enabled(): boolean {
  return vscode.workspace.getConfiguration("openbotBridge").get<boolean>("enabled", true);
}

export function activate(context: vscode.ExtensionContext): void {
  const windowId = `w-${randomBytes(4).toString("hex")}`;
  const output = vscode.window.createOutputChannel("OpenBot VS Code Bridge");
  const log = (msg: string) => output.appendLine(`[${new Date().toISOString()}] ${msg}`);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.name = "OpenBot MCP Bridge";
  status.command = "openbotBridge.showStatus";
  const render = (s: BridgeStatus, detail?: string) => {
    const on = s === "connected";
    status.text = on ? "$(plug) OpenBot MCP: On" : "$(debug-disconnect) OpenBot MCP: Off";
    status.tooltip = `OpenBot VS Code Bridge: ${s}${detail ? ` (${detail})` : ""}\nWindow: ${windowId}\nPort: ${configuredPort()}\nClick for options.`;
  };
  render("disconnected");
  status.show();

  const version = String(context.extension.packageJSON.version ?? "0.0.0");
  client = new BridgeClient({
    windowId,
    port: configuredPort,
    token: readOrCreateToken,
    hello: () => ({ ...windowState(), appName: vscode.env.appName, appVersion: vscode.version, extensionVersion: version }),
    state: windowState,
    handle,
    onStatus: render,
    log,
  });

  const c = client;
  context.subscriptions.push(
    output,
    status,
    vscode.window.onDidChangeWindowState(() => c.pushState()),
    vscode.window.onDidChangeActiveTextEditor(() => c.pushState()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => c.pushState()),
    vscode.workspace.onDidSaveTextDocument(() => c.pushState()),
    // Dirty flag and labels of the active tab change while typing: keep the server's summary fresh.
    vscode.window.tabGroups.onDidChangeTabs(() => c.pushState()),
    initTerminals(),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("openbotBridge.enabled") && !e.affectsConfiguration("openbotBridge.port")) return;
      if (enabled()) c.reconnect();
      else c.stop();
    }),
    vscode.commands.registerCommand("openbotBridge.reconnect", () => {
      if (!enabled()) {
        void vscode.window.showWarningMessage("OpenBot bridge is disabled (setting openbotBridge.enabled).");
        return;
      }
      c.reconnect();
      vscode.window.setStatusBarMessage("OpenBot MCP: reconnecting...", 2000);
    }),
    vscode.commands.registerCommand("openbotBridge.showStatus", async () => {
      const label = c.status === "connected" ? "connected" : `${c.status}${c.detail ? ` (${c.detail})` : ""}`;
      const choice = await vscode.window.showInformationMessage(
        `OpenBot MCP bridge: ${label}. Window ID: ${windowId}. Port: ${configuredPort()}.`,
        "Reconnect",
        "Copy Window ID",
        "Show Log",
      );
      if (choice === "Reconnect") await vscode.commands.executeCommand("openbotBridge.reconnect");
      else if (choice === "Copy Window ID") await vscode.env.clipboard.writeText(windowId);
      else if (choice === "Show Log") output.show(true);
    }),
    vscode.commands.registerCommand("openbotBridge.copyContext", copyContext),
    { dispose: () => c.stop() },
  );

  if (enabled()) c.start();
  else render("disabled");
}

export function deactivate(): void {
  client?.stop();
  client = undefined;
}

/** Copies "<ref>:L<start>-L<end> (lang)" plus the selected text (or cursor line) in a code fence. */
async function copyContext(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage("OpenBot: no active text editor to copy from.");
    return;
  }
  const doc = editor.document;
  const ref =
    doc.uri.scheme === "untitled"
      ? `untitled:${doc.uri.path}`
      : vscode.workspace.getWorkspaceFolder(doc.uri)
        ? vscode.workspace.asRelativePath(doc.uri, vscode.workspace.workspaceFolders!.length > 1)
        : doc.uri.scheme === "file"
          ? doc.uri.fsPath
          : doc.uri.toString();
  const flags = [doc.languageId, doc.isDirty ? "unsaved" : undefined].filter(Boolean).join(", ");
  const blocks = editor.selections.map((s) => {
    let header: string;
    let text: string;
    if (s.isEmpty) {
      header = `${ref}:${s.active.line + 1}:${s.active.character + 1}`;
      text = doc.lineAt(s.active.line).text;
    } else {
      const startLine = s.start.line + 1;
      const endLine = s.end.character === 0 && s.end.line > s.start.line ? s.end.line : s.end.line + 1;
      header = startLine === endLine ? `${ref}:L${startLine}` : `${ref}:L${startLine}-L${endLine}`;
      text = doc.getText(s);
    }
    const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length));
    const fence = "`".repeat(longest + 1);
    return `${header} (${flags})\n${fence}${doc.languageId}\n${text.replace(/\s+$/, "")}\n${fence}`;
  });
  await vscode.env.clipboard.writeText(blocks.join("\n\n"));
  vscode.window.setStatusBarMessage("OpenBot: context copied", 2000);
}
