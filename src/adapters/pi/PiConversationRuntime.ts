import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../../feishu/config.ts";
import { debugLog } from "../../feishu/debug.ts";
import { waitForPrompt } from "../../feishu/prompt-timeout.ts";
import type { ReplyCardSink } from "../../feishu/reply-card.ts";
import { openTurn, verifiedText } from "./turn-output.ts";
import type { ConversationRuntime, StopConversationResult, TurnOrigin } from "../../feishu/runtime.ts";
import type { FeishuUiNotifyPayload } from "../../feishu/ui-notify.ts";
import { renderSubagentBanner } from "../../feishu/subagent-status.ts";
import { ReplyActivity } from "./reply-activity.ts";
import { PiSessionCommands } from "./pi-session-commands.ts";
import { extractLastAssistantText } from "./pi-session-sdk.ts";
import type { ActiveRun } from "./pi-session-tools.ts";

export { summarizeFirstMessage } from "./pi-session-commands.ts";
export { parentConversationKey } from "./pi-session-host.ts";
export { handlePiMessageEnd } from "./pi-session-sdk.ts";
/**
 * Pi Runtime 适配器：
 * 把飞书公共层需要的会话能力映射到 Pi 的 AgentSession API。
 * 第一阶段保持与原 ConversationManager 完全一致的行为。
 */

/**
 * 扩展命令派发后的启动观察窗口（ms）：命令处理器内部调用 pi.sendUserMessage
 * 触发模型轮次，挂上是异步的。在这个窗口内轮询“是否已经跑起来”，
 * 跑起来就提前退出；只读命令（不触发模型）会等满这个窗口。
 */
const COMMAND_STARTUP_WINDOW_MS = 1000;

/**
 * 需要交回 Pi 做扩展命令派发的斜杠命令（不含前导斜杠）。
 *
 * 默认所有斜杠文本都透传给模型：用户在飞书里打 `/kb 查 xxx` 本意是「问一句」，
 * 若被 Pi 当成 knowledge-flow 的 /kb 命令吃掉，只会跑全文检索，那句问题根本到不了模型。
 *
 * 这里的命令属于反例：它们明确是「执行一个流程」而不是「问一个问题」，
 * 模型收到字面文本也做不了，必须交回 Pi 派发。
 * 命令名必须与 `knowledge-flow` 里 `pi.registerCommand()` 的名字一致。
 */
const DISPATCHED_SLASH_COMMANDS = ["learn", "deploy-test"] as const;

/** 判断本轮文本是否要派发（而不是透传给模型）：只看首个空白前的命令名 */
function shouldDispatchSlashCommand(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("/")) return false;
  const name = trimmed.slice(1).split(/\s+/)[0] || "";
  return (DISPATCHED_SLASH_COMMANDS as readonly string[]).includes(name);
}

export class PiConversationRuntime extends PiSessionCommands implements ConversationRuntime {
  /**
   * 正在被飞书驱动、且可能产生扩展 UI 输出的会话 key（后进先出）。
   * 扩展的 notify 事件不带会话信息，只能路由到「最近一次飞书发起的轮次」。
   */
  private readonly activeTurnKeys: string[] = [];
  /** 轮次期间收到的扩展 notify 文本；模型没产出答案时作为兜底输出 */
  private readonly uiNotifyBuffers = new Map<string, string[]>();

  async prompt(key: string, userText: string, onReply: (text: string) => Promise<void>, onDelta?: (delta: string) => void) {
    return this.promptWithImages(key, userText, [], onReply, undefined, onDelta);
  }

