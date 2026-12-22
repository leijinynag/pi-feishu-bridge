/**
 * 飞书 CardKit 真正的流式卡片：
 * streaming_mode + print_frequency_ms/print_step 由客户端逐字打印。
 * 我们侧只需定期 PUT 完整 markdown 内容。
 * running 卡必须带「停止」按钮（与 card-builder 契约一致）。
 */
import {
  buildCardKitCardJson,
  type ReplyCardStatus,
} from "./card-builder.ts";
import type { ProgressStepDetail } from "./progress-note.ts";
import type { ThinkingSummary } from "./live-viewport.ts";
import {
  createImageUploader,
  ensureInlineUploads,
  inlineLocalImages,
  type InlineImageUpload,
} from "./image-inline.ts";
import { stripLocalFileMarkdown } from "./file-send.ts";
import { ElementTextChannel, ProgressChannel, type ProgressSnapshot } from "./progress-channel.ts";
import { byteLength } from "./progress-note.ts";
import { sendOversizeProgressCard } from "./oversize-progress-card.ts";
import { debugLog } from "./debug.ts";
import { withRetry } from "./retry.ts";
import { cardUpdateInterval, type CardWriteResult } from "./card-update-policy.ts";
import { RunningCardUpdate } from "./cardkit-running-update.ts";
import { CardKitClient, type CardKitTarget } from "./cardkit-client.ts";
export type { CardKitTarget } from "./cardkit-client.ts";

/** CardKit 卡片可写入的状态（paused/answered 是中间态，允许重复全量更新） */
export type CardKitCardStatus = Extract<
  ReplyCardStatus,
  "running" | "paused" | "answered" | "done" | "stopped" | "failed"
>;

export type CardKitStreamOptions = {
  /** 客户端打印频率 ms（默认 50，越小越跟手） */
  printFrequencyMs?: number;
  /** 客户端每次打印字符数（默认 1 = 逐字） */
  printStep?: number;
  /** 服务端合并推送最新状态的间隔，默认且最短 30 秒（单位 ms） */
  pushIntervalMs?: number;
  /** 运行中过程视窗的独立刷新间隔；0/缺省表示跟随主卡 30 秒合并 */
  progressRefreshMs?: number;
  /** 会话 key，用于停止按钮回调 */
  conversationKey?: string;
  /** 本轮 runId，用于停止按钮回调 */
  runId?: string;
  /** 覆盖卡片默认标题（续段用「回复（接上条）」） */
  title?: string;
  /** 卡片正文上方的说明（续段用来交代「承接上一条回复」） */
  note?: string;
  /**
   * 是否在卡片上预留子 agent 横幅元件（element_id: subagents）。
   * 建卡不留位，后面就 PUT 不上去（CardKit 只按 element_id 更新）。
   */
  subagentsEnabled?: boolean;
  /** 记录本 bot 发出的消息 id（供 groupAlsoOnReply） */
  onOutboundMessageId?: (messageId: string) => void;
  /** 正文里相对图片路径按哪个目录解析（默认 process.cwd()） */
  cwd?: string;
  /** 覆盖图片上传器（默认自己建一个 im/v1/images 上传器，测试注入用） */
  imageUploader?: InlineImageUpload;
};

