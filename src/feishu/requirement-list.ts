/**
 * 需求清单斜杠命令（`/req-analysis` `/req-dev` `/req-test` `/req-release` `/req-by <姓名>`）
 * 的实现 —— 只读「知识库/需求池」并排版成清单。
 *
 * 设计要点（见 知识库/需求池/开发中/R-20261128-飞书斜杠需求筛选/02-设计*.md）：
 * - 纯函数 + 唯一一处 IO（`readRequirements`）：解析、过滤、排序、排版都能在单测里直接跑；
 * - **只读**，绝不写需求池；
 * - 状态即目录名、提出人在 `manifest.json` 的 `requester_name`，**不看优先级**
 *   （2026-12-06 用户要求去掉优先级功能，`/req-p0`~`/req-p3` 一并删除；
 *   存量 manifest 里的 `priority` 字段一律忽略，不读不写不报错）；
 * - 同一需求ID 可能同时存在于多个阶段目录（阶段迁移留下的副本），按「靠后阶段优先」去重。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { debugLog } from "./debug.ts";
import { poolRootForCwd } from "./pool-workspace.ts";

/** 进行中需求的阶段目录，**顺序即新旧**（靠后 = 更新），去重时靠后者胜出 */
export const REQUIREMENT_STATUS_DIRS = ["分析中", "开发中", "测试中", "待发布"] as const;

export type RequirementStatus = (typeof REQUIREMENT_STATUS_DIRS)[number];

/** 提出人未登记的占位文案 */
export const UNKNOWN_REQUESTER = "未记录";

/** 单条清单的条数上限：超过只列前 40 条并注明总数 */
export const MAX_LISTED_REQUIREMENTS = 40;

/** 需求池相对工作区的路径 */
export const REQUIREMENT_POOL_SEGMENTS = ["知识库", "需求池"] as const;

/** 一条进行中需求（清单里只展示这三个字段） */
export type RequirementRecord = {
  id: string;
  name: string;
  status: RequirementStatus;
  /** 提出人姓名，空串表示未记录 */
  requester: string;
};

/** 解析出的筛选意图 */
export type RequirementListCommand =
  | { kind: "status"; status: RequirementStatus }
  | { kind: "requester"; name: string }
  /** `/req-by` 后面没写姓名 */
  | { kind: "requester-missing" };

/** 斜杠命令名 → 状态（命令名必须匹配 ^[a-z][a-z0-9_-]{0,31}$，中文注册不了） */
const STATUS_COMMANDS: Record<string, RequirementStatus> = {
  "req-analysis": "分析中",
  "req-dev": "开发中",
  "req-test": "测试中",
  "req-release": "待发布",
};

/** `/req-by <姓名>`：命令名后必须跟姓名（允许中文姓名带空格之外的多余参数，多余部分忽略） */
const BY_COMMAND = "req-by";

/**
 * 是否属于本模块的命令（不含斜杠）。`/req`、`/req-xxx` 之外的 `/req 新` 等仍走原有路径。
 */
export function isRequirementListCommandName(name: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(STATUS_COMMANDS, name) || name === BY_COMMAND
  );
}

/**
 * 解析命令文本（**必须带前导斜杠**）。
 *
 * 返回 undefined 表示不是本模块的命令，交回 `parseBotCommand` 的原有分支。
 * 与既有命令一致：只看首个空白前的命令名，参数区做空白归一。
 * 刻意要求 `/`：`parseBotCommand` 会把整条私聊文本都丢进来，若不校验前导斜杠，
 * 「req-release 什么时候发」这种自然语言开头也会被当成命令、吞掉正常对话。
 */
export function parseRequirementListCommand(text: string): RequirementListCommand | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const normalized = trimmed.slice(1).replace(/\s+/g, " ");
  const head = normalized.split(" ")[0] ?? "";
  if (!isRequirementListCommandName(head)) return undefined;

  const status = STATUS_COMMANDS[head];
  if (status) return { kind: "status", status };

  const rest = normalized.slice(BY_COMMAND.length).trim();
  if (!rest) return { kind: "requester-missing" };
  // 姓名可能被人为加了空格（「苏 文广」），一律去掉空白再比
  return { kind: "requester", name: rest.replace(/\s+/g, "") };
}

/**
 * 判定工作区里有没有需求池。
 *
 * 抽成纯函数是为了让「没有需求池」这条分支能被单测覆盖
 * （桥接没有 message-handler 的单测脚手架，handler 里的判定测不到）。
 */
export function resolvePoolRoot(
  cwd: string,
): { ok: boolean; root?: string; message?: string } {
  const root = poolRootForCwd(cwd);
  if (root) {
    try {
      if (statSync(root).isDirectory()) return { ok: true, root };
    } catch {
      // 目录不存在走下面的统一文案
    }
  }
  return {
    ok: false,
    message: `当前工作区（${cwd}）下没有 知识库/需求池，无法查询需求。`,
  };
}

/** 从 manifest 对象里取一条记录；字段缺失按占位值处理 */
function toRecord(raw: unknown, status: RequirementStatus): RequirementRecord | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id) return undefined;
  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : id;
  const requester = typeof obj.requester_name === "string" ? obj.requester_name.trim() : "";
  return { id, name, status, requester };
}

