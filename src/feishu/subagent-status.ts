/**
 * pi-subagents 状态快照的纯逻辑：解析、归并、脱敏与渲染（无 IO）。
 *
 * 数据来源（按权威顺序）：
 * - RPC 模式的 `subagent-async` widget 快照（`PI_SUBAGENT_ASYNC_JSON:`，官方 Host inspection protocol）
 * - RPC `status` 返回的 `asyncSnapshot`（与 widget 快照同源）
 * - RPC `status` 的 `fleet` 投影（仅当快照缺失时兜底）
 *
 * 这里不订阅事件总线，也不发飞书请求；适配器与卡片控制器负责 IO。
 */
import { formatElapsed } from "./subagent-banner.ts";

export const SUBAGENT_WIDGET_KEY = "subagent-async";
export const SUBAGENT_WIDGET_PREFIX = "PI_SUBAGENT_ASYNC_JSON:";
export const SUBAGENT_SNAPSHOT_KIND = "pi-subagents.async-status-snapshot";

export type SubagentSnapshotActivity = {
  state?: string;
  currentTool?: string;
  lastActivityAt?: number;
  currentToolStartedAt?: number;
  turnCount?: number;
  toolCount?: number;
};

export type SubagentSnapshotNode = {
  id?: string;
  kind?: string;
  label?: string;
  state?: string;
  startedAt?: number;
  updatedAt?: number;
  endedAt?: number;
  activity?: SubagentSnapshotActivity;
  progressText?: string;
  agent?: string;
  runId?: string;
  children?: SubagentSnapshotNode[];
};

export type SubagentSnapshot = {
  kind?: string;
  version?: number;
  generatedAt?: number;
  runs: SubagentSnapshotNode[];
};

export type SubagentStatusEntry = {
  id: string;
  agent: string;
  label?: string;
  state: string;
  activity?: string;
  progressText?: string;
  startedAt?: number;
};

export type SubagentStatusView = {
  active: SubagentStatusEntry[];
  activeCount: number;
  totalRuns: number;
  hasFailure: boolean;
};

const ACTIVE_STATES = new Set(["queued", "running", "pending"]);
const FAILED_STATES = new Set(["failed", "partial", "rejected", "stopped"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeNode(raw: unknown): SubagentSnapshotNode | undefined {
  if (!isRecord(raw)) return undefined;
  const activityRaw = isRecord(raw.activity) ? raw.activity : undefined;
  const childrenRaw = Array.isArray(raw.children) ? raw.children : undefined;
  return {
    id: readString(raw.id),
    kind: readString(raw.kind),
    label: readString(raw.label),
    state: readString(raw.state),
    startedAt: readNumber(raw.startedAt),
    updatedAt: readNumber(raw.updatedAt),
    endedAt: readNumber(raw.endedAt),
    activity: activityRaw
      ? {
          state: readString(activityRaw.state),
          currentTool: readString(activityRaw.currentTool),
          lastActivityAt: readNumber(activityRaw.lastActivityAt),
          currentToolStartedAt: readNumber(activityRaw.currentToolStartedAt),
          turnCount: readNumber(activityRaw.turnCount),
          toolCount: readNumber(activityRaw.toolCount),
        }
      : undefined,
    progressText: readString(raw.progressText),
    agent: readString(raw.agent),
    runId: readString(raw.runId),
    children: childrenRaw
      ?.map((child) => normalizeNode(child))
      .filter((child): child is SubagentSnapshotNode => Boolean(child)),
  };
}

/** 解析并校验 async-status-snapshot（版本/kind 不符按不可用处理） */
export function parseSubagentSnapshot(raw: unknown): SubagentSnapshot | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind !== SUBAGENT_SNAPSHOT_KIND || raw.version !== 1) return undefined;
  if (!Array.isArray(raw.runs)) return undefined;
  const runs = raw.runs
    .map((run) => normalizeNode(run))
    .filter((run): run is SubagentSnapshotNode => Boolean(run));
  return {
    kind: SUBAGENT_SNAPSHOT_KIND,
    version: 1,
    generatedAt: readNumber(raw.generatedAt),
    runs,
  };
}

/**
 * 解析 `ctx.ui.setWidget("subagent-async", content)` 的载荷。
 * 返回 undefined = 不是本通道/格式无效；"empty" = 明确清空。
 */
