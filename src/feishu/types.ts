export type Domain = "feishu" | "lark";
export type GroupPolicy = "open" | "mention";
export type CardActionMode = "webhook" | "ws";

export type FeishuConfig = {
  appId: string;
  appSecret: string;
  domain: Domain;
  groupPolicy: GroupPolicy;
  /**
   * 群聊关键词触发（与 mention 叠加）：正文命中任一关键词即可，无需 @。
   * 匹配：去空白后大小写不敏感子串。
   */
  groupKeywords?: string[];
  /**
   * 群聊跟帖触发（与 mention 叠加）：回复本 bot 消息时触发，无需再 @。
   * 默认 false。
   */
  groupAlsoOnReply?: boolean;
  /** 是否忽略 sender_type=bot 的消息；默认 true */
  ignoreBotMessages?: boolean;
  cardActionMode?: CardActionMode;
  cardActionWebhookHost?: string;
  cardActionWebhookPort?: number;
  cardActionWebhookPath?: string;
  /**
   * B4：webhook 卡片回调的重放新鲜度窗口（毫秒，默认 300000=5 分钟）。
   * 配置了 verificationToken/encryptKey 时，时间戳早于 now-窗口 的回调一律拒绝。
   */
  cardActionReplayWindowMs?: number;
  /** B4：回调时间戳允许超前本机时钟的偏差（毫秒，默认 60000=60 秒）。 */
  cardActionClockSkewMs?: number;
  /**
   * 开发者后台「事件与回调」的 Verification Token：webhook 模式卡片回调的签名校验。
   * 未设置时 webhook 通道不做签名校验（启动时打警告）；WS 通道不需要。
   */
  verificationToken?: string;
  /** 开发者后台「事件与回调」的 Encrypt Key：webhook 回调的解密与签名校验。 */
  encryptKey?: string;
  language?: "zh" | "en";
  /**
   * 版本完结播报群的 chat_id（【运营&项目沟通群】）。
   * 写死比按群名翻更稳：按名翻需要 im:chat:readonly 权限，且改群名就失效。
   */
  releaseAnnounceChatId?: string;
  /**
   * 开发通知群的自定义机器人 webhook：版本审查结论汇总的唯一出口（2026-12-11 定）。
   * 为什么不发群消息：桥接机器人不在开发通知群里（列群「开发」「通知」全 0 命中），
   * 而那个群已有打包通知用的 webhook，复用即零配置。代价：只能发纯文本，没有卡片与按钮。
   */
  devNotifyWebhook?: string;
  /**
   * 开发通知群的 chat_id（oc_ 开头）：结论 .md 文件用群消息发（2026-12-11 黄智样定）。
   * 写死最稳 —— 机器人已在群里，按群名查会被改名或重名拖累；缺省才退回按群名查。
   */
  devNotifyChatId?: string;
  reactEmoji?: string;
  autoStart?: boolean;
  /** Long-task notice threshold in seconds (0 disables). */
  promptNotifySec?: number;
  /** Hard prompt timeout in seconds (0 waits indefinitely). */
  promptTimeoutSec?: number;
  /** 解析入站 interactive 卡片（默认 true） */
  parseInteractiveCards?: boolean;
  /** 用户回复/引用消息时展开 parent/root 正文（默认 true） */
  includeQuotedMessage?: boolean;
  /** 引用消息并入 prompt 的最大字符数 */
  quotedMessageMaxChars?: number;
  /** 出站 API 最大重试次数（不含首次） */
  sendMaxRetries?: number;
  /** WS 握手超时毫秒数（默认 15000）；超时后交给 SDK 重试循环 */
  wsHandshakeTimeoutMs?: number;
  /** WS 存活看门狗秒数（默认 90）：发 ping 后超过该窗口无任何入站帧则判死重连 */
  wsPingTimeoutSec?: number;
  /**
   * 是否启用流式回复（默认 true）。
   * 使用飞书 CardKit streaming_mode，客户端按 print_step 逐字打印。
   */
  streamingReply?: boolean;
  /**
   * 正在生成回复时又收到新消息的处理方式：
   * - queue（默认）：排队，等上一条跑完再处理
   * - interrupt：立即打断当前生成，用新消息开新一轮
   * 可通过 /delivery 卡片或 /config messageDelivery 修改。
   */
  messageDelivery?: "queue" | "interrupt";
  /**
   * 父轮结束后的「后台子任务」状态卡开关（默认 auto）：
   * - auto：仍有活跃后台子任务时自动发/维护一张卡片
   * - off：不发状态卡（回复卡顶部横幅仍保留）
   */
  subagentStatusCard?: "auto" | "off";
  /** CardKit 客户端打印间隔 ms（默认 50） */
  streamPrintFrequencyMs?: number;
  /** CardKit 每次打印字符数（默认 1） */
  streamPrintStep?: number;
  /** 服务端推送 fullText 到 CardKit 的间隔 ms（默认 120） */
  streamPushIntervalMs?: number;
  /**
   * 工具执行过程展示档位（默认 off）。
   * off 不展示；steps 累积清单；smart 精简清单（只留长命令）；action 只显示当前工具；timeout 超阈值才提示。
   * 修改方式：飞书 `/config progressMode <值>` 或 Pi `/feishu progress <值>`。
   */
  progressMode?: "off" | "steps" | "smart" | "action" | "timeout";
  /** 清单最多保留多少行，超出折叠（默认 50） */
  progressMaxLines?: number;
  /** 超过该秒数才显示耗时（默认 30） */
  progressTimeoutSeconds?: number;
  /** @deprecated 兼容旧配置 */
  streamFlushMs?: number;
  streamMinChars?: number;
  streamFirstFlushMs?: number;
  streamMaxBodyChars?: number;
  /** 进化审批（/learn 应用 的授权通道）；未配置则 /learn 应用 不可用 */
  learnApproval?: LearnApprovalConfig;
};

