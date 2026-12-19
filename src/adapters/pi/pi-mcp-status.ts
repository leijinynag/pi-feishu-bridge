/** 只订阅适配器的公开快照协议；不依赖可选插件，不解析 TUI 输出，也不触发惰性连接。 */
import type { EventBusController } from "@earendil-works/pi-coding-agent";
import type { McpServiceStatus, McpSessionStatus } from "../../feishu/runtime.ts";

const STATUS_EVENT = "pi-mcp-adapter/status/v1";
const KNOWN_STATES = new Set<McpServiceStatus["status"]>([
  "connected", "cached", "not-connected", "disabled", "blocked", "failed", "needs-auth",
]);

type ExtensionList = {
  extensions: { resolvedPath: string; commands: { has(key: string): boolean } }[];
  errors: { path: string }[];
};

function isAdapter(path: string): boolean {
  return /(?:^|[\\/])pi-mcp-adapter(?:[\\/]|\.[cm]?[jt]s$|$)/.test(path);
}

function blockReason(reason: unknown): McpServiceStatus["blockReason"] {
  if (typeof reason !== "string") return undefined;
  if (reason.includes("approval denied")) return "denied";
  if (reason.includes("approval required")) return "approval-required";
  if (reason.includes("project trust")) return "untrusted";
  return undefined;
}

/** 收到的是整份快照。格式不对时保留上一份，不把部分数据或未知版本误报为零。 */
function readServers(data: unknown): McpServiceStatus[] | undefined {
  if (!data || typeof data !== "object" || !("version" in data) || data.version !== 1
    || !("servers" in data) || !Array.isArray(data.servers)) return undefined;
  const servers: McpServiceStatus[] = [];
  const names = new Set<string>();
  for (const row of data.servers) {
    if (!row || typeof row.name !== "string" || !row.name.trim() || names.has(row.name)
      || !KNOWN_STATES.has(row.status) || !Number.isSafeInteger(row.toolCount) || row.toolCount < 0) return undefined;
    names.add(row.name);
    const server: McpServiceStatus = { name: row.name, status: row.status, toolCount: row.toolCount };
    if (row.catalogStale === true) server.catalogStale = true;
    if (row.status === "blocked") server.blockReason = blockReason(row.blockedReason);
    servers.push(server);
  }
  return servers;
}

/** 与资源加载器共用会话私有的总线。必须在加载扩展前监听，才能接到初始化时的首帧。 */
export function watchSessionBus(bus: EventBusController, loader: { getExtensions(): ExtensionList }) {
  let servers: McpServiceStatus[] | undefined;
  bus.on(STATUS_EVENT, data => {
    servers = readServers(data) ?? servers;
  });
  return {
    mcpStatus(): McpSessionStatus {
      const { extensions, errors } = loader.getExtensions();
      const adapter = extensions.find(ext => ext.commands.has("mcp-adapter") || isAdapter(ext.resolvedPath));
      return {
        adapterPath: adapter?.resolvedPath,
        loadFailed: !adapter && errors.some(error => isAdapter(error.path)),
        servers,
      };
    },
    clear() {
      servers = undefined;
      bus.clear();
    },
  };
}
