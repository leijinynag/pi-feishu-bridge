import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { buildMcpStatusReport } from "../src/feishu/mcp-status.ts";
import { getCommandList, parseBotCommand } from "../src/feishu/messages.ts";
import { FEISHU_SLASH_COMMANDS } from "../src/feishu/slash-commands.ts";

test("parseBotCommand parses /mcp and registers it in command lists", () => {
  assert.deepEqual(parseBotCommand("/mcp"), { name: "mcp" });
  assert.deepEqual(parseBotCommand("  /mcp  "), { name: "mcp" });
  assert.ok(getCommandList().includes("/mcp"));
  assert.ok(FEISHU_SLASH_COMMANDS.some((item) => item.command === "mcp"));
});

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pi-mcp-test-"));
  const agent = join(home, "custom-agent");
  const ws = join(home, "workspace");
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_MCP_CONFIG_MODE: process.env.PI_MCP_CONFIG_MODE };
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.PI_CODING_AGENT_DIR = agent;
  delete process.env.PI_MCP_CONFIG_MODE;
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("禁止联网"); });
  t.after(() => {
    // 保留 Node 的原生 process.env 对象，否则下一例的 HOME 不会传递给 os.homedir()。
    for (const key of ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_MCP_CONFIG_MODE"]) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
    rmSync(home, { recursive: true, force: true });
    assert.equal(fetch.mock.callCount(), 0, "读状态不能访问配置里的 URL");
  });
  function put(file: string, data: unknown) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  }
  return { home, agent, ws, put };
}

test("保留全局和项目 mcp.json，未收到快照时不把启用说成已连接", async t => {
  const { agent, ws, put } = fixture(t);
  put(join(agent, "settings.json"), { packages: ["npm:pi-mcp-adapter"] });
  put(join(agent, "mcp.json"), { mcpServers: {
    ida: { enabled: false, type: "stdio", command: "uvx" },
    localHttp: { enabled: true, type: "http", url: "https://example.invalid/mcp?key=private-value" },
  } });
  put(join(ws, ".pi", "mcp.json"), { mcpServers: { projStdio: { enabled: true, command: "npx" } } });
  const report = await buildMcpStatusReport(ws);
  assert.match(report, /pi-mcp-adapter/);
  assert.match(report, /ida \[⏸️ 禁用\]/);
  assert.match(report, /localHttp \[✅ 启用\]/);
  assert.match(report, /projStdio \[✅ 启用\]/);
  assert.match(report, /仅配置/);
  assert.doesNotMatch(report, /private-value|已连接|已加载|已安装/);
});

test("复现：项目安装 7.0.1、全局只有设置、工作区 1 + 6 个服务", async t => {
  const { agent, ws, put } = fixture(t);
  const root = join(ws, ".pi", "npm", "node_modules", "pi-mcp-adapter");
  put(join(ws, ".pi", "settings.json"), { packages: ["npm:pi-mcp-adapter"] });
  put(join(root, "package.json"), { name: "pi-mcp-adapter", version: "7.0.1" });
  put(join(agent, "mcp-adapter.json"), { settings: { projectServers: "allow" } });
  put(join(ws, ".mcp.json"), { mcpServers: { mcp: { command: "npx" } } });
  const names = ["figma", "codegraph", "shengwang-docs", "airwallex-docs", "desigma", "firebase"];
  put(join(ws, ".pi", "mcp-adapter.json"), { mcpServers: Object.fromEntries(names.map(n => [n, { command: "npx" }])) });
  const report = await buildMcpStatusReport(ws);
  assert.match(report, /已安装.*pi-mcp-adapter.*7\.0\.1/);
  assert.ok(report.includes(root));
  assert.match(report, /全局配置：.*mcp-adapter\.json/);
  assert.ok(report.includes(join(ws, ".mcp.json")) && report.includes(join(ws, ".pi", "mcp-adapter.json")));
  assert.match(report, /已配置服务（7 个）/);
  for (const name of ["mcp", ...names]) assert.ok(report.includes(`- ${name} [`), name);
  assert.doesNotMatch(report, /需先安装|当前未配置|已连接/);
});

test("按来源合并同名项，支持项目对象包、JSONC 和全局标准配置", async t => {
  const { home, agent, ws, put } = fixture(t);
  put(join(ws, ".pi", "settings.json"), { packages: [{ source: "npm:pi-mcp-adapter@7.0.1" }] });
  put(join(home, ".config", "mcp", "mcp.json"), { mcpServers: { onlyGlobal: { command: "cmd" } } });
  put(join(agent, "mcp-adapter.json"), { mcpServers: { dup: { url: "https://secret.invalid" } } });
  put(join(ws, ".mcp.json"), '{ // 注释\n "mcpServers": { "dup": {"url":"https://example.invalid/a/*a*/"}, "other": {"command":"app"}, }, }');
  put(join(ws, ".pi", "mcp.json"), { mcpServers: { dup: { enabled: true } } });
  put(join(ws, ".pi", "mcp-adapter.json"), { mcpServers: { dup: { disabled: true } } });
  const report = await buildMcpStatusReport(ws);
  assert.match(report, /已声明.*pi-mcp-adapter/);
  assert.match(report, /已配置服务（3 个）/);
  assert.equal(report.match(/- dup /g)?.length, 1);
  assert.match(report, /dup \[⏸️ 禁用\]/);
  assert.match(report, /onlyGlobal \[✅ 启用\]/);
  assert.match(report, /other \[✅ 启用\]/);
  assert.doesNotMatch(report, /secret\.invalid|example\.invalid/);
});

