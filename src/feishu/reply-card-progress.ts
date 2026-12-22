/** 一轮回复的工具清单、子任务横幅和底部指标；由主卡管理分段和收尾。 */
import type { CardKitStream } from "./cardkit-stream.ts";
import type { ReplyCardFinalStatus } from "./card-builder.ts";
import { debugLog } from "./debug.ts";
import { SubagentBanner } from "./subagent-banner.ts";
import { LiveViewport, type ThinkingSummary } from "./live-viewport.ts";
import { isSlowCall, isWaitTool, ProgressTracker } from "./progress-note.ts";
import type { ProgressSnapshot } from "./progress-channel.ts";

/** 上下文用量压成 64.7k 这种短写法 */
function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  const k = tokens / 1000;
  return `${k < 100 ? k.toFixed(1) : Math.round(k)}k`;
}

/** subagent 工具结果判定：默认异步时入参可能不写 async，以 result.details/text 为准 */
export function extractSubagentResultInfo(result: unknown): { text: string; isAsync?: boolean } {
  const text = extractToolResultText(result);
  const details = result && typeof result === "object"
    ? (result as { details?: unknown }).details
    : undefined;
  const detailRecord = details && typeof details === "object" ? details as Record<string, unknown> : undefined;
  let isAsync: boolean | undefined;
  if (detailRecord) {
    const results = Array.isArray(detailRecord.results) ? detailRecord.results : [];
    const hasAsyncChild = results.some((item) => item && typeof item === "object"
      && (((item as Record<string, unknown>).async === true) || typeof (item as Record<string, unknown>).asyncId === "string"));
    if (detailRecord.async === true || detailRecord.async === "true") isAsync = true;
    else if (typeof detailRecord.asyncId === "string" && detailRecord.asyncId.trim()) isAsync = true;
    else if (typeof detailRecord.asyncDir === "string" && detailRecord.asyncDir.trim()) isAsync = true;
    else if (hasAsyncChild) isAsync = true;
    else if (detailRecord.async === false || detailRecord.async === "false") isAsync = false;
  }
  const explicitFalse = detailRecord?.async === false || detailRecord?.async === "false";
  if (isAsync !== true && !explicitFalse && (/\bDetached\.|\bAsync(?: workflow)?:/i.test(text) || /async-subagent-runs\//.test(text))) {
    isAsync = true;
  }
  return { text, isAsync };
}

/** 工具结果里的纯文本（subagent 异步返回里有 run id 与 asyncDir） */
function extractToolResultText(result: unknown): string {
  if (!result) return "";
  if (typeof result === "string") return result;
  if (typeof result !== "object") return "";
  const content = (result as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && (part as any).type === "text" ? String((part as any).text ?? "") : ""))
    .join("\n");
}

/** 消息正文纯文本（完成通知是文本消息） */
function extractMessageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && (part as any).type === "text" ? String((part as any).text ?? "") : ""))
    .join("");
}

export class ReplyCardProgress {
  private readonly tracker = new ProgressTracker();
  /** 运行中定高视窗：思考流、实时输出与工具前旁白；不改变收尾慢调用口径。 */
  private readonly liveViewport = new LiveViewport();
  /** 正在跑的子 agent；横幅只在流式卡上有元件，静态卡不展示 */
  private readonly subagents = new SubagentBanner();
  /** 收尾后冻结：轮末还会来事件，不能再改清单，否则定格的执行记录会变 */
  private trackerFrozen = false;
  /** 这一轮的起点，用于收尾时的耗时 */
  private readonly turnStartedAt = Date.now();
  /** 最近一条 assistant 消息的上下文总量与模型，收尾时写进底部 note */
  private contextTokens: number | undefined;
  private modelLabel: string | undefined;
  /** 会话级子任务状态源（widget 快照/RPC 兜底产生的横幅文本） */
  private subagentStatusSource?: () => string;
  /** 当前正在跑的 subagent_wait 工具调用 id（结束/打断时清掉等待进度行） */
  private waitToolCallId?: string;

  private readonly key: string;
  private readonly runId: string;

  constructor(key: string, runId: string) {
    this.key = key;
    this.runId = runId;
  }

  /** 当前过程清单文本（停止回调里要把同样的内容放回响应卡，否则清单会闪没） */
  get progressText(): string {
    return this.tracker.preview().body;
  }

  stepDetails() { return this.tracker.stepDetails(); }