export function parseSubagentWidgetContent(key: string, content: unknown): SubagentSnapshot | "empty" | undefined {
  if (key !== SUBAGENT_WIDGET_KEY) return undefined;
  if (content === undefined) return "empty";
  if (!Array.isArray(content)) return undefined;
  for (const line of content) {
    if (typeof line !== "string" || !line.startsWith(SUBAGENT_WIDGET_PREFIX)) continue;
    try {
      const parsed = parseSubagentSnapshot(JSON.parse(line.slice(SUBAGENT_WIDGET_PREFIX.length)));
      if (parsed) return parsed;
    } catch {
      continue;
    }
  }
  return undefined;
}

/** 把 RPC status 的 fleet 投影转成兜底快照（widget/asyncSnapshot 都拿不到时才用） */
export function snapshotFromFleet(fleet: unknown): SubagentSnapshot | undefined {
  if (!isRecord(fleet) || !Array.isArray(fleet.entries)) return undefined;
  const runs: SubagentSnapshotNode[] = [];
  for (const raw of fleet.entries) {
    if (!isRecord(raw)) continue;
    const agent = readString(raw.agent);
    if (!agent) continue;
    const activityText = readString(raw.activity);
    const [progressText, currentTool] = activityText
      ? activityText.split(" · ", 2)
      : [undefined, undefined];
    runs.push({
      id: readString(raw.key) ?? `${agent}:${runs.length}`,
      kind: "subagent",
      label: agent,
      state: "running",
      startedAt: readNumber(raw.startedAt),
      activity: { currentTool },
      progressText,
      agent,
    });
  }
  return { kind: SUBAGENT_SNAPSHOT_KIND, version: 1, runs };
}

/** 把状态快照里的活跃节点拍平成展示条目（子步骤优先，避免把工作流父节点重复列一遍） */
export function summarizeSubagentSnapshot(snapshot?: SubagentSnapshot): SubagentStatusView {
  if (!snapshot) return { active: [], activeCount: 0, totalRuns: 0, hasFailure: false };
  const active: SubagentStatusEntry[] = [];
  let hasFailure = false;

  const visitFailure = (node: SubagentSnapshotNode) => {
    const state = node.state ?? "";
    if (FAILED_STATES.has(state)) hasFailure = true;
    for (const child of node.children ?? []) visitFailure(child);
  };

  for (const run of snapshot.runs) {
    visitFailure(run);
    const activeChildren = (run.children ?? []).filter((child) => ACTIVE_STATES.has(child.state ?? ""));
    const source = activeChildren.length > 0 ? activeChildren : ACTIVE_STATES.has(run.state ?? "") ? [run] : [];
    for (const node of source) {
      const agent = node.agent || run.agent || node.label || run.label || "subagent";
      active.push({
        id: node.id || run.id || `${agent}:${active.length}`,
        agent,
        label: node.label !== agent ? node.label : undefined,
        state: node.state ?? "running",
        activity: describeActivity(node, run),
        progressText: node.progressText ?? run.progressText,
        startedAt: node.startedAt ?? run.startedAt,
      });
    }
  }
  active.sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0));
  return { active, activeCount: active.length, totalRuns: snapshot.runs.length, hasFailure };
}

