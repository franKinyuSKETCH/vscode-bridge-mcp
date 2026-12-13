import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const TOKEN_RE = /^[a-f0-9]{64}$/;

/** Per-user folder that holds the shared token. Override with VSCODE_BRIDGE_DIR. */
export function bridgeDir(): string {
  const override = process.env.VSCODE_BRIDGE_DIR;
  if (override) return override;
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(local, "vscode-bridge-mcp");
  }
  const state = process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state");
  return path.join(state, "vscode-bridge-mcp");
}

export function tokenPath(): string {
  return path.join(bridgeDir(), "token");
}

function readToken(file: string): string | undefined {
  try {
    const value = fs.readFileSync(file, "utf8").trim();
    return TOKEN_RE.test(value) ? value : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Best effort: on Windows, drop inherited ACLs and keep only the current user. */
function restrictToCurrentUser(target: string): void {
  if (process.platform !== "win32") return;
  try {
    const user = os.userInfo().username;
    execFileSync("icacls", [target, "/inheritance:r", "/grant:r", `${user}:F`], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 5000,
    });
  } catch {
    // %LOCALAPPDATA% is already private to the user; this is only hardening.
  }
}

/**
 * Returns the shared token, creating it atomically on first use.
 * Both the MCP server and the VS Code extension call this, so whichever
 * starts first creates the file and the other one reads it.
 */
export function readOrCreateToken(): string {
  const file = tokenPath();
  const existing = readToken(file);
  if (existing) return existing;

  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, token, { mode: 0o600 });
  restrictToCurrentUser(tmp);
  try {
    if (fs.existsSync(file)) {
      // Present but unreadable/invalid content: replace it.
      fs.renameSync(tmp, file);
      return token;
    }
    // link() fails with EEXIST if another process won the race: then use theirs.
    fs.linkSync(tmp, file);
    return token;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const winner = readToken(file);
      if (winner) return winner;
    }
    throw err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Constant-time comparison of two token strings. */
export function tokensMatch(given: string | undefined, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
