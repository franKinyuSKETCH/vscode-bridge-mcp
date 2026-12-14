import * as vscode from "vscode";
import type { TerminalAccess } from "../../shared/protocol.js";
import { HandlerError } from "./errors.js";
import { candidateUris, displayPath } from "./uris.js";

/**
 * Terminal control through the stable shell integration API (VS Code 1.93+).
 *
 * Every command that runs in a terminal with shell integration (the user's own
 * commands too) is recorded with its output, so an agent can read what a build
 * printed. Commands sent by the agent run in a visible terminal, so the user
 * can follow along. Shells without shell integration (cmd, some custom shells)
 * still receive text, but their output cannot be read back.
 */

type Params = Record<string, unknown>;

interface ExecRecord {
  id: string;
  term: TermInfo;
  commandLine: string;
  cwd?: string;
  source: "agent" | "user";
  /** false when the command was typed with sendText (no shell integration): no output, no exit code. */
  captured: boolean;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  raw: string;
  rawDropped: number;
  ended: boolean;
  streamDone: boolean;
  /** Output streams still being read for this record (more than one after adopting a re-detected execution). */
  openStreams: number;
  /** An agent command waiting for its start event; see adoptPending(). */
  awaitingStart: boolean;
  waiters: (() => void)[];
}

interface TermInfo {
  id: string;
  terminal: vscode.Terminal;
  createdByAgent: boolean;
  closed: boolean;
  history: ExecRecord[];
  /** Agent command sent with executeCommand whose start event has not been seen yet. */
  pending?: ExecRecord;
}

const RAW_CAP = 1_000_000; // characters of raw output kept per execution (tail)
const HISTORY_CAP = 30; // executions kept per terminal
const STREAM_GRACE_MS = 1500; // wait for the output stream to drain after the end event
const AGENT_TERMINAL_NAME = "OpenBot";

const terms = new Map<vscode.Terminal, TermInfo>();
const byExecution = new WeakMap<vscode.TerminalShellExecution, ExecRecord>();
let nextTerm = 1;
let nextExec = 1;

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const bool = (v: unknown, dflt: boolean): boolean => (typeof v === "boolean" ? v : dflt);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// ------------------------------------------------------------------ access

export function terminalAccess(): TerminalAccess {
  const v = vscode.workspace.getConfiguration("openbotBridge").get<string>("terminal.access", "off");
  return v === "read" || v === "readWrite" ? v : "off";
}

function requireAccess(need: "read" | "readWrite"): void {
  const access = terminalAccess();
  if (access === "off" || (need === "readWrite" && access !== "readWrite")) {
    throw new HandlerError(
      "TERMINAL_ACCESS_DENIED",
      `Terminal ${need === "read" ? "reading" : "control"} is turned off in this VS Code window ` +
        `(setting openbotBridge.terminal.access is "${access}", needs "${need}"). Ask the user to change it in their User settings.`,
    );
  }
  if (need === "readWrite" && !vscode.workspace.isTrusted) {
    throw new HandlerError("WORKSPACE_UNTRUSTED", "This workspace is not trusted, so the bridge will not run terminal commands in it.");
  }
}

// ---------------------------------------------------------------- tracking

function info(terminal: vscode.Terminal, createdByAgent = false): TermInfo {
  let t = terms.get(terminal);
  if (!t) {
    t = { id: `t-${nextTerm++}`, terminal, createdByAgent, closed: false, history: [] };
    terms.set(terminal, t);
  }
  return t;
}

function settle(rec: ExecRecord): void {
  if (!isFinished(rec)) return;
  const waiters = rec.waiters.splice(0);
  for (const w of waiters) w();
}

function isFinished(rec: ExecRecord): boolean {
  return !rec.captured || (rec.ended && rec.streamDone);
}

function append(rec: ExecRecord, data: string): void {
  rec.raw += data;
  if (rec.raw.length > RAW_CAP) {
    const drop = rec.raw.length - RAW_CAP;
    rec.raw = rec.raw.slice(drop);
    rec.rawDropped += drop;
  }
}

