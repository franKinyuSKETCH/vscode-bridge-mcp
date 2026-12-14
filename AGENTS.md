# AGENTS.md - vscode-bridge-mcp

Guide for AI agents (Carmack, Maíra and others) working on this repo. Owner: franKinyu_SKETCH (Frank).

## Where things are

| Path | What |
| --- | --- |
| `shared/protocol.ts` | WebSocket protocol v1 types, `DEFAULT_PORT` (9878), `TOKEN_HEADER` |
| `shared/token.ts` | Token file location, atomic create, user-only permissions, constant-time compare |
| `mcp-server/src/bridge.ts` | WebSocket server: security checks, window registry, routing, request/timeout |
| `mcp-server/src/index.ts` | MCP STDIO server and the 11 tools (zod schemas) |
| `mcp-server/build.mjs` | esbuild -> single ESM file `mcp-server/dist/index.js` (all deps bundled) |
| `vscode-extension/src/extension.ts` | Activation, status bar, commands, copy context |
| `vscode-extension/src/client.ts` | WebSocket client: hello/state/response, reconnect with backoff |
| `vscode-extension/src/handlers.ts` | Method table (`HANDLERS`) + the 7 editor methods implemented with the VS Code API |
| `vscode-extension/src/terminals.ts` | The 4 terminal methods: access gate, shell-integration capture, history, output cleanup |
| `vscode-extension/src/errors.ts` | `HandlerError(code, message)` shared by handlers and terminals |
| `vscode-extension/src/uris.ts` | URI/path resolution (file, untitled, vscode-remote, WSL `/mnt/<drive>`, UNC `\\wsl$`) |
| `vscode-extension/package.mjs` | Build + vsce -> `dist/openbot-vscode-bridge-<version>.vsix` |
| `test/*.test.mjs` | node:test suites against the built bundle (fake windows over WebSocket) |
| `test/e2e/` | Real VS Code via @vscode/test-electron (`run-e2e.mjs` drives MCP, `suite/index.cjs` runs in the host) |

## How it works

1. The MCP client starts `node mcp-server/dist/index.js` (STDIO). It listens on `127.0.0.1:<VSCODE_BRIDGE_PORT>`.
2. Each VS Code window (extension, `extensionKind: ["ui"]`) connects with header `x-vscode-bridge-token`,
   sends `hello` (windowId, focus, machineName, remoteName, remoteAuthority, folders, active editor), then
   `state` updates. The server sends `request {id, method, params}`, the window answers `response`.
3. Routing: explicit `windowId`, else focused window with the newest `lastFocusedAt`, else most recently
   focused/connected. `list_tabs` without `windowId` asks every window.
4. Upgrade checks, in order: `Origin` present -> 403, `Host` not loopback -> 403, token wrong -> 401.

## Build and test

```bash
npm install
npm run typecheck
npm run build
npm run package     # dist/openbot-vscode-bridge-<version>.vsix
npm test            # all of the above + node:test (needs Node 22+)
npm run test:e2e    # downloads VS Code stable into .vscode-test/ once, opens a window ~15 s
```

Dependencies are pinned to exact versions. TypeScript only typechecks (`noEmit`); esbuild emits.

## Decisions

- One bundled file for the server so it can be copied to another machine (FRANKNOTE) without `npm install`.
- Edits use `WorkspaceEdit` + `workspace.applyEdit`: one undo step, never save. `replace_selection` and
  `insert_at_cursor` need a visible editor (`NOT_VISIBLE` otherwise).
- Port busy: the server keeps running, retries every 5 s and tools return `BRIDGE_NOT_LISTENING`.
- A window reconnecting with the same `windowId` replaces the old socket (close code 4000).
- Token is re-read on every handshake, so deleting the file rotates it.
- Terminal (v0.2.0): gated by `openbotBridge.terminal.access` (`off` default, `scope: application` so a
  workspace can't enable it; `readWrite` refused when the workspace is untrusted). Commands run only in a
  visible terminal, never in a busy one. Capture uses the stable shell integration API
  (`executeCommand` + `execution.read()` started at once); fallback `sendText` returns `captured: false`.
  PowerShell's shell integration reports any failure as exit code `1` (bash/zsh give the real code).
  `run_in_terminal`/`read_terminal` server timeout = `waitSeconds*1000 + 15000`.

## Working rules

- Security is non-negotiable: loopback only, reject `Origin`, token required, command execution only through
  the opt-in terminal tools (default off, visible terminal), no telemetry, no external network calls.
  Any new tool must keep these.
- No hardcoded user paths (`C:\Users\<name>`, `E:\...`). Use `%LOCALAPPDATA%`, `os.homedir()`, env vars.
- Never save documents from the extension. Never add an auto-save option.
- Code, comments, commit messages and AGENTS.md in English. README: English first, then PT-BR.
- No `git push`, GitHub repo, release or marketplace publish without Frank's OK.
- Deleting Frank's files: move to `_LIXEIRA/` (gitignored), never delete permanently.
- Commits end with: `Co-authored-by: OpenBot <335604065+openbotgit[bot]@users.noreply.github.com>`.

## Session handoff (_ANDAMENTO.md) and AGENTS.md updates

- Before ending a session, update `_ANDAMENTO.md` at the repo root so Carmack and Maíra stay in sync.
- Rewrite its fixed header: `STATUS | ÚLTIMA SESSÃO (date + agent) | FEITO | TESTADO (how) | TRAVADO | PRÓXIMO PASSO | DECISÃO PRO FRANK`.
- Add one line to the history below the header, newest on top.
- Update this AGENTS.md when the owner asks or when the structure changes (new folder, tool, build step).
- `_ANDAMENTO.md` stays untracked (it is in `.gitignore`).