export class CardKitStream {
  private readonly client: CardKitClient;
  private get cardId() { return this.client.cardId; }
  private fullText = "";
  private readonly content: ElementTextChannel;
  private refreshing?: Promise<void>;
  /** 一旦降级，本卡不再调用流式写入或重开接口。 */
  private ordinary?: RunningCardUpdate;
  /** 工具过程清单通道（内容 + 折叠面板标题） */
  private readonly progress: ProgressChannel;
  private progressRefreshing?: Promise<void>;
  /** 子 agent 横幅通道（单行文本） */
  private readonly subagents: ElementTextChannel;
  private readonly subagentsEnabled: boolean;
  private interval: ReturnType<typeof setInterval> | null = null;
  private progressInterval: ReturnType<typeof setInterval> | null = null;
  private startPromise: Promise<void> | null = null;
  private closed = false;
  private failed = false;
  /** 折叠过程旁白后清空正文区；飞书不接受空串，需要发一个空格占位。 */
  private resetPlaceholder = false;
  private readonly printFrequencyMs: number;
  private readonly printStep: number;
  private readonly pushIntervalMs: number;
  private readonly progressRefreshMs: number;
  private readonly conversationKey?: string;
  private readonly runId?: string;
  private readonly title?: string;
  private readonly note?: string;
  private readonly onOutboundMessageId?: (messageId: string) => void;
  private readonly target: CardKitTarget;
  private readonly fallbackReply: (text: string) => Promise<void>;
  /** 本地图片内联：正文里的 `![](/本地/路径.png)` 换成卡片 markdown 认的 image_key */
  private readonly cwd: string;
  private readonly imageUploader: InlineImageUpload;
  /** 本卡已内联进正文的图片绝对路径（reply-card 用来跳过重复的单发图片消息） */
  private readonly inlinedPaths: string[] = [];

  constructor(
    appId: string,
    appSecret: string,
    domain: "feishu" | "lark",
    target: string | CardKitTarget,
    fallbackReply: (text: string) => Promise<void>,
    options?: CardKitStreamOptions,
  ) {
    this.client = new CardKitClient(appId, appSecret, domain);
    this.target = typeof target === "string" ? { replyToMessageId: target } : target;
    this.fallbackReply = fallbackReply;
    this.printFrequencyMs = Math.max(20, options?.printFrequencyMs ?? 50);
    this.printStep = Math.max(1, options?.printStep ?? 1);
    this.pushIntervalMs = cardUpdateInterval(options?.pushIntervalMs);
    const progressRefresh = options?.progressRefreshMs ?? 0;
    this.progressRefreshMs = Number.isFinite(progressRefresh) && progressRefresh > 0
      ? Math.max(500, Math.floor(progressRefresh))
      : 0;
    this.conversationKey = options?.conversationKey;
    this.runId = options?.runId;
    this.title = options?.title;
    this.note = options?.note;
    this.subagentsEnabled = options?.subagentsEnabled === true;
    this.cwd = options?.cwd ?? process.cwd();
    this.imageUploader = options?.imageUploader ?? createImageUploader({
      baseUrl: () => this.client.baseUrl(),
      getToken: () => this.client.getToken(),
    });
    const transport = {
      baseUrl: () => this.client.baseUrl(),
      cardId: () => this.cardId ?? undefined,
      getToken: () => this.client.getToken(),
      nextSequence: () => this.client.nextSequence(),
    };
    this.content = new ElementTextChannel({ ...transport, enabled: true }, "content");
    this.subagents = new ElementTextChannel(
      { ...transport, enabled: this.subagentsEnabled },
      "subagents",
    );
    this.progress = new ProgressChannel(transport);
    this.onOutboundMessageId = options?.onOutboundMessageId;
  }

  /** 首卡和普通更新共用元件、回调与标题，不能在降级时丢掉「停止」按钮。 */
  private runningSnapshot(body: string) {
    const progress = this.progress.snapshot();
    return {
      body,
      key: this.conversationKey,
      runId: this.runId,
      title: this.title,
      note: this.note,
      // 无慢调用时不建空面板；第一次达到阈值由进度通道按需插入。
      progress: progress.body || undefined,
      progressTitle: progress.title,
      progressExpanded: progress.expanded === true,
      subagents: this.subagentsEnabled ? this.subagents.snapshot() : undefined,
    };
  }