function newRecord(t: TermInfo, commandLine: string, source: "agent" | "user", captured: boolean, cwd?: vscode.Uri): ExecRecord {
  const rec: ExecRecord = {
    id: `x-${nextExec++}`,
    term: t,
    commandLine,
    cwd: cwd ? (displayPath(cwd) ?? cwd.toString()) : undefined,
    source,
    captured,
    startedAt: Date.now(),
    raw: "",
    rawDropped: 0,
    ended: !captured,
    streamDone: !captured,
    openStreams: 0,
    awaitingStart: false,
    waiters: [],
  };
  t.history.push(rec);
  if (t.history.length > HISTORY_CAP) t.history.splice(0, t.history.length - HISTORY_CAP);
  return rec;
}

/** Creates the record for an execution (once) and starts reading its output right away. */
function track(terminal: vscode.Terminal, execution: vscode.TerminalShellExecution, source: "agent" | "user", commandLine?: string): ExecRecord {
  const existing = byExecution.get(execution);
  if (existing) return existing;
  const t = info(terminal);
  const rec = newRecord(t, commandLine ?? execution.commandLine?.value ?? "", source, true, execution.cwd);
  attach(rec, execution);
  return rec;
}

/** Links an execution to a record and reads its output into it. */
function attach(rec: ExecRecord, execution: vscode.TerminalShellExecution): void {
  byExecution.set(execution, rec);
  rec.openStreams++;
  void (async () => {
    try {
      for await (const data of execution.read()) append(rec, data);
    } catch {
      /* stream closed */
    } finally {
      rec.openStreams--;
      if (rec.openStreams <= 0 && rec.ended) rec.streamDone = true;
      settle(rec);
    }
  })();
}

/**
 * Some prompts (oh-my-posh, starship, custom PROMPT_COMMAND) hide the shell integration
 * mark that names the command line. VS Code then reports the agent's command as a new
 * execution instead of the one executeCommand returned, and that one never ends.
 * When a terminal has an agent command waiting to start, the next execution that starts
 * there is that command: read it into the agent's record.
 */
function adoptPending(t: TermInfo, execution: vscode.TerminalShellExecution): ExecRecord | undefined {
  const rec = t.pending;
  if (!rec) return undefined;
  t.pending = undefined;
  rec.awaitingStart = false;
  if (rec.ended) return undefined;
  attach(rec, execution);
  if (!rec.cwd && execution.cwd) rec.cwd = displayPath(execution.cwd) ?? execution.cwd.toString();
  return rec;
}

function endRecord(rec: ExecRecord, exitCode: number | undefined): void {
  if (rec.ended) return;
  rec.ended = true;
  rec.endedAt = Date.now();
  rec.exitCode = exitCode ?? null;
  if (rec.term.pending === rec) rec.term.pending = undefined;
  if (rec.openStreams <= 0) rec.streamDone = true;
  if (!rec.streamDone) {
    setTimeout(() => {
      rec.streamDone = true;
      settle(rec);
    }, STREAM_GRACE_MS);
  }
  settle(rec);
}

/** Starts tracking terminals and shell executions. Call once from activate(). */
export function initTerminals(): vscode.Disposable {
  for (const terminal of vscode.window.terminals) info(terminal);
  return vscode.Disposable.from(
    vscode.window.onDidOpenTerminal((terminal) => void info(terminal)),
    vscode.window.onDidCloseTerminal((terminal) => {
      const t = terms.get(terminal);
      if (!t) return;
      t.closed = true;
      for (const rec of t.history) {
        if (!rec.ended) endRecord(rec, undefined);
        rec.streamDone = true;
        settle(rec);
      }
      terms.delete(terminal);
    }),
    vscode.window.onDidStartTerminalShellExecution((e) => {
      const t = info(e.terminal);
      const known = byExecution.get(e.execution);
      if (known) {
        // The normal case: the execution executeCommand returned has started.
        if (t.pending === known) t.pending = undefined;
        known.awaitingStart = false;
        return;
      }
      if (adoptPending(t, e.execution)) return;
      const rec = track(e.terminal, e.execution, "user");
      // The start event can bring a more accurate cwd than the one known at executeCommand time.
      if (!rec.cwd && e.execution.cwd) rec.cwd = displayPath(e.execution.cwd) ?? e.execution.cwd.toString();
    }),
    vscode.window.onDidEndTerminalShellExecution((e) => {
      const rec = byExecution.get(e.execution);
      if (!rec) return; // started before the extension was active
      const better = e.execution.commandLine?.value;
      if (better && rec.source === "user") rec.commandLine = better;
      endRecord(rec, e.exitCode);
    }),
  );
}

