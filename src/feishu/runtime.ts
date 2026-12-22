/**
 * Agent Runtime 解耦层：
 * 飞书公共代码只依赖本文件的 ConversationRuntime 接口与公共类型，
 * 只服务 Pi 一个 Agent Runtime（本仓不做多 Agent 适配）。
 * Pi 的具体实现位于 src/adapters/pi/ 下。
 */
import type { FeishuImageInput } from "./attachments.ts";
import type { ResumeScope, ResumeSessionPage } from "./cards.ts";
import type { ReplyCardSink } from "./reply-card.ts";
import type { ThinkingStatus } from "./thinking.ts";

/** 平台无关的模型信息（由各 Runtime 转换而来，禁止原生 Model 对象泄漏到飞书层）。 */
export type RuntimeModel = {
  provider: string;
  id: string;
  name?: string;
  /** 该模型是否支持图片输入 */
  supportsImage?: boolean;
};

/** 会话运行状态（/status 命令使用）。 */
export type ConversationStatus = {
  cwd: string;
  hasActiveRun: boolean;
  activeStopped: boolean;
};

/** 仅保留可对外展示的状态，不把 MCP 的连接对象、地址、凭据或原始报错传到消息层。 */
export type McpServiceStatus = {
  name: string;
  status: "connected" | "cached" | "not-connected" | "disabled" | "blocked" | "failed" | "needs-auth";
  toolCount: number;
  catalogStale?: boolean;
  blockReason?: "untrusted" | "approval-required" | "denied";
};

export type McpSessionStatus = {
  adapterPath?: string;
  loadFailed?: boolean;
  /** undefined 表示尚未收到快照，空数组则是适配器明确上报了零个服务。 */
  servers?: readonly McpServiceStatus[];
};

/** 上下文占用信息（/status 命令使用）。 */
export type ContextUsage = {
  tokens: number | null;
  contextWindow: number | null;
  percent: number | null;
};

export type StopConversationResult =
  | {
      status: "stopped";
      message: string;
      body: string;
      /** 停止回调同样需要总步数和可展开的慢调用详情，只有纯文本的旧调用方仍可回传 progress。 */
      steps?: ReplyCardSink["progressSteps"];
      progress?: string;
    }
  | { status: "not_running"; message: string }
  | { status: "stale"; message: string }
  | { status: "failed"; message: string };

/**
 * /compact 的结果（平台无关）：成功只带 token 数字，失败/拒绝必须带可读原因。
 * - compacted：Pi 原生压缩完成（历史保留，仅模型上下文变短）
 * - busy：正在生成回复，拒绝压缩（Pi 的 compact 会中止当前轮且不会续跑）
 * - no_session：当前会话还没有任何内容，无可压缩
 * - nothing：Pi 认为会话太小 / 刚压缩过，没有可压缩的历史
 * - failed：具体失败原因（provider 报错文本等），绝不裸抛
 */
export type CompactConversationResult =
  | {
      status: "compacted";
      tokensBefore: number;
      estimatedTokensAfter: number | null;
      /** 用户附带的压缩重点（原样回显在结果卡里） */
      instructions?: string;
    }
  | { status: "busy"; message: string }
  | { status: "no_session"; message: string }
  | { status: "nothing"; message: string }
  | { status: "failed"; message: string };

/** 单轮真实来源，随队列项传递，不能用群内最新一条消息覆盖。 */
export type TurnOrigin = {
  appId: string;
  chatId: string;
  messageId: string;
  senderOpenId: string;
  chatType: "p2p" | "group";
  topic: boolean;
};

export type ConversationTimeouts = {
  /** Seconds before a long-running turn sends a non-fatal notice (0 disables). */
  promptNotifySec?: number;
  /** Hard prompt timeout in seconds; 0 waits indefinitely. */
  promptTimeoutSec?: number;
};

/** 只在真正创建会话时解析标题，时间由运行时提供，不用消息到达时间。 */
export type NewSessionNameResolver = (key: string, createdAt: string) => Promise<string | undefined>;

/**
 * 飞书消息处理器与卡片回调依赖的 Runtime 能力面。
 * 一个飞书会话 key 对应一个 Runtime 内部会话；
 * key 之外的内部状态（会话句柄、模型、工作区）由实现自行管理。
 */
export interface ConversationRuntime {
  setNewSessionNameResolver?(resolver: NewSessionNameResolver): void;

  prompt(
    key: string,
    userText: string,
    onReply: (text: string) => Promise<void>,
    onDelta?: (delta: string) => void,
  ): Promise<void>;

  promptWithImages(
    key: string,
    userText: string,
    images: FeishuImageInput[],
    onReply: (text: string) => Promise<void>,
    status?: ReplyCardSink,
    onDelta?: (delta: string) => void,
    origin?: TurnOrigin,
  ): Promise<void>;

  /** 供 /status 使用 */
  getStatus(key: string): ConversationStatus;

  /**
   * 是否有**任何**会话正在生成回复。
   * 跨会话的重启/漂移处理用它：只看触发消息所在会话会漏掉「另一个群还在生成」的情况，
   * 那时重启会把别的会话的「回复中」卡片打断。老实现可以不实现（调用方退回 getStatus）。
   */
  hasAnyActiveRun?(): boolean;

  /** 不创建会话；没有绑定则不读写任何草稿。 */
  getSessionId?(key: string): Promise<string | undefined>;

  /** 只读当前 key 的已加载会话，不为状态查询启动 Pi 或连接 MCP。 */
  getMcpStatus?(key: string): McpSessionStatus | undefined;

  getActualModel(key: string): Promise<string>;

  getThinkingStatus(key: string): Promise<ThinkingStatus>;

  getContextStatus(key: string): Promise<ContextUsage | null>;

  stopConversation(key: string, onReply: (text: string) => Promise<void>, runId?: string): Promise<StopConversationResult>;

  /**
   * 用 Pi 自带的会话压缩（AgentSession.compact）压缩当前 key 对应的会话。
   * 只压缩该 key 自己的会话（多会话隔离）；正在生成时拒绝（busy），
   * 因为 Pi 的 compact 会先 abort 当前轮且不会自动续跑。
   */
  compactConversation(key: string, customInstructions?: string): Promise<CompactConversationResult>;

  /** 用户主动 /new 时重置模型；定时任务和发版审查默认只重置上下文。 */
  newConversation(key: string, onReply: (text: string) => Promise<void>, options?: { resetModel?: boolean }): Promise<void>;

  renameConversation?(key: string, title: string | undefined, onReply: (text: string) => Promise<void>): Promise<void>;

  listResumeSessions(key: string, scope: ResumeScope, page: number): Promise<ResumeSessionPage>;

  /**
   * 切换到历史会话。sessionRef 是不透明引用（来自 listResumeSessions 的 item.path），
   * 具体含义（Pi 会话文件路径）由实现解释。
   */
  resumeConversation(key: string, sessionRef: string, onReply: (text: string) => Promise<void>): Promise<void>;

  selectModel(key: string, provider: string, modelId: string, onReply: (text: string) => Promise<void>): Promise<void>;

  selectThinkingLevel(key: string, level: string, onReply: (text: string) => Promise<void>): Promise<void>;

  getWorkspace(key: string): string;

  switchWorkspace(key: string, workspaceInput: string | undefined, onReply: (text: string) => Promise<void>): Promise<void>;

  getAvailableModels(): Promise<RuntimeModel[]>;

  getSelectedModel(key: string): Promise<RuntimeModel | undefined>;

  resetMemory(): void;
}
