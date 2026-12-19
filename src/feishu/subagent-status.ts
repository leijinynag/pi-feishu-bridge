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
  truncated?: boolean;
};

export type SubagentStatusEntry = {
  id: string;
  /** 同一分支在分配 runId 前后、前后台交接时仍有相同的父级和步骤键。 */
  slot?: string;
  agent: string;
  label?: string;
  state: string;
  activity?: string;
  progressText?: string;
  startedAt?: number;
};

export type SubagentStatusView = {
  active: SubagentStatusEntry[];
  /** 活跃条目包含排队，不能直接作为正在工作的人数。 */
  activeCount: number;
  totalRuns: number;
  hasFailure: boolean;
  coordinating?: boolean;
  requested?: number;
  truncated?: boolean;
  unavailable?: boolean;
};

const ACTIVE_STATES = new Set(["queued", "running", "pending", "unknown"]);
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
  const omitted = isRecord(raw.omitted) ? raw.omitted : {};
  return {
    kind: SUBAGENT_SNAPSHOT_KIND,
    version: 1,
    generatedAt: readNumber(raw.generatedAt),
    truncated: (readNumber(omitted.runs) ?? 0) > 0 || (readNumber(omitted.children) ?? 0) > 0 || omitted.byteLimitExceeded === true,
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
      kind: agent === "workflow" ? "workflow" : "subagent",
      label: agent,
      // fleet 旧协议把排队和运行混在一起，连工作流自身也算在 totalActive 内。
      state: readString(raw.state) ?? "unknown",
      startedAt: readNumber(raw.startedAt),
      activity: { currentTool },
      progressText,
      agent,
    });
  }
  return { kind: SUBAGENT_SNAPSHOT_KIND, version: 1, runs, truncated: (readNumber(fleet.omitted) ?? 0) > 0 };
}

export function stepSlot(parent: string, key: string): string {
  return JSON.stringify([parent, key]);
}

/** 先建立分支 → 真实运行 ID 的别名，再归并；同名 scout 不一定是同一个人。 */
export function uniqueSubagents(entries: SubagentStatusEntry[]): SubagentStatusEntry[] {
  const aliases = new Map<string, string>();
  for (const row of entries) {
    if (row.slot && row.slot !== row.id) aliases.set(row.slot, row.id);
  }
  const seen = new Map<string, SubagentStatusEntry>();
  for (const row of entries) {
    const id = aliases.get(row.slot ?? row.id) ?? row.id;
    if (!seen.has(id)) seen.set(id, row);
  }
  return [...seen.values()];
}

export function liveNode(node: SubagentSnapshotNode): boolean {
  return ACTIVE_STATES.has(node.state ?? "");
}

/** 只数真实执行单元。普通 run 有自己的步骤时不再算一次；步骤另派的嵌套 run 则独立计数。 */
export function summarizeSubagentSnapshot(snapshot?: SubagentSnapshot, previous?: Set<string>): SubagentStatusView {
  const rows: SubagentStatusEntry[] = [];
  let hasFailure = false;
  let coordinating = false;
  const failed = (node: SubagentSnapshotNode): boolean => FAILED_STATES.has(node.state ?? "") || Boolean(node.children?.some(failed));
  function visit(node: SubagentSnapshotNode, root: SubagentSnapshotNode, id: string, slot?: string, ownerLive = true) {
    if (node.kind === "host-step") return;
    // 完成的父 run 可能还挂着独立存活的嵌套 run；只屏蔽它本身和它清理前残留的步骤。
    const live = liveNode(node) && (node.kind !== "step" || ownerLive);
    coordinating ||= live;
    const children = node.children ?? [];
    const steps = children.filter(child => child.kind === "step");
    if (live && node.kind !== "workflow" && !steps.length && node.state !== "unknown") {
      const agent = node.agent || root.agent || node.label || root.label || "subagent";
      rows.push({
        id, slot, agent, label: node.label !== agent ? node.label : undefined,
        state: node.state === "pending" ? "queued" : node.state!,
        activity: describeActivity(node, root), progressText: node.progressText ?? root.progressText,
        startedAt: node.startedAt ?? root.startedAt,
      });
    }
    children.forEach((child, index) => {
      const branch = stepSlot(id, child.id ?? String(index));
      const self = node.kind === "subagent" && steps.length === 1 && child.kind === "step";
      const childId = child.runId ?? (self ? id : child.kind === "step" ? branch : child.id ?? branch);
      visit(child, root, childId, child.kind === "step" ? branch : undefined, live);
    });
  }
  const runs = snapshot?.runs ?? [];
  runs.forEach((run, index) => {
    // 快照保留已结束任务，不能把上周失败的任务记到这次派发头上。
    if ((!previous || liveNode(run) || previous.has(run.id ?? "")) && failed(run)) hasFailure = true;
    visit(run, run, run.id ?? `root:${index}`);
  });
  const active = uniqueSubagents(rows).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  return { active, activeCount: active.length, totalRuns: runs.length, hasFailure, coordinating, truncated: snapshot?.truncated };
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

export function hasSubagentWork(view: SubagentStatusView): boolean {
  return Boolean(view.coordinating || view.activeCount > 0);
}

export function countRunning(view: SubagentStatusView): number {
  return view.active.filter(entry => entry.state === "running").length;
}

type StatusOptions = {
  phase: "active" | "done" | "interrupted" | "restart";
  peak?: number;
  lowerBound?: boolean;
};

/** 两张卡共用同一口径；只输出数值和固定文案，不传任务、角色、路径或工具名。 */
export function describeSubagentStatus(view: SubagentStatusView, options: StatusOptions) {
  const running = countRunning(view);
  const queued = view.active.filter(entry => entry.state === "queued" || entry.state === "pending").length;
  const lower = view.truncated ? "至少 " : "";
  const peak = options.peak ? `并发峰值：${options.lowerBound ? "至少 " : ""}${options.peak} 个。` : "";
  let title: string;
  let body: string;
  let template: string;
  if (options.phase === "active") {
    const waiting = queued ? ` · ${lower}${queued} 个排队` : "";
    const pending = view.requested ? `正在派发 ${view.requested} 个` : "正在调度";
    const visible = !running && view.truncated ? "运行人数同步中" : `${lower}${running} 个运行中`;
    const counts = running || queued ? visible + waiting : pending;
    title = `🤖 子代理：${counts}`;
    template = "blue";
    body = view.truncated ? "仅统计当前可见的子代理。" : "人数自动更新，排队和工作流调度不计入运行人数。";
  } else if (options.phase === "done") {
    title = `${view.hasFailure ? "⚠️" : "✅"} 子代理已结束`;
    template = view.hasFailure ? "orange" : "green";
    body = (peak || "未记录到运行人数。") + (view.hasFailure ? "有任务失败或被停止。" : "");
  } else {
    title = options.phase === "restart" ? "🤖 子代理：桥接已重启" : "🤖 子代理：已停止跟踪";
    template = "grey";
    body = `当前运行状态未知。${peak}`;
  }
  return { phase: options.phase, title, body, template };
}

export type SubagentSummary = ReturnType<typeof describeSubagentStatus>;

export function renderSubagentStatusCard(view: SubagentStatusView, options: StatusOptions): object {
  const { title, body, template } = describeSubagentStatus(view, options);
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template, title: { tag: "plain_text", content: title } },
    elements: [{ tag: "div", text: { tag: "lark_md", content: body } }],
  };
}