function waitFinished(rec: ExecRecord, ms: number): Promise<boolean> {
  if (isFinished(rec)) return Promise.resolve(true);
  if (ms <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      const i = rec.waiters.indexOf(done);
      if (i >= 0) rec.waiters.splice(i, 1);
      resolve(isFinished(rec));
    }, ms);
    rec.waiters.push(done);
  });
}

function waitShellIntegration(terminal: vscode.Terminal, ms: number): Promise<vscode.TerminalShellIntegration | undefined> {
  if (terminal.shellIntegration) return Promise.resolve(terminal.shellIntegration);
  return new Promise((resolve) => {
    const sub = vscode.window.onDidChangeTerminalShellIntegration((e) => {
      if (e.terminal !== terminal) return;
      clearTimeout(timer);
      sub.dispose();
      resolve(e.shellIntegration);
    });
    const timer = setTimeout(() => {
      sub.dispose();
      resolve(terminal.shellIntegration);
    }, ms);
  });
}

// ------------------------------------------------------------------ output

// OSC (title, shell integration marks), cursor moves, other escapes.
const OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;
const CSI = /\x1b\[([0-?]*)[ -/]*([@-~])/g;
const ESC_OTHER = /\x1b[()*+][0-9A-Za-z]|\x1b[=>78DEHMNOZc\\]/g;

/** Turns raw terminal output into plain text: strips escapes, applies \r and backspace, trims blank runs. */
export function cleanOutput(raw: string): string {
  let s = raw.replace(OSC, "");
  s = s.replace(CSI, (_m, args: string, final: string) => {
    if (final === "C") return " ".repeat(clamp(Number.parseInt(args, 10) || 1, 1, 200)); // cursor forward
    if (final === "H" || final === "f" || final === "E") return "\n"; // cursor to a new line (ConPTY repaints)
    return "";
  });
  s = s.replace(ESC_OTHER, "").replace(/\x1b/g, "");
  s = s.replace(/\r+\n/g, "\n");
  const lines = s.split("\n").map((line) => {
    if (line.includes("\r")) {
      const parts = line.split("\r").filter((p) => p.length > 0);
      line = parts.length ? parts[parts.length - 1] : "";
    }
    while (/[^\x08]\x08/.test(line)) line = line.replace(/[^\x08]\x08/g, "");
    return line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").replace(/\s+$/, "");
  });
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n+$/, "");
}

function execView(rec: ExecRecord, maxChars: number) {
  const finished = isFinished(rec);
  const base: Record<string, unknown> = {
    executionId: rec.id,
    terminalId: rec.term.id,
    terminalName: rec.term.terminal.name,
    commandLine: rec.commandLine,
    cwd: rec.cwd,
    source: rec.source,
    captured: rec.captured,
    status: !rec.captured ? "sent" : finished ? "finished" : "running",
    exitCode: rec.captured && rec.ended ? rec.exitCode : undefined,
    startedAt: new Date(rec.startedAt).toISOString(),
    durationMs: rec.captured ? (rec.endedAt ?? Date.now()) - rec.startedAt : undefined,
  };
  if (!rec.captured) {
    base.note = "Sent without shell integration: output and exit code cannot be read back. Use pwsh, bash, zsh or fish.";
    return base;
  }
  const text = cleanOutput(rec.raw);
  const truncated = text.length > maxChars || rec.rawDropped > 0;
  base.output = text.length > maxChars ? text.slice(text.length - maxChars) : text;
  if (truncated) {
    base.outputTruncated = true;
    base.totalChars = text.length + rec.rawDropped;
    base.note = "Output truncated: only the last part is shown (raise maxChars to see more).";
  }
  return base;
}

