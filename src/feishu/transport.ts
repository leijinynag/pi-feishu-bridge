import type { FeishuCardAction, FeishuConfig, FeishuMessage } from "./types.ts";
import { loadConfig, DEFAULT_WS_HANDSHAKE_TIMEOUT_MS, DEFAULT_WS_PING_TIMEOUT_SEC } from "./config.ts";
import { debugLog } from "./debug.ts";
import {
  extractPlainTextForTrigger,
  shouldAcceptGroupMessage,
} from "./group-trigger.ts";
import { buildMarkdownCardParts, buildPostMessages, chooseMessageMode } from "./rich-text.ts";
import { withRetry } from "./retry.ts";
import { extractTextFromMsgType } from "./interactive-card.ts";
import { FeishuCardActionWebhook, normalizeTimestampMs } from "./card-action-webhook.ts";
import { createSanitizingSdkLogger } from "./sdk-logger.ts";
import { sendLocalImage } from "./image-send.ts";
import { sendLocalFile, uploadFile } from "./file-send.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { syncGroupStageAvatars, watchStageChanges } from "./group-stage.ts";
import { syncStageAnnouncements } from "./stage-announcement.ts";
import { pruneExpiredDraft } from "./pool-draft.ts";
import { autoSyncSlashCommands } from "./slash-commands.ts";
import { poolRootForCwd } from "./pool-workspace.ts";
import type { WsConnectionStatus } from "./ws-status.ts";

const TEXT_CHUNK_MAX_BYTES = 120 * 1024;

/**
 * 历史消息判定的时钟偏差容忍（毫秒）。
 * 飞书事件里的 message.create_time 由服务端打点，本机时钟可能略快于服务端；
 * 不留一点余量会把重连后刚发的新消息误判成历史消息丢掉。
 */
export const WS_HISTORY_CLOCK_SKEW_MS = 2_000;

/** 群类型查询失败的负缓存时长：缺 `im:chat` 权限时不要每条消息都打一次接口 */
const CHAT_MODE_UNKNOWN_TTL_MS = 5 * 60_000;

/**
 * 群类型（`p2p` / `group` / `topic`）**正向**缓存的软 TTL（毫秒）。
 *
 * 群形态只体现在 `im.chat.get` 的 `chat_mode` / `group_message_type` 里，事件推送不带；
 * 正向缓存若永不失效，群里从普通群改成话题模式群（或反过来）后要重启桥才认得新形态。
 * 所以给一个软 TTL：到期后下一条消息重新查一次，查失败按既有规则退回 `unknown` 兜底。
 *
 * 可配：环境变量 `FEISHU_CHAT_MODE_TTL_MS`（正整数毫秒；非法值回落默认）。
 * 调大可省接口调用，调小可让群形态变更更快被认出来。
 */
export const DEFAULT_CHAT_MODE_TTL_MS = 5 * 60_000;

/** 解析群类型正向缓存 TTL：`FEISHU_CHAT_MODE_TTL_MS` 优先，非法/缺失回落默认。 */
export function resolveChatModeCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FEISHU_CHAT_MODE_TTL_MS?.trim();
  if (!raw) return DEFAULT_CHAT_MODE_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_CHAT_MODE_TTL_MS;
  return Math.floor(parsed);
}

/** 正向缓存条目：只缓存成功结果，带写入时间用于软 TTL 判定 */
type ChatModeCacheEntry = { mode: "p2p" | "group" | "topic"; at: number };

export class BotUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BotUnavailableError";
  }
}

export class FeishuTransport {
  private sdkClient: any;
  private wsClient: any;
  private cardActionWebhook: FeishuCardActionWebhook | undefined;
  private running = false;
  /** WS 终态失败标记（onError：重试耗尽/不可重试）。isRunning() 据此不再假装「运行中」。 */
  private wsFailed = false;
  /**
   * 当前 WS 连接的就绪时刻（毫秒）。早于它创建的消息属于断连前的历史消息，
   * 收到也直接丢弃；0 表示尚未就绪（未开始连接/已 stop），不做历史拦截。
   */
  private wsReadyEpochMs = 0;
  /** 是否处于重连中：这期间到达的事件必然是断连前的积压消息，一律丢弃 */
  private wsReconnecting = false;
  private botOpenId: string | undefined;
  /** chat_id → 群类型正向缓存（带写入时间；超过 TTL 视为过期，见 DEFAULT_CHAT_MODE_TTL_MS） */
  private readonly chatModeCache = new Map<string, ChatModeCacheEntry>();
  /**
   * chat_id → 本群类型查询失败（`unknown`）的过期时间戳。
   * 缺 `im:chat` 权限的群不该每条消息都打一次 `im.chat.get`：失败只负缓存 5 分钟，
   * 到期再试一次（期间靠 `thread_id` 兜底判话题，不会错判）。
   */
  private readonly chatModeUnknownUntil = new Map<string, number>();
  /** chat_id → 会话名（best-effort 缓存；空串表示查过但没名字，避免反复打接口） */
  private readonly chatNameCache = new Map<string, string>();
  /**
   * 启动后首次阶段同步的定时器（一次性，不是轮询）。
   * 2026-12 用户要求删掉每 5 分钟的周期扫描，阶段变化改由目录监听即时驱动；
   * 这一次性扫描只补「桥接停机期间错过的变化」。
   */
  private stageSyncBootTimer: ReturnType<typeof setTimeout> | undefined;
  /** 是否已启动阶段同步（目录监听只注册一次，兼带防重入） */
  private stageSyncStarted = false;
  /** 需求池阶段监听的关闭函数（阶段变了立即同步，不再有周期轮询） */
  private groupStageWatchOff: (() => void) | undefined;
  /** 群头像/播报同一班车的防重入：上一轮未完时下一轮置 pending，跑完再补一轮 */
  private groupAvatarTickBusy = false;
  private groupAvatarTickAgain = false;
  /** 本 bot 发出的消息 id，用于 alsoOnReply 判定 parent/root */
  private readonly botOutboundMessageIds = new Set<string>();
  private readonly botOutboundMessageOrder: string[] = [];
  private readonly markdownCopySources = new Map<string, string>();
  private readonly markdownCopySourceOrder: string[] = [];
  private markdownCopySeq = 0;
  /**
   * messageId → 本 bot 给这条消息贴上的 reaction_id。
   * 用于本轮结束时把「收到」的 reaction 换成结果标记（DONE / CRY）。
   */
  private readonly pendingReactions = new Map<string, string>();
  private readonly config: FeishuConfig;
  private readonly onMessage: (msg: FeishuMessage) => Promise<void>;
  private readonly onCardAction: (action: FeishuCardAction) => Promise<object | undefined | void>;
  /** 审批实例状态事件处理器（approval_instance，v1 平铺字段） */
  private approvalEventHandler?: (data: any) => Promise<void> | void;

