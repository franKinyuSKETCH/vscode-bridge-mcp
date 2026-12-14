import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { BridgeMethod, DocTarget, FolderInfo, WindowState } from "../../shared/protocol.js";
import { HandlerError } from "./errors.js";
import { listTerminals, readTerminal, runInTerminal, sendTerminalInput } from "./terminals.js";
import { candidateUris, displayPath, openTabUris, sameUri, windowRemoteAuthority } from "./uris.js";

export { HandlerError };

type Params = Record<string, unknown>;

// ------------------------------------------------------------------ helpers

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const bool = (v: unknown, dflt: boolean): boolean => (typeof v === "boolean" ? v : dflt);

const pos1 = (p: vscode.Position) => ({ line: p.line + 1, column: p.character + 1 });
const range1 = (r: vscode.Range) => ({ start: pos1(r.start), end: pos1(r.end) });

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

function tabFor(uri: vscode.Uri): vscode.Tab | undefined {
  let fallback: vscode.Tab | undefined;
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputText && sameUri(tab.input.uri, uri)) {
        if (group.isActive && tab.isActive) return tab;
        fallback ??= tab;
      }
    }
  }
  return fallback;
}

function labelFor(doc: vscode.TextDocument): string {
  return tabFor(doc.uri)?.label ?? (doc.isUntitled ? doc.uri.path : path.posix.basename(doc.uri.path));
}

export function machineInfo() {
  return {
    machineName: os.hostname(),
    remoteName: vscode.env.remoteName ?? "local",
    remoteAuthority: windowRemoteAuthority(),
  };
}

export function folders(): FolderInfo[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => ({
    name: f.name,
    uri: f.uri.toString(),
    scheme: f.uri.scheme,
    path: displayPath(f.uri),
  }));
}

export function docInfo(doc: vscode.TextDocument) {
  return {
    uri: doc.uri.toString(),
    scheme: doc.uri.scheme,
    path: displayPath(doc.uri),
    remoteAuthority: doc.uri.scheme === "vscode-remote" ? doc.uri.authority : undefined,
    label: labelFor(doc),
    languageId: doc.languageId,
    isDirty: doc.isDirty,
    isUntitled: doc.isUntitled,
    lineCount: doc.lineCount,
    version: doc.version,
    eol: doc.eol === vscode.EndOfLine.CRLF ? "CRLF" : "LF",
  };
}

export function windowState(): WindowState {
  const doc = vscode.window.activeTextEditor?.document;
  return {
    focused: vscode.window.state.focused,
    ...machineInfo(),
    workspaceName: vscode.workspace.name,
    workspaceFolders: folders(),
    activeEditor: doc
      ? { uri: doc.uri.toString(), label: labelFor(doc), languageId: doc.languageId, isDirty: doc.isDirty, isUntitled: doc.isUntitled }
      : null,
  };
}

/** All document URIs this window knows about: open tabs first, then loaded documents. */
function knownUris(): vscode.Uri[] {
  const out: vscode.Uri[] = [];
  const add = (u: vscode.Uri) => {
    if (!out.some((o) => sameUri(o, u))) out.push(u);
  };
  openTabUris().forEach(add);
  vscode.workspace.textDocuments.forEach((d) => add(d.uri));
  return out;
}

async function loadDoc(uri: vscode.Uri): Promise<vscode.TextDocument> {
  return vscode.workspace.textDocuments.find((d) => sameUri(d.uri, uri)) ?? (await vscode.workspace.openTextDocument(uri));
}

function target(p: Params): DocTarget {
  return { uri: str(p.uri), path: str(p.path), title: str(p.title) };
}