/**
 * 读取全部进行中需求。
 *
 * 唯一一处 IO：逐个阶段目录扫「每个需求目录下的 manifest.json」。
 * - 目录缺失（如某个阶段还没有需求）视为空，不算错误；
 * - 单条 manifest 读不到 / JSON 损坏：跳过并 `debugLog`，其余照常输出；
 * - 同一需求ID 出现在多个阶段时保留**靠后阶段**那一份（目录即事实）。
 */
/** 区分「目录不存在」（常态，不记日志）与「读取失败」（权限等，要留痕） */
function isMissingDirError(err: unknown): boolean {
  const code = (err as { code?: string } | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function readRequirements(poolRoot: string): RequirementRecord[] {
  const byId = new Map<string, RequirementRecord>();
  for (const status of REQUIREMENT_STATUS_DIRS) {
    const statusDir = join(poolRoot, status);
    let entries: string[];
    try {
      entries = readdirSync(statusDir);
    } catch (err) {
      // 阶段目录不存在是常态（该阶段还没有需求），权限不足则要留痕，
      // 否则用户只会看到「暂无符合条件的需求。」而误判成真的没需求。
      if (!isMissingDirError(err)) {
        debugLog("feishu.reqlist.skip", {
          path: statusDir,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }
    for (const entry of entries) {
      const manifestPath = join(statusDir, entry, "manifest.json");
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(manifestPath, "utf8"));
      } catch (err) {
        debugLog("feishu.reqlist.skip", {
          path: manifestPath,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      const record = toRecord(raw, status);
      if (!record) {
        debugLog("feishu.reqlist.skip", { path: manifestPath, error: "manifest 缺少 id" });
        continue;
      }
      // 后遍历到的阶段更靠后，直接覆盖即「靠后阶段优先」
      byId.set(record.id, record);
    }
  }
  return [...byId.values()];
}

/** 按筛选意图过滤（提出人比较忽略空白，与解析侧口径一致） */
export function filterRequirements(
  records: RequirementRecord[],
  command: RequirementListCommand,
): RequirementRecord[] {
  if (command.kind === "status") return records.filter((r) => r.status === command.status);
  if (command.kind === "requester") {
    const want = command.name.replace(/\s+/g, "");
    return records.filter((r) => r.requester.replace(/\s+/g, "") === want);
  }
  return [];
}

/** 需求ID 倒序（同一天再按短名倒序），保证清单里最新的在最上面 */
export function sortRequirements(records: RequirementRecord[]): RequirementRecord[] {
  return [...records].sort((a, b) => b.id.localeCompare(a.id, "zh-Hans-CN"));
}

/** 首行的筛选名：状态名 / `提出人 张三` */
function filterLabel(command: RequirementListCommand): string {
  if (command.kind === "status") return command.status;
  if (command.kind === "requester") return `提出人 ${command.name}`;
  return "";
}

/** 当前进行中需求的提出人候选（去重、保持出现顺序、跳过空值） */
function requesterCandidates(records: RequirementRecord[]): string[] {
  const seen = new Set<string>();
  for (const r of records) {
    if (r.requester) seen.add(r.requester);
  }
  return [...seen];
}

/**
 * 把清单排版成一条飞书文本消息。
 *
 * `allRecords` 是**未过滤**的全量进行中需求，仅用于「提出人查不到」时列出候选姓名。
 */
export function formatRequirementList(
  command: RequirementListCommand,
  filtered: RequirementRecord[],
  allRecords: RequirementRecord[],
): string {
  if (command.kind === "requester-missing") {
    return "用法：/req-by <提出人姓名>，例如 /req-by 苏文广";
  }

  const sorted = sortRequirements(filtered);
  if (command.kind === "requester" && sorted.length === 0) {
    const candidates = requesterCandidates(allRecords);
    const lines = [`未找到由「${command.name}」提出的进行中需求。`];
    if (candidates.length) {
      lines.push("", `当前进行中需求的提出人：${candidates.join("、")}`);
    }
    return lines.join("\n");
  }

  if (sorted.length === 0) return "暂无符合条件的需求。";

  const shown = sorted.slice(0, MAX_LISTED_REQUIREMENTS);
  const lines = [
    `${filterLabel(command)} · 进行中需求 ${sorted.length} 条`,
    "",
    ...shown.map(
      (r, i) => `${i + 1}. ${r.id} · ${r.name} · ${r.requester || UNKNOWN_REQUESTER}`,
    ),
  ];
  if (sorted.length > shown.length) {
    lines.push("", `共 ${sorted.length} 条，仅显示前 ${MAX_LISTED_REQUIREMENTS} 条。`);
  }
  return lines.join("\n");
}

/**
 * 一次性完成「读池 → 过滤 → 排版」。
 *
 * `cwd` 由调用方传入（会话工作区目录），便于单测用临时目录驱动。
 */
export function buildRequirementListReply(
  cwd: string,
  command: RequirementListCommand,
): string {
  if (command.kind === "requester-missing") return formatRequirementList(command, [], []);
  const pool = resolvePoolRoot(cwd);
  if (pool.ok === false) return pool.message;
  const all = readRequirements(pool.root);
  const filtered = filterRequirements(all, command);
  debugLog("feishu.reqlist.query", {
    kind: command.kind,
    total: all.length,
    matched: filtered.length,
  });
  return formatRequirementList(command, filtered, all);
}
