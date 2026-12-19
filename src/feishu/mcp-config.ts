/** /mcp 的磁盘旁证。只读固定位置，不执行配置、不展开环境变量或跟随其中的导入。 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

type JsonObject = Record<string, unknown>;
type AdapterInfo = { path: string; version?: string; declared?: boolean };

function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** 适配器接受 JSONC。每轮先跳过完整字符串，避免把 URL、转义引号或字符串里的逗号当成语法。 */
function parseJsonc(text: string): unknown {
  const json = text.replace(/^\uFEFF/, "")
    .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, part => part.startsWith('"') ? part : " ")
    .replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, part => part === "," ? "" : part);
  return JSON.parse(json);
}

function readObject(file: string, warnings: string[]): JsonObject | undefined {
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile()) {
      warnings.push(`${file}：不是普通文件`);
      return undefined;
    }
    const data = parseJsonc(readFileSync(file, "utf8"));
    if (isObject(data)) return data;
    warnings.push(`${file}：预期为 JSON 对象`);
  } catch (err) {
    // 解析异常可能包含配置原文，不向飞书转发。
    warnings.push(`${file}：${err instanceof SyntaxError ? "解析失败" : "读取失败"}`);
  }
  return undefined;
}

function packageInfo(root: string, warnings: string[]): AdapterInfo | undefined {
  const pkg = readObject(join(root, "package.json"), warnings);
  if (pkg?.name !== "pi-mcp-adapter") return undefined;
  return { path: root, version: typeof pkg.version === "string" ? pkg.version : undefined };
}

/** 当前会话实际加载的入口优先；没加载时，区分包文件存在和 settings 仅声明。 */
function locateAdapter(dirs: string[], loadedPath: string | undefined, warnings: string[]): AdapterInfo | undefined {
  if (loadedPath) {
    const parent = dirname(loadedPath);
    return packageInfo(parent, warnings) ?? packageInfo(dirname(parent), warnings) ?? { path: loadedPath };
  }
  for (const dir of dirs) {
    for (const prefix of ["npm/node_modules", "extensions"]) {
      const pkg = packageInfo(join(dir, prefix, "pi-mcp-adapter"), warnings);
      if (pkg) return pkg;
    }
  }
  for (const dir of dirs) {
    const path = join(dir, "settings.json");
    const packages = readObject(path, warnings)?.packages;
    if (Array.isArray(packages) && packages.some(item => {
      const source = isObject(item) ? item.source : item;
      return typeof source === "string" && /^npm:pi-mcp-adapter(?:@[^\s]+)?$/.test(source);
    })) return { path, declared: true };
  }
  return undefined;
}

/** 只合并服务名和启停标记。实际加载、信任、授权及工具数量一律以会话快照为准。 */
export function readMcpConfig(cwd?: string, loadedPath?: string) {
  const home = homedir();
  const agent = process.env.PI_CODING_AGENT_DIR?.trim().replace(/^~(?=[/\\]|$)/, () => home) || join(home, ".pi", "agent");
  const dirs = cwd ? [join(cwd, ".pi"), agent] : [agent];
  const warnings: string[] = [];
  const adapter = locateAdapter(dirs, loadedPath, warnings);
  const servers = new Map<string, boolean>();
  const files: string[] = [];
  const exclusive = process.env.PI_MCP_CONFIG_MODE?.trim().toLowerCase() === "exclusive";

  function collect(scope: string, paths: string[]) {
    for (const path of paths) {
      const config = readObject(path, warnings);
      if (!config) continue;
      files.push(`${scope}配置：${path}`);
      const entries = config.mcpServers ?? config["mcp-servers"];
      if (entries === undefined) continue;
      if (!isObject(entries)) {
        warnings.push(`${path}：服务列表格式错误`);
        continue;
      }
      let invalid = 0;
      for (const [name, row] of Object.entries(entries)) {
        if (!name.trim() || !isObject(row)) {
          invalid++;
          continue;
        }
        const enabled = typeof row.disabled === "boolean" ? !row.disabled
          : typeof row.enabled === "boolean" ? row.enabled : servers.get(name) ?? true;
        servers.set(name, enabled && row.exposure !== "hidden");
      }
      if (invalid) warnings.push(`${path}：已跳过 ${invalid} 项无效配置`);
    }
  }

  // 与适配器的常规文件顺序一致：全局在前，工作区在后，同名只计一次。
  if (!exclusive) collect("全局", [
    join(home, ".config", "mcp", "mcp.json"), join(home, ".agents", "mcp.json"),
    join(home, ".agents", "mcp", "mcp.json"), join(agent, "mcp.json"),
  ]);
  collect("全局", [join(agent, "mcp-adapter.json")]);
  if (cwd && !exclusive) collect("项目", [
    join(cwd, ".mcp.json"), join(cwd, ".pi", "mcp.json"), join(cwd, ".pi", "mcp-adapter.json"),
  ]);
  return { adapter, servers, files, warnings, exclusive };
}
