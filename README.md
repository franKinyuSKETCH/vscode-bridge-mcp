# vscode-bridge-mcp

Live VS Code access for MCP agents. A tiny VS Code extension plus a lean STDIO MCP server let an agent
read and edit what is **open right now** in your editor: unsaved buffers, untitled tabs, selections,
cursors and diagnostics. Edits land as one undoable step (Ctrl+Z works) and **nothing is ever saved to disk**.
Optionally (off by default) it can also run commands in the integrated terminal and read their output, so
you watch every command live and the agent sees the result.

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
| `list_terminals` | Integrated terminals: id, name, shell integration, busy/idle, last command and exit code |
| `run_in_terminal` | Run a command in a visible terminal (the `OpenBot` one by default), wait up to `waitSeconds` and return clean output + exit code |
| `read_terminal` | Output of a command by `executionId`, or the last commands of a terminal (also the ones **you** typed); can wait for a running command |
| `send_terminal_input` | Type text or press a key (`ctrl+c`, `ctrl+d`, `ctrl+z`, `enter`, `escape`, `tab`, `up`, `down`) in a terminal |

Documents can be targeted by `uri` (`untitled:`, `file://`, `vscode-remote://`), `path` (Windows, POSIX or
relative to a workspace folder) or `title` (tab label). In a WSL window, `C:\x` becomes `/mnt/c/x`.

## Terminal (opt-in)

The terminal tools are **off by default**. Turn them on in your **user** settings (a workspace's
`.vscode/settings.json` cannot do it, the setting is application-scoped):

```json
"openbotBridge.terminal.access": "readWrite"
```

| Value | Allows |
| --- | --- |
| `off` (default) | Nothing: every terminal tool returns `TERMINAL_ACCESS_DENIED` |
| `read` | `list_terminals` and `read_terminal` only |
| `readWrite` | Also `run_in_terminal` and `send_terminal_input` (refused in an untrusted workspace) |

How it behaves:

- Commands run in a **visible** terminal named `OpenBot` (created on first use, reused while idle), so you
  see everything the agent types. A busy terminal is never interrupted: you get `TERMINAL_BUSY`.
- Output and exit code come from VS Code **shell integration** (VS Code 1.93+, on by default for pwsh,
  PowerShell, bash, zsh and fish). Escape sequences are stripped; long output keeps the tail
  (`maxChars`, default 20000). Long builds: `run_in_terminal` returns `status: "running"` with an
  `executionId`, then `read_terminal` waits for the end.
- Commands **you** type in any terminal are recorded too (`source: "user"`), so you can build by hand and
  ask the agent to read the result. History keeps the last 30 commands per terminal.
- Limits: **PowerShell reports only `0` or `1`** as exit code (any failure is `1`); bash/zsh report the real
  code. Shells without shell integration (for example `cmd.exe`) still receive the command, but output
  can't be captured (`captured: false`).
- **bash: empty output with exit code 0?** VS Code's bash integration wraps only the first entry of a
  `PROMPT_COMMAND` array. Prompt tools such as oh-my-posh turn it into an array with several entries, and the
  extra entries make VS Code mark the command as started only after it finished, so no output is read (VS Code's
  own terminal features lose it too). Fix it in `~/.bashrc`, after the prompt tool's `init` line:

  ```bash
  if [ "${TERM_PROGRAM:-}" = vscode ] && [ "${#PROMPT_COMMAND[@]}" -gt 1 ]; then
    __pc="$(printf '%s\n' "${PROMPT_COMMAND[@]}")"; unset PROMPT_COMMAND; PROMPT_COMMAND="$__pc"; unset __pc
  fi
  ```

## Install

Requirements: Node 20+ (Node 22+ to run the tests), VS Code 1.93+.

```bash
npm install
npm run build      # mcp-server/dist/index.js + vscode-extension/dist/extension.js
npm run package    # dist/openbot-vscode-bridge-<version>.vsix
```

