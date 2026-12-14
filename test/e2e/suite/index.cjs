// Runs INSIDE the VS Code extension host (@vscode/test-electron). It only does what the MCP
// tools cannot do from outside: seed a diagnostic, press Ctrl+Z (undo) and clean up.
// The Node side (run-e2e.mjs) drives everything else through the real MCP server.
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  const dir = process.env.E2E_SIGNAL_DIR;
  if (!dir) throw new Error("E2E_SIGNAL_DIR not set");
  const sample = vscode.Uri.file(path.join(process.env.E2E_WORKSPACE, "sample.txt"));

  const diags = vscode.languages.createDiagnosticCollection("vscode-bridge-e2e");
  diags.set(sample, [
    Object.assign(new vscode.Diagnostic(new vscode.Range(1, 0, 1, 4), "e2e seeded error", vscode.DiagnosticSeverity.Error), {
      source: "e2e",
    }),
  ]);
  fs.writeFileSync(path.join(dir, "ready"), "1");

  const deadline = Date.now() + 180000;
  for (let n = 1; Date.now() < deadline; ) {
    const cmdFile = path.join(dir, `cmd-${n}.json`);
    if (!fs.existsSync(cmdFile)) {
      await sleep(50);
      continue;
    }
    const { cmd, uri, value, text } = JSON.parse(fs.readFileSync(cmdFile, "utf8"));
    let result = { ok: true };
    try {
      if (cmd === "terminalAccess") {
        await vscode.workspace.getConfiguration("openbotBridge").update("terminal.access", value, vscode.ConfigurationTarget.Global);
      } else if (cmd === "userTypes") {
        // Simulates the user typing a command in their own active terminal.
        const term = vscode.window.activeTerminal;
        if (!term) throw new Error("no active terminal");
        term.sendText(text, true);
      } else if (cmd === "disposeTerminals") {
        for (const t of vscode.window.terminals) t.dispose();
      } else if (cmd === "undo") {
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri);
        if (!doc) throw new Error(`document ${uri} not found`);
        await vscode.window.showTextDocument(doc, { preview: false });
        await vscode.commands.executeCommand("undo");
        result.text = doc.getText();
      } else if (cmd === "finish") {
        // Revert and close dirty editors so the test window can exit without a save prompt.
        for (const doc of vscode.workspace.textDocuments.filter((d) => d.isDirty)) {
          await vscode.window.showTextDocument(doc, { preview: false });
          await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
        }
        diags.dispose();
        fs.writeFileSync(path.join(dir, `ack-${n}.json`), JSON.stringify(result));
        return;
      }
    } catch (err) {
      result = { ok: false, error: String(err && err.message ? err.message : err) };
    }
    fs.writeFileSync(path.join(dir, `ack-${n}.json`), JSON.stringify(result));
    n++;
  }
  throw new Error("e2e suite timed out waiting for the driver");
}

module.exports = { run };