/**
 * 进化审批配置。
 *
 * 审批人与表单结构不在这里，而在飞书审批后台的**审批定义**里：
 * 建一个审批（例如「Pi 进化审批」），放一个「多行文本」控件，审批人设为本人，
 * 再把它的 approval_code 填到这里。表单控件由代码自动识别，无需手填控件 id。
 */
export type LearnApprovalConfig = {
  /** 飞书审批定义的 approval_code */
  approvalCode: string;
  /** 等审批的超时秒数（默认 600，即 10 分钟） */
  timeoutSec?: number;
  /** 轮询审批状态的间隔秒数（默认 5） */
  pollIntervalSec?: number;
};

export type ModelSelection = {
  provider: string;
  id: string;
  /** 跟随手动选择的模型保存，主动 /new 时一起清除。 */
  thinkingLevel?: string;
};

export type FeishuState = {
  sessions: Record<string, string>;
  /** 话题缺项时继承群模型，null 表示主动 /new 后改为跟随工作区默认。 */
  models?: Record<string, ModelSelection | null>;
  workspaces?: Record<string, string>;
};

export type FeishuRoute = {
  sessionKey: string;
  sessionId?: string;
  chatId: string;
  chatType: "p2p" | "group";
  threadMessageId?: string;
  lastMessageId: string;
  /** 最近一条消息的发送者 open_id：进化审批要拿它当审批发起人 */
  senderOpenId?: string;
  updatedAt: number;
};

export type FeishuJobRoute = FeishuRoute & {
  jobId: string;
  jobName?: string;
  createdAt: number;
};

export type FeishuBridgeState = {
  version: 1;
  routes: Record<string, FeishuRoute>;
  jobs: Record<string, FeishuJobRoute>;
  sent: Record<string, number>;
};

/** 群类型快照：`unknown` = 拿不到 chat_mode（见 transport.getChatMode） */
export type ChatMode = "p2p" | "group" | "topic" | "unknown";

export type FeishuMessage = {
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  /** 群类型；拿不到 `im:chat` 权限时为 `unknown`（上层按 thread_id 兜底） */
  chatMode?: ChatMode;
  senderOpenId: string;
  msgType: string;
  content: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  mentions?: unknown[];
};

export type FeishuAttachment = {
  kind: "image" | "file";
  fileKey: string;
  fileName?: string;
  /**
   * 附件所属消息 id。当前消息的附件留空（下载时回退到 msg.messageId）；
   * 引用（@机器人 + 引用某条消息）展开出来的附件必须填父消息 id，
   * 否则用当前消息 id 去换 file_key 会 404。
   */
  messageId?: string;
};

export type FeishuCardAction = {
  messageId: string;
  chatId?: string;
  operatorOpenId: string;
  token?: string;
  value: unknown;
  /**
   * 被点击组件的 name（2.0 卡片按钮上我们写的 arg_form_submit_panel_<kind> 就靠它兜底）。
   * 表单提交时 action.value 可能整块丢失，name 是唯一不丢的标识。
   */
  name?: string;
  /**
   * 表单容器（form）提交时才有：key 为表单内组件 name，value 为用户提交的值。
   * 普通按钮点击时为 undefined。飞书表单提交的事件 tag 依然是 button，
   * 只是多了这个字段，所以不能靠 tag 区分。
   */
  formValue?: unknown;
};

export type FeishuCopyMarkdownAction = {
  copySourceId: string;
};

export type FeishuStatus =
  | "not configured"
  | "connecting"
  | "connected"
  | "owned"
  | "bot unavailable"
  | "disconnected";

export type ParsedMessageInput = {
  text: string;
  attachments: FeishuAttachment[];
  /** 解析来源标记，便于调试 */
  source?: string;
};
