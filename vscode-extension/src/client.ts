import WebSocket from "ws";
import {
  PROTOCOL_VERSION,
  TOKEN_HEADER,
  type HelloMessage,
  type ResponseMessage,
  type ServerMessage,
  type WindowState,
} from "../../shared/protocol.js";

export type BridgeStatus = "connecting" | "connected" | "disconnected" | "disabled";

export interface ClientOptions {
  windowId: string;
  port: () => number;
  token: () => string;
  hello: () => Omit<HelloMessage, "type" | "protocol" | "windowId">;
  state: () => WindowState;
  handle: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  onStatus: (status: BridgeStatus, detail?: string) => void;
  log: (msg: string) => void;
}

const MIN_DELAY = 1000;
const MAX_DELAY = 30000;

/** WebSocket client with exponential backoff. One per VS Code window. */
export class BridgeClient {
  private ws?: WebSocket;
  private attempt = 0;
  private timer?: NodeJS.Timeout;
  private stateTimer?: NodeJS.Timeout;
  private stopped = true;
  private _status: BridgeStatus = "disconnected";
  private _detail?: string;

  constructor(private readonly opts: ClientOptions) {}

  get status(): BridgeStatus {
    return this._status;
  }

  get detail(): string | undefined {
    return this._detail;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.stateTimer);
    this.ws?.close(1000, "extension stopped");
    this.ws = undefined;
    this.setStatus("disabled");
  }

  /** Drops the current socket (if any) and connects again right away. */
  reconnect(): void {
    this.stopped = false;
    clearTimeout(this.timer);
    this.attempt = 0;
    const old = this.ws;
    this.ws = undefined;
    old?.removeAllListeners();
    old?.on("error", () => undefined);
    old?.terminate();
    this.connect();
  }

  /** Debounced state push (focus, active editor, folders). */
  pushState(): void {
    clearTimeout(this.stateTimer);
    this.stateTimer = setTimeout(() => this.send({ type: "state", ...this.opts.state() }), 100);
  }

  private setStatus(status: BridgeStatus, detail?: string): void {
    this._status = status;
    this._detail = detail;
    this.opts.onStatus(status, detail);
  }

  private send(msg: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private connect(): void {
    if (this.stopped) return;
    const port = this.opts.port();
    let token: string;
    try {
      token = this.opts.token();
    } catch (err) {
      this.setStatus("disconnected", `cannot read token: ${(err as Error).message}`);
      this.schedule();
      return;
    }
    this.setStatus("connecting", `ws://127.0.0.1:${port}`);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
      headers: { [TOKEN_HEADER]: token },
      handshakeTimeout: 5000,
      perMessageDeflate: false,
      maxPayload: 64 * 1024 * 1024,
    });
    this.ws = ws;

    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL_VERSION, windowId: this.opts.windowId, ...this.opts.hello() }));
    });
    ws.on("unexpected-response", (_req, res) => {
      const reason = res.statusCode === 401 ? "token rejected" : `HTTP ${res.statusCode}`;
      this.opts.log(`handshake refused: ${reason}`);
      this._detail = reason;
      ws.terminate();
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let msg: ServerMessage;
      try {
        msg = JSON.parse(data.toString()) as ServerMessage;
      } catch {
        return;
      }
      if (msg.type === "welcome") {
        this.attempt = 0;
        this.setStatus("connected", `server ${msg.serverVersion} on port ${port}`);
        this.opts.log(`connected to vscode-bridge-mcp ${msg.serverVersion} (window ${this.opts.windowId})`);
      } else if (msg.type === "request") {
        void this.answer(msg.id, msg.method, msg.params);
      }
    });
    ws.on("close", (code, reason) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      const why = reason.toString() || this._detail || `code ${code}`;
      if (this._status === "connected") this.opts.log(`disconnected (${why})`);
      this.setStatus("disconnected", why);
      this.schedule();
    });
    ws.on("error", (err) => {
      // ECONNREFUSED while the MCP server is not running is normal: keep quiet.
      this._detail = (err as NodeJS.ErrnoException).code === "ECONNREFUSED" ? "server not running" : err.message;
    });
  }

  private async answer(id: number, method: string, params: Record<string, unknown>): Promise<void> {
    let msg: ResponseMessage;
    try {
      msg = { type: "response", id, ok: true, result: await this.opts.handle(method, params) };
    } catch (err) {
      const e = err as Error & { code?: string };
      msg = { type: "response", id, ok: false, error: { code: typeof e.code === "string" ? e.code : "VSCODE_ERROR", message: e.message ?? String(err) } };
    }
    this.send(msg);
  }

  private schedule(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    const base = Math.min(MAX_DELAY, MIN_DELAY * 2 ** this.attempt);
    this.attempt = Math.min(this.attempt + 1, 10);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.timer = setTimeout(() => this.connect(), delay);
  }
}
