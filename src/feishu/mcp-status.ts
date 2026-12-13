import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type RawMcpServer = {
  enabled?: boolean;
  disabled?: boolean;
  type?: string;
  url?: string;
  command?: string;
  args?: string[];
  headers?: Record<string, string>;
};

type McpConfigFile = {
  mcpServers?: Record<string, RawMcpServer>;
};

type SettingsFile = {
  packages?: Array<string | { source?: string }>;
};

function resolveAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  return envDir || join(homedir(), ".pi", "agent");
}

function readJsonSafe<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function hasMcpAdapterInstalled(agentDir: string): boolean {
  const settings = readJsonSafe<SettingsFile>(join(agentDir, "settings.json"));
  const packages = Array.isArray(settings?.packages) ? settings.packages : [];
  for (const pkg of packages) {
    const src = typeof pkg === "string" ? pkg : pkg?.source || "";
    if (src.toLowerCase().includes("mcp")) return true;
  }
  const extDir = join(agentDir, "extensions");
  if (existsSync(extDir)) {
    try {
      for (const entry of readdirSync(extDir)) {
        if (entry.toLowerCase().includes("mcp")) return true;
      }
    } catch {}
  }
  return false;
}

async function probeHttpMcp(url: string, headers?: Record<string, string>): Promise<string> {
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json, text/event-stream",
        ...(headers || {}),
      },
      signal: AbortSignal.timeout(2500),
    });
    if (res.status >= 200 && res.status < 500) {
      return `可达 (HTTP ${res.status})`;
    }
    return `异常 (HTTP ${res.status})`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `不可达 (${msg.slice(0, 60)})`;
  }
}

function formatServerLine(name: string, server: RawMcpServer, probeResult?: string): string {
  const isEnabled = server.enabled !== false && server.disabled !== true;
  const statusIcon = isEnabled ? "✅ 启用" : "⏸️ 禁用";
  const transport = server.url ? `http: ${server.url}` : `stdio: ${server.command || "(未配置)"}`;
  const probeSuffix = probeResult ? ` | 探测: ${probeResult}` : "";
  return `- ${name} [${statusIcon}] (${transport})${probeSuffix}`;
}

/**
 * 汇总 Pi 的 MCP 适配器安装情况、mcp.json 配置与 HTTP 端点连通性（只读）。
 */
export async function buildMcpStatusReport(workspaceCwd?: string): Promise<string> {
  const agentDir = resolveAgentDir();
  const adapterOk = hasMcpAdapterInstalled(agentDir);
  const globalMcpPath = join(agentDir, "mcp.json");
  const projectMcpPath = workspaceCwd ? join(workspaceCwd, ".pi", "mcp.json") : undefined;

  const globalCfg = readJsonSafe<McpConfigFile>(globalMcpPath);
  const projectCfg = projectMcpPath ? readJsonSafe<McpConfigFile>(projectMcpPath) : undefined;

  const merged: Record<string, RawMcpServer> = {
    ...(globalCfg?.mcpServers || {}),
    ...(projectCfg?.mcpServers || {}),
  };

  const entries = Object.entries(merged);
  const lines: string[] = [
    "【MCP 状态检查】",
    `适配器扩展：${adapterOk ? "✅ 已安装 (pi-mcp-adapter)" : "❌ 未检测到 MCP 扩展（需先安装 pi-mcp-adapter）"}`,
    `全局配置：${existsSync(globalMcpPath) ? globalMcpPath : "未找到"}`,
  ];

  if (projectMcpPath && existsSync(projectMcpPath)) {
    lines.push(`项目配置：${projectMcpPath}`);
  }

  if (entries.length === 0) {
    lines.push("", "当前未配置任何 MCP 服务。");
    return lines.join("\n");
  }

  lines.push("", `已配置服务（${entries.length} 个）：`);
  const probeTasks = entries.map(async ([name, server]) => {
    const isEnabled = server.enabled !== false && server.disabled !== true;
    const probe = isEnabled && server.url ? await probeHttpMcp(server.url, server.headers) : undefined;
    return formatServerLine(name, server, probe);
  });

  lines.push(...(await Promise.all(probeTasks)));
  lines.push("", "提示：若刚在 ccswitch 或 mcp.json 中修改过配置，请发送 /restart 重启桥接使其生效。");
  return lines.join("\n");
}