  async promptWithImages(
    key: string,
    userText: string,
    images: Array<{ type: "image"; data: string; mimeType: string }>,
    onReply: (text: string) => Promise<void>,
    status?: ReplyCardSink,
    onDelta?: (delta: string) => void,
    origin?: TurnOrigin,
  ) {
    // 生成中又收到新消息的处理策略（全局运行时配置 messageDelivery）：
    // queue（默认）= 只排队等上一轮跑完；interrupt = 同时掰掉上一轮，让它快速收敛后再跑本轮。
    // 关键：interruptActiveRun 用 void 发起（不 await）。本轮必须同步完成队列占位，
    // 否则两条消息可能同时开跑，撞上 Pi 的 "Agent is already processing"。
    const interrupt = this.isInterruptDelivery();
    if (interrupt) void this.interruptActiveRun(key);
    const runTurn = async () => {
      let turn: ReturnType<typeof openTurn> | undefined;
      try {
      debugLog("feishu.prompt.start", { key, textLength: userText.length, imageCount: images.length });
      // 斜杠命令透传留痕：桥接自身不认的命令（如 /kb 查、/req 新）连同 `/` 原样交给模型，
      // 不交给 Pi 的扩展命令机制（见 runPromptWithTimeouts 里的 expandPromptTemplates: false）；
      // 日志里能看到即证明已进入本轮 prompt。
      const forwarded = userText.trimStart();
      if (forwarded.startsWith("/")) {
        debugLog("feishu.command.forwarded", { key, command: forwarded.split(/\s+/)[0] });
      }
      const session = await this.ensureSessionFresh(key);
      turn = openTurn(session.sessionId, this.getWorkspace(key), origin);
      const run: ActiveRun = { session, runId: status?.runId, stopped: false, status, onDelta, askHistory: [] };
      this.activeRuns.set(key, run);
      // 实际轮到本次请求时再绑定，避免排队的卡片读到上一轮的进度。
      if (status?.setSubagentStatusSource) {
        if (this.independentSubagentCard()) {
          const activity = new ReplyActivity(this.subagentCards.get(key)?.activeSummary);
          run.activity = activity;
          status.setSubagentStatusSource(() => activity.render());
        } else {
          // 显式关闭独立卡的会话仍使用原有详细横幅。
          status.setSubagentStatusSource(() => renderSubagentBanner(this.subagentMonitors.get(key)?.getView().active ?? []));
        }
      }
      this.bridge?.beginFeishuInput(session.sessionId);
      this.enterFeishuTurn(key);
      /**
       * 派发前的消息条数。扩展命令可能完全不触发模型轮次（如 /req 状态），
       * 那时会话里最后一条 assistant 是**上一轮**的陈旧内容，不能当本轮答案。
       */
      const baselineMessageCount = session.messages?.length ?? 0;
      /** 本轮收到的扩展 notify 文本（如 /req 状态 的输出），模型无答案时兜底 */
      let uiNotifyText = "";
      // 流式走 session 级订阅（createSession 里）→ run.onDelta，避免漏事件
      let unsub: (() => void) | undefined;
      let deltaCount = 0;
      let deltaChars = 0;
      if (onDelta || status?.append) {
        const userOnDelta = onDelta ?? ((delta: string) => status?.append(delta));
        run.onDelta = (delta: string) => {
          if (turn?.output.hold) return;
          deltaCount += 1;
          deltaChars += delta.length;
          userOnDelta(delta);
        };
      }
      try {
        try {
          await this.runPromptWithTimeouts(session, userText, images, key, onReply, status);
          // 先收 notify（只读命令在处理函数里同步发出），再等命令另行触发的模型轮次跑完
          uiNotifyText = this.drainUiNotify(key);
          await this.settleForwardedCommand(session, userText, key, baselineMessageCount);
        } catch (error) {
          if (run.stopped) {
            debugLog("feishu.prompt.stopped", { key });
            return;
          }
          throw error;
        }
      } finally {
        try { unsub?.(); } catch {}
        run.onDelta = undefined;
        if (this.activeRuns.get(key) === run) this.activeRuns.delete(key);
        // 记下 prompt 轮结束时间：迟到的空中增量不能算成外部唤醒轮（见 ExternalCardController 的孤儿增量守卫）
        this.externalCards.notePromptEnd(key);
        this.bridge?.endFeishuInput(session.sessionId);
        this.recordSessionFileStat(key, session.sessionFile);
        this.exitFeishuTurn(key);
      }
      if (run.stopped) return;
      // 会话没有新增消息 = 本轮没跑模型，上一轮的 assistant 文本必须丢弃；
      // 此时只有扩展 notify 的输出可用（只读命令如 /req 状态 全靠它）
      const grew = (session.messages?.length ?? 0) > baselineMessageCount;
      const freshAnswer = grew ? extractLastAssistantText(session) : "";
      const finalText = verifiedText(turn.output);
      const answer = finalText || freshAnswer || uiNotifyText;
      if (finalText) status?.ensureFinal?.(finalText, true);
      debugLog("feishu.prompt.done", {
        key,
        answerLength: answer.length,
        grew,
        uiNotifyLength: uiNotifyText.length,
        deltaCount,
        deltaChars,
      });
      await onReply(answer || "No response.");
      // onReply（ReplyCard.completeWithAnswer）已切到 done；此处仅兜底
      await status?.finish("done");
      } finally {
        turn?.close();
        this.afterSubagentTurn(key);
      }
    };
    // 两种模式都排队：interrupt 已经同步发起了中断，上一轮会很快收敛，所以「排队」不会真的等很久
    const next = this.previousTurn(key).then(runTurn).catch(async (error) => {
      const message = error instanceof Error ? error.message : String(error);
      debugLog("feishu.prompt.error", { key, error: message });
      // 错误也写进同一张卡；onReply 若已是 completeWithAnswer 会 no-op（status 非 running）
      if (status && "ensureFinal" in status && typeof (status as any).ensureFinal === "function") {
        status.ensureFinal(`出错了：${message}`, true);
        await status.finish("failed", message);
      } else {
        await status?.finish("failed", message);
        await onReply(`Pi error: ${message}`);
      }
    });
    this.queues.set(key, next);
    await next;
  }

