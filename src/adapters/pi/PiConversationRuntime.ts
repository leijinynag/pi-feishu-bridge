import { basename } from "node:path";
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
    // queue（默认）= 只排队等上一轮跑完；interrupt = 放弃旧任务，把旧卡片收干净后再跑本轮。
    const interrupt = this.isInterruptDelivery();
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
      let session = await this.ensureSessionFresh(key);
      // 抢占：不管旧轮是在哪个话题 / 哪种卡片里跑起来的，收到新消息就先把它停干净再开槽，
      // 否则旧轮的卡永远停在运行中，新轮还会撞上它占着的槽（见 turn-output.ts 的代次表）。
      if (interrupt) {
        const preempted = await this.preemptActiveRuns(session.sessionId, key);
        // 抢占链里 abort 不收敛会 disposeSessionAsync(key) 强拆会话缓存：同一个 key 下本地
        // 这个引用已经废弃，必须重新取一份，否则新轮拿废弃会话去 prompt 直接撞墙。
        if (preempted.disposed.has(key)) session = await this.ensureSessionFresh(key);
      }
      turn = openTurn(session.sessionId, this.getWorkspace(key), origin, {
        key,
        preempt: interrupt,
        hasLiveRun: (sessionId) => this.activeRunsBySession.has(sessionId),
      });
      const run: ActiveRun = { key, session, runId: status?.runId, stopped: false, status, onDelta, askHistory: [] };
      this.activeRuns.set(key, run);
      this.activeRunsBySession.set(session.sessionId, run);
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
        if (this.activeRunsBySession.get(session.sessionId) === run) this.activeRunsBySession.delete(session.sessionId);
        // 记下 prompt 轮结束时间：迟到的空中增量不能算成外部唤醒轮（见 ExternalCardController 的孤儿增量守卫）
        this.externalCards.notePromptEnd(key);
        this.bridge?.endFeishuInput(session.sessionId);
        this.recordSessionFileStat(key, session.sessionFile);
        this.exitFeishuTurn(key);
      }
      if (run.stopped) return;
      // 被抢占的旧轮：槽已归新轮，卡片与定稿都不能再写
      if (turn?.output.superseded) {
        debugLog("feishu.prompt.superseded", { key });
        return;
      }
      // 会话没有新增消息 = 本轮没跑模型，上一轮的 assistant 文本必须丢弃；
      // 此时只有扩展 notify 的输出可用（只读命令如 /req 状态 全靠它）
      const grew = (session.messages?.length ?? 0) > baselineMessageCount;
      const freshAnswer = grew ? extractLastAssistantText(session) : "";
      // 失败检测只看本轮新增的消息：上一轮的错误不能被当成本轮失败报出来
      // （grew=false 时本轮没跑模型，自然也没有失败可报）
      const { raw: failureRaw, notice: failureNotice } = failureNoticeForTurn({
        messages: session.messages ?? [],
        baselineMessageCount,
        grew,
      });
      // 扩展核验后的定稿优先（main）；没有定稿时用本轮回答 + 失败提示（本 PR）
      const finalText = verifiedText(turn.output);
      const answer = finalText || composeTurnAnswer({ freshAnswer, uiNotifyText, failureNotice });
      if (finalText) status?.ensureFinal?.(finalText, true);
      debugLog("feishu.prompt.done", {
        key,
        answerLength: answer.length,
        failureNotice,
        failureRaw,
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
    // queue 模式必须排队（等上一轮跑完）；interrupt 模式不排队 —— 抢占已经把旧轮掰掉了，
    // 再排到它后面就是把「打断」退化成了「串行」。
    const previous = interrupt ? Promise.resolve() : this.previousTurn(key);
    const next = previous.then(runTurn).catch(async (error) => {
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
   * 收到新消息时放弃旧任务：按 sessionId 与 key 两个口径找出在跑的轮次（同一个轮次去重），
   * 不论旧轮是从哪个会话 key（话题 / 群 / 私聊）发起的都停掉。全程不抛错。
   */
  private async preemptActiveRuns(sessionId: string, key: string): Promise<{ disposed: Set<string> }> {
    const targets = new Set<ActiveRun>();
    const sameKey = this.activeRuns.get(key);
    if (sameKey) targets.add(sameKey);
    const sameSession = this.activeRunsBySession.get(sessionId);
    if (sameSession) targets.add(sameSession);
    const disposed = new Set<string>();
    for (const run of targets) {
      if (await this.stopActiveRun(run, "已放弃旧任务处理新消息")) disposed.add(run.key);
    }
    return { disposed };
  }

  /**
   * 掰掉一个正在跑的轮次：先标 stopped（它的 catch 据此静默收尾）、取消挂着的选择题、
   * 收掉卡片，再 abort 会话。
   *
   * 每一步都有超时护栏：旧轮可能卡在模型或飞书接口上，抢占链不能跟着一起挂死 ——
   * 超时只记日志继续下一步；abort 没收敛就把会话强拆（下次 ensureSessionFresh 重开）。
   *
   * 返回是否强拆了该 key 的会话缓存 —— 调用方据此决定要不要重新取会话。
   */
  private async stopActiveRun(run: ActiveRun, reason: string): Promise<boolean> {
    const key = run.key;
    debugLog("feishu.prompt.interrupted_by_new_message", {
      key,
      runId: run.runId,
      sessionId: run.session.sessionId,
      reason,
    });
    run.stopped = true;
    await this.guardStep("cancel_ask", key, () => this.cancelPendingAsk(key, reason));
    await this.guardStep("stop_card", key, () => Promise.resolve(run.status?.stopImmediately(reason)));
    const aborted = await this.guardStep("abort", key, () => run.session.abort());
    // abort 报错或超时 = 会话对象已不可信：强拆它，否则新轮会撞在 "Agent is already processing" 上
    if (aborted) return false;
    await this.guardStep("dispose", key, () => this.disposeSessionAsync(key));
    return true;
  }

  /** 抢占链上单步护栏：卡住只记日志并返回 false，不影响下一步 */
  private async guardStep(step: string, key: string, action: () => Promise<unknown>): Promise<boolean> {
    const outcome = await runWithTimeout(action);
    if (!outcome.ok) {
      debugLog("feishu.prompt.preempt_step_failed", {
        key,
        step,
        timedOut: outcome.timedOut,
        error: outcome.error,
      });
    }
    return outcome.ok;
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

/**
 * 抢占链单步超时（ms）：模型 / 飞书接口卡住时，新消息不能被一起挂死。
 * 三步各自 3 秒，最差 9 秒内必然走到新轮。
 */
const PREEMPT_STEP_TIMEOUT_MS = 3000;

type StepOutcome = { ok: boolean; timedOut: boolean; error?: string };

/** 跑一步并给一个上限：超时与报错都只是「没成功」，由调用方决定记什么日志 */
async function runWithTimeout(factory: () => Promise<unknown>, timeoutMs = PREEMPT_STEP_TIMEOUT_MS): Promise<StepOutcome> {
  let timer: NodeJS.Timeout | undefined;
  const started = Promise.resolve()
    .then(factory)
    .then(
      (): StepOutcome => ({ ok: true, timedOut: false }),
      (error): StepOutcome => ({
        ok: false,
        timedOut: false,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  const expired = new Promise<StepOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, timedOut: true }), timeoutMs);
  });
  try {
    return await Promise.race([started, expired]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 等待指定毫秒（用于扩展命令派发后的空闲轮询） */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 错误摘要上限：够看清原因，又不至于把整屏堆栈刷进飞书卡片 */
const MAX_ERROR_NOTICE_CHARS = 500;

/**
 * 本轮回答的组装规则：正常文本 > 扩展 notify；有失败信息时追加（不替换），
 * 这样「有半截文本 + stopReason=error」的回合也能看出这一轮其实是失败的。
 */
export function composeTurnAnswer(input: {
  freshAnswer: string;
  uiNotifyText: string;
  failureNotice?: string;
}): string {
  const base = input.freshAnswer || input.uiNotifyText;
  if (!input.failureNotice) return base;
  const notice = `⚠️ 模型调用失败：${input.failureNotice}`;
  return base ? `${base}\n\n${notice}` : notice;
}

/**
 * 最近一条 assistant 消息若是**错误收尾**（stopReason === "error"），返回**未脱敏**的原因。
 * 只返回原文供 debugLog 记录，展示一律走 formatErrorNotice。
 */
export function extractLastAssistantFailureRaw(session: AgentSession): string | undefined {
  const messages = [...(session.messages || [])].reverse();
  for (const msg of messages as any[]) {
    if (msg.role !== "assistant") continue;
    if (msg.stopReason !== "error") return undefined;
    const raw = typeof msg.errorMessage === "string" ? msg.errorMessage.trim() : "";
    return raw || "模型调用失败（未返回错误详情）";
  }
  return undefined;
}

/**
 * 本轮失败检测：把扫描范围限定在**本轮**消息上。
 *
 * 为什么不用「baseline 之后的下标」：压缩会把 session.messages 截短，压缩后的长度可能比
 * baseline 还小，这时按下标切就会切空、用户又回到 "No response."（正是本 PR 要消灭的症状）。
 * 改用消息角色定位：本轮 = 最后一条 user 消息之后的部分（工具结果与后续 assistant 都算本轮）。
 * grew=false 且没压缩（本轮根本没追加消息）时直接不报，避免把上一轮的错误当成本轮失败。
 */
export function failureNoticeForTurn(input: {
  messages: unknown[];
  baselineMessageCount: number;
  grew?: boolean;
}): { raw?: string; notice?: string } {
  const messages = input.messages ?? [];
  const grew = input.grew ?? messages.length > input.baselineMessageCount;
  const compacted = messages.length < input.baselineMessageCount;
  if (!grew && !compacted) return {};
  const lastUserIndex = lastUserMessageIndex(messages);
  const turn = lastUserIndex >= 0
    ? messages.slice(lastUserIndex + 1)
    : messages.slice(Math.min(input.baselineMessageCount, messages.length));
  const raw = extractLastAssistantFailureRaw({ messages: turn } as unknown as AgentSession);
  if (raw === undefined) return {};
  return { raw, notice: formatErrorNotice(raw) };
}

function lastUserMessageIndex(messages: unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if ((messages[i] as { role?: string } | undefined)?.role === "user") return i;
  }
  return -1;
}

/** 展示用的失败提示：脱敏 + 压行 + 限量。
 *
 * 为什么需要它：模型调用失败时 Pi 会写一条 content 为空、stopReason=error 的 assistant 消息，
 * 于是 extractLastAssistantText 返回 ""，桥接只能回一句 "No response."（2026-12-12 事故：
 * daemon 升级后懒加载 chunk 缺失，飞书侧只看到「No response.」）。把 errorMessage 透出来，
 * 用户至少知道是模型/环境出错，而不是"机器人坏了"。
 *
 * 注意：调用方只能传入**本轮**消息，否则上一轮的错误会被当成本轮失败。
 */
export function extractLastAssistantFailure(session: AgentSession): string | undefined {
  const raw = extractLastAssistantFailureRaw(session);
  return raw === undefined ? undefined : formatErrorNotice(raw);
}

/** 绝对路径（含 Windows 盘符）与常见 token 形态，展示前一律糊掉 */
const ABSOLUTE_PATH = /(?<![\w])\/?[A-Za-z]:[\\/][^\s:'"`,;()\[\]]+|(?<![\w])\\\\[^\s:'"`,;()\[\]]+|(?<![\w.:/])\/(?:[^\s:'"`,;()\[\]/]+\/)+[^\s:'"`,;()\[\]/]*/g;
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~/+=-]{8,}/gi, "Bearer ***"],
  [/\beyJ[A-Za-z0-9._-]{10,}/g, "eyJ***"],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-***"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, "gh*_***"],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, "github_pat_***"],
  [/\bAKIA[0-9A-Z]{12,}/g, "AKIA***"],
  [/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, "xox*-***"],
  // URL userinfo：`https://user:password@host/…` → `https://***@host/…`
  [/\/\/[^\s/@:]+:[^\s/@]+@/g, "//***@"],
  // 既盖 `key=value` / `?key=value`（查询串），也盖 `apiKey: value` / `token: "…"`
  [
    /\b(x-api-key|x-goog-api-key|api[-_]?key|key|token|secret|password|authorization)\b\s*[:=]\s*["']?[^\s"'&,;]{6,}/gi,
    "$1=***",
  ],
];

/**
 * 把 errorMessage 压成能直接进群聊的短提示：
 * 保留前两行、去掉换行、绝对路径降级为文件名、常见密钥脱敏、按码点截断。
 */
export function formatErrorNotice(raw: string): string {
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 2);
  let text = lines.join(" ");
  // ESM 栈帧是 `file:///Users/…`（Node 自己就这么打）：先去协议头，再降级为文件名
  text = text.replace(/\bfile:\/\//g, "");
  // Windows 长路径前缀：`\\?\C:\…` / `\\?\C:/…` 会挡住后面的盘符匹配，先去掉
  text = text.replace(/\\\\\?\\UNC\\/g, "\\\\").replace(/\\\\\?\\/g, "");
  text = text.replace(ABSOLUTE_PATH, (match) => basename(match.replace(/\\/g, "/")) || match);
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  text = text.trim() || "模型调用失败（未返回错误详情）";
  const chars = Array.from(text);
  return chars.length > MAX_ERROR_NOTICE_CHARS
    ? `${chars.slice(0, MAX_ERROR_NOTICE_CHARS).join("")}…（已截断）`
    : text;
}