  /** 运行中的实时面板快照；没有思考/旁白/慢调用时保持空，不插空面板。 */
  liveSnapshot(now = Date.now()): ProgressSnapshot {
    const all = this.tracker.stepDetails(now);
    const visible = all.filter((step) => isSlowCall(step.toolName, step.ms));
    const totalSteps = all.filter((step) => !isWaitTool(step.toolName)).length;
    const hasLiveActivity = this.liveViewport.hasActivity
      || visible.some((step) => step.running || Boolean(step.liveOutput));
    if (!hasLiveActivity) {
      // 只有已完成的慢调用时沿用上游“最慢优先”的汇总口径，不改文案与顺序。
      return this.tracker.preview();
    }
    return {
      title: this.liveViewport.renderTitle(visible, now, totalSteps),
      body: this.liveViewport.renderBody(visible, now),
      expanded: true,
    };
  }

  foldNarration(text: string) {
    this.liveViewport.addNarration(text, this.tracker.size);
  }

  get foldedNarrationFallback(): string {
    return this.liveViewport.foldedNarrationFallback;
  }

  finalThinkingSummary(now = Date.now()): ThinkingSummary | undefined {
    return this.liveViewport.finalThinkingSummary(now);
  }

  /** 由会话适配器注入：优先使用会话级子任务快照生成横幅（本地 tool 事件仍作兜底） */
  setSubagentStatusSource(source?: () => string) {
    this.subagentStatusSource = source;
  }

  private renderSubagentBanner(now = Date.now()): string {
    const external = this.subagentStatusSource?.()?.trim() ?? "";
    const local = this.subagents.render(now);
    if (!external) return local;
    if (!local) return external;
    const progressLine = local.split("\n").find((line) => line.startsWith("⏳"));
    return progressLine ? `${external}\n${progressLine}` : external;
  }

  bind(cardkit: CardKitStream, isRunning: () => boolean) {
    cardkit.setProgressSource(() => isRunning() ? this.liveSnapshot() : this.tracker.preview());
    // 停止、暂停等选择、正常收尾均不能把旧「执行中」定格在主卡上。
    cardkit.setSubagentsSource(() => isRunning() ? this.renderSubagentBanner() : "");
  }

  /**
   * 处理 Pi 会话事件，维护工具执行清单（本改造的核心）。
   *
   * 只更新内存里的清单状态，不发网络请求：
   * 卡片推送交给 CardKitStream 的 tick 定时器节流，避免工具密集切换时打爆卡片接口。
   */
  updateFromEvent(event: unknown) {
    if (!event || typeof event !== "object") return;
    const ev = event as {
      type?: string;
      toolCallId?: string;
      toolName?: string;
      args?: unknown;
      result?: unknown;
      partialResult?: unknown;
      isError?: boolean;
      durationMs?: number;
      message?: unknown;
      assistantMessageEvent?: {
        type?: string;
        delta?: string;
        contentIndex?: number;
        partial?: { content?: Array<{ name?: unknown }> };
      };
    };
    // 人数、最近活动和底部指标与慢调用筛选相互独立。
    this.trackSubagents(ev);
    this.captureMetrics(ev);
    if (this.trackerFrozen) return;
    const e = ev;
    if (e.type === "message_update") {
      const ame = e.assistantMessageEvent;
      if (ame?.type === "thinking_start") {
        this.liveViewport.onThinkingStart();
        return;
      }
      if (ame?.type === "thinking_delta") {
        if (typeof ame.delta === "string" && ame.delta) this.liveViewport.onThinkingDelta(ame.delta);
        return;
      }
      if (ame?.type === "thinking_end") {
        this.liveViewport.onThinkingEnd();
        return;
      }
      if (ame?.type === "toolcall_start") {
        const idx = typeof ame.contentIndex === "number" ? ame.contentIndex : -1;
        const rawName = idx >= 0 ? ame.partial?.content?.[idx]?.name : undefined;
        const toolName = typeof rawName === "string" && rawName.trim() ? rawName.trim() : undefined;
        this.liveViewport.onToolCallPreparing(toolName);
        return;
      }
      if (ame?.type === "text_start") {
        this.liveViewport.clearToolCallPreparing();
        this.liveViewport.onThinkingEnd();
        return;
      }
      return;
    }
    if (e.type === "tool_execution_start") {
      const toolName = String(e.toolName ?? "tool");
      this.liveViewport.clearToolCallPreparing();
      this.liveViewport.onThinkingEnd();
      this.tracker.start(String(e.toolCallId ?? ""), toolName, e.args);
      debugLog("feishu.progress.tool_start", {
        key: this.key,
        runId: this.runId,
        toolCallId: e.toolCallId,
        toolName,
        steps: this.tracker.size,
      });
      return;
    }
    if (e.type === "tool_execution_update") {
      const id = String(e.toolCallId ?? "");
      const partial = extractToolResultText(e.partialResult);
      if (id && partial) this.tracker.updateOutput(id, partial);
      return;
    }
    if (e.type === "tool_execution_end") {
      const id = String(e.toolCallId ?? "");
      // 只有达到阈值的工具才解包输出，避免大量快调用额外拼接长文本。
      if (this.tracker.end(id, e.isError !== true, Date.now(), e.durationMs)) {
        this.tracker.attachOutput(id, extractToolResultText(e.result));
      }
      return;
    }
    // 其余事件（text_delta / message_end 等）与过程清单无关
  }

