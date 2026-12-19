import { readMcpConfig } from "./mcp-config.ts";
import type { McpServiceStatus, McpSessionStatus } from "./runtime.ts";

function adapterLines(adapter: ReturnType<typeof readMcpConfig>["adapter"], live?: McpSessionStatus): string[] {
  const loaded = live?.servers !== undefined || !!live?.adapterPath;
  const state = loaded ? "已加载" : live?.loadFailed ? "加载失败" : adapter?.declared ? "已声明"
    : adapter ? "已安装" : "未确认安装状态";
  const lines = [`适配器扩展：${state} pi-mcp-adapter${adapter?.version ? ` ${adapter.version}` : ""}`];
  if (adapter) lines.push(`${adapter.declared ? "声明位置" : "安装位置"}：${adapter.path}`);
  if (live?.loadFailed && !loaded) lines.push("请检查 Pi 扩展加载日志、依赖和版本兼容性。");
  return lines;
}

/** 名称来自工作区配置，不能让换行或标签改变报告结构。 */
function displayName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f<>]/g, " ").trim();
}

function describe(server: McpServiceStatus): string {
  switch (server.status) {
    case "connected": return server.catalogStale ? "已连接，工具列表可能过期" : "已连接";
    case "cached": return "有缓存，未连接";
    case "not-connected": return "未连接";
    case "disabled": return "已禁用";
    case "failed": return "连接失败，请检查服务及 Pi 日志";
    case "needs-auth": return "需要授权，请在 Pi 完成登录";
    case "blocked":
      if (server.blockReason === "untrusted") return "项目未受信任，请检查信任设置";
      if (server.blockReason === "denied") return "审批未通过，请核对项目授权";
      return "已拦截，请检查项目审批状态";
  }
}

/** /mcp 优先展示本人会话的最新快照。查询本身不启动会话，不连接服务器或探测 URL。 */
export async function buildMcpStatusReport(workspaceCwd?: string, live?: McpSessionStatus): Promise<string> {
  const disk = readMcpConfig(workspaceCwd, live?.adapterPath);
  const lines = ["【MCP 状态检查】", ...adapterLines(disk.adapter, live)];
  const servers = live?.servers;
  if (servers !== undefined) {
    const connected = servers.filter(s => s.status === "connected").length;
    const tools = servers.reduce((sum, s) => sum + s.toolCount, 0);
    lines.push("", `当前会话：${servers.length} 个服务 · 已连接 ${connected} 个 · ${tools} 个工具（含缓存）`);
    for (const server of servers) {
      lines.push(`- ${displayName(server.name)} [${describe(server)}] · ${server.toolCount} 个工具`);
    }
  } else {
    lines.push("", "仅配置：未获取到当前会话的状态，无法确认连接情况和工具数量。");
  }

  const seen = new Set(servers?.map(s => s.name));
  const extra = [...disk.servers.keys()].filter(name => !seen.has(name));
  lines.push("");
  if (disk.exclusive) lines.push("独占配置模式：只读取全局适配器配置。");
  if (disk.files.length) lines.push(...disk.files);
  else lines.push("未读到常用路径下的 MCP 配置文件。");
  for (const warning of disk.warnings) lines.push(`⚠️ ${warning}`);
  if (disk.servers.size) {
    lines.push(`已配置服务（${disk.servers.size} 个）${servers ? "，按上述文件去重" : "："}`);
    for (const name of extra) {
      const state = disk.servers.get(name) ? "✅ 启用" : "⏸️ 禁用";
      lines.push(`- ${servers ? "仅配置，当前会话未报告：" : ""}${displayName(name)} [${state}]`);
    }
  } else if (!disk.warnings.length && disk.files.length) {
    lines.push("上述文件中未找到服务定义。");
  }
  return lines.join("\n");
}