  private sendRetries() {
    return this.config.sendMaxRetries ?? 2;
  }

  private async apiCall<T = any>(label: string, fn: () => Promise<T>): Promise<T> {
    return withRetry(fn, { maxRetries: this.sendRetries(), label });
  }

  constructor(
    config: FeishuConfig,
    onMessage: (msg: FeishuMessage) => Promise<void>,
    onCardAction: (action: FeishuCardAction) => Promise<object | undefined | void>,
  ) {
    this.config = config;
    this.onMessage = onMessage;
    this.onCardAction = onCardAction;
  }

  /** 热读有效配置（含 runtime-overrides）；失败回退 constructor 快照 */
  private effectiveConfig(): FeishuConfig {
    return loadConfig() || this.config;
  }

  /**
   * 通用飞书 API 调用入口（供 learn-approval 等模块复用已建好的 SDK client）。
   * 未启动时直接报错：没 client 就调不出结果，静默失败只会更难排。
   */
  async requestApi<T = any>(args: { url: string; method: string; params?: unknown; data?: unknown }): Promise<T> {
    if (!this.sdkClient) throw new Error("飞书连接未启动，无法调用 API");
    return this.sdkClient.request(args) as Promise<T>;
  }

  /**
   * 以用户身份搜消息（SDK im.message.search + withUserAccessToken）。
   * 必须用 user_access_token（search:message scope）；tenant token 调不了。
   * 返回原始响应体 {code,msg,data}；HTTP 4xx 会抛错（body 在 error.response.data）。
   */
  async searchMessagesWithUserToken(args: {
    query: string;
    userAccessToken: string;
    pageSize?: number;
    pageToken?: string;
  }): Promise<any> {
    if (!this.sdkClient) throw new Error("飞书连接未启动，无法调用 API");
    const lark = await import("@larksuiteoapi/node-sdk");
    const params: Record<string, unknown> = {
      page_size: args.pageSize ?? 15,
      user_id_type: "open_id",
    };
    if (args.pageToken) params.page_token = args.pageToken;
    return this.sdkClient.im.message.search(
      { data: { query: args.query }, params },
      lark.withUserAccessToken(args.userAccessToken),
    );
  }

  /**
   * OAuth 授权码换 user_access_token（SDK client.accessToken.retrieveByAuthorizationCode，
   * 令牌端点 accounts.feishu.cn/oauth/v3/token，client_id+client_secret 在请求体）。
   * 失败抛 AccessTokenError（含 code/error/errorDescription）；绝不在此记日志令牌值。
   */
  async exchangeOAuthCode(code: string, redirectUri: string): Promise<{
    accessToken: string; refreshToken?: string; expiresIn?: number; refreshTokenExpiresIn?: number; scope?: string;
  }> {
    if (!this.sdkClient) throw new Error("飞书连接未启动，无法调用 API");
    return this.sdkClient.accessToken.retrieveByAuthorizationCode({ code, redirectUri });
  }

  /** 刷新 user_access_token（SDK client.accessToken.refresh）。refresh_token 单次使用，返回新值。 */
  async refreshUserToken(refreshToken: string): Promise<{
    accessToken: string; refreshToken?: string; expiresIn?: number; refreshTokenExpiresIn?: number; scope?: string;
  }> {
    if (!this.sdkClient) throw new Error("飞书连接未启动，无法调用 API");
    return this.sdkClient.accessToken.refresh({ refreshToken });
  }

  /**
   * 会话名（best-effort，im.v1.chat.get，tenant token，需 im:chat:readonly/im:chat）。
   * 查不到（缺权限/网络）返回 undefined，调用方退回 chat_id 展示，绝不阻塞搜索。
   */
  async getChatName(chatId: string): Promise<string | undefined> {
    if (!this.sdkClient || !chatId) return undefined;
    const cached = this.chatNameCache.get(chatId);
    if (cached !== undefined) return cached || undefined;
    try {
      const res = await this.sdkClient.im.v1.chat.get({ path: { chat_id: chatId } });
      const name = typeof res?.data?.name === "string" ? res.data.name : "";
      this.chatNameCache.set(chatId, name);
      return name || undefined;
    } catch (error) {
      debugLog("feishu.search.chat_name_error", { chatId, error: error instanceof Error ? error.message : String(error) });
      this.chatNameCache.set(chatId, "");
      return undefined;
    }
  }

