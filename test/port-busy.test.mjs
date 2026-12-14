import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { freePort, startServer, tempDir, textOf } from "./helpers.mjs";

test("port already in use: server stays up and tools explain the problem", async () => {
  const port = await freePort();
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(port, "127.0.0.1", r));
  const tmp = tempDir();
  const srv = await startServer({ port, dir: tmp.dir, waitListening: false });
  try {
    const { tools } = await srv.client.listTools();
    assert.equal(tools.length, 11, "tools are registered even without the bridge port");
    const res = await srv.client.callTool({ name: "get_context", arguments: {} });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /BRIDGE_NOT_LISTENING/);
    assert.match(textOf(res), /already in use/);
  } finally {
    await srv.close();
    await new Promise((r) => blocker.close(r));
    tmp.cleanup();
  }
});