function describeActivity(node: SubagentSnapshotNode, run: SubagentSnapshotNode): string | undefined {
  const parts: string[] = [];
  const progress = sanitizeSubagentText(node.progressText ?? run.progressText ?? "", 40);
  if (progress) parts.push(progress);
  const tool = readString(node.activity?.currentTool ?? run.activity?.currentTool);
  if (tool) parts.push(sanitizeSubagentText(tool, 24));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function subagentStateLabel(state: string | undefined): string {
  switch (state) {
    case "queued":
    case "pending":
      return "启动中";
    case "running":
      return "运行中";
    case "paused":
      return "已暂停";
    case "complete":
      return "已完成";
    case "partial":
      return "部分完成";
    case "failed":
    case "rejected":
      return "失败";
    case "stopped":
      return "已停止";
    default:
      return state || "运行中";
  }
}

/** 展示文本脱敏：压成单行、去掉密钥样式、路径只留 basename，再按上限截断 */
export function sanitizeSubagentText(text: string, maxChars = 40): string {
  if (typeof text !== "string") return "";
  let out = text.replace(/\s+/g, " ").trim();
  out = out.replace(/\b(?:sk-|ghp_|gho_|ghs_|xox[baprs]-|AIza)[A-Za-z0-9_-]{6,}/g, "***");
  out = out.replace(/(?:~?\/|[A-Za-z]:\\)[^\s，。；、()\[\]"']+/g, (match) => {
    const base = match.split(/[\\/]/).filter(Boolean).pop() ?? "";
    return base ? `…/${base}` : "…";
  });
  out = out.replace(/\b[\w.-]+(?:\/[\w.-]+){2,}\b/g, (match) => `…/${match.split("/").pop() ?? ""}`);
  if (out.length > maxChars) out = `${out.slice(0, Math.max(0, maxChars - 1))}…`;
  return out;
}

/** 耗时量化：状态卡里的秒数按 5s 粒度变化，避免每秒都推飞书接口 */
export function formatElapsedQuantized(ms: number, quantumMs = 5_000): string {
  const safe = Math.max(0, Number.isFinite(ms) ? ms : 0);
  return formatElapsed(Math.floor(safe / quantumMs) * quantumMs);
}

/** 回复卡顶部横幅（由快照视图生成，单行） */
export function renderSubagentBanner(entries: SubagentStatusEntry[], now = Date.now(), maxChars = 180): string {
  if (entries.length === 0) return "";
  const listed = entries.slice(0, 3).map((entry) => {
    const detail = sanitizeSubagentText(entry.activity ?? "", 64) || subagentStateLabel(entry.state);
    const elapsed = entry.startedAt ? ` ${formatElapsedQuantized(now - entry.startedAt)}` : "";
    return `${entry.agent}${detail ? ` ${detail}` : ""}${elapsed}`;
  });
  const more = entries.length > listed.length ? ` 等 ${entries.length} 个` : "";
  const text = `🤖 子任务 ${entries.length} 个：${listed.join(" · ")}${more}`;
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

export type SubagentCardPhase = "active" | "frozen" | "done";

/** 独立「后台子任务」状态卡（1.0 interactive 卡片 JSON，createCard/updateCard 通用） */
export function renderSubagentStatusCard(
  view: SubagentStatusView,
  options: { phase: SubagentCardPhase; now?: number; maxEntries?: number },
): object {
  const now = options.now ?? Date.now();
  const maxEntries = options.maxEntries ?? 5;
  const listed = view.active.slice(0, maxEntries).map((entry) => {
    const detail = sanitizeSubagentText(entry.activity ?? "", 64) || subagentStateLabel(entry.state);
    const elapsed = entry.startedAt ? ` · ${formatElapsedQuantized(now - entry.startedAt)}` : "";
    return `- **${entry.agent}** · ${subagentStateLabel(entry.state)}${detail ? ` · ${detail}` : ""}${elapsed}`;
  });
  const more = view.active.length > listed.length ? `\n…另有 ${view.active.length - listed.length} 个` : "";
  const lines: string[] = [];
  let title: string;
  let template: string;
  if (options.phase === "active") {
    title = `🤖 后台子任务（${view.activeCount} 个进行中）`;
    template = "blue";
    lines.push(...listed);
    if (listed.length === 0) lines.push("（暂无活跃子任务）");
    if (more) lines.push(more.trim());
    lines.push("<font color='grey'>内容随子任务状态更新；有新回复时本卡暂停更新。</font>");
  } else if (options.phase === "frozen") {
    title = "🤖 后台子任务（转入当前回复）";
    template = "grey";
    lines.push("子任务仍在后台运行；状态显示在当前回复卡顶部，本卡暂停更新。");
  } else {
    title = view.hasFailure ? "⚠️ 后台子任务已结束" : "✅ 后台子任务已结束";
    template = view.hasFailure ? "orange" : "green";
    lines.push(view.hasFailure ? "后台子任务已结束（含失败或被停止的任务）。" : "全部后台子任务已结束。");
  }
  const body = lines.join("\n").slice(0, 2500);
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template, title: { tag: "plain_text", content: title } },
    elements: [{ tag: "div", text: { tag: "lark_md", content: body } }],
  };
}