  private async start(): Promise<void> {
    if (this.closed || this.cardId || this.failed) return;
    await withRetry(async () => {
      const t = await this.client.getToken();
      const snapshot = this.runningSnapshot("");
      const card = buildCardKitCardJson({
        ...snapshot,
        status: "running",
        streaming: true,
        printFrequencyMs: this.printFrequencyMs,
        printStep: this.printStep,
      });

      const outboundId = await this.client.createAndSend(t, card, this.target);
      this.progress.markCreated({
        title: snapshot.progressTitle,
        body: snapshot.progress ?? "",
        expanded: snapshot.progressExpanded,
      });
      if (outboundId) this.onOutboundMessageId?.(outboundId);
      debugLog("feishu.cardkit.started", {
        cardId: this.cardId,
        hasSlowCalls: Boolean(snapshot.progress),
        messageId: outboundId,
        mode: "chatId" in this.target ? "create" : "reply",
        pushIntervalMs: this.pushIntervalMs,
        printFrequencyMs: this.printFrequencyMs,
        printStep: this.printStep,
      });
    }, { maxRetries: 2, label: "feishu.cardkit.start" });

    // 如果在建卡期间本轮回复已结束，close() 会负责把卡收尾；这里无需再留下定时推送。
    if (!this.closed && !this.interval) {
      this.interval = setInterval(() => {
        void this.tick();
      }, this.pushIntervalMs);
      // 不吊住进程退出：调用方忘了 close（例如单测里断言先失败）时，
      // 定时器会让 node 永远不退出，表现为「测试卡住」而不是「测试失败」。
      (this.interval as { unref?: () => void }).unref?.();
    }
    if (!this.closed && !this.progressInterval && this.progressRefreshMs > 0) {
      this.progressInterval = setInterval(() => {
        void this.tickProgress();
      }, this.progressRefreshMs);
      (this.progressInterval as { unref?: () => void }).unref?.();
    }
  }

  /**
   * 收到用户消息后立刻创建唯一的一张「回复中」卡。
   * 不等待首段正文，避免用户把较慢的 Pi 回复误认为卡住了。
   */
  startImmediately(): Promise<void> {
    if (this.closed || this.failed || this.cardId) return Promise.resolve();
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.start()
      .catch((e) => {
        this.failed = true;
        debugLog("feishu.cardkit.start_error", {
          error: e instanceof Error ? e.message : String(e),
        });
      })
      .finally(() => {
        this.startPromise = null;
      });
    return this.startPromise;
  }

  /** 同步攒字；建卡已在收到消息时提前触发，这里只保证未漏启动。 */
  append(delta: string): void {
    if (this.closed || this.failed || !delta) return;
    this.resetPlaceholder = false;
    this.fullText += delta;
    // 起上传但不 await：等图会卡住正文推送，图在下一帧（tick）自然带上
    ensureInlineUploads(this.fullText, this.cwd, this.imageUploader);
    void this.startImmediately();
  }

  /** 将调用工具前的过程旁白折叠进进度视窗后，清空正文元件上的旧内容。 */
  resetContent(): void {
    if (this.closed || this.failed) return;
    if (this.content.hasSent()) {
      this.resetPlaceholder = true;
      void this.content.put(" ");
    }
    this.fullText = "";
  }

  ensureFinal(text: string, replace = false): void {
    if (!text) return;
    this.resetPlaceholder = false;
    if (replace || !this.fullText.trim() || text.length >= this.fullText.length) {
      this.fullText = text;
      ensureInlineUploads(this.fullText, this.cwd, this.imageUploader);
    }
  }

  /** 本卡已内联进正文的图片绝对路径（累计） */
  get inlinedImagePaths(): string[] {
    return [...this.inlinedPaths];
  }
  /** 工具未结束时按刷新时刻计算运行耗时，完成后改用 Pi 实测。 */
  setProgressSource(source: (() => ProgressSnapshot) | undefined): void {
    this.progress.setSource(source);
  }

  /** 设置子 agent 横幅取数函数（没人跑时返回空串） */
  setSubagentsSource(source: (() => string) | undefined): void {
    this.subagents.setSource(source);
  }