  /**
   * 维护子 agent 横幅。
   *
   * 数据来源：`subagent` 工具调用（派了谁）、工具结果（默认异步的真实判定）、
   * `subagent_wait` 的 tool_execution_update（等待进度）、完成通知（谁回来了）；
   * 会话级快照通过 `setSubagentStatusSource` 注入，优先于这里的本地兜底。
   */
  private trackSubagents(event: {
    type?: string;
    toolCallId?: string;
    toolName?: string;
    args?: unknown;
    result?: unknown;
    partialResult?: unknown;
    isError?: boolean;
    message?: unknown;
  }) {
    if (event.type === "tool_execution_start") {
      if (event.toolName === "subagent") {
        this.subagents.startFromToolArgs(String(event.toolCallId ?? ""), event.args);
        return;
      }
      if (event.toolName === "subagent_wait") {
        this.waitToolCallId = String(event.toolCallId ?? "");
        this.subagents.setToolProgress("等待子任务返回进度…");
      }
      return;
    }
    if (event.type === "tool_execution_update") {
      if (event.toolName !== "subagent_wait" && event.toolName !== "subagent") return;
      const text = extractToolResultText(event.partialResult).replace(/\s+/g, " ").trim();
      if (!text) return;
      if (event.toolName === "subagent_wait") this.waitToolCallId = String(event.toolCallId ?? "");
      this.subagents.setToolProgress(text);
      return;
    }
    if (event.type === "tool_execution_end") {
      if (event.toolName === "subagent_wait") {
        if (!event.toolCallId || event.toolCallId === this.waitToolCallId) {
          this.waitToolCallId = undefined;
          this.subagents.setToolProgress(undefined);
        }
        return;
      }
      if (event.toolName !== "subagent") return;
      const key = String(event.toolCallId ?? "");
      const result = extractSubagentResultInfo(event.result);
      // 委派交给人数横幅，不把等待时长和子任务输出放进慢调用列表。
      this.subagents.endTool(key, result.text, result.isAsync);
      return;
    }
    if (event.type === "message_end") {
      // 异步子 agent 跑完会以一条系统消息唤醒父会话，横幅据此收尾
      this.subagents.completeFromText(extractMessageText(event.message));
    }
  }

  /**
   * 收尾卡底部补「耗时 · 上下文 · 模型」。
   *
   * 只有收尾能写 note：流式跑的时候卡片只能按 element 更新，note 不在其列。
   * 用户拿这三个数判断值不值得压缩、用的是哪个模型。
   */
  withMetrics(note: string | undefined): string {
    const parts: string[] = [];
    const elapsed = Date.now() - this.turnStartedAt;
    parts.push(`${(elapsed / 1000).toFixed(1)}s`);
    if (this.contextTokens) parts.push(formatTokens(this.contextTokens));
    if (this.modelLabel) parts.push(this.modelLabel);
    if (parts.length === 0) return note ?? "";
    return note ? `${note} · ${parts.join(" · ")}` : parts.join(" · ");
  }

  /** 从 message_end 里摘上下文用量与模型（assistant 消息才有）；摘不到就保持上一次的值 */
  private captureMetrics(event: { type?: string; message?: unknown }): void {
    if (event.type !== "message_end") return;
    const message = event.message as { role?: string; model?: unknown; provider?: unknown; usage?: { totalTokens?: unknown } } | undefined;
    if (!message || message.role !== "assistant") return;
    const total = message.usage?.totalTokens;
    if (typeof total === "number" && total > 0) this.contextTokens = total;
    const model = typeof message.model === "string" ? message.model : undefined;
    const provider = typeof message.provider === "string" ? message.provider : undefined;
    if (model) this.modelLabel = provider ? `${provider}/${model}` : model;
  }

  freeze(status: ReplyCardFinalStatus) {
    // 中断兜底（必需）：session.abort() 不保证发出 tool_execution_end，
    // 不收尾的话用户按了停止，清单还显示 ⏳，看起来仍在跑。
    // 冻结在 abortAll 之后：轮末残留事件不得再改这份定格的执行记录。
    if (this.tracker.abortAll() > 0) {
      debugLog("feishu.reply_card.progress_aborted", {
        key: this.key,
        runId: this.runId,
        status,
        steps: this.tracker.size,
      });
    }
    this.trackerFrozen = true;
    this.liveViewport.finish();
    // 完成即移除：收尾时横幅必须归零，否则定格的终态卡上会挂着“正在跑”
    this.subagents.clear();
  }
}