1. Install the extension: `code --install-extension dist/openbot-vscode-bridge-0.2.1.vsix`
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
| `openbotBridge.terminal.access` | VS Code **user** setting: `off`, `read`, `readWrite` | `off` |
| `VSCODE_BRIDGE_TIMEOUT_MS` | server env, per request (terminal waits add `waitSeconds` + 15 s) | `15000` |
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
- Running commands is **opt-in** (`openbotBridge.terminal.access`, default `off`), user-scope only, refused in
  untrusted workspaces, and always happens in a visible terminal. With `readWrite`, an agent that can reach
  this server can run anything your shell can: turn it on only for agents you trust.
- No telemetry, no network calls besides the local socket.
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
**nada é salvo no disco**. Opcionalmente (desligado por padrão) também roda comandos no terminal integrado
e lê a saída: você acompanha tudo ao vivo e o agente vê o resultado.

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

Terminal: `list_terminals`, `run_in_terminal`, `read_terminal`, `send_terminal_input`.

### Terminal (opcional)

- **Desligado por padrão.** Pra ligar, nas configurações de **usuário** (o `.vscode/settings.json` de um
  projeto não consegue ligar): `"openbotBridge.terminal.access": "readWrite"`. Com `"read"` o agente só
  lista e lê; com `"off"` nada funciona. Em workspace não confiável, rodar comando é recusado.
- O comando roda num terminal **visível** chamado `OpenBot` (criado na primeira vez e reaproveitado quando
  livre). Terminal ocupado nunca é interrompido (`TERMINAL_BUSY`).
- Saída e código de saída vêm do *shell integration* do VS Code (1.93+; já vem ligado no pwsh, PowerShell,
  bash, zsh e fish). Build demorado devolve `status: "running"` + `executionId`, e o `read_terminal` espera acabar.
- O que **você** digita em qualquer terminal também fica registrado (`source: "user"`): dá pra compilar na mão e
  pedir pro agente ler o resultado.
- Limites: o **PowerShell só informa `0` ou `1`** (qualquer erro vira `1`); bash/zsh dão o código real.
  Shell sem *shell integration* (ex.: `cmd.exe`) recebe o comando, mas a saída não é capturada (`captured: false`).
- **bash com saída vazia e código 0?** O VS Code só embrulha o primeiro item do `PROMPT_COMMAND`. O oh-my-posh
  (e parecidos) deixa vários itens, e aí o VS Code marca o comando como iniciado só depois que ele acabou. Solução:
  o bloco `if ... PROMPT_COMMAND ...` da seção em inglês, no `~/.bashrc`, depois da linha `init` do prompt.

### Instalar

1. `npm install`, `npm run build`, `npm run package`.
2. Instalar a extensão: `code --install-extension dist/openbot-vscode-bridge-0.2.1.vsix`.
3. Configurar o cliente MCP com `node /caminho/absoluto/mcp-server/dist/index.js` (exemplo JSON acima).
   O `index.js` é autossuficiente: pra outra máquina, basta copiar esse arquivo.

### Segurança

- Escuta só em `127.0.0.1`; HTTP comum recebe `404`.
- Conexão com header `Origin` é recusada (`403`), e o `Host` precisa ser `127.0.0.1`/`localhost`.
- Token aleatório por usuário no header `x-vscode-bridge-token`, guardado em
  `%LOCALAPPDATA%\vscode-bridge-mcp\token` (permissão só do usuário). Apagar o arquivo gera outro.
- Rodar comando é opcional (`openbotBridge.terminal.access`, padrão `off`) e sempre num terminal visível. Com
  `readWrite`, qualquer agente que alcance este servidor roda o que o seu shell roda: ligar só pra agentes de confiança.
- Sem telemetria, sem rede externa.
- Nunca salva. Se o autosave do VS Code estiver ligado, quem salva é o próprio VS Code.

### Licença

MIT © franKinyu_SKETCH
