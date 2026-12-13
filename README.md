# vscode-bridge-mcp

Live VS Code access for MCP agents. A tiny VS Code extension plus a lean STDIO MCP server let an agent
read and edit what is **open right now** in your editor: unsaved buffers, untitled tabs, selections,
cursors and diagnostics. Edits land as one undoable step (Ctrl+Z works) and **nothing is ever saved to disk**.

[Português abaixo](#português)

## How it works

```mermaid
flowchart LR
  A[MCP client / agent] -- STDIO --> S[vscode-bridge-mcp<br/>Node, single file]
  S -- "WebSocket 127.0.0.1:9878<br/>token header, no Origin" --> W1[VS Code window 1<br/>extension]
  S -- WebSocket --> W2[VS Code window 2<br/>extension]
```

- **`mcp-server/`**: Node + TypeScript, bundled into one file (`mcp-server/dist/index.js`, no `node_modules`
  needed at runtime). Speaks MCP over STDIO and runs a WebSocket server on `127.0.0.1:9878`.
- **`vscode-extension/`**: activates on startup, connects every VS Code window to the server (automatic
  reconnect with backoff), and answers requests with the VS Code API (`WorkspaceEdit`, tabs, diagnostics).
- **Several windows**: each window announces an id, its folders, its active tab and whether it is focused.
  Tools without `windowId` go to the focused window, or the most recently focused one.
- **Several machines / WSL**: run one server per machine. The extension runs on the UI side
  (`extensionKind: ["ui"]`), so a Remote-WSL window still talks to the bridge on its Windows host and reports
  `machineName`, `remoteName` and `remoteAuthority` (e.g. `wsl+Arch`).

## Tools

| Tool | What it does |
| --- | --- |
| `get_context` | Connected windows + active editor: URI, language, dirty/untitled, cursor(s), selected text (1-based) |
| `list_tabs` | Every tab in every group (untitled included); all windows when no `windowId` |
| `read_document` | Live text of an open tab, unsaved changes included; optional line range and line numbers |
| `edit_document` | `replace_selection`, `replace_range` (1-based), `insert_at_cursor`, `replace_all`; one undo step, never saves |
| `create_untitled` | New unsaved tab with content and language |
| `open_file` | Open a file (URI, Windows path, POSIX/WSL path, or relative) and optionally select a range |
| `get_diagnostics` | Problems panel: `active`, `document`, `open` or `all`, with severity filter and limit |

Documents can be targeted by `uri` (`untitled:`, `file://`, `vscode-remote://`), `path` (Windows, POSIX or
relative to a workspace folder) or `title` (tab label). In a WSL window, `C:\x` becomes `/mnt/c/x`.

## Install

Requirements: Node 20+ (Node 22+ to run the tests), VS Code 1.90+.

```bash
npm install
npm run build      # mcp-server/dist/index.js + vscode-extension/dist/extension.js
npm run package    # dist/openbot-vscode-bridge-<version>.vsix
```

1. Install the extension: `code --install-extension dist/openbot-vscode-bridge-0.1.0.vsix`
   (or Extensions view > `...` > Install from VSIX). The status bar shows `OpenBot MCP: Off` until the server runs.
2. Add the server to your MCP client (STDIO):

```json
{
  "mcpServers": {
    "vscode": {
      "command": "node",
      "args": ["/absolute/path/to/vscode-bridge-mcp/mcp-server/dist/index.js"],
      "env": { "VSCODE_BRIDGE_PORT": "9878" }
    }
  }
}
```

`mcp-server/dist/index.js` is self-contained: copy that single file to another machine and run it with Node.

### Settings and environment

| Name | Where | Default |
| --- | --- | --- |
| `VSCODE_BRIDGE_PORT` | server env (and extension host env) | `9878` |
| `openbotBridge.port` | VS Code setting (must match the server) | `9878` |
| `openbotBridge.enabled` | VS Code setting | `true` |
| `VSCODE_BRIDGE_TIMEOUT_MS` | server env, per request | `15000` |
| `VSCODE_BRIDGE_DIR` | both: folder of the token file | see below |

Commands: **OpenBot: Copy Selection / Context** (also in the editor context menu), **OpenBot: Reconnect MCP
Bridge**, **OpenBot: Show MCP Bridge Status** (click the status bar item).

## Security

- Listens on `127.0.0.1` only. Plain HTTP requests get `404`.
- WebSocket upgrades carrying an `Origin` header are rejected (`403`): browsers always send it, the extension never does.
- The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (DNS-rebinding guard).
- A random per-user token is required in the `x-vscode-bridge-token` header (`401` otherwise). It lives in
  `%LOCALAPPDATA%\vscode-bridge-mcp\token` on Windows (ACL limited to the current user) or
  `$XDG_STATE_HOME/vscode-bridge-mcp/token` / `~/.local/state/vscode-bridge-mcp/token` (mode 600) elsewhere.
  Delete the file to rotate it.
- No shell or command execution tool, no telemetry, no network calls besides the local socket.
- Edits never save. A document with autosave enabled in VS Code will still be saved by VS Code itself.

## Development

```bash
npm test           # typecheck + build + package + unit/integration tests (node:test)
npm run test:e2e   # real VS Code (downloaded into .vscode-test/), opens a window for a few seconds
```

See `AGENTS.md` for the code map and rules.

## License

MIT © franKinyu_SKETCH

---

## Português

Acesso ao VS Code ao vivo pra agentes MCP. Uma extensão pequena + um servidor MCP STDIO enxuto deixam o
agente ler e editar o que está **aberto agora** no editor: buffers não salvos, abas sem título, seleção,
cursor e diagnósticos (aba Problemas). A edição entra como um passo só de desfazer (Ctrl+Z funciona) e
**nada é salvo no disco**.

### Como funciona

- **`mcp-server/`**: Node + TypeScript num arquivo só (`mcp-server/dist/index.js`, sem `node_modules`).
  Fala MCP por STDIO e abre um WebSocket em `127.0.0.1:9878`.
- **`vscode-extension/`**: liga junto com o VS Code, conecta cada janela no servidor (reconecta sozinha) e
  responde usando a API do VS Code.
- **Várias janelas**: sem `windowId`, a ferramenta vai pra janela em foco ou a última que teve foco.
- **Várias máquinas / WSL**: um servidor por máquina. A extensão roda no lado da interface
  (`extensionKind: ["ui"]`), então uma janela Remote-WSL conversa com a ponte do Windows e informa
  `machineName`, `remoteName` e `remoteAuthority` (ex.: `wsl+Arch`).

### Ferramentas

`get_context`, `list_tabs`, `read_document`, `edit_document`, `create_untitled`, `open_file`,
`get_diagnostics` (detalhes na tabela em inglês acima). O documento pode ser indicado por `uri`, `path`
(Windows, POSIX ou relativo à pasta do workspace) ou `title` (nome da aba). Em janela WSL, `C:\x` vira `/mnt/c/x`.

### Instalar

1. `npm install`, `npm run build`, `npm run package`.
2. Instalar a extensão: `code --install-extension dist/openbot-vscode-bridge-0.1.0.vsix`.
3. Configurar o cliente MCP com `node /caminho/absoluto/mcp-server/dist/index.js` (exemplo JSON acima).
   O `index.js` é autossuficiente: pra outra máquina, basta copiar esse arquivo.

### Segurança

- Escuta só em `127.0.0.1`; HTTP comum recebe `404`.
- Conexão com header `Origin` é recusada (`403`), e o `Host` precisa ser `127.0.0.1`/`localhost`.
- Token aleatório por usuário no header `x-vscode-bridge-token`, guardado em
  `%LOCALAPPDATA%\vscode-bridge-mcp\token` (permissão só do usuário). Apagar o arquivo gera outro.
- Sem ferramenta de shell/comando, sem telemetria, sem rede externa.
- Nunca salva. Se o autosave do VS Code estiver ligado, quem salva é o próprio VS Code.

### Licença

MIT © franKinyu_SKETCH
