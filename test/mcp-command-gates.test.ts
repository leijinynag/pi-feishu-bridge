/**
 * /mcp 命令门测试（接管 PR #5 时按仓库斜杠命令约定补齐）。
 *
 * 安全关键用例（必红自检对象：把对应门拆掉这些用例必须变红，与 compact.test.ts 同口径）：
 *   - 私聊门：群聊发 /mcp → 拒绝，不读配置、不发报告；
 *   - 身份门：senderOpenId 缺失 → 拒绝（fail-closed）；
 *   - owner 门：会话 key 与发送者本人 p2p key 不一致 → 拒绝（fail-closed）。
 * 正路：本人私聊 → 回只读报告，工作区目录取 conversations.getStatus(key).cwd（与 /status 同源）。
 *
 * 不联网：假 transport / 假 runtime；三道门通过之前也不能读取 MCP 会话快照。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 隔离实例数据目录与 HOME：不得碰真实工作区的 .pi/feishu 与真实 ~/.pi
const dataDir = mkdtempSync(join(tmpdir(), "feishu-mcp-data-"));
const homeDir = mkdtempSync(join(tmpdir(), "feishu-mcp-home-"));
process.env.FEISHU_DATA_DIR = dataDir;
process.env.HOME = homeDir;

const { handleFeishuCommand } = await import("../src/feishu/message-commands.ts");

const OWNER = "ou_owner";
const dirs: string[] = [dataDir, homeDir];

test.after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

let msgSeq = 0;
function msg(sender: string | null = OWNER, chatType: "p2p" | "group" = "p2p") {
  msgSeq += 1;
  return {
    messageId: `om_mcp_${msgSeq}`,
    chatId: chatType === "p2p" ? "oc_p2p" : "oc_group",
    chatType,
    senderOpenId: sender ?? undefined,
    msgType: "text",
    content: JSON.stringify({ text: "/mcp" }),
  } as any;
}

function makeTransport() {
  const texts: Array<{ id: string; text: string }> = [];
  return {
    texts,
    transport: {
      replyText: async (id: string, text: string) => { texts.push({ id, text }); },
      replyCard: async () => { throw new Error("/mcp 只回文本，不应发卡片"); },
    } as any,
  };
}

/** 假 runtime：记录 getStatus 调用（门拒绝时必须零调用） */
function makeConversations(cwd: string) {
  const statusCalls: string[] = [];
  const conversations = {
    getMcpStatus: (key: string) => {
      statusCalls.push(`mcp:${key}`);
      return undefined;
    },
    getStatus: (key: string) => {
      statusCalls.push(key);
      return { cwd, hasActiveRun: false, activeStopped: false };
    },
  };
  return { conversations, statusCalls };
}

test("私聊门：群聊发 /mcp → 拒绝，零 getStatus 调用", async () => {
  const { conversations, statusCalls } = makeConversations("/ws");
  const t = makeTransport();
  const handled = await handleFeishuCommand(
    { conversations, getTransport: () => t.transport, hooks: {} } as any,
    msg(OWNER, "group"),
    "group:oc_group",
    "/mcp",
  );
  assert.equal(handled, true);
  assert.equal(statusCalls.length, 0, "门拒绝后不得读会话状态/配置");
  assert.equal(t.texts.length, 1);
  assert.match(t.texts[0].text, /仅支持.*私聊/);
});

test("身份门：senderOpenId 缺失 → 拒绝（fail-closed），零 getStatus 调用", async () => {
  const { conversations, statusCalls } = makeConversations("/ws");
  const t = makeTransport();
  const handled = await handleFeishuCommand(
    { conversations, getTransport: () => t.transport, hooks: {} } as any,
    msg(null),
    `p2p:${OWNER}`,
    "/mcp",
  );
  assert.equal(handled, true);
  assert.equal(statusCalls.length, 0);
  assert.match(t.texts[0].text, /无法确认发送者身份/);
});

test("owner 门：key 与发送者本人 p2p key 不一致 → 拒绝（fail-closed），零 getStatus 调用", async () => {
  const { conversations, statusCalls } = makeConversations("/ws");
  const t = makeTransport();
  const handled = await handleFeishuCommand(
    { conversations, getTransport: () => t.transport, hooks: {} } as any,
    msg(OWNER),
    "p2p:ou_someone_else",
    "/mcp",
  );
  assert.equal(handled, true);
  assert.equal(statusCalls.length, 0);
  assert.match(t.texts[0].text, /无法确认该会话属于你本人/);
});

test("正路：本人私聊 → 回只读报告，工作区取 getStatus(key).cwd", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "feishu-mcp-agent-"));
  const wsDir = mkdtempSync(join(tmpdir(), "feishu-mcp-ws-"));
  dirs.push(agentDir, wsDir);
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-mcp-adapter"] }), "utf8");
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({
      mcpServers: { onlyStdio: { enabled: true, type: "stdio", command: "uvx" } },
    }), "utf8");
    mkdirSync(join(wsDir, ".pi"), { recursive: true });
    writeFileSync(join(wsDir, ".pi", "mcp.json"), JSON.stringify({
      mcpServers: { projServer: { enabled: true, command: "npx" } },
    }), "utf8");

    const { conversations, statusCalls } = makeConversations(wsDir);
    const t = makeTransport();
    const key = `p2p:${OWNER}`;
    const handled = await handleFeishuCommand(
      { conversations, getTransport: () => t.transport, hooks: {} } as any,
      msg(OWNER),
      key,
      "/mcp",
    );
    assert.equal(handled, true);
    assert.deepEqual(statusCalls, [key, `mcp:${key}`], "工作区和状态必须来自同一会话");
    assert.equal(t.texts.length, 1);
    const report = t.texts[0].text;
    assert.match(report, /【MCP 状态检查】/);
    assert.match(report, /pi-mcp-adapter/);
    assert.match(report, /onlyStdio \[✅ 启用\]/);
    assert.match(report, /projServer \[✅ 启用\]/);
    assert.ok(report.includes(join(wsDir, ".pi", "mcp.json")), "项目配置路径应基于会话 cwd");
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  }
});

test("本人私聊直读会话状态，异常时保留配置且不转发异常原文", async () => {
  const { conversations, statusCalls } = makeConversations(homeDir);
  const t = makeTransport();
  const key = `p2p:${OWNER}`;
  const deps = { conversations, getTransport: () => t.transport, hooks: {} };
  const live = { servers: [{ name: "runtimeOnly", status: "connected", toolCount: 8 }] };
  conversations.getMcpStatus = (k: string) => { statusCalls.push(`mcp:${k}`); return live; };
  await handleFeishuCommand(deps as any, msg(), key, "/mcp");
  assert.deepEqual(statusCalls, [key, `mcp:${key}`]);
  assert.match(t.texts[0].text, /runtimeOnly .*已连接.*8 个工具/);
  mkdirSync(join(homeDir, ".pi"), { recursive: true });
  writeFileSync(join(homeDir, ".pi", "mcp-adapter.json"), JSON.stringify({ mcpServers: { local: { command: "x" } } }));
  conversations.getMcpStatus = () => { throw new Error("private-stack"); };
  await handleFeishuCommand(deps as any, msg(), key, "/mcp");
  assert.match(t.texts[1].text, /仅配置/);
  assert.match(t.texts[1].text, /local \[✅ 启用\]/);
  assert.doesNotMatch(t.texts[1].text, /runtimeOnly|private-stack/);
});