  /** 一张卡同时只允许一轮写入。慢请求不排队，下一轮直接读最新状态。 */
  private async tick() {
    if (!this.cardId || this.closed) return;
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.refresh().catch(error => {
      debugLog("feishu.cardkit.refresh_error", { cardId: this.cardId, error: String(error) });
    }).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  /** 只刷 progress 元件；30 秒整卡刷新仍保持不变。 */
  private async tickProgress(): Promise<void> {
    if (
      !this.cardId
      || this.closed
      || this.ordinary
      || this.refreshing
      || this.progressRefreshing
    ) return;
    let expired = false;
    this.progressRefreshing = (async () => {
      try {
        if (this.resetPlaceholder && (await this.content.put(" ")) === "expired") {
          expired = true;
        }
        if (await this.progress.tick() === "expired") expired = true;
      } catch (error) {
        debugLog("feishu.cardkit.progress_refresh_error", {
          cardId: this.cardId,
          error: String(error),
        });
      } finally {
        this.progressRefreshing = undefined;
        if (expired && !this.closed) void this.tick();
      }
    })();
    await this.progressRefreshing;
  }

  private async refresh() {
    if (this.progressRefreshing) await this.progressRefreshing;
    if (!this.ordinary) {
      const result = await this.writeElements();
      if (result !== "expired" || this.closed) return;

      // 飞书会在开启十分钟后自动关流。整卡只有这一个重开入口，不递归重试。
      const reopened = await this.client.setStreaming(true);
      if (this.closed) return;
      if (reopened) {
        this.content.invalidate();
        this.subagents.invalidate();
        this.progress.invalidate();
        const replay = await this.writeElements();
        if (this.closed) return;
        if (replay === "ok") {
          debugLog("feishu.cardkit.stream_recovered", { cardId: this.cardId });
          return;
        }
      }
      this.ordinary = new RunningCardUpdate();
      debugLog("feishu.cardkit.stream_fallback", { cardId: this.cardId, reopened });
    }
    await this.ordinary.push(this.client, this.runningSnapshot(this.safeText()));
  }

  private safeText() {
    // 本地图片先换 image_key（卡片 markdown 支持 `![hover](image_key)` 内联渲染）。
    // 没拿到 key 的仍会降级成「（图片见下）」——传本地路径会让整张卡更新被拒（200570）。
    const body = inlineLocalImages(this.fullText, this.cwd);
    for (const path of body.inlined) {
      if (!this.inlinedPaths.includes(path)) this.inlinedPaths.push(path);
    }
    return stripLocalFileMarkdown(body.text);
  }

  private contentText() {
    const text = this.safeText();
    return text || (this.resetPlaceholder ? " " : "");
  }

  /** 关流错误属于整卡，立即停止本轮；其他错误不妨碍剩余元件独立更新。 */
  private async writeElements(flush = false): Promise<CardWriteResult> {
    const body = await this.content.put(this.contentText(), flush);
    if (body === "expired" || (this.closed && !flush)) return body;
    const banner = await this.subagents.put(this.subagents.snapshot(), flush);
    if (banner === "expired" || (this.closed && !flush)) return banner;
    const progress = await this.progress.tick(flush);
    if (progress === "expired") return progress;
    return [body, banner, progress].includes("failed") ? "failed" : "ok";
  }

  /**
   * 结束流式：
   * 1) 推送最终正文
   * 2) 关闭 streaming_mode（只做一次）
   * 3) 全量更新卡片（header 改为「回复」/绿，避免一直停在「回复中」）
   *
   * 可重复调用：暂停（paused）之后这张卡还要刷成终态，那一步走 updateFinal。
   */
  async close(
    finalText?: string,
    finalStatus: CardKitCardStatus = "done",
    note?: string,
    steps?: ProgressStepDetail[],
    thinking?: ThinkingSummary,
  ): Promise<void> {
    if (finalText) this.ensureFinal(finalText);
    const firstClose = !this.closed;
    this.closed = true;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    if (this.progressInterval) {
      clearInterval(this.progressInterval);
      this.progressInterval = null;
    }
    if (this.startPromise) await this.startPromise.catch(() => {});
    // 先阻断续流，再等在途写入退出。终态整卡包含最新内容，无需重播被截断的运行帧。
    const progressPending = this.progressRefreshing;
    if (progressPending) await progressPending;
    const pending = this.refreshing;
    if (pending) await pending;

    if (this.failed || !this.cardId) {
      if (this.fullText.trim()) {
        debugLog("feishu.cardkit.fallback_text", { length: this.fullText.length });
        await this.fallbackReply(this.fullText);
      }
      return;
    }

    try {
      if (firstClose && !this.ordinary) {
        // 最后一次推送不等定时器。已过期时不再重开，直接更新终态整卡。
        if (!pending && await this.writeElements(true) !== "expired") {
          // 给客户端一点时间把剩余字符打完
          await sleep(Math.max(200, this.printFrequencyMs * 4));
        }
        await this.client.setStreaming(false, this.fullText);
      }
      // putFinalCard 失败意味着卡片会永远停在「回复中」，补一条只带清单的消息
      // 收尾与停止共用结构化步骤，确保只有慢调用带可展开的命令与结果。
      if (!(await this.putFinalCard(finalStatus, note, steps, thinking))) {
        await this.sendOversizeFallback(finalStatus);
      }
    } catch (e) {
      debugLog("feishu.cardkit.close_error", {
        error: e instanceof Error ? e.message : String(e),
      });
      if (this.fullText.trim()) await this.fallbackReply(this.fullText);
    }
  }

  /**
   * 全量更新卡片（流式已关也能再刷）。
   * 暂停卡要能翻成「已选择 / 已停止」，否则会永远停在「等你选择」。
   */
  async updateFinal(
    finalStatus: CardKitCardStatus,
    note?: string,
    steps?: ProgressStepDetail[],
    thinking?: ThinkingSummary,
  ): Promise<void> {
    try {
      if (!(await this.putFinalCard(finalStatus, note, steps, thinking))) {
        await this.sendOversizeFallback(finalStatus);
      }
    } catch (e) {
      debugLog("feishu.cardkit.full_update_throw", {
        status: finalStatus,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * 全量更新卡片正文与 header（不做流式收尾，可重复调用）。
   * 返回是否更新成功：失败时调用方要跑兜底流程（整卡超 30KB 时卡片会一直停在「回复中」）。
   */
  private async putFinalCard(
    finalStatus: CardKitCardStatus,
    note?: string,
    steps?: ProgressStepDetail[],
    thinking?: ThinkingSummary,
  ): Promise<boolean> {
    if (!this.cardId) return false;
    const progress = this.progress.snapshot();
    const finalCard = buildCardKitCardJson({
      status: finalStatus,
      body: this.safeText(),
      note,
      key: this.conversationKey,
      runId: this.runId,
      title: this.title,
      streaming: false,
      progress: progress.body,
      progressTitle: progress.title,
      // 有完整步骤时按相同筛选规则生成可逐条展开的详情。
      steps,
      thinking,
      // 子 agent 横幅：完成即移除，收尾时多半已经是空的
      subagents: this.subagentsEnabled ? this.subagents.snapshot() : undefined,
    });
    if (!(await this.client.updateCard(JSON.stringify(finalCard), true))) {
      debugLog("feishu.cardkit.full_update_error", {
        cardId: this.cardId,
        bodyBytes: byteLength(this.fullText),
        progressBytes: byteLength(progress.body),
      });
      return false;
    }

    debugLog("feishu.cardkit.closed", {
      cardId: this.cardId,
      length: this.fullText.length,
      finalStatus,
      headerTitle: (finalCard as any).header?.title?.content,
      hasStopButton: JSON.stringify(finalCard).includes("停止"),
    });
    return true;
  }

  /**
   * 整卡更新失败时的兜底：交给 oversize-progress-card 新发一条只带清单的消息。
   *
   * 背景：正文本就是撑爆整卡（≤ 30KB）的主因，而正文用户已经从流式输出里看完了，
   * 真正丢掉的是「这轮结束了」和清单 —— 用一条体积可控的新消息补回来。
   */
  private async sendOversizeFallback(finalStatus: CardKitCardStatus): Promise<void> {
    const progress = this.progress.snapshot();
    await sendOversizeProgressCard({
      baseUrl: this.client.baseUrl(),
      getToken: () => this.client.getToken(),
      target: this.target,
      conversationKey: this.conversationKey,
      runId: this.runId,
      title: this.title,
      finalStatus,
      progress: progress.body,
      progressTitle: progress.title,
      onOutboundMessageId: this.onOutboundMessageId,
    });
  }
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