  /** 当前全局投递策略是否为「立即打断」（读不到配置时按 queue 处理） */
  private isInterruptDelivery(): boolean {
    try {
      return loadConfig()?.messageDelivery === "interrupt";
    } catch {
      return false;
    }
  }

  /**
   * 掰掉当前正在跑的那一轮：先标 stopped（它的 catch 据此静默收尾）、结束它的卡片，
   * 再 abort —— 本轮会等队列上一轮收敛，所以这里不需要再 waitForIdle。
   * 全程不抛错（调用处用 void 发起）。
   */
  private async interruptActiveRun(key: string) {
    const active = this.activeRuns.get(key);
    if (!active) return;
    debugLog("feishu.prompt.interrupted_by_new_message", { key, runId: active.runId });
    active.stopped = true;
    // 先取消挂着的选择题：session.abort() 不会解除 feishu_ask 的等待，
    // 而选择题不自动超时，不取消的话那个 Promise 会一直挂着，暂停卡也一直停在「等你选择」
    await this.cancelPendingAsk(key, "被新消息打断");
    try {
      await active.status?.stopImmediately("已被新消息打断");
    } catch {}
    try {
      await active.session.abort();
    } catch (error) {
      debugLog("feishu.prompt.interrupt_abort_error", {
        key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 跨会话：只要有一个会话在生成就返回 true（安装漂移重启的保护伞） */
  hasAnyActiveRun(): boolean {
    return this.activeRuns.size > 0;
  }

  async stopConversation(key: string, onReply: (text: string) => Promise<void>, runId?: string): Promise<StopConversationResult> {
    const active = this.activeRuns.get(key);
    if (!active) {
      const message = "当前没有进行中的处理。";
      await onReply(message);
      return { status: "not_running", message };
    }
    if (runId && active.runId && active.runId !== runId) {
      const message = "这张任务卡片已不是当前进行中的任务。";
      await onReply(message);
      debugLog("feishu.prompt.stop_stale", { key, runId, activeRunId: active.runId });
      return { status: "stale", message };
    }

    active.stopped = true;
    const body = active.status?.bodyText || "";
    // 先取消选择题：否则 feishu_ask 的等待会一直挂着，本轮收不干净
    await this.cancelPendingAsk(key, "用户点了停止");
    await active.status?.stopImmediately("已停止");
    // 清单在 stopImmediately 里已被标成「已中断」，这里取的是定格后的版本
    const steps = active.status?.progressSteps;
    const progress = steps ? undefined : active.status?.progressText;
    try {
      await active.session.abort();
      debugLog("feishu.prompt.abort", { key });
      const message = "已停止";
      await onReply(message);
      return { status: "stopped", message, body, steps, progress };
    } catch (error) {
      active.stopped = false;
      debugLog("feishu.prompt.abort_error", { key, error: error instanceof Error ? error.message : String(error) });
      const message = "停止失败，请重试。";
      await onReply(message);
      return { status: "failed", message };
    }
  }

  private notifyMs() {
    const sec = this.timeouts.promptNotifySec;
    return typeof sec === "number" && Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
  }

  private hardTimeoutMs() {
    const sec = this.timeouts.promptTimeoutSec;
    return typeof sec === "number" && Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
  }

  /** 轮次开始：登记活跃 key，并清空上一轮残留的 notify 缓冲 */
  private enterFeishuTurn(key: string) {
    this.activeTurnKeys.push(key);
    this.uiNotifyBuffers.set(key, []);
  }

  /** 轮次结束：注销 key 并丢弃未使用的 notify 缓冲 */
  private exitFeishuTurn(key: string) {
    const index = this.activeTurnKeys.lastIndexOf(key);
    if (index >= 0) this.activeTurnKeys.splice(index, 1);
    this.uiNotifyBuffers.delete(key);
  }

  /**
   * 接收 Pi 侧扩展 emit 的 UI 通知，路由到「最近一次飞书发起的轮次」。
   * 没有活跃轮次时（例如命令来自 Pi TUI）直接丢弃，避免误发到飞书会话。
   */
  pushUiNotify(payload: FeishuUiNotifyPayload | string) {
    const key = this.activeTurnKeys[this.activeTurnKeys.length - 1];
    if (!key) return;
    const text = (typeof payload === "string" ? payload : String(payload?.text ?? "")).trim();
    if (!text) return;
    const buffer = this.uiNotifyBuffers.get(key) || [];
    // 同一条文案在一次轮次里可能被重复 notify，去重避免刷屏
    if (buffer.includes(text)) return;
    buffer.push(text);
    this.uiNotifyBuffers.set(key, buffer);
    debugLog("feishu.ui.notify_received", { key, length: text.length });
  }

  /** 取走并清空某轮次累积的扩展 notify 文本 */
  private drainUiNotify(key: string): string {
    const buffer = this.uiNotifyBuffers.get(key);
    if (!buffer?.length) return "";
    this.uiNotifyBuffers.set(key, []);
    return buffer.join("\n\n");
  }

  /**
   * 扩展命令（/req /kb /test 等）走 session.prompt 时只做「派发」：
   * prompt() 立即返回，真正的模型轮次由命令处理器内部的 pi.sendUserMessage 触发。
   * 不等这一轮跑完就拿答案，卡片只会显示 "No response."。
   *
   * 注：pi 会吞掉命令处理器抛的异常（只丢给 extensionRunner.emitError），
   * 所以这里不能靠 prompt() reject 判断失败。
   */
  private async settleForwardedCommand(
    session: AgentSession,
    userText: string,
    key: string,
    baselineMessageCount: number,
  ) {
    if (!userText.trimStart().startsWith("/")) return;

    // 等轮次「启动」：消息条数增长或进入 streaming 都算
    const startedAt = Date.now();
    while (Date.now() - startedAt < COMMAND_STARTUP_WINDOW_MS) {
      if (!session.isIdle) break;
      if ((session.messages?.length ?? 0) > baselineMessageCount) break;
      await sleep(50);
    }
    if (session.isIdle) return;

    const hardMs = this.hardTimeoutMs();
    debugLog("feishu.command.settle_wait", {
      key,
      hardMs,
      startupMs: Date.now() - startedAt,
    });
    const waitIdle = session.waitForIdle().catch(() => undefined);
    if (hardMs <= 0) {
      await waitIdle;
      return;
    }
    await Promise.race([waitIdle, sleep(hardMs)]);
  }

  private async runPromptWithTimeouts(
    session: AgentSession,
    userText: string,
    images: Array<{ type: "image"; data: string; mimeType: string }>,
    key: string,
    onReply: (text: string) => Promise<void>,
    status?: ReplyCardSink,
  ) {
    const notifyMs = this.notifyMs();
    const hardMs = this.hardTimeoutMs();
    const hardSec = Math.round(hardMs / 1000);
    // 默认透传（expandPromptTemplates: false）：斜杠文本原样进模型。
    // 例外：DISPATCHED_SLASH_COMMANDS（如 /learn、/deploy-test）明确是「执行流程」，交回 Pi 派发。
    const dispatch = shouldDispatchSlashCommand(userText);
    debugLog("feishu.prompt.dispatch_decision", { key, dispatch });
    await waitForPrompt(session.prompt(userText, {
      ...(images.length ? { images } : {}),
      expandPromptTemplates: dispatch,
    }), {
      notifyMs,
      hardMs,
      hardTimeoutMessage: `Pi 模型处理超时（超过 ${hardSec} 秒）仍未完成，已中止处理。可调大 config.json 中的 promptTimeoutSec。`,
      onStillRunning: () => {
        debugLog("feishu.prompt.notify_still_running", { key, elapsedMs: notifyMs });
        // A ReplyCard stays visibly "replying"; sending this as a final answer
        // would prematurely close the same card, so only non-card callers get
        // the legacy notice.
        if (status) return;
        void onReply("⏳ 仍在处理中，没有失败。请耐心等待，也可以点击「停止」中止。")
          .catch(() => undefined);
      },
      onHardTimeout: async () => {
        debugLog("feishu.prompt.hard_timeout", { key, elapsedMs: hardMs });
        try {
          await session.abort();
        } catch {}
      },
      // 正在等用户作答时硬超时顺延：把用户在选择题上花的时间算成「模型超时」会误杀整轮
      isPaused: () => Boolean(this.activeRuns.get(key)?.pausedForAsk),
    });
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 等待指定毫秒（用于扩展命令派发后的空闲轮询） */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
