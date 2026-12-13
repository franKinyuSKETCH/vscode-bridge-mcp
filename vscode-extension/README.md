# OpenBot VS Code Bridge

Connects every VS Code window to a local `vscode-bridge-mcp` server so MCP agents can read
and edit your open tabs live, including unsaved and untitled ones. Edits are one undo step (Ctrl+Z) and
are never saved to disk.

- Status bar: `OpenBot MCP: On` / `OpenBot MCP: Off` (click for Reconnect, Copy Window ID, Show Log).
- Commands: **OpenBot: Copy Selection / Context**, **OpenBot: Reconnect MCP Bridge**, **OpenBot: Show MCP Bridge Status**.
- Settings: `openbotBridge.enabled` (default `true`), `openbotBridge.port` (default `9878`).
- Talks only to `127.0.0.1` with a per-user token. No telemetry, no other network access.
- Runs on the UI side, so Remote-WSL / remote windows also reach the bridge on your local machine.