// --------------------------------------------------------------- resolving

function terminalSummary(t: TermInfo) {
  const last = t.history[t.history.length - 1];
  const running = t.history.filter((r) => r.captured && !isFinished(r));
  const cwd = t.terminal.shellIntegration?.cwd;
  return {
    terminalId: t.id,
    name: t.terminal.name,
    isActive: vscode.window.activeTerminal === t.terminal,
    createdByAgent: t.createdByAgent,
    shellIntegration: Boolean(t.terminal.shellIntegration),
    cwd: cwd ? (displayPath(cwd) ?? cwd.toString()) : undefined,
    exited: t.terminal.exitStatus !== undefined,
    exitCode: t.terminal.exitStatus?.code,
    busy: running.length > 0,
    executions: t.history.length,
    lastExecution: last
      ? {
          executionId: last.id,
          commandLine: last.commandLine,
          source: last.source,
          status: !last.captured ? "sent" : isFinished(last) ? "finished" : "running",
          exitCode: last.captured && last.ended ? last.exitCode : undefined,
        }
      : undefined,
  };
}

function findTerminal(id: string | undefined): TermInfo {
  if (!id || id === "active") {
    const active = vscode.window.activeTerminal;
    if (!active) throw new HandlerError("NO_TERMINAL", "This VS Code window has no terminal open. Use run_in_terminal to create one.");
    return info(active);
  }
  for (const t of terms.values()) {
    if (t.id === id && !t.closed) return t;
  }
  const byName = [...terms.values()].filter((t) => !t.closed && t.terminal.name === id);
  if (byName.length === 1) return byName[0];
  const known = [...terms.values()].map((t) => `${t.id} (${t.terminal.name})`).join(", ") || "none";
  throw new HandlerError("UNKNOWN_TERMINAL", `No open terminal "${id}". Open terminals: ${known}.`);
}

function isBusy(t: TermInfo): boolean {
  return t.history.some((r) => r.captured && !isFinished(r));
}

function cwdFor(raw: string | undefined): vscode.Uri | string | undefined {
  if (!raw) return undefined;
  const candidates = candidateUris(raw);
  return candidates[0] ?? raw;
}

// ---------------------------------------------------------------- handlers

export async function listTerminals() {
  requireAccess("read");
  const active = vscode.window.activeTerminal;
  const list = vscode.window.terminals.map((terminal) => terminalSummary(info(terminal)));
  return {
    access: terminalAccess(),
    activeTerminalId: active ? info(active).id : null,
    terminals: list,
  };
}

export async function runInTerminal(p: Params) {
  requireAccess("readWrite");
  const command = str(p.command);
  if (!command) throw new HandlerError("BAD_REQUEST", "command is required.");
  const waitMs = clamp(num(p.waitSeconds) ?? 20, 0, 600) * 1000;
  const maxChars = clamp(num(p.maxChars) ?? 20000, 100, 500000);
  const show = bool(p.show, true);
  const wanted = str(p.terminalId);

  let t: TermInfo | undefined;
  let created = false;
  if (wanted && !bool(p.newTerminal, false)) {
    t = findTerminal(wanted);
  } else if (!bool(p.newTerminal, false)) {
    // Reuse an idle terminal this bridge created; never hijack a busy one.
    t = [...terms.values()].reverse().find((x) => x.createdByAgent && !x.closed && x.terminal.exitStatus === undefined && !isBusy(x));
  }
  if (!t) {
    const terminal = vscode.window.createTerminal({
      name: str(p.name) ?? AGENT_TERMINAL_NAME,
      cwd: cwdFor(str(p.cwd)),
      shellPath: str(p.shellPath),
    });
    t = info(terminal, true);
    t.createdByAgent = true;
    created = true;
  }
  if (t.terminal.exitStatus !== undefined) throw new HandlerError("TERMINAL_EXITED", `Terminal ${t.id} has already exited.`);
  if (isBusy(t)) {
    const running = t.history.filter((r) => r.captured && !isFinished(r)).map((r) => `${r.id}: ${r.commandLine}`).join("; ");
    throw new HandlerError(
      "TERMINAL_BUSY",
      `Terminal ${t.id} (${t.terminal.name}) is still running a command (${running}). ` +
        "Wait with read_terminal, stop it with send_terminal_input key=ctrl+c, or pass newTerminal=true.",
    );
  }
  if (show) t.terminal.show(true);

  const shell = await waitShellIntegration(t.terminal, created ? 10000 : 3000);
  if (!shell) {
    t.terminal.sendText(command, true);
    const rec = newRecord(t, command, "agent", false);
    return { created, ...execView(rec, maxChars) };
  }
  const execution = shell.executeCommand(command);
  const rec = track(t.terminal, execution, "agent", command);
  rec.source = "agent";
  rec.commandLine = command;
  rec.awaitingStart = true;
  t.pending = rec;
  await waitFinished(rec, waitMs);
  const view = execView(rec, maxChars);
  if (view.status === "running") {
    view.note = `Still running after ${waitMs / 1000}s. Call read_terminal with executionId "${rec.id}" (and waitSeconds) to follow it.`;
  }
  return { created, ...view };
}

