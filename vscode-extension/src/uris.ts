import * as vscode from "vscode";

const WIN_DRIVE = /^[a-zA-Z]:[\\/]/;
const WSL_UNC = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\?(.*)$/i;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;

/**
 * Remote authority of this window (e.g. "wsl+archlinux"), taken from the
 * workspace folders, then from the active editor or any open tab.
 */
export function windowRemoteAuthority(): string | undefined {
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    if (f.uri.scheme === "vscode-remote" && f.uri.authority) return f.uri.authority;
  }
  if (!vscode.env.remoteName) return undefined;
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active?.scheme === "vscode-remote" && active.authority) return active.authority;
  for (const uri of openTabUris()) {
    if (uri.scheme === "vscode-remote" && uri.authority) return uri.authority;
  }
  return undefined;
}

/** URIs of all text tabs (both sides of diffs) in every group. */
export function openTabUris(): vscode.Uri[] {
  const out: vscode.Uri[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (input instanceof vscode.TabInputText) out.push(input.uri);
      else if (input instanceof vscode.TabInputTextDiff) out.push(input.modified, input.original);
    }
  }
  return out;
}

export function sameUri(a: vscode.Uri, b: vscode.Uri): boolean {
  if (a.toString() === b.toString()) return true;
  if (a.scheme !== b.scheme) return false;
  if (a.scheme === "file" && process.platform === "win32") {
    return a.fsPath.toLowerCase() === b.fsPath.toLowerCase();
  }
  return a.authority.toLowerCase() === b.authority.toLowerCase() && a.path === b.path;
}

function remoteUri(authority: string, posixPath: string): vscode.Uri {
  return vscode.Uri.from({ scheme: "vscode-remote", authority, path: posixPath });
}

/** C:\dir\file -> /mnt/c/dir/file */
function windowsToWslPath(p: string): string {
  const drive = p[0].toLowerCase();
  return `/mnt/${drive}/${p.slice(3).replace(/\\/g, "/")}`;
}

/**
 * Turns user input (URI, Windows path, WSL UNC path, POSIX path or a path
 * relative to a workspace folder) into candidate URIs for this window,
 * most likely first.
 */
export function candidateUris(input: string): vscode.Uri[] {
  const raw = input.trim();
  const authority = windowRemoteAuthority();
  const isWsl = authority?.toLowerCase().startsWith("wsl+") ?? false;

  const unc = WSL_UNC.exec(raw);
  if (unc) {
    const distro = unc[1];
    const posix = `/${unc[2].replace(/\\/g, "/")}`;
    const local = vscode.Uri.file(raw);
    if (authority && authority.toLowerCase() === `wsl+${distro.toLowerCase()}`) return [remoteUri(authority, posix), local];
    return [local];
  }
  if (WIN_DRIVE.test(raw)) {
    const local = vscode.Uri.file(raw);
    return isWsl && authority ? [remoteUri(authority, windowsToWslPath(raw)), local] : [local];
  }
  if (SCHEME.test(raw)) return [vscode.Uri.parse(raw, true)];
  if (raw.startsWith("/")) {
    return authority ? [remoteUri(authority, raw), vscode.Uri.file(raw)] : [vscode.Uri.file(raw)];
  }
  // Relative: try every workspace folder.
  const rel = raw.replace(/\\/g, "/").replace(/^\.\//, "");
  return (vscode.workspace.workspaceFolders ?? []).map((f) => vscode.Uri.joinPath(f.uri, rel));
}

/** Human-friendly path: fsPath for file:, POSIX path for remote and untitled. */
export function displayPath(uri: vscode.Uri): string | undefined {
  if (uri.scheme === "file") return uri.fsPath;
  if (uri.scheme === "vscode-remote" || uri.scheme === "untitled") return uri.path;
  return undefined;
}
