import * as http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  PROTOCOL_VERSION,
  TOKEN_HEADER,
  type BridgeMethod,
  type ClientMessage,
  type HelloMessage,
  type RequestMessage,
  type WindowState,
} from "../../shared/protocol.js";
import { tokensMatch } from "../../shared/token.js";

export class BridgeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface WindowConn {
  windowId: string;
  socket: WebSocket;
  hello: HelloMessage;
  state: WindowState;
  connectedAt: number;
  lastFocusedAt: number;
  alive: boolean;
  pending: Map<number, Pending>;
}

export interface WindowSummary {
  windowId: string;
  focused: boolean;
  lastFocusedAt: string | null;
  app: string;
  machineName: string;
  remoteName: string;
  remoteAuthority?: string;
  workspaceName?: string;
  workspaceFolders: { name: string; uri: string; scheme: string; path?: string }[];
  activeEditor: WindowState["activeEditor"];
}

export interface BridgeOptions {
  port: number;
  host?: string;
  /** Returns the current expected token (read lazily so a rotated file is picked up). */
  token: () => string;
  requestTimeoutMs?: number;
  log?: (msg: string) => void;
}

const HELLO_TIMEOUT_MS = 5000;
const HEARTBEAT_MS = 20000;
const RETRY_LISTEN_MS = 5000;
const MAX_PAYLOAD = 64 * 1024 * 1024;

export class Bridge {
  private readonly host: string;
  private readonly windows = new Map<string, WindowConn>();
  private server?: http.Server;
  private wss?: WebSocketServer;
  private heartbeat?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private nextId = 1;
  private _listening = false;
  private _listenError?: string;

  constructor(private readonly opts: BridgeOptions) {
    this.host = opts.host ?? "127.0.0.1";
  }

  get listening(): boolean {
    return this._listening;
  }

  get port(): number {
    return this.opts.port;
  }