test("配置损坏与无关同名包不误判，保留其他可读配置，不转发原文", async t => {
  const { agent, ws, put } = fixture(t);
  put(join(agent, "settings.json"), { packages: ["npm:mcp-helper", "npm:pi-mcp-adapter-unrelated"] });
  put(join(agent, "extensions", "mcp-test.ts"), "");
  put(join(ws, ".pi", "mcp-adapter.json"), '{"token":"hidden-secret",');
  put(join(ws, ".mcp.json"), { mcpServers: { bad: null, ok: { command: "do-not-display" } } });
  const report = await buildMcpStatusReport(ws);
  assert.match(report, /mcp-adapter\.json.*解析失败/);
  assert.match(report, /ok \[✅ 启用\]/);
  assert.doesNotMatch(report, /已安装|已声明|需先安装|当前未配置|hidden-secret|do-not-display|bad \[✅/);
});

test("快照优先：保留仅运行时注册的服务，缓存不计为已连接，文件差异单独提示", async t => {
  const { ws, put } = fixture(t);
  put(join(ws, ".mcp.json"), { mcpServers: { onDisk: { command: "sensitive-command" } } });
  const report = await buildMcpStatusReport(ws, { servers: [
    { name: "live", status: "connected", toolCount: 8 },
    { name: "lazy", status: "cached", toolCount: 62 },
    { name: "broken", status: "failed", toolCount: 0 },
    { name: "login", status: "needs-auth", toolCount: 0 },
    { name: "off", status: "disabled", toolCount: 0 },
    { name: "blocked", status: "blocked", toolCount: 0 },
    { name: "idle", status: "not-connected", toolCount: 0 },
  ] });
  assert.match(report, /已加载.*pi-mcp-adapter/);
  assert.match(report, /当前会话.*7 个服务.*已连接 1.*70 个工具/);
  assert.match(report, /live .*已连接.*8 个工具/);
  assert.match(report, /lazy .*缓存.*未连接.*62 个工具/);
  assert.match(report, /broken .*失败.*检查/);
  assert.match(report, /login .*授权/);
  assert.match(report, /off .*禁用/);
  assert.match(report, /blocked .*审批/);
  assert.match(report, /idle .*未连接/);
  assert.match(report, /仅配置.*onDisk/);
  assert.doesNotMatch(report, /sensitive-command|需先安装|当前未配置/);
});

test("空快照和没有快照不同：磁盘已配置不代表会话正在使用", async t => {
  const { ws, put } = fixture(t);
  put(join(ws, ".pi", "mcp.json"), { mcpServers: { pending: { command: "x" } } });
  const report = await buildMcpStatusReport(ws, { servers: [] });
  assert.match(report, /当前会话.*0 个服务/);
  assert.match(report, /仅配置.*pending/);
  assert.doesNotMatch(report, /当前未配置|需先安装/);
});

test("独占模式只读全局适配器配置，扩展加载失败要明确提示", async t => {
  const { home, agent, ws, put } = fixture(t);
  process.env.PI_MCP_CONFIG_MODE = "exclusive";
  put(join(agent, "mcp-adapter.json"), { "mcp-servers": { exclusive: { command: "cmd" } } });
  put(join(home, ".agents", "mcp.json"), { mcpServers: { ignoredGlobal: { command: "x" } } });
  put(join(agent, "mcp.json"), { mcpServers: { ignoredLocal: { command: "x" } } });
  put(join(ws, ".mcp.json"), { mcpServers: { ignoredProject: { command: "x" } } });
  const report = await buildMcpStatusReport(ws, { loadFailed: true });
  assert.match(report, /加载失败.*pi-mcp-adapter/);
  assert.match(report, /独占配置/);
  assert.match(report, /exclusive \[✅ 启用\]/);
  assert.doesNotMatch(report, /ignored|需先安装/);
});

test("同名服务用快照判定连接，保留文件配置数但不重复列出", async t => {
  const { ws, put } = fixture(t);
  put(join(ws, ".pi", "mcp-adapter.json"), { mcpServers: { shared: { disabled: true } } });
  const report = await buildMcpStatusReport(ws, { servers: [
    { name: "shared", status: "connected", toolCount: 5, catalogStale: true },
    { name: "denied", status: "blocked", toolCount: 0, blockReason: "denied" },
    { name: "unsafe", status: "blocked", toolCount: 0, blockReason: "untrusted" },
  ] });
  assert.equal(report.match(/shared/g)?.length, 1);
  assert.match(report, /shared .*已连接.*可能过期.*5 个工具/);
  assert.match(report, /已配置服务（1 个）/);
  assert.match(report, /denied .*审批未通过/);
  assert.match(report, /unsafe .*信任/);
  assert.doesNotMatch(report, /禁用/);
});
