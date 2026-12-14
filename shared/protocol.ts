/**
 * Wire protocol between the MCP server (WebSocket server on 127.0.0.1) and
 * each VS Code window (WebSocket client). JSON text frames only.
 *
 *   window -> server: hello, state, response
 *   server -> window: welcome, request
 */

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 9878;
export const TOKEN_HEADER = "x-vscode-bridge-token";

export type BridgeMethod =
  | "get_context"
  | "list_tabs"
  | "read_document"
  | "edit_document"
  | "create_untitled"
  | "open_file"
  | "get_diagnostics"
  | "list_terminals"
  | "run_in_terminal"
  | "read_terminal"
  | "send_terminal_input";

/** Value of the openbotBridge.terminal.access setting. */
export type TerminalAccess = "off" | "read" | "readWrite";

export interface FolderInfo {
  name: string;
  uri: string;
  scheme: string;
  /** Local file system path (file: URIs) or remote POSIX path (vscode-remote: URIs). */
  path?: string;
}

export interface ActiveEditorSummary {
  uri: string;
  label: string;
  languageId: string;
  isDirty: boolean;
  isUntitled: boolean;
}

export interface WindowState {
  focused: boolean;
  /** os.hostname() of the machine running the VS Code UI (e.g. FRANKPC, FRANKNOTE). */
  machineName: string;
  /** vscode.env.remoteName, or "local" (e.g. "wsl", "ssh-remote"). */
  remoteName: string;
  /** Remote authority of the window, e.g. "wsl+archlinux"; absent for local windows. */
  remoteAuthority?: string;
  workspaceName?: string;
  workspaceFolders: FolderInfo[];
  activeEditor: ActiveEditorSummary | null;
}

export interface HelloMessage extends WindowState {
  type: "hello";
  protocol: number;
  windowId: string;
  appName: string;
  appVersion: string;
  extensionVersion: string;
}

export interface StateMessage extends WindowState {
  type: "state";
}

export interface ResponseMessage {
  type: "response";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface WelcomeMessage {
  type: "welcome";
  protocol: number;
  serverVersion: string;
}

export interface RequestMessage {
  type: "request";
  id: number;
  method: BridgeMethod;
  params: Record<string, unknown>;
}

export type ClientMessage = HelloMessage | StateMessage | ResponseMessage;
export type ServerMessage = WelcomeMessage | RequestMessage;

/** Identifies an open document: `uri` wins, then `path`, then `title` (tab label such as "Untitled-1"). */
export interface DocTarget {
  uri?: string;
  path?: string;
  title?: string;
}