  start(): void {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
    this.wss.on("connection", (ws) => this.onConnection(ws));

    this.server = http.createServer((_req, res) => {
      // Plain HTTP is never served: nothing to see here.
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    });
    this.server.on("upgrade", (req, socket, head) => this.onUpgrade(req, socket, head));
    this.server.on("error", (err: NodeJS.ErrnoException) => {
      this._listening = false;
      this._listenError =
        err.code === "EADDRINUSE"
          ? `Port ${this.opts.port} on ${this.host} is already in use (another vscode-bridge-mcp instance or another program).`
          : `${err.code ?? "ERROR"}: ${err.message}`;
      this.log(`listen failed: ${this._listenError} Retrying in ${RETRY_LISTEN_MS / 1000}s.`);
      this.retryTimer = setTimeout(() => this.listen(), RETRY_LISTEN_MS);
      this.retryTimer.unref();
    });
    this.server.on("listening", () => {
      this._listening = true;
      this._listenError = undefined;
      this.log(`WebSocket bridge listening on ws://${this.host}:${this.opts.port}`);
    });
    this.listen();

    this.heartbeat = setInterval(() => this.checkHeartbeats(), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.heartbeat);
    clearTimeout(this.retryTimer);
    for (const conn of this.windows.values()) conn.socket.terminate();
    this.windows.clear();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private listen(): void {
    this.server?.listen({ port: this.opts.port, host: this.host, exclusive: true });
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  // ---------------------------------------------------------------- security

  private reject(socket: Duplex, status: number, text: string): void {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  private onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    // Browsers always send Origin on WebSocket upgrades; legitimate clients never do.
    if (req.headers.origin !== undefined) {
      this.log("rejected upgrade: Origin header present");
      return this.reject(socket, 403, "Forbidden");
    }
    // DNS-rebinding guard: only loopback Host values.
    const hostHeader = (req.headers.host ?? "").toLowerCase();
    const allowedHosts = [`127.0.0.1:${this.opts.port}`, `localhost:${this.opts.port}`];
    if (!allowedHosts.includes(hostHeader)) {
      this.log(`rejected upgrade: unexpected Host header "${hostHeader}"`);
      return this.reject(socket, 403, "Forbidden");
    }
    const given = req.headers[TOKEN_HEADER];
    let expected: string;
    try {
      expected = this.opts.token();
    } catch (err) {
      this.log(`rejected upgrade: cannot read token (${(err as Error).message})`);
      return this.reject(socket, 500, "Internal Server Error");
    }
    if (!tokensMatch(Array.isArray(given) ? given[0] : given, expected)) {
      this.log("rejected upgrade: missing or invalid token");
      return this.reject(socket, 401, "Unauthorized");
    }
    this.wss!.handleUpgrade(req, socket, head, (ws) => this.wss!.emit("connection", ws, req));
  }

  // ------------------------------------------------------------- connections

  private onConnection(ws: WebSocket): void {
    let conn: WindowConn | undefined;
    const helloTimer = setTimeout(() => ws.close(1008, "hello timeout"), HELLO_TIMEOUT_MS);

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      let msg: ClientMessage;
      try {
        msg = JSON.parse(data.toString()) as ClientMessage;
      } catch {
        return;
      }
      if (!conn) {
        if (msg.type !== "hello") return;
        clearTimeout(helloTimer);
        conn = this.register(ws, msg);
        return;
      }
      if (msg.type === "state") {
        conn.state = pickState(msg);
        if (msg.focused) conn.lastFocusedAt = Date.now();
      } else if (msg.type === "response") {
        const p = conn.pending.get(msg.id);
        if (!p) return;
        conn.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new BridgeError(msg.error?.code ?? "ERROR", msg.error?.message ?? "Unknown error in VS Code"));
      }
    });
    ws.on("pong", () => {
      if (conn) conn.alive = true;
    });
    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (!conn) return;
      for (const p of conn.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new BridgeError("WINDOW_DISCONNECTED", `VS Code window ${conn.windowId} disconnected before answering.`));
      }
      conn.pending.clear();
      if (this.windows.get(conn.windowId) === conn) this.windows.delete(conn.windowId);
      this.log(`window ${conn.windowId} disconnected (${this.windows.size} connected)`);
    });
    ws.on("error", () => {
      /* close follows */
    });
  }

  private register(ws: WebSocket, hello: HelloMessage): WindowConn | undefined {
    const id = typeof hello.windowId === "string" ? hello.windowId.trim() : "";
    if (!id || id.length > 128 || hello.protocol !== PROTOCOL_VERSION) {
      ws.close(1008, hello.protocol !== PROTOCOL_VERSION ? "protocol version mismatch" : "invalid windowId");
      return undefined;
    }
    const previous = this.windows.get(id);
    if (previous) previous.socket.close(4000, "replaced by a newer connection");
    const now = Date.now();
    const conn: WindowConn = {
      windowId: id,
      socket: ws,
      hello,
      state: pickState(hello),
      connectedAt: now,
      lastFocusedAt: hello.focused ? now : (previous?.lastFocusedAt ?? 0),
      alive: true,
      pending: new Map(),
    };
    this.windows.set(id, conn);
    ws.send(JSON.stringify({ type: "welcome", protocol: PROTOCOL_VERSION, serverVersion: SERVER_VERSION }));
    this.log(`window ${id} connected (${this.windows.size} connected)`);
    return conn;
  }

  private checkHeartbeats(): void {
    for (const conn of this.windows.values()) {
      if (!conn.alive) {
        conn.socket.terminate();
        continue;
      }
      conn.alive = false;
      conn.socket.ping();
    }
  }

  // ----------------------------------------------------------------- routing

  summaries(): WindowSummary[] {
    return [...this.windows.values()]
      .sort((a, b) => b.lastFocusedAt - a.lastFocusedAt || b.connectedAt - a.connectedAt)
      .map((c) => summarize(c));
  }

  private noWindowError(): BridgeError {
    if (!this._listening) {
      return new BridgeError(
        "BRIDGE_NOT_LISTENING",
        `The VS Code bridge cannot listen on 127.0.0.1:${this.opts.port}. ${this._listenError ?? ""} ` +
          "Close the other instance or set VSCODE_BRIDGE_PORT (and the extension setting openbotBridge.port) to a free port.",
      );
    }
    return new BridgeError(
      "NO_WINDOW",
      "No VS Code window is connected to the bridge. Open VS Code with the 'OpenBot VS Code Bridge' extension " +
        `installed (status bar shows "OpenBot MCP: On"). Bridge port: ${this.opts.port}.`,
    );
  }

  /** Picks the target window: explicit id, else the focused one, else the most recently focused/connected. */
  pick(windowId?: string): WindowConn {
    if (this.windows.size === 0) throw this.noWindowError();
    if (windowId) {
      const conn = this.windows.get(windowId);
      if (!conn) {
        const ids = [...this.windows.keys()].join(", ");
        throw new BridgeError("UNKNOWN_WINDOW", `No connected VS Code window with windowId "${windowId}". Connected: ${ids}.`);
      }
      return conn;
    }
    const all = [...this.windows.values()];
    const focused = all.filter((c) => c.state.focused);
    const pool = focused.length > 0 ? focused : all;
    return pool.reduce((best, c) =>
      c.lastFocusedAt > best.lastFocusedAt ||
      (c.lastFocusedAt === best.lastFocusedAt && c.connectedAt > best.connectedAt)
        ? c
        : best,
    );
  }

  allWindows(): WindowConn[] {
    if (this.windows.size === 0) throw this.noWindowError();
    return [...this.windows.values()];
  }

  /** Sends a request to a window. `timeoutMs` overrides the default (never goes below it). */
  request(conn: WindowConn, method: BridgeMethod, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    const base = this.opts.requestTimeoutMs ?? 15000;
    timeoutMs = Math.max(base, timeoutMs ?? 0);
    const id = this.nextId++;
    const msg: RequestMessage = { type: "request", id, method, params };
    return new Promise((resolve, reject) => {
      if (conn.socket.readyState !== WebSocket.OPEN) {
        reject(new BridgeError("WINDOW_DISCONNECTED", `VS Code window ${conn.windowId} is not connected.`));
        return;
      }
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        reject(new BridgeError("TIMEOUT", `VS Code window ${conn.windowId} did not answer "${method}" within ${timeoutMs} ms.`));
      }, timeoutMs);
      conn.pending.set(id, { resolve, reject, timer });
      conn.socket.send(JSON.stringify(msg), (err) => {
        if (!err) return;
        clearTimeout(timer);
        conn.pending.delete(id);
        reject(new BridgeError("SEND_FAILED", err.message));
      });
    });
  }
}

