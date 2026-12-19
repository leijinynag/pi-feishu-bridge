/**
 * 子 agent 横幅：把「这一轮正在跑哪些 subagent」压成卡片顶部的一行。
 *
 * 只吃桥接本来就看得见的两类数据，不依赖跨扩展事件总线：
 * - `tool_execution_start/end(subagent)`：谁被派出去、同步还是异步
 * - 父 agent 收到的完成通知（`Background task completed: <agent>`）：谁跑完了
 *
 * 异步委派的工具调用会立刻返回，所以 end 不能当成「跑完」；必须等完成通知。
 * 本模块只做纯逻辑，网络推送在 element-channel / cardkit-stream 里。
 */

/** 一个正在跑的委派 */
export type SubagentRun = {
  /** 工具调用 id（并行时带 #序号后缀） */
  key: string;
  agent: string;
  task?: string;
  /** 后台跑：工具已返回，agent 还在跑 */
  background: boolean;
  startedAt: number;
  /** pi-subagents 的 run id（从异步返回文本里挖出来，用于精确收尾） */
  runId?: string;
};

const MAX_LISTED = 3;
const DEFAULT_MAX_CHARS = 120;
const TASK_CHARS = 18;

export class SubagentBanner {
  private readonly runs = new Map<string, SubagentRun>();
  private readonly maxChars: number;
  /** `subagent_wait` 等工具的实时进度行（来自 tool_execution_update.partialResult） */
  private progressLine?: string;
  /** 后台委派真正跑完时回调（key = 登记时的工具调用 id），用于让清单同步定格 */
  private readonly onSettled?: (key: string, agent: string) => void;

  constructor(
    maxChars: number = DEFAULT_MAX_CHARS,
    hooks: { onSettled?: (key: string, agent: string) => void } = {},
  ) {
    this.maxChars = maxChars;
    this.onSettled = hooks.onSettled;
  }

  /** 这个工具调用是不是「已经返回但人还在跑」的后台委派 */
  isBackground(toolCallId: string): boolean {
    if (!toolCallId) return false;
    const own = this.runs.get(toolCallId);
    if (own) return own.background;
    for (const [key, run] of this.runs) {
      if (key.startsWith(`${toolCallId}#`) && run.background) return true;
    }
    return false;
  }

  get size() {
    return this.runs.size;
  }

  /**
   * 从 `subagent` 工具入参登记委派。
   * 入参可能被包一层 `{args:{…}}`（pi-subagents 真实调用形状），也可能扁平。
   */
  startFromToolArgs(toolCallId: string, rawArgs: unknown, now = Date.now()): void {
    const args = unwrapArgs(rawArgs);
    if (!args) return;
    const parallel = readParallel(args);
    if (parallel.length > 0) {
      const task = readString(args.task);
      parallel.forEach((item, index) => {
        const key = `${toolCallId}#${index}`;
        this.runs.set(key, {
          key,
          agent: readString(item.agent) || "agent",
          task: readString(item.task) || task,
          background: isAsync(args, item),
          startedAt: now,
        });
      });
      return;
    }
    const agent = readString(args.agent);
    if (!agent) return;
    this.runs.set(toolCallId, {
      key: toolCallId,
      agent,
      task: readString(args.task),
      background: isAsync(args),
      startedAt: now,
    });
  }

  /**
   * 工具调用结束。
   * - 前台：就是跑完了，立刻移除
   * - 后台：工具只是把任务丢出去，agent 还在跑，必须留着等完成通知
   *
   * `asyncFromResult` 来自 tool_execution_end 的 result（details.asyncId / 文本 Async/Detached）：
   * pi-subagents 默认 asyncByDefault=true，入参常常不写 async，必须用结果才能正确判后台。
   * 返回该工具调用下是否仍有后台任务（供 tracker 定格）。
   */
  endTool(toolCallId: string, resultText?: string, asyncFromResult?: boolean): boolean {
    const own = this.runs.get(toolCallId);
    if (own) {
      if (asyncFromResult === true) own.background = true;
      if (!own.background) {
        this.runs.delete(toolCallId);
        return false;
      }
      const runId = readRunId(resultText);
      if (runId) own.runId = runId;
      return true;
    }
    // 并行：同一个工具调用下挂了多个 key
    let anyBackground = false;
    for (const [key, run] of this.runs) {
      if (!key.startsWith(`${toolCallId}#`)) continue;
      if (asyncFromResult === true) run.background = true;
      if (!run.background) {
        this.runs.delete(key);
        continue;
      }
      const runId = readRunId(resultText);
      if (runId) run.runId = runId;
      anyBackground = true;
    }
    return anyBackground;
  }

