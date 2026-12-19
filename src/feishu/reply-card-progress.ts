/** 一轮回复的工具清单、子任务横幅和底部指标；由主卡管理分段和收尾。 */
import type { CardKitStream, CardKitStreamOptions } from "./cardkit-stream.ts";
import type { ReplyCardFinalStatus } from "./card-builder.ts";
import type { resolveStreamOptions } from "./reply-card-options.ts";
import { debugLog } from "./debug.ts";
import { SubagentBanner } from "./subagent-banner.ts";
import { ProgressTracker, progressNeedsElement } from "./progress-note.ts";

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
  /** 工具执行过程清单；off 档也建一个但不能渲染，省得到处判空 */
  private readonly tracker: ProgressTracker;
  /** steps 档是否走「每步一个折叠面板」通道（体积超限会回落成 false） */
  private stepsAsPanels: boolean;
  /** 正在跑的子 agent；横幅只在流式卡上有元件，静态卡不展示 */
  private readonly subagents = new SubagentBanner(undefined, {
    // 后台委派真正跑完时才定格清单那一行，否则会提前显示「已完成」
    onSettled: (key) => this.tracker.settle(key, true),
  });
  /** 收尾后冻结：轮末还会来事件，不能再改清单，否则定格的执行记录会变 */
  private trackerFrozen = false;
  /** 这一轮的起点，用于收尾时的耗时 */
  private readonly turnStartedAt = Date.now();
  /** 最近一条 assistant 消息的上下文总量与模型，收尾时写进底部 note */
  private contextTokens: number | undefined;
  private modelLabel: string | undefined;
  private readonly streamOpts: ReturnType<typeof resolveStreamOptions>;
  /** 会话级子任务状态源（widget 快照/RPC 兜底产生的横幅文本） */
  private subagentStatusSource?: () => string;
  /** 当前正在跑的 subagent_wait 工具调用 id（结束/打断时清掉等待进度行） */
  private waitToolCallId?: string;

  private readonly key: string;
  private readonly runId: string;

  constructor(key: string, runId: string, options: ReturnType<typeof resolveStreamOptions>) {
    this.key = key;
    this.runId = runId;
    this.streamOpts = options;
    this.stepsAsPanels = this.streamOpts.progressMode === "steps";
    this.tracker = new ProgressTracker({
      mode: this.streamOpts.progressMode,
      maxLines: this.streamOpts.progressMaxLines,
      timeoutSeconds: this.streamOpts.progressTimeoutSeconds,
    });
  }

  /** 当前过程清单文本（停止回调里要把同样的内容放回响应卡，否则清单会闪没） */
  get progressText(): string {
    return this.tracker.render() ?? "";
  }

  stepDetails() { return this.tracker.stepDetails(); }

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

  streamOptions(): CardKitStreamOptions {
    return {
      progressEnabled: progressNeedsElement(this.streamOpts.progressMode),
      // steps 档：清单改由「每步一个折叠面板」承载（收起一行、展开看全命令与出参）
      stepPanels: this.stepsAsPanels,
      onStepPanelsDisabled: (reason) => {
        // 卡片体积/元件数超限：退回 markdown 清单，别让过程凭空消失
        debugLog("feishu.reply_card.step_panels_fallback", { reason });
        this.stepsAsPanels = false;
      },
      // 横幅跟着流式卡走：没流式就没预留元件，PUT 不上去
      subagentsEnabled: true,
      // steps / smart 档清单有多行，收进折叠面板；action / timeout 档只有一行，展开更直接
      // steps 档不用外层折叠面板了（每步自己就是一个面板），smart 档仍然收起来
      progressCollapsed: this.streamOpts.progressMode === "smart",
    };
  }

  bind(cardkit: CardKitStream) {
    // 清单由 tick 驱动刷新：Pi 在单个工具运行期间不发任何事件，
    // 只有让 CardKitStream 每次 tick 主动取数，timeout 档的「已执行 Ns」才会长。
    // title 是折叠面板收起后唯一能看到的一行，必须跟 body 一起取。
    // steps 档：清单已经由每步折叠面板逐条画上去，markdown 元件留空省体积；
    // 面板通道被体积上限打回时 stepsAsPanels 置 false，这里自动退回清单文本。
    cardkit.setProgressSource(() => ({
      title: this.tracker.renderTitle(),
      body: this.stepsAsPanels ? "" : (this.tracker.render() ?? ""),
    }));
    // 子 agent 横幅同理：靠 tick 刷「已跑 Ns」，事件本身不会再来
    cardkit.setStepPanelsSource(() => this.tracker.stepDetails());
    cardkit.setSubagentsSource(() => this.renderSubagentBanner());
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
      message?: unknown;
    };
    // 子 agent 横幅与底部指标都不看 progressMode：它们是另一条通道
    this.trackSubagents(ev);
    this.captureMetrics(ev);
    if (this.trackerFrozen || this.tracker.mode === "off") return;
    const e = ev;
    if (e.type === "tool_execution_start") {
      this.tracker.start(String(e.toolCallId ?? ""), String(e.toolName ?? "tool"), e.args);
      debugLog("feishu.progress.tool_start", {
        key: this.key,
        runId: this.runId,
        toolCallId: e.toolCallId,
        toolName: e.toolName,
        steps: this.tracker.size,
      });
      return;
    }
    if (e.type === "tool_execution_end") {
      // subagent 的清单定格在 trackSubagents 里做（要区分同步 / 后台）
      if (String(e.toolName ?? "") !== "subagent") {
        const id = String(e.toolCallId ?? "");
        this.tracker.end(id, e.isError !== true);
        // 出参留给收尾卡的「执行详情」面板；运行中的清单只要一行摘要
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
      // 先按工具结果判定是否后台（pi-subagents 默认 asyncByDefault=true，入参常不带 async）
      const background = this.subagents.endTool(key, result.text, result.isAsync);
      // 异步委派保持「后台跑」直到完成通知；同步的两边都立刻定格
      this.tracker.end(key, event.isError !== true, Date.now(), background);
      this.tracker.attachOutput(key, result.text);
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
    // 完成即移除：收尾时横幅必须归零，否则定格的终态卡上会挂着“正在跑”
    this.subagents.clear();
  }
}