/** Resolves an open document. With no target: the active editor (or active text tab). */
async function resolveDocument(t: DocTarget): Promise<vscode.TextDocument> {
  if (!t.uri && !t.path && !t.title) {
    const editor = vscode.window.activeTextEditor;
    if (editor) return editor.document;
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (input instanceof vscode.TabInputText) return loadDoc(input.uri);
    throw new HandlerError(
      "NO_ACTIVE_EDITOR",
      "No active text editor in this window (focus may be in a panel or a non-text tab). Pass uri, path or title.",
    );
  }
  const known = knownUris();
  const spec = t.uri ?? t.path;
  if (spec) {
    for (const candidate of candidateUris(spec)) {
      const hit = known.find((u) => sameUri(u, candidate));
      if (hit) return loadDoc(hit);
    }
    throw new HandlerError(
      "NOT_OPEN",
      `"${spec}" is not open in this VS Code window. Use open_file first, or list_tabs to see what is open.`,
    );
  }
  const title = t.title!.toLowerCase();
  const matches = known.filter((u) => {
    const tab = tabFor(u);
    return (
      tab?.label.toLowerCase() === title ||
      (u.scheme === "untitled" && u.path.toLowerCase() === title) ||
      path.posix.basename(u.path).toLowerCase() === title
    );
  });
  if (matches.length === 0) {
    throw new HandlerError("NOT_OPEN", `No open tab titled "${t.title}". Use list_tabs to see open tabs.`);
  }
  if (matches.length > 1) {
    throw new HandlerError(
      "AMBIGUOUS",
      `Several open tabs match "${t.title}": ${matches.map((u) => u.toString()).join(", ")}. Pass uri instead.`,
    );
  }
  return loadDoc(matches[0]);
}

function editorFor(doc: vscode.TextDocument): vscode.TextEditor | undefined {
  const active = vscode.window.activeTextEditor;
  if (active?.document === doc) return active;
  return vscode.window.visibleTextEditors.find((e) => e.document === doc);
}

function fullRange(doc: vscode.TextDocument): vscode.Range {
  return new vscode.Range(new vscode.Position(0, 0), doc.lineAt(doc.lineCount - 1).range.end);
}

function numberedLines(doc: vscode.TextDocument, from: number, to: number): string {
  const width = String(to + 1).length;
  const lines: string[] = [];
  for (let i = from; i <= to; i++) lines.push(`${String(i + 1).padStart(width)}| ${doc.lineAt(i).text}`);
  return lines.join("\n");
}

// ----------------------------------------------------------------- handlers

async function getContext(p: Params) {
  const maxChars = num(p.maxChars) ?? 20000;
  const contextLines = Math.min(50, Math.max(0, num(p.contextLines) ?? 0));
  const editor = vscode.window.activeTextEditor;
  const base = { window: { ...machineInfo(), focused: vscode.window.state.focused, workspaceName: vscode.workspace.name, workspaceFolders: folders() } };
  if (!editor) {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    return {
      ...base,
      activeEditor: null,
      activeTab: tab ? { label: tab.label, isDirty: tab.isDirty } : null,
      note: "No active text editor (focus may be in a panel, terminal or a non-text tab).",
    };
  }
  const doc = editor.document;
  let budget = maxChars;
  const selections = editor.selections.map((s, i) => {
    const raw = s.isEmpty ? "" : doc.getText(s);
    const { text, truncated } = truncate(raw, Math.max(0, budget));
    budget -= text.length;
    return {
      index: i,
      ...range1(s),
      cursor: pos1(s.active),
      isEmpty: s.isEmpty,
      ...(s.isEmpty ? {} : { text, ...(truncated ? { truncated: true, totalChars: raw.length } : {}) }),
    };
  });
  const result: Record<string, unknown> = {
    ...base,
    activeEditor: docInfo(doc),
    cursor: pos1(editor.selection.active),
    selections,
    visibleLines: editor.visibleRanges.map((r) => ({ start: r.start.line + 1, end: r.end.line + 1 })),
  };
  if (contextLines > 0) {
    const sel = editor.selection;
    const from = Math.max(0, sel.start.line - contextLines);
    const to = Math.min(doc.lineCount - 1, sel.end.line + contextLines);
    result.surroundingLines = { startLine: from + 1, endLine: to + 1, text: numberedLines(doc, from, to) };
  }
  return result;
}

