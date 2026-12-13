import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildMcpStatusReport } from "../src/feishu/mcp-status.ts";
import { getCommandList, parseBotCommand } from "../src/feishu/messages.ts";
import { FEISHU_SLASH_COMMANDS } from "../src/feishu/slash-commands.ts";

test("parseBotCommand parses /mcp and registers it in command lists", () => {
  assert.deepEqual(parseBotCommand("/mcp"), { name: "mcp" });
  assert.deepEqual(parseBotCommand("  /mcp  "), { name: "mcp" });
  assert.ok(getCommandList().includes("/mcp"));
  assert.ok(FEISHU_SLASH_COMMANDS.some((item) => item.command === "mcp"));
});

test("buildMcpStatusReport reports adapter and mcp.json servers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-mcp-test-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ packages: ["npm:pi-mcp-adapter"] }),
      "utf8",
    );
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          ida: { enabled: false, type: "stdio", command: "uvx" },
          localHttp: { enabled: true, type: "http", url: "http://127.0.0.1:59999/mcp/" },
        },
      }),
      "utf8",
    );

    const workspaceDir = join(dir, "ws");
    mkdirSync(join(workspaceDir, ".pi"), { recursive: true });
    writeFileSync(
      join(workspaceDir, ".pi", "mcp.json"),
      JSON.stringify({ mcpServers: { projStdio: { enabled: true, command: "npx" } } }),
      "utf8",
    );

    const report = await buildMcpStatusReport(workspaceDir);
    assert.match(report, /pi-mcp-adapter/);
    assert.match(report, /ida \[⏸️ 禁用\]/);
    assert.match(report, /localHttp \[✅ 启用\]/);
    assert.match(report, /projStdio \[✅ 启用\]/);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
