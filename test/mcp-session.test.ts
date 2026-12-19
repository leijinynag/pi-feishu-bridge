/** 用独立 SDK 会话和离线扩展模拟适配器公开协议，不启动真实 MCP 服务。 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = realpathSync(mkdtempSync(join(tmpdir(), "feishu-mcp-session-")));
const agent = join(home, "agent");
process.env.HOME = process.env.USERPROFILE = home;
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_CODING_AGENT_SESSION_DIR = join(home, "sessions");
process.env.PI_OFFLINE = "1";
process.env.FEISHU_DATA_DIR = join(home, "feishu");
test.after(() => rmSync(home, { recursive: true, force: true }));

const { PiConversationRuntime } = await import("../src/adapters/pi/PiConversationRuntime.ts");
const { writeJson } = await import("../src/feishu/config.ts");
const { buildMcpStatusReport } = await import("../src/feishu/mcp-status.ts");
const ext = join(agent, "extensions", "pi-mcp-adapter");
mkdirSync(ext, { recursive: true });
writeJson(join(agent, "models.json"), { providers: { fixture: {
  api: "openai-completions", baseUrl: "https://example.invalid/v1", apiKey: "fixture",
  models: [{ id: "offline", input: ["text"] }],
} } });
writeJson(join(agent, "settings.json"), { defaultProvider: "fixture", defaultModel: "offline" });
writeJson(join(ext, "package.json"), { name: "pi-mcp-adapter", version: "7.0.1", type: "module", pi: { extensions: ["./index.ts"] } });
writeFileSync(join(ext, "index.ts"), `
  import { basename } from "node:path";
  export default function (pi) {
    pi.on("session_start", (_event, ctx) => {
      pi.events.emit("pi-mcp-adapter/status/v1", {
        version: 1, totalTools: 2, connectedCount: 1, disabledCount: 0, totalResources: 0,
        servers: [{ name: basename(ctx.cwd), status: "connected", toolCount: 2,
          disabled: false, directToolCount: 0, listenState: "active" }],
      });
    });
  }
`);

class Runtime extends PiConversationRuntime {
  open(key: string) { return this.getSession(key); }
  count() { return this.sessions.size; }
}

test("捕获首个快照，按会话隔离；查询不创建会话，/new、切工作区和重置释放旧状态", async t => {
  const first = join(home, "alpha"), second = join(home, "bravo");
  mkdirSync(first);
  mkdirSync(second);
  const a = "p2p:one", b = "p2p:two";
  const noop = async () => {};
  const runtime = new Runtime(first);
  t.after(() => runtime.resetMemory());
  assert.equal(runtime.getMcpStatus(a), undefined);
  assert.equal(runtime.count(), 0);
  await runtime.switchWorkspace(b, second, noop);
  await runtime.open(a);
  await runtime.open(b);
  const report = await buildMcpStatusReport(first, runtime.getMcpStatus(a));
  assert.match(report, /已加载.*pi-mcp-adapter.*7\.0\.1/);
  assert.ok(report.includes(ext));
  assert.match(report, /alpha .*已连接.*2 个工具/);
  assert.doesNotMatch(report, /bravo/);
  assert.equal(runtime.getMcpStatus(b)?.servers?.[0]?.name, "bravo");
  await runtime.newConversation(a, noop);
  assert.equal(runtime.getMcpStatus(a), undefined);
  assert.equal(runtime.getMcpStatus(b)?.servers?.[0]?.name, "bravo");
  await runtime.switchWorkspace(b, first, noop);
  assert.equal(runtime.getMcpStatus(b), undefined);
  await runtime.open(b);
  assert.equal(runtime.getMcpStatus(b)?.servers?.[0]?.name, "alpha");
  runtime.resetMemory();
  assert.equal(runtime.getMcpStatus(b), undefined);
});

test("同一总线更新只保留最新有效快照，忽略错误协议、不转发额外字段和停用后的消息", async () => {
  const { createEventBus } = await import("@earendil-works/pi-coding-agent");
  const { watchSessionBus } = await import("../src/adapters/pi/pi-mcp-status.ts");
  const bus = createEventBus();
  const loader = { getExtensions: () => ({ extensions: [], errors: [] }) };
  const watch = watchSessionBus(bus, loader);
  const channel = "pi-mcp-adapter/status/v1";
  const server = { name: "example", status: "cached", toolCount: 5, token: "do-not-forward" };
  const emit = (servers: unknown[], version = 1) => bus.emit(channel, { version, servers });
  emit([server]);
  server.toolCount = 9;
  assert.equal(watch.mcpStatus().servers?.[0]?.toolCount, 5);
  assert.doesNotMatch(JSON.stringify(watch.mcpStatus()), /do-not-forward/);
  emit([{ ...server, status: "connected" }]);
  emit([], 2);
  emit([null]);
  emit([{ ...server, toolCount: -1 }]);
  emit([server, server]);
  assert.equal(watch.mcpStatus().servers?.[0]?.status, "connected");
  assert.equal(watch.mcpStatus().servers?.[0]?.toolCount, 9);
  emit([]);
  assert.deepEqual(watch.mcpStatus().servers, []);
  watch.clear();
  emit([server]);
  assert.equal(watch.mcpStatus().servers, undefined);
});