function tabInfo(tab: vscode.Tab) {
  const base = { label: tab.label, isActive: tab.isActive, isDirty: tab.isDirty, isPinned: tab.isPinned, isPreview: tab.isPreview };
  const input = tab.input;
  if (input instanceof vscode.TabInputText) {
    const doc = vscode.workspace.textDocuments.find((d) => sameUri(d.uri, input.uri));
    return {
      ...base,
      kind: "text",
      uri: input.uri.toString(),
      scheme: input.uri.scheme,
      path: displayPath(input.uri),
      isUntitled: input.uri.scheme === "untitled",
      ...(doc ? { languageId: doc.languageId, lineCount: doc.lineCount } : { loaded: false }),
    };
  }
  if (input instanceof vscode.TabInputTextDiff) {
    return { ...base, kind: "diff", original: input.original.toString(), modified: input.modified.toString() };
  }
  if (input instanceof vscode.TabInputNotebook) return { ...base, kind: "notebook", uri: input.uri.toString(), notebookType: input.notebookType };
  if (input instanceof vscode.TabInputNotebookDiff) return { ...base, kind: "notebook-diff", modified: input.modified.toString() };
  if (input instanceof vscode.TabInputCustom) return { ...base, kind: "custom", uri: input.uri.toString(), viewType: input.viewType };
  if (input instanceof vscode.TabInputWebview) return { ...base, kind: "webview", viewType: input.viewType };
  if (input instanceof vscode.TabInputTerminal) return { ...base, kind: "terminal" };
  return { ...base, kind: "other" };
}

async function listTabs() {
  const groups = vscode.window.tabGroups.all.map((g) => ({
    viewColumn: g.viewColumn,
    isActive: g.isActive,
    tabs: g.tabs.map(tabInfo),
  }));
  const tabCount = groups.reduce((n, g) => n + g.tabs.length, 0);
  return { tabCount, groups };
}

async function readDocument(p: Params) {
  const doc = await resolveDocument(target(p));
  const maxChars = num(p.maxChars) ?? 200000;
  const start = Math.max(1, num(p.startLine) ?? 1);
  const end = Math.min(doc.lineCount, num(p.endLine) ?? doc.lineCount);
  if (start > doc.lineCount) {
    throw new HandlerError("OUT_OF_RANGE", `startLine ${start} is past the end of the document (${doc.lineCount} lines).`);
  }
  if (end < start) throw new HandlerError("OUT_OF_RANGE", `endLine ${end} is before startLine ${start}.`);

  const lineNumbers = bool(p.lineNumbers, false);
  const width = String(end).length;
  const parts: string[] = [];
  let used = 0;
  let last = start - 1;
  for (let i = start - 1; i < end; i++) {
    const text = doc.lineAt(i).text;
    const line = lineNumbers ? `${String(i + 1).padStart(width)}| ${text}` : text;
    if (used + line.length + 1 > maxChars && parts.length > 0) break;
    parts.push(line);
    used += line.length + 1;
    last = i + 1;
  }
  const truncated = last < end;
  return {
    document: docInfo(doc),
    startLine: start,
    endLine: last,
    ...(truncated ? { truncated: true, nextStartLine: last + 1 } : {}),
    text: parts.join("\n"),
  };
}

function checkLine(doc: vscode.TextDocument, n: number | undefined, name: string, allowAppend = false): number | undefined {
  if (n === undefined) return undefined;
  const max = allowAppend ? doc.lineCount + 1 : doc.lineCount;
  if (n < 1 || n > max) throw new HandlerError("OUT_OF_RANGE", `${name} ${n} is outside 1..${max}.`);
  return n;
}