export async function readTerminal(p: Params) {
  requireAccess("read");
  const maxChars = clamp(num(p.maxChars) ?? 20000, 100, 500000);
  const waitMs = clamp(num(p.waitSeconds) ?? 0, 0, 600) * 1000;
  const executionId = str(p.executionId);

  if (executionId) {
    for (const t of terms.values()) {
      const rec = t.history.find((r) => r.id === executionId);
      if (rec) {
        await waitFinished(rec, waitMs);
        return execView(rec, maxChars);
      }
    }
    throw new HandlerError("UNKNOWN_EXECUTION", `No recorded execution "${executionId}" (it may have been dropped from history or its terminal was closed).`);
  }

  const t = findTerminal(str(p.terminalId));
  const last = clamp(Math.trunc(num(p.last) ?? 1), 1, HISTORY_CAP);
  const latest = t.history[t.history.length - 1];
  if (latest && waitMs > 0) await waitFinished(latest, waitMs);
  const executions = t.history.slice(-last).map((r) => execView(r, maxChars));
  return {
    ...terminalSummary(t),
    executions,
    ...(t.history.length === 0
      ? {
          note: t.terminal.shellIntegration
            ? "No command has run in this terminal since the bridge started."
            : "This terminal has no shell integration, so its commands cannot be recorded (use pwsh, bash, zsh or fish).",
        }
      : {}),
  };
}

const KEYS: Record<string, string> = {
  "ctrl+c": "\x03",
  "ctrl+d": "\x04",
  "ctrl+z": "\x1a",
  enter: "\r",
  escape: "\x1b",
  tab: "\t",
  up: "\x1b[A",
  down: "\x1b[B",
};

export async function sendTerminalInput(p: Params) {
  requireAccess("readWrite");
  const t = findTerminal(str(p.terminalId));
  if (t.terminal.exitStatus !== undefined) throw new HandlerError("TERMINAL_EXITED", `Terminal ${t.id} has already exited.`);
  const key = str(p.key);
  const text = typeof p.text === "string" ? p.text : undefined;
  if (key === undefined && text === undefined) throw new HandlerError("BAD_REQUEST", "Pass text or key.");
  if (key !== undefined && !(key in KEYS)) {
    throw new HandlerError("BAD_REQUEST", `Unknown key "${key}". Use one of: ${Object.keys(KEYS).join(", ")}.`);
  }
  if (bool(p.show, true)) t.terminal.show(true);
  if (text !== undefined) t.terminal.sendText(text, bool(p.addNewLine, true));
  if (key !== undefined) t.terminal.sendText(KEYS[key], false);
  return { terminalId: t.id, name: t.terminal.name, sent: { ...(text !== undefined ? { text } : {}), ...(key ? { key } : {}) } };
}