  /** 更新/清除等待工具的实时进度行（例如 Waiting 2m47s… · reviewer: bash） */
  setToolProgress(text?: string): void {
    const compact = text?.replace(/\s+/g, " ").trim();
    if (!compact) {
      this.progressLine = undefined;
      return;
    }
    this.progressLine = compact.length <= 120 ? compact : `${compact.slice(0, 119)}…`;
  }

  get progress(): string | undefined {
    return this.progressLine;
  }

  /**
   * 收到完成通知时收尾（父 agent 侧的 `Background task completed: <agent>` 文本）。
   * 命中不了就什么都不做 —— 宁可多留一会儿，也不要误删还在跑的人。
   */
  completeFromText(text: string | undefined): void {
    if (!text) return;
    const runId = readRunId(text);
    if (runId) {
      for (const [key, run] of this.runs) {
        if (run.runId && run.runId === runId) {
          this.runs.delete(key);
          this.onSettled?.(key, run.agent);
          return;
        }
      }
    }
    const agent = readCompletedAgent(text);
    if (!agent) return;
    for (const [key, run] of this.runs) {
      if (run.agent === agent) {
        this.runs.delete(key);
        this.onSettled?.(key, run.agent);
        return;
      }
    }
  }

  clear(): void {
    this.runs.clear();
  }

  /** 渲染成一行；没人跑且没有等待进度时返回空串（卡片上就是空白元件，不占视觉） */
  render(now = Date.now()): string {
    const base = this.renderRuns(now);
    const progress = this.progressLine ? `⏳ ${this.progressLine}` : "";
    if (!base) return progress ? this.clamp(progress) : "";
    if (!progress) return this.clamp(base);
    return this.clamp(`${base}\n${progress}`);
  }

  private renderRuns(now: number): string {
    if (this.runs.size === 0) return "";
    const runs = [...this.runs.values()].sort((a, b) => a.startedAt - b.startedAt);
    const listed = runs.slice(0, MAX_LISTED).map((run) => {
      const task = run.task ? ` ${toSingleLine(run.task, TASK_CHARS)}` : "";
      return `${run.agent}${task} ${formatElapsed(now - run.startedAt)}`;
    });
    const more = runs.length > listed.length ? ` 等 ${runs.length} 个` : "";
    return `🤖 正在跑 ${runs.length} 个：${listed.join(" · ")}${more}`;
  }

  private clamp(text: string): string {
    return text.length <= this.maxChars ? text : `${text.slice(0, this.maxChars - 1)}…`;
  }
}

function unwrapArgs(raw: unknown): Record<string, any> | undefined {
  if (!raw || typeof raw !== "object") {
    // 入参可能被序列化成字符串（工具结果回放、日志重放）
    if (typeof raw === "string") {
      try {
        return unwrapArgs(JSON.parse(raw));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  const obj = raw as Record<string, any>;
  const inner = obj.args;
  if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner as Record<string, any>;
  return obj;
}

function readParallel(args: Record<string, any>): Array<Record<string, any>> {
  const parallel = args.parallel ?? args.agents;
  if (!Array.isArray(parallel)) return [];
  return parallel.filter((item): item is Record<string, any> => Boolean(item) && typeof item === "object");
}

function isAsync(...items: Array<Record<string, any> | undefined>): boolean {
  return items.some((item) => item?.async === true || item?.async === "true");
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** 从异步返回文本里挖 pi-subagents 的 run id（uuid 形态） */
function readRunId(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const m = text.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);
  return m ? m[0] : undefined;
}

/** 完成通知：`Background task completed: **kb-scout**` */
function readCompletedAgent(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const m = text.match(/Background task (?:completed|failed):\s*\**([A-Za-z0-9_.-]+)/i);
  return m ? m[1] : undefined;
}

function toSingleLine(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`;
}

/** 耗时压到 1 个 token 级单位：<1m 用秒，<1h 用 m:ss，更长用 h */
export function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}:${String(sec % 60).padStart(2, "0")}`;
  return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, "0")}`;
}