async function editDocument(p: Params) {
  const doc = await resolveDocument(target(p));
  const mode = str(p.mode);
  if (typeof p.text !== "string") throw new HandlerError("BAD_REQUEST", "text is required.");
  const text = p.text;
  const expected = num(p.expectedVersion);
  if (expected !== undefined && expected !== doc.version) {
    throw new HandlerError("VERSION_MISMATCH", `Document version is ${doc.version}, expected ${expected}. Read it again.`);
  }

  let range: vscode.Range;
  switch (mode) {
    case "replace_all":
      range = fullRange(doc);
      break;
    case "replace_range": {
      const startLine = checkLine(doc, num(p.startLine), "startLine", true);
      if (startLine === undefined) throw new HandlerError("BAD_REQUEST", "replace_range needs startLine.");
      const endLine = checkLine(doc, num(p.endLine) ?? startLine, "endLine", true)!;
      if (startLine > doc.lineCount) {
        // Append after the last line.
        range = new vscode.Range(doc.lineAt(doc.lineCount - 1).range.end, doc.lineAt(doc.lineCount - 1).range.end);
        break;
      }
      const startCol = (num(p.startColumn) ?? 1) - 1;
      const endCol = num(p.endColumn);
      const start = doc.validatePosition(new vscode.Position(startLine - 1, Math.max(0, startCol)));
      const endIdx = Math.min(endLine, doc.lineCount) - 1;
      const end =
        endCol === undefined
          ? doc.lineAt(endIdx).range.end
          : doc.validatePosition(new vscode.Position(endIdx, Math.max(0, endCol - 1)));
      if (end.isBefore(start)) throw new HandlerError("OUT_OF_RANGE", "The range end is before its start.");
      range = new vscode.Range(start, end);
      break;
    }
    case "replace_selection":
    case "insert_at_cursor": {
      const editor = editorFor(doc);
      if (!editor) {
        throw new HandlerError(
          "NOT_VISIBLE",
          `${mode} needs the document visible in an editor (it has no live selection otherwise). Use replace_range.`,
        );
      }
      range = mode === "replace_selection" ? editor.selection : new vscode.Range(editor.selection.active, editor.selection.active);
      break;
    }
    default:
      throw new HandlerError("BAD_REQUEST", `Unknown mode "${mode}".`);
  }

  const versionBefore = doc.version;
  const removedChars = doc.getText(range).length;
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, range, text);
  // applyEdit records one undo step and never saves the file.
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) throw new HandlerError("EDIT_REJECTED", "VS Code rejected the edit (read-only document or changed meanwhile).");

  return {
    document: docInfo(doc),
    mode,
    range: range1(range),
    removedChars,
    insertedChars: text.length,
    versionBefore,
    saved: false,
    undo: "Ctrl+Z in VS Code reverts this edit.",
  };
}

async function createUntitled(p: Params) {
  const language = str(p.language);
  if (language) {
    const known = await vscode.languages.getLanguages();
    if (!known.includes(language)) {
      throw new HandlerError("UNKNOWN_LANGUAGE", `Unknown language id "${language}". Examples: plaintext, markdown, typescript, python, json.`);
    }
  }
  const doc = await vscode.workspace.openTextDocument({ content: typeof p.content === "string" ? p.content : "", language });
  await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: bool(p.preserveFocus, false) });
  return { document: docInfo(doc) };
}

async function openFile(p: Params) {
  const input = str(p.path);
  if (!input) throw new HandlerError("BAD_REQUEST", "path is required.");
  let found: vscode.Uri | undefined;
  for (const candidate of candidateUris(input)) {
    try {
      const stat = await vscode.workspace.fs.stat(candidate);
      if (stat.type & vscode.FileType.Directory) throw new HandlerError("IS_DIRECTORY", `"${input}" is a folder, not a file.`);
      found = candidate;
      break;
    } catch (err) {
      if (err instanceof HandlerError) throw err;
    }
  }
  if (!found) {
    const where = windowRemoteAuthority() ? ` (window remote: ${windowRemoteAuthority()})` : "";
    throw new HandlerError("NOT_FOUND", `File not found: "${input}"${where}.`);
  }

  const doc = await vscode.workspace.openTextDocument(found);
  const line = num(p.line);
  let selection: vscode.Range | undefined;
  if (line !== undefined) {
    const start = doc.validatePosition(new vscode.Position(line - 1, Math.max(0, (num(p.column) ?? 1) - 1)));
    const endLine = num(p.endLine);
    const endColumn = num(p.endColumn);
    let end = start;
    if (endLine !== undefined) {
      const idx = Math.min(doc.lineCount, Math.max(1, endLine)) - 1;
      end = endColumn === undefined ? doc.lineAt(idx).range.end : doc.validatePosition(new vscode.Position(idx, endColumn - 1));
    }
    selection = new vscode.Range(start, end);
  }
  const editor = await vscode.window.showTextDocument(doc, {
    preview: bool(p.preview, false),
    preserveFocus: bool(p.preserveFocus, false),
    selection,
  });
  if (selection) editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  return { document: docInfo(doc), selection: range1(editor.selection) };
}