  /**
   * 上传一张本地图片当素材，返回 image_key。
   * `imageType` 为 `avatar` 时用于群头像（`PATCH /open-apis/im/v1/chats`），为 `message` 时用于发图。
   * 必须整块读成 Buffer 再交 SDK：用流会在网络抖动时抛 `write EPIPE`（2026-11-02 实测）。
   */
  async uploadImageResource(
    filePath: string,
    imageType: "message" | "avatar" = "message",
  ): Promise<string | undefined> {
    if (!this.sdkClient) return undefined;
    try {
      const buffer = readFileSync(filePath);
      const res = await this.sdkClient.im.image.create({
        data: { image_type: imageType, image: buffer },
      });
      const imageKey = res?.data?.image_key ?? res?.image_key;
      return imageKey ? String(imageKey) : undefined;
    } catch (error) {
      debugLog("feishu.image.resource_failed", {
        filePath,
        imageType,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /**
   * 上传一个本地文件（任意类型：pdf/doc/xls/ppt 走对应类型，其余走 stream），返回 file_key。
   * 用于「把本地生成的 .md 等文件发到群」这类场景；失败返回 undefined 并记日志（不抛）。
   */
  async uploadFileResource(filePath: string): Promise<string | undefined> {
    if (!this.sdkClient) return undefined;
    return uploadFile(this.sdkClient, filePath);
  }

  async start() {
    if (this.running) return;
    const lark = await import("@larksuiteoapi/node-sdk");
    const domain = this.config.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;

    this.sdkClient = new lark.Client({
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      appType: lark.AppType.SelfBuild,
      domain,
      loggerLevel: lark.LoggerLevel.error,
      // F2（评审）：默认 console logger 会把网络错误的原始 AxiosError 整个 inspect 出来，
      // config.data 里的 client_secret/refresh_token/code 会明文落 daemon.log；改用脱敏 logger。
      logger: createSanitizingSdkLogger(),
    });

    await this.probeBotOpenId();

    // 注册飞书「斜杠指令」：输入框敲 / 可看到命令提示面板。
    // 后台执行、失败静默降级（缺 application:app_slash_command:write 权限时只记日志）。
    autoSyncSlashCommands(this.sdkClient, this.config);

    // 群头像同步：启动 60 秒后跑第一轮，之后每 5 分钟一轮。
    // 放在这里而不是 Pi 侧，是因为换头像要飞书 API；Pi 侧推进阶段只改磁盘，下一轮自然跟上。
    this.startStageSync();

    const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error }).register({
      "im.message.receive_v1": async (data: unknown) => this.handleRawMessage(data),
      "im.message.reaction.created_v1": async () => undefined,
      "im.chat.member.bot.added_v1": async () => undefined,
      // 审批实例状态变更（v1 事件，需先调 approvals/:code/subscribe，tenant token）。
      // RequestHandle.parse 对无 schema 的 v1 事件按 event.type 分派，字段已平铺。
      "approval_instance": async (data: unknown) => {
        await this.approvalEventHandler?.(data);
      },
    });

    // Always register the WS card action handler. When the app is connected
    // via WebSocket (which is always the case with WSClient), the Feishu
    // platform delivers card action callbacks through the WS channel.
    // Without this handler the EventDispatcher returns an invalid response
    // to the platform, causing error 200672 on the client.
    dispatcher.register({
      "card.action.trigger": async (data: unknown) => this.handleCardAction(data),
    });

    // Optional webhook server as a backup delivery channel (only used when
    // the developer console is explicitly configured for webhook delivery).
    if (this.cardActionMode() === "webhook") {
      this.cardActionWebhook = new FeishuCardActionWebhook(this.config, async (action) => this.handleCardActionAction(action, "webhook"));
      await this.cardActionWebhook.start();
      debugLog("feishu.card.webhook.endpoint", {
        endpoint: this.cardActionWebhook.getEndpointLabel(),
      });
    }

    this.wsClient = new lark.WSClient(this.buildWsClientParams(lark, domain));

    this.running = true;
    // 建连期间收到的消息也按「连接就绪前的历史消息」处理；onReady/onReconnected 会刷新该时刻。
    this.wsReadyEpochMs = Date.now();
    try {
      this.wsClient.start({ eventDispatcher: dispatcher });
    } catch (error) {
      this.running = false;
      this.wsReadyEpochMs = 0;
      this.wsReconnecting = false;
      try { await this.cardActionWebhook?.stop(); } catch {}
      this.cardActionWebhook = undefined;
      throw error;
    }
  }

  /**
   * WSClient 构造参数（含生命周期回调与超时默认值）。
   * 单独抽出便于测试注入假 SDK 验证接线，不必真连飞书。
   */
  private buildWsClientParams(lark: any, domain: any) {
    const cfg = this.effectiveConfig();
    return {
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      domain,
      loggerLevel: lark.LoggerLevel.error,
      // F2：WSClient 同样会拿 appSecret 换 token，错误日志同样脱敏。
      logger: createSanitizingSdkLogger(),
      handshakeTimeoutMs: cfg.wsHandshakeTimeoutMs ?? DEFAULT_WS_HANDSHAKE_TIMEOUT_MS,
      wsConfig: { pingTimeout: cfg.wsPingTimeoutSec ?? DEFAULT_WS_PING_TIMEOUT_SEC },
      onReady: () => {
        this.wsFailed = false;
        this.wsReconnecting = false;
        this.wsReadyEpochMs = Date.now();
        debugLog("feishu.ws.ready", {});
      },
      onError: (error: Error) => {
        // SDK 语义：初连失败且重试耗尽（或 autoReconnect=false）才回调，属终态失败。
        this.wsFailed = true;
        this.wsReconnecting = false;
        debugLog("feishu.ws.error", {
          error: error instanceof Error ? error.message : String(error),
        });
      },
      onReconnecting: () => {
        this.wsReconnecting = true;
        debugLog("feishu.ws.reconnecting", { status: this.getWsConnectionStatus() });
      },
      onReconnected: () => {
        this.wsFailed = false;
        this.wsReconnecting = false;
        // 重连成功即新的就绪时刻：断连期间积压/重推的历史消息一律丢弃。
        this.wsReadyEpochMs = Date.now();
        debugLog("feishu.ws.reconnected", {});
      },
    };
  }

  /** 当前 WS 连接状态快照；未启动或 SDK 不支持时返回 undefined。 */
  getWsConnectionStatus(): WsConnectionStatus | undefined {
    try {
      return this.wsClient?.getConnectionStatus?.() as WsConnectionStatus | undefined;
    } catch {
      return undefined;
    }
  }

  async stop() {
    this.running = false;
    this.wsFailed = false;
    this.wsReadyEpochMs = 0;
    this.wsReconnecting = false;
    if (this.stageSyncBootTimer) {
      clearTimeout(this.stageSyncBootTimer);
      this.stageSyncBootTimer = undefined;
    }
    // 允许 restart 重新注册目录监听（阶段同步已没有周期定时器，只靠监听）
    this.stageSyncStarted = false;
    this.groupStageWatchOff?.();
    this.groupStageWatchOff = undefined;
    // SDK 的 WSClient 没有 stop()，只有 close({force})：清 ping/重连/liveness 定时器并失效重连循环。
    // 旧写法 wsClient?.stop?.() 是静默 no-op，socket 与 ping 循环会继续活着。
    try { this.wsClient?.close?.({ force: true }); } catch {}
    // 置空：stop 后 getWsConnectionStatus() 不再返回旧 client 的「connected」快照。
    this.wsClient = undefined;
    try { await this.cardActionWebhook?.stop(); } catch {}
    this.cardActionWebhook = undefined;
  }

  /**
   * 阶段同步（群头像 + 状态播报）：`知识库/需求池` 下每个有 group_chat_id 的群，跟它所在阶段对齐头像，
   * 阶段真变了再发状态播报。
   *
   * 触发方式只有两处（2026-12 用户要求删掉每 5 分钟轮询）：
   * 1. 启动后扫一次（`setTimeout` 一次性）：补桥接停机期间错过的变化；
   * 2. 监听需求池目录，阶段快照真变了立刻跑同一班车。
   */
  private startStageSync() {
    if (this.stageSyncStarted) return;
    this.stageSyncStarted = true;
    const tick = () => {
      // 防重入：启动扫描与目录监听可能同时撞上；上一轮未完时记 pending，
      // 跑完再补一轮（不然两次并发会重复发状态播报、重复 PUT 头像）。
      if (this.groupAvatarTickBusy) {
        this.groupAvatarTickAgain = true;
        return;
      }
      this.groupAvatarTickBusy = true;
      const cwd = process.cwd();
      const avatarDone = syncGroupStageAvatars(this, cwd).catch((error: unknown) => {
        debugLog("feishu.group.avatar_sync_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      // 状态播报与头像同一班车：都在「Pi 侧推进阶段」之后，桥接靠目录监听发现
      const announceDone = syncStageAnnouncements(this, cwd).catch((error: unknown) => {
        debugLog("feishu.group.announce_sync_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      void Promise.all([avatarDone, announceDone]).finally(() => {
        // 需求草稿的过期清理：单文件、覆盖写，但放着不管会一直躺在 .pi/feishu 里误导人
        try {
          pruneExpiredDraft(cwd);
        } catch (error) {
          debugLog("feishu.pool_draft.prune_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        this.groupAvatarTickBusy = false;
        if (this.groupAvatarTickAgain) {
          this.groupAvatarTickAgain = false;
          tick();
        }
      });
    };
    // 只跑一次：桥接重启后头像可能停在旧阶段，这一次把状态追平；之后靠目录监听。
    this.stageSyncBootTimer = setTimeout(tick, 60_000);
    this.stageSyncBootTimer.unref?.();
    // 阶段推进（kb_need_advance）发生在 Pi 侧，桥接拿不到事件：监听需求池目录，
    // 阶段真的变了（快照变化）立刻跑同一班车。watch 失败只记日志（不加重试；
    // 下一轮只能靠重启后的启动扫描）。
    const watchRoot = poolRootForCwd(process.cwd()) ?? join(process.cwd(), "知识库", "需求池");
    this.groupStageWatchOff = watchStageChanges(watchRoot, tick);
  }

  isRunning() {
    // 终态失败（onError）后不再报「运行中」：调用方（状态栏/投递/定时任务）
    // 会据此走断连分支，而不是对着死连接静默发消息。
    return this.running && !this.wsFailed;
  }

  getBotOpenId() {
    return this.botOpenId;
  }

  private async probeBotOpenId() {
    try {
      // 探活这一步最容易撞上启动瞬间的瞬时断连（ECONNRESET / socket hang up）：
      // 带重试再抛，避免一次抖动就让整个 daemon 放弃启动。
      const res = await withRetry<any>(
        () =>
          this.sdkClient.request({
            url: "/open-apis/bot/v3/info",
            method: "GET",
          }),
        { maxRetries: 2, baseDelayMs: 500, label: "feishu.bot.probe" },
      );
      this.botOpenId = res?.bot?.open_id || res?.data?.bot?.open_id || res?.data?.open_id;
      if (!this.botOpenId) {
        throw new Error(`bot/v3/info response missing open_id: ${JSON.stringify(res).slice(0, 200)}`);
      }
    } catch (error) {
      // 保留原始错误当 cause：上层用 isRetriableError 判断「瞬时断连 vs 凭证错」时需要它。
      throw new BotUnavailableError(error instanceof Error ? error.message : String(error), { cause: error });
    }
  }

  private async handleRawMessage(data: any) {
    const event = data?.event || data;
    const message = event?.message;
    const sender = event?.sender;
    if (!message) return;

    if (this.isHistoryMessage(message, data)) {
      debugLog("feishu.message.discarded_history", {
        messageId: message.message_id,
        createTime: message.create_time,
        readyEpochMs: this.wsReadyEpochMs,
      });
      return;
    }

    const cfg = this.effectiveConfig();
    if (sender?.sender_type === "bot" && cfg.ignoreBotMessages !== false) {
      debugLog("feishu.message.ignored_bot", {
        messageId: message.message_id,
        messageType: message.message_type,
      });
      return;
    }

    debugLog("feishu.message.received", {
      messageId: message.message_id,
      chatType: message.chat_type,
      messageType: message.message_type,
      senderType: sender?.sender_type || "unknown",
      hasRootId: Boolean(message.root_id),
      hasParentId: Boolean(message.parent_id),
      hasThreadId: Boolean(message.thread_id),
      content: message.content || "",
    });

    if (message.chat_type === "group") {
      const text = extractPlainTextForTrigger(message.message_type || "text", message.content || "");
      const mentioned = this.isMentioned(message);
      const replyToBot = this.isReplyToBot(message);
      const decision = shouldAcceptGroupMessage({
        chatType: "group",
        groupPolicy: cfg.groupPolicy,
        mentioned,
        mentionAllOnly: !mentioned && this.hasMentionAll(message),
        text,
        keywords: cfg.groupKeywords || [],
        alsoOnReply: Boolean(cfg.groupAlsoOnReply),
        replyToBot,
      });
      if (!decision.accept) {
        debugLog(`feishu.message.ignored_${decision.reason}`, {
          messageId: message.message_id,
          reason: decision.reason,
          mentioned,
          replyToBot,
          keywords: cfg.groupKeywords || [],
        });
        return;
      }
      if (decision.reason !== "open") {
        debugLog("feishu.message.trigger", {
          messageId: message.message_id,
          reason: decision.reason,
        });
      }
    }

    const chatMode = await this.getChatMode(message.chat_id, message.chat_type);
    const msg: FeishuMessage = {
      messageId: message.message_id,
      chatId: message.chat_id,
      chatType: message.chat_type,
      chatMode,
      senderOpenId: sender?.sender_id?.open_id || "unknown",
      msgType: message.message_type,
      content: message.content || "",
      rootId: message.root_id,
      parentId: message.parent_id,
      threadId: message.thread_id,
      mentions: message.mentions,
    };

    if (cfg.reactEmoji) {
      void this.addReaction(msg.messageId, cfg.reactEmoji);
    }
    debugLog("feishu.message.dispatch", { messageId: msg.messageId });
    void this.onMessage(msg).catch((error) => {
      debugLog("feishu.message.dispatch_error", {
        messageId: msg.messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * 是否属于「重新连接前的历史消息」。
   *
   * 飞书 WS 断线重连（含桥接重启后重新建连）时，服务端会把断连期间积压/待确认的
   * 事件补发过来。这些消息的 create_time 早于当前连接就绪时刻，不应在恢复后
   * 突然触发一轮新回复，直接丢弃。
   * 时间戳缺失时无法判断，保持原有行为（放行）；留 WS_HISTORY_CLOCK_SKEW_MS
   * 容忍本机与服务端的时钟偏差。
   */
  private isHistoryMessage(message: any, data: any): boolean {
    if (this.wsReconnecting) return true;
    if (!this.wsReadyEpochMs) return false;
    const candidates = [
      message?.create_time,
      data?.create_time,
      data?.header?.create_time,
      data?.event?.message?.create_time,
    ];
    let createdMs: number | undefined;
    for (const raw of candidates) {
      createdMs = normalizeTimestampMs(raw);
      if (createdMs !== undefined) break;
    }
    if (createdMs === undefined) return false;
    return createdMs < this.wsReadyEpochMs - WS_HISTORY_CLOCK_SKEW_MS;
  }

  private async handleCardAction(data: any) {
    // After EventDispatcher/RequestHandle.parse() the event fields are
    // flattened to the top level. data.event is gone; use data directly.
    const messageId = data?.context?.open_message_id || data?.open_message_id;
    const chatId = data?.context?.open_chat_id || data?.open_chat_id;
    const operatorOpenId = data?.operator?.open_id;
    if (!messageId || !operatorOpenId) return;
    debugLog("feishu.card.action", {
      messageId,
      chatId,
      hasToken: Boolean(data?.token),
      value: data?.action?.value,
      name: data?.action?.name,
      hasFormValue: Boolean(data?.action?.form_value),
    });
    const result = await this.handleCardActionAction({
      messageId,
      chatId,
      operatorOpenId,
      token: typeof data?.token === "string" ? data.token : undefined,
      value: data?.action?.value,
      name: typeof data?.action?.name === "string" ? data.action.name : undefined,
      formValue: data?.action?.form_value,
    }, "ws");
    // The WSClient sends the return value back to the Feishu platform as
    // the card callback response. It must use the wrapped format:
    //   { "card": { "type": "raw", "data": { ... card JSON ... } } }
    // 审批安全校验等场景只回 toast（不改动卡片）：{ toast: { type, content } } 直接透传。
    if (result && typeof result === "object" && "toast" in (result as Record<string, unknown>)) {
      return result;
    }
    if (result) {
      return { card: { type: "raw", data: result } };
    }
    return result;
  }

  private async handleCardActionAction(action: FeishuCardAction, mode: "ws" | "webhook") {
    // 仅返回回调响应即可；不要再 im.message.patch 一份 schema 1.0，
    // 否则会把 CardKit schema 2.0 卡改坏（200830 / 前端 200671）。
    return this.onCardAction(action);
  }

  private cardActionMode() {
    return this.config.cardActionMode || "webhook";
  }

  private isMentioned(message: any): boolean {
    const mentions = Array.isArray(message.mentions) ? message.mentions : [];
    if (!mentions.length) return false;
    const botOpenId = this.botOpenId;
    if (!botOpenId) return true;
    return mentions.some((m: any) => m?.id?.open_id === botOpenId || m?.id?.union_id === botOpenId);
  }

  /** 消息里是否 @ 了所有人（@_all），用于「@所有人不算 @ 机器人」的过滤 */
  private hasMentionAll(message: any): boolean {
    const mentions = Array.isArray(message.mentions) ? message.mentions : [];
    const hit = mentions.some(
      (m: any) =>
        m?.key === "@_all" ||
        m?.id?.open_id === "@_all" ||
        m?.id?.union_id === "@_all",
    );
    if (hit) return true;
    const raw = typeof message.content === "string" ? message.content : "";
    return raw.includes("\"@_all\"") || raw.includes("@_all");
  }

  /** 是否回复/跟帖到本 bot 发出的消息 */
  private isReplyToBot(message: any): boolean {
    const parentId = typeof message.parent_id === "string" ? message.parent_id : "";
    const rootId = typeof message.root_id === "string" ? message.root_id : "";
    if (parentId && this.botOutboundMessageIds.has(parentId)) return true;
    if (rootId && this.botOutboundMessageIds.has(rootId)) return true;
    return false;
  }

  /** 供 ReplyCard / CardKit 登记出站消息 id */
  rememberOutboundMessageId(messageId: string) {
    this.rememberBotOutboundMessageId(messageId);
  }

  /** 审批实例状态事件（approval_instance）的处理器；由适配层接 FeishuApprovalService */
  setApprovalEventHandler(handler: (data: any) => Promise<void> | void) {
    this.approvalEventHandler = handler;
  }

  private rememberBotOutboundMessageId(messageId: string | undefined) {
    if (!messageId) return;
    if (this.botOutboundMessageIds.has(messageId)) return;
    this.botOutboundMessageIds.add(messageId);
    this.botOutboundMessageOrder.push(messageId);
    while (this.botOutboundMessageOrder.length > 500) {
      const oldest = this.botOutboundMessageOrder.shift();
      if (oldest) this.botOutboundMessageIds.delete(oldest);
    }
  }

  /**
   * 群类型：`p2p` / `group` / `topic`。
   *
   * “话题”的口径有两类，缺一不可：
   *   · 话题群：`chat_mode === "topic"`；
   *   · **话题模式群（官方推荐形态）：`chat_mode === "group"` + `group_message_type === "thread"`。
   * 只看 `chat_mode` 的话，话题模式群会被当成普通群 → 整群并成一个会话、卡片平铺到主消息流。
   *
   * 拿不到（缺 `im:chat` 权限、网络错）返回 `"unknown"`（不写正向缓存），
   * 让上层退回「有 thread_id 即话题」的兜底判据（见 messages.isTopicContext）；
   * 这里不能当成 group：那会把话题群的每个话题都并进一个会话。
   * 失败结果负缓存 `CHAT_MODE_UNKNOWN_TTL_MS`，避免每条消息都白打一次接口；
   * 成功结果只软缓存 `FEISHU_CHAT_MODE_TTL_MS`（默认 5 分钟，见 `DEFAULT_CHAT_MODE_TTL_MS`），
   * 到期后重取，群形态（普通群 ↔ 话题模式群）变更不必重启桥。
   * 要立刻重取用 `refreshChatMode` / 丢缓存用 `invalidateChatMode`。
   *
   * **公开给上层复用**（schedule-service 的「改通知到这里」等落点判定）：群类型口径
   * 必须与 `conversationKey` / `isTopicMessage` 同源，谁要判群形态都得走这里，
   * 别再各自只看 `chat_mode`——只看 chat_mode 会把话题模式群当普通群。
   */
  async getChatMode(chatId: string, chatType: "p2p" | "group"): Promise<"p2p" | "group" | "topic" | "unknown"> {
    if (chatType === "p2p") return "p2p";
    const cached = this.chatModeCache.get(chatId);
    if (cached) {
      const age = Date.now() - cached.at;
      if (age < resolveChatModeCacheTtlMs()) return cached.mode;
      // 软过期：先丢掉再重取。过期条目不能继续当真——它正是「群形态变了却看不出」的来源。
      this.chatModeCache.delete(chatId);
      debugLog("feishu.chat.mode_expired", { chatId, mode: cached.mode, ageMs: age });
    }
    if ((this.chatModeUnknownUntil.get(chatId) ?? 0) > Date.now()) return "unknown";
    try {
      const res = await this.sdkClient.im.v1.chat.get({ path: { chat_id: chatId } });
      const data = res?.data;
      const isThreadModeGroup = data?.chat_mode === "group" && data?.group_message_type === "thread";
      const mode = data?.chat_mode === "topic" || isThreadModeGroup ? "topic" : "group";
      this.chatModeCache.set(chatId, { mode, at: Date.now() });
      this.chatModeUnknownUntil.delete(chatId);
      debugLog("feishu.chat.mode", { chatId, mode, chatMode: data?.chat_mode, groupMessageType: data?.group_message_type });
      return mode;
    } catch (error) {
      this.chatModeUnknownUntil.set(chatId, Date.now() + CHAT_MODE_UNKNOWN_TTL_MS);
      debugLog("feishu.chat.mode_error", {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
      return "unknown";
    }
  }

  /**
   * 主动丢掉某个群的群类型缓存（正向 + 失败负缓存）。
   * 群形态刚变、或上层明确知道旧快照不可用时调；下次 `getChatMode` 会重新查接口。
   */
  invalidateChatMode(chatId: string): void {
    this.chatModeCache.delete(chatId);
    this.chatModeUnknownUntil.delete(chatId);
  }

  /**
   * 显式刷新群类型：丢掉缓存后立刻重取，不必等软 TTL 到期。
   * 判据与 `getChatMode` 完全同源（含“话题模式群”的两种口径）；查询失败时仍返回
   * `unknown` 并写负缓存，不会谎报 `group`。
   */
  async refreshChatMode(
    chatId: string,
    chatType: "p2p" | "group" = "group",
  ): Promise<"p2p" | "group" | "topic" | "unknown"> {
    this.invalidateChatMode(chatId);
    return this.getChatMode(chatId, chatType);
  }

  /**
   * 给消息贴表情。
   * 实测飞书 emoji_type：DONE / CRY 有效，Sad / NO 报 231001 invalid。
   * @returns 服务端返回的 reaction_id（删除时需要），失败返回 undefined
   */
  private async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    try {
      const res: any = await this.sdkClient.im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
      const reactionId: string | undefined = res?.data?.reaction_id;
      if (reactionId) {
        this.pendingReactions.set(messageId, reactionId);
        // 简单上限保护：长期运行不会无限增长（Map 保持插入顺序）
        if (this.pendingReactions.size > 2000) {
          for (const key of [...this.pendingReactions.keys()].slice(0, 500)) {
            this.pendingReactions.delete(key);
          }
        }
      }
      return reactionId;
    } catch {
      return undefined;
    }
  }

  /** 删除本 bot 自己贴的表情（飞书只允许删自己加的） */
  private async removeReaction(messageId: string, reactionId: string) {
    try {
      await this.sdkClient.im.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
    } catch {
      // 表情清理失败不影响主流程
    }
  }

  /**
   * 本轮结束：把收消息时贴的「收到」表情换成结果标记。
   * - done：换成 DONE
   * - failed：换成 CRY
   * - ignored（去重命中 / 空消息）：直接摘掉，不留痕
   * 由 message-handler 的 finally 统一调用，保证任何出口都会收尾。
   */
  async settleReaction(messageId: string, outcome: "done" | "failed" | "ignored") {
    const pending = this.pendingReactions.get(messageId);
    if (pending) {
      this.pendingReactions.delete(messageId);
      await this.removeReaction(messageId, pending);
    }
    const emoji = outcome === "done" ? "DONE" : outcome === "failed" ? "CRY" : undefined;
    if (emoji) {
      debugLog("feishu.reaction.settled", { messageId, outcome, emoji });
      await this.addReaction(messageId, emoji);
    }
  }

  async replyText(messageId: string, text: string) {
    const mode = chooseMessageMode(text);
    if (mode === "interactive") {
      await this.replyMarkdownCard(messageId, text);
      return;
    }
    if (mode === "post") {
      await this.replyPost(messageId, text);
      return;
    }
    debugLog("feishu.reply.text", { messageId, length: text.length });
    const chunks = splitText(text, TEXT_CHUNK_MAX_BYTES);
    for (const chunk of chunks) {
      const res = await this.apiCall("feishu.reply.text", () => this.sdkClient.im.message.reply({
        path: { message_id: messageId },
        data: { msg_type: "text", content: JSON.stringify({ text: chunk }) },
      }));
      this.rememberBotOutboundMessageId((res as any)?.data?.message_id as string | undefined);
    }
  }

  async replyPlainText(messageId: string, text: string): Promise<string | undefined> {
    debugLog("feishu.reply.plain_text", { messageId, length: text.length });
    const chunks = splitText(text, TEXT_CHUNK_MAX_BYTES);
    let lastId: string | undefined;
    for (const chunk of chunks) {
      const res = await this.apiCall("feishu.reply.plain_text", () => this.sdkClient.im.message.reply({
        path: { message_id: messageId },
        data: { msg_type: "text", content: JSON.stringify({ text: chunk }) },
      }));
      lastId = (res as any)?.data?.message_id as string | undefined;
      this.rememberBotOutboundMessageId(lastId);
    }
    return lastId;
  }

  /** 更新已发出的 text 消息正文 */
  async updateText(messageId: string, text: string) {
    debugLog("feishu.update.text", { messageId, length: text.length });
    const chunk = splitText(text || "…", TEXT_CHUNK_MAX_BYTES)[0] || "…";
    await this.apiCall("feishu.update.text", () => this.sdkClient.im.v1.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify({ text: chunk }) },
    }));
  }

  async sendText(chatId: string, text: string) {
    const mode = chooseMessageMode(text);
    if (mode === "interactive") {
      await this.sendMarkdownCard(chatId, text);
      return;
    }
    if (mode === "post") {
      await this.sendPost(chatId, text);
      return;
    }
    debugLog("feishu.send.text", { chatId, length: text.length });
    const chunks = splitText(text, TEXT_CHUNK_MAX_BYTES);
    for (const chunk of chunks) {
      const res = await this.apiCall("feishu.send.text", () => this.sdkClient.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: "text",
          content: JSON.stringify({ text: chunk }),
        },
      }));
      this.rememberBotOutboundMessageId((res as any)?.data?.message_id as string | undefined);
    }
  }

  async replyMarkdownCard(messageId: string, text: string) {
    debugLog("feishu.reply.markdown_card", { messageId, length: text.length });
    for (const { card } of this.buildMarkdownCardPartsWithCopySources(text)) {
      const res = await this.apiCall("feishu.reply.markdown_card", () => this.sdkClient.im.message.reply({
        path: { message_id: messageId },
        data: { msg_type: "interactive", content: JSON.stringify(card) },
      }));
      this.rememberBotOutboundMessageId((res as any)?.data?.message_id as string | undefined);
    }
  }

  async sendMarkdownCard(chatId: string, text: string) {
    debugLog("feishu.send.markdown_card", { chatId, length: text.length });
    for (const { card } of this.buildMarkdownCardPartsWithCopySources(text)) {
      const res = await this.apiCall("feishu.send.markdown_card", () => this.sdkClient.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: "interactive",
          content: JSON.stringify(card),
        },
      }));
      this.rememberBotOutboundMessageId((res as any)?.data?.message_id as string | undefined);
    }
  }

  getMarkdownCopySource(copySourceId: string) {
    return this.markdownCopySources.get(copySourceId);
  }

  private buildMarkdownCardPartsWithCopySources(text: string) {
    return buildMarkdownCardParts(text, this.config.language, () => this.createMarkdownCopySourceId())
      .map((part) => {
        const copySourceId = extractCopySourceId(part.card);
        if (copySourceId) this.rememberMarkdownCopySource(copySourceId, part.markdown);
        return part;
      });
  }

  private rememberMarkdownCopySource(copySourceId: string, markdown: string) {
    this.markdownCopySources.set(copySourceId, markdown);
    this.markdownCopySourceOrder.push(copySourceId);
    while (this.markdownCopySourceOrder.length > 200) {
      const oldest = this.markdownCopySourceOrder.shift();
      if (oldest) this.markdownCopySources.delete(oldest);
    }
  }

  private createMarkdownCopySourceId() {
    this.markdownCopySeq += 1;
    return `${Date.now().toString(36)}-${this.markdownCopySeq.toString(36)}`;
  }

  async replyPost(messageId: string, text: string) {
    debugLog("feishu.reply.post", { messageId, length: text.length });
    for (const post of buildPostMessages(text, this.config.language)) {
      const res = await this.sdkClient.im.message.reply({
        path: { message_id: messageId },
        data: { msg_type: "post", content: JSON.stringify(post) },
      });
      this.rememberBotOutboundMessageId((res as any)?.data?.message_id as string | undefined);
    }
  }

  async sendPost(chatId: string, text: string) {
    debugLog("feishu.send.post", { chatId, length: text.length });
    for (const post of buildPostMessages(text, this.config.language)) {
      const res = await this.sdkClient.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: "post",
          content: JSON.stringify(post),
        },
      });
      this.rememberBotOutboundMessageId((res as any)?.data?.message_id as string | undefined);
    }
  }

  async replyCard(messageId: string, card: object) {
    debugLog("feishu.reply.card", { messageId });
    // 必须带重试：一次 read ETIMEDOUT 就让选择题卡片发不出去，
    // 上游会把它当成「用户没作答」，模型接着往下答（看起来像秒超时）。
    const res = await this.apiCall("feishu.reply.card", () => this.sdkClient.im.message.reply({
      path: { message_id: messageId },
      data: { msg_type: "interactive", content: JSON.stringify(card) },
    }));
    const id = res?.data?.message_id as string | undefined;
    this.rememberBotOutboundMessageId(id);
    return id;
  }

  /**
   * 平铺发送一张卡片（不挂到回复链上）。
   *
   * 回归背景：一輪里的回答卡与选择题卡如果都 reply 同一条用户消息，飞书会把它们
   * 归成同一个回复簇，主聊天流只留最后一条预览，先到的那张看起来被「刷掉」了。
   */
  async createCard(chatId: string, card: object): Promise<string | undefined> {
    debugLog("feishu.send.card", { chatId });
    const res = await this.apiCall("feishu.send.card", () => this.sdkClient.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "interactive",
        content: JSON.stringify(card),
      },
    }));
    const id = res?.data?.message_id as string | undefined;
    this.rememberBotOutboundMessageId(id);
    return id;
  }

  /**
   * 发一张本地图片到回复链上。
   * 模型在正文里写 `![](/绝对路径.png)` 时由 ReplyCard 收尾调用。
   * 失败不抛：图发不出去不该让整轮回复报错。
   */
  async replyLocalImage(
    messageId: string,
    filePath: string,
    replyInThread?: boolean,
  ): Promise<string | undefined> {
    debugLog("feishu.reply.local_image", { messageId, filePath, replyInThread: Boolean(replyInThread) });
    const id = await this.apiCall("feishu.reply.local_image", () =>
      sendLocalImage(this.sdkClient, { replyToMessageId: messageId, replyInThread }, filePath),
    );
    this.rememberBotOutboundMessageId(id);
    return id;
  }

  /** 平铺发一张本地图片（不挂回复链） */
  async sendLocalImage(chatId: string, filePath: string): Promise<string | undefined> {
    debugLog("feishu.send.local_image", { chatId, filePath });
    const id = await this.apiCall("feishu.send.local_image", () =>
      sendLocalImage(this.sdkClient, { chatId }, filePath),
    );
    this.rememberBotOutboundMessageId(id);
    return id;
  }

  /**
   * 发一个本地文档到回复链上（正文写了 `[名称](/绝对/路径.md)` 时由 ReplyCard 收尾调用）。
   * 失败不抛：文件发不出去不该让整轮回复报错。
   */
  async replyLocalFile(
    messageId: string,
    filePath: string,
    replyInThread?: boolean,
  ): Promise<string | undefined> {
    debugLog("feishu.reply.local_file", { messageId, filePath, replyInThread: Boolean(replyInThread) });
    const id = await this.apiCall("feishu.reply.local_file", () =>
      sendLocalFile(this.sdkClient, { replyToMessageId: messageId, replyInThread }, filePath),
    );
    this.rememberBotOutboundMessageId(id);
    return id;
  }

  /** 平铺发一个本地文档（不挂回复链） */
  async sendLocalFile(chatId: string, filePath: string): Promise<string | undefined> {
    debugLog("feishu.send.local_file", { chatId, filePath });
    const id = await this.apiCall("feishu.send.local_file", () =>
      sendLocalFile(this.sdkClient, { chatId }, filePath),
    );
    this.rememberBotOutboundMessageId(id);
    return id;
  }

  async updateCard(messageId: string, card: object) {
    debugLog("feishu.update.card", { messageId });
    await this.sdkClient.im.v1.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
  }

  /** 拉取单条消息（用于展开 parent/root 引用卡片） */
  async getMessage(messageId: string): Promise<{ messageId: string; msgType: string; content: string; chatId?: string } | undefined> {
    if (!messageId) return undefined;
    try {
      const res = await this.apiCall<any>("feishu.get_message", () =>
        this.sdkClient.im.message.get({
          path: { message_id: messageId },
          params: { card_msg_content_type: "user_card_content" },
        }),
      );
      const item = res?.data?.items?.[0] || res?.data?.message || res?.data;
      if (!item) return undefined;
      const body = item.body || item;
      const msgType = body.message_type || body.msg_type || item.message_type || item.msg_type || "unknown";
      const content = typeof body.content === "string" ? body.content : JSON.stringify(body.content || {});
      return {
        messageId: body.message_id || item.message_id || messageId,
        msgType,
        content,
        chatId: body.chat_id || item.chat_id,
      };
    } catch (error) {
      debugLog("feishu.get_message.error", {
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  async getQuotedContext(msg: { parentId?: string; rootId?: string }, botOpenId?: string, maxChars = 8000) {
    const targetId = msg.parentId || msg.rootId;
    if (!targetId) return null;
    const parent = await this.getMessage(targetId);
    if (!parent) return null;
    const extracted = extractTextFromMsgType(parent.msgType, parent.content, botOpenId);
    let text = extracted.text.trim();
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…(truncated)`;
    // 引用消息里的附件要用父消息 id 去换 file_key（用当前消息 id 必然 404）
    const attachments = (extracted.attachments || []).map((a) => ({ ...a, messageId: targetId }));
    // 引用文件/图片时正文为空、信息全在附件里：补贴一句说明，否则整条引用会被上游按空文本丢掉
    if (!text && attachments.length > 0) {
      text = `（引用了一条 ${parent.msgType} 消息，内容已按附件下载，见下方附件段落）`;
    }
    return { msgType: parent.msgType, text, attachments };
  }

  async downloadMessageResource(messageId: string, fileKey: string, type: "image" | "file"): Promise<{ bytes: Buffer; mimeType?: string }> {
    debugLog("feishu.download.resource.start", { messageId, fileKey, type });
    const result = await this.sdkClient.im.v1.messageResource.get({
      params: { type },
      path: { message_id: messageId, file_key: fileKey },
    });
    const bytes = await streamToBuffer(readableFromDownload(result));
    const rawContentType = result.headers?.["content-type"] || result.headers?.["Content-Type"];
    const mimeType = typeof rawContentType === "string" ? rawContentType.split(";")[0]?.trim() : undefined;
    debugLog("feishu.download.resource.done", { messageId, fileKey, type, bytes: bytes.length, mimeType });
    return { bytes, mimeType: mimeType || undefined };
  }

  async downloadImage(messageId: string, imageKey: string): Promise<{ bytes: Buffer; mimeType?: string }> {
    try {
      return await this.downloadMessageResource(messageId, imageKey, "image");
    } catch (resourceError) {
      debugLog("feishu.download.image.resource_failed", {
        messageId,
        imageKey,
        error: resourceError instanceof Error ? resourceError.message : String(resourceError),
      });
    }

    debugLog("feishu.download.image.fallback_start", { messageId, imageKey });
    const result = await this.sdkClient.im.v1.image.get({
      path: { image_key: imageKey },
    });
    const bytes = await streamToBuffer(readableFromDownload(result));
    debugLog("feishu.download.image.fallback_done", { messageId, imageKey, bytes: bytes.length });
    return { bytes, mimeType: "image/jpeg" };
  }
}

function splitText(text: string, maxBytes: number) {
  const out: string[] = [];
  let rest = text.trim() || "(empty response)";
  while (textPayloadSize(rest) > maxBytes) {
    const cut = findCutIndexByBytes(rest, maxBytes);
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  out.push(rest);
  return out;
}

function findCutIndexByBytes(text: string, maxBytes: number) {
  let low = 1;
  let high = text.length;
  let best = 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const safeMid = avoidHalfSurrogate(text, mid);
    if (safeMid > 0 && textPayloadSize(text.slice(0, safeMid)) <= maxBytes) {
      best = safeMid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  const newline = text.lastIndexOf("\n", best);
  if (newline > 0 && newline >= Math.floor(best * 0.6)) return newline + 1;
  return Math.max(1, best);
}

function avoidHalfSurrogate(text: string, index: number) {
  if (index <= 0 || index >= text.length) return index;
  const prev = text.charCodeAt(index - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) return index - 1;
  return index;
}

function byteSize(text: string) {
  return Buffer.byteLength(text, "utf8");
}

function textPayloadSize(text: string) {
  return byteSize(JSON.stringify({ text }));
}

function extractCopySourceId(card: object) {
  const elements = (card as any)?.body?.elements;
  if (!Array.isArray(elements)) return undefined;
  for (const element of elements) {
    const behaviors = element?.behaviors;
    if (!Array.isArray(behaviors)) continue;
    for (const behavior of behaviors) {
      const value = behavior?.value;
      if (value?.action === "pi_feishu_copy_markdown" && typeof value.copySourceId === "string") {
        return value.copySourceId;
      }
    }
  }
  return undefined;
}

async function streamToBuffer(readable: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of readable as AsyncIterable<Buffer | string>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function readableFromDownload(result: any): NodeJS.ReadableStream {
  return typeof result?.getReadableStream === "function" ? result.getReadableStream() : result;
}