declare const __SERVER_VERSION__: string;
export const SERVER_VERSION = typeof __SERVER_VERSION__ === "string" ? __SERVER_VERSION__ : "0.0.0-dev";

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

function pickState(m: WindowState): WindowState {
  return {
    focused: Boolean(m.focused),
    machineName: str(m.machineName) ?? "unknown",
    remoteName: str(m.remoteName) ?? "local",
    remoteAuthority: str(m.remoteAuthority),
    workspaceName: str(m.workspaceName),
    workspaceFolders: Array.isArray(m.workspaceFolders) ? m.workspaceFolders : [],
    activeEditor: m.activeEditor ?? null,
  };
}

export function summarize(c: WindowConn): WindowSummary {
  return {
    windowId: c.windowId,
    focused: c.state.focused,
    lastFocusedAt: c.lastFocusedAt ? new Date(c.lastFocusedAt).toISOString() : null,
    app: `${c.hello.appName} ${c.hello.appVersion}`.trim(),
    machineName: c.state.machineName,
    remoteName: c.state.remoteName,
    remoteAuthority: c.state.remoteAuthority,
    workspaceName: c.state.workspaceName,
    workspaceFolders: c.state.workspaceFolders.map((f) => ({ name: f.name, uri: f.uri, scheme: f.scheme, path: f.path })),
    activeEditor: c.state.activeEditor,
  };
}