const SEVERITY = ["error", "warning", "info", "hint"] as const;

async function getDiagnostics(p: Params) {
  const t = target(p);
  const hasTarget = Boolean(t.uri || t.path || t.title);
  const scope = str(p.scope) ?? (hasTarget ? "document" : "active");
  const limit = Math.min(1000, Math.max(1, num(p.limit) ?? 100));
  const minIdx = SEVERITY.indexOf((str(p.minSeverity) ?? "hint") as (typeof SEVERITY)[number]);
  const maxSeverity = minIdx < 0 ? 3 : minIdx;

  let entries: [vscode.Uri, readonly vscode.Diagnostic[]][];
  if (scope === "all") {
    entries = vscode.languages.getDiagnostics();
  } else if (scope === "open") {
    entries = knownUris().map((u) => [u, vscode.languages.getDiagnostics(u)]);
  } else if (scope === "document" || scope === "active") {
    let uri: vscode.Uri;
    try {
      uri = (await resolveDocument(scope === "active" ? {} : t)).uri;
    } catch (err) {
      // Diagnostics can exist for files that are not open: accept a plain path/URI.
      const spec = t.uri ?? t.path;
      if (scope !== "document" || !spec || !(err instanceof HandlerError) || err.code !== "NOT_OPEN") throw err;
      uri = candidateUris(spec)[0];
    }
    entries = [[uri, vscode.languages.getDiagnostics(uri)]];
  } else {
    throw new HandlerError("BAD_REQUEST", `Unknown scope "${scope}".`);
  }

  const counts = { error: 0, warning: 0, info: 0, hint: 0 };
  const items: Record<string, unknown>[] = [];
  for (const [uri, diags] of entries) {
    for (const d of diags) {
      const sev = SEVERITY[d.severity] ?? "info";
      counts[sev]++;
      if (d.severity > maxSeverity) continue;
      const code = typeof d.code === "object" && d.code !== null ? d.code.value : d.code;
      items.push({
        uri: uri.toString(),
        path: displayPath(uri),
        severity: sev,
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        endLine: d.range.end.line + 1,
        endColumn: d.range.end.character + 1,
        message: d.message,
        source: d.source,
        code: code === undefined ? undefined : String(code),
      });
    }
  }
  items.sort(
    (a, b) =>
      SEVERITY.indexOf(a.severity as never) - SEVERITY.indexOf(b.severity as never) ||
      String(a.uri).localeCompare(String(b.uri)) ||
      (a.line as number) - (b.line as number),
  );
  return {
    scope,
    counts,
    total: items.length,
    returned: Math.min(items.length, limit),
    ...(items.length > limit ? { truncated: true } : {}),
    items: items.slice(0, limit),
  };
}

const HANDLERS: Record<BridgeMethod, (p: Params) => Promise<unknown>> = {
  get_context: getContext,
  list_tabs: listTabs,
  read_document: readDocument,
  edit_document: editDocument,
  create_untitled: createUntitled,
  open_file: openFile,
  get_diagnostics: getDiagnostics,
  list_terminals: listTerminals,
  run_in_terminal: runInTerminal,
  read_terminal: readTerminal,
  send_terminal_input: sendTerminalInput,
};

export async function handle(method: string, params: Params): Promise<unknown> {
  const fn = HANDLERS[method as BridgeMethod];
  if (!fn) throw new HandlerError("UNKNOWN_METHOD", `Unknown method "${method}".`);
  return fn(params ?? {});
}
