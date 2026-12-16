import { extractTextFromInteractiveCard } from "./interactive-card.ts";
import { parseRequirementListCommand, type RequirementListCommand } from "./requirement-list.ts";
import { parsePoolCommand, type PoolCommand } from "./requirement-pool.ts";
import { parseSetupWizardCommand, type SetupWizardCommand } from "./setup-wizard.ts";
import { parseStageOwnerCommand, type StageOwnerCommand } from "./stage-owners.ts";
import type { ChatMode, FeishuAttachment, FeishuMessage, ParsedMessageInput } from "./types.ts";

export type BotCommand =
  | { name: "new" }
  | { name: "resume" }
  | { name: "rename"; title?: string }
  | { name: "model" }
  | { name: "thinking" }
  | { name: "stop" }
  /** /compact [压缩重点]：用 Pi 自带的会话压缩缩短模型上下文（历史保留；仅私聊、仅本人会话） */
  | { name: "compact"; instructions?: string }
  | { name: "workspace"; path?: string }
  | { name: "status" }
  | { name: "mcp" }
  | { name: "commands" }
  | { name: "delivery" }
  | { name: "sched"; args: string }
  | { name: "approvals" }
  | { name: "search"; query: string }
  | { name: "setup"; wizard?: SetupWizardCommand }
  | { name: "config"; key?: string; value?: string; clearTarget?: string }
  | { name: "restart"; force?: boolean }
  /**
   * 需求清单九条命令（`/req-analysis` … `/req-by <姓名>`）。
   * 判别字段是 `name`，与既有分支一致；`query` 直接放已解析出的筛选意图，
   * 避免 handler 里再解析一次文本。
   */
  | { name: "requirement-list"; query: RequirementListCommand }
  /**
   * 任务池命令（`/pool-new` … `/version-list`）。
   * 与需求清单同样是判别字段 `name` + 已解析命令对象，避免 handler 二次解析文本。
   */
  | { name: "requirement-pool"; command: PoolCommand }
  /**
   * 阶段固定 @ 人（`/stage-owners`，别名 `/pool-owners`）：绑一次，之后状态流转自动 @。
   */
  | { name: "stage-owners"; command: StageOwnerCommand }
  /** 会议机器人（/meeting join/leave/say/status/events，仅私聊、仅发起人 owner） */
  | { name: "meeting"; args: string };

type PostBody = {
  title?: string;
  content?: unknown[];
};

export function normalizeForDedupe(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * 归一化到「只留内容」的形态：去空白、去中英文标点、统一小写。
 * 近重复判断用它，避免「只改了个错别字 / 少打一个逗号」被当成两条不同消息。
 */
export function normalizeForSimilarity(text: string) {
  return text
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[\u3000-\u303f\uff00-\uffef!-/:-@[-`{-~]/g, "");
}

/** 相似度超过这个值就算「同一句话」 */
export const NEAR_DUPLICATE_THRESHOLD = 0.9;

/**
 * 文本相似度（1 = 完全相同，0 = 毫无关系）：按编辑距离归一化。
 * 实测：改一个错别字的重复请求 0.952（拦下）；补一句追问「…了吗」0.8（放行）。
 */
export function textSimilarity(a: string, b: string): number {
  const x = normalizeForSimilarity(a);
  const y = normalizeForSimilarity(b);
  if (!x && !y) return 1;
  if (!x || !y) return 0;
  if (x === y) return 1;
  // 超长文本（粘贴日志等）不做逐字编辑距离：代价高且它们本来就不像重复请求
  const CAP = 2000;
  const left = x.slice(0, CAP);
  const right = y.slice(0, CAP);
  return 1 - levenshteinDistance(left, right) / Math.max(left.length, right.length);
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let cur = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

/** 强制重跑的标记前缀：加了就直接开新一轮，不再被近重复拦住 */
export const RERUN_MARKERS = ["重发", "/again", "/重发"];

/**
 * 去掉「重发 / /again」前缀，返回真正要送给模型的正文。
 * 没有前缀时原样返回（调用方据此判断用户是否显式要求重跑）。
 */
export function stripRerunMarker(text: string): string {
  const trimmed = text.trimStart();
  const lower = trimmed.toLowerCase();
  for (const marker of RERUN_MARKERS) {
    if (!lower.startsWith(marker.toLowerCase())) continue;
    return trimmed.slice(marker.length).replace(/^[\s:：,，、-]+/, "");
  }
  return text;
}

export function pruneRecentMap(map: Map<string, number>, now: number, ttlMs: number) {
  for (const [key, timestamp] of map) {
    if (now - timestamp > ttlMs) map.delete(key);
  }
}

/** 判定话题归属只需要这几个字段 */
export type ChatModeFields = {
  chatType?: "p2p" | "group";
  chatMode?: ChatMode;
  threadId?: string;
  rootId?: string;
  parentId?: string;
};

/**
 * 这条群消息是否处在话题（thread）上下文里 —— 会话归属、卡片落点、定时落点共用这一个判据。
 *
 * 口径：
 *   · 私聊 —— 不算（私聊没有话题，强行 reply 只会形成回复链）。
 *   · 话题群（chatMode=topic）—— 算。
 *   · 普通群（chatMode=group）—— 不算。飞书对普通群的引用回复也会透传 `root_id` /
 *     `parent_id`，但它们不改变会话归属，忽略。
 *   · `chatMode` 未知（`unknown`，或调用方没填）—— **退回 0.8.75 之前的口径：
 *     只有飞书给了 `thread_id` 才算话题**。
 *     为什么必须有这个兜底：`chatMode` 来自 `im:chat` 接口（`transport.getChatMode`），
 *     而该权限在本仓是**非必需**（`setup-doctor` 里 required:false，扫码建应用也不申请）。
 *     若缺权限就直接当普通群，话题群里会把所有话题并成一个会话、且回答卡
 *     `createCard` 另开新话题。普通群的引用回复只带 root/parent、不带 thread_id，
 *     所以这个兜底不会把「引用回复另起会话」的 bug 放回来。
 */
export function isTopicContext(msg: ChatModeFields): boolean {
  if (msg.chatType === "p2p" || msg.chatMode === "p2p") return false;
  if (msg.chatMode === "topic") return true;
  if (msg.chatMode === "group") return false;
  return Boolean(msg.threadId);
}

/**
 * 话题根 id（会话 key 的后缀、卡片/定时任务的回复落点）。
 * 非话题上下文返回 `undefined`。话题群优先话题标识，顶层消息用自身 id 当根。
 */
export function topicRootOf(msg: ChatModeFields & { messageId?: string }): string | undefined {
  if (!isTopicContext(msg)) return undefined;
  return msg.threadId || msg.rootId || msg.parentId || msg.messageId || undefined;
}

/**
 * 这条消息归属哪个 Pi 会话（会话 key 的唯一来源）。
 *
 * 口径（owner 明确要求，别改）：
 *   · 私聊 —— 一个私聊一个会话：`p2p:<senderOpenId>`。
 *   · 话题群（chatMode=topic）—— 按话题分会话，话题根优先。
 *   · 普通群 —— **整群共用一个会话**，引用回复不另起会话。
 *
 * 回归背景（2026-12）：飞书对引用/回复的消息一律原样透传 `root_id` / `parent_id`
 * （普通群也是这样，见 transport.ts 的 message 映射）。早期实现把「有 root/parent」
 * 排在 `chatMode === "topic"` 之前判定，于是普通群引用回复一次就换到
 * `group:<chatId>:thread:<id>` 这个新 key，之前的上下文全断。
 * 现在由群类型决定要不要分话题，普通群忽略 root/parent；群类型拿不到时可按
 * `thread_id` 兜底（见 isTopicContext）。
 */
export function conversationKey(msg: FeishuMessage) {
  if (msg.chatType === "p2p") return `p2p:${msg.senderOpenId}`;
  const topicRoot = topicRootOf(msg);
  if (topicRoot) return `group:${msg.chatId}:thread:${topicRoot}`;
  return `group:${msg.chatId}`;
}

export function conversationLabel(_msg: FeishuMessage) {
  // 不再给消息加渠道标签：已验证这类前缀会诱发模型把工具调用写成 DSML 文本草稿，
  // 导致整轮没有可发送的回答。消息文本保持与网页直输一致。
  return "";
}

export function parseMessageInput(
  msg: FeishuMessage,
  botOpenId?: string,
  options?: { parseInteractiveCards?: boolean },
): ParsedMessageInput {
  const attachments: FeishuAttachment[] = [];
  const parseInteractive = options?.parseInteractiveCards !== false;
  try {
    const json = JSON.parse(msg.content || "{}");
    if (msg.msgType === "text") {
      let text = String(json.text || "");
      if (botOpenId) text = text.replace(new RegExp(`@?${botOpenId}`, "g"), "");
      // 去掉飞书 @ 人的占位符（如 @_user_1）：对模型是无意义噪音
      text = text.replace(/@_user_\d+/g, "");
      return { text: text.trim(), attachments, source: "text" };
    }
    if (msg.msgType === "post") {
      const post = json.post || json;
      const locale = resolvePostBody(post);
      const parts: string[] = [];
      if (typeof locale?.title === "string" && locale.title.trim()) {
        parts.push(locale.title.trim());
      }
      for (const para of locale?.content || []) {
        const paragraphText = extractPostText(para, attachments).trim();
        if (paragraphText) parts.push(paragraphText);
      }
      collectAttachments(json, attachments);
      return { text: parts.join("\n").trim(), attachments, source: "post" };
    }
    if (msg.msgType === "interactive" && parseInteractive) {
      const extracted = extractTextFromInteractiveCard(msg.content || "{}");
      return { text: extracted.text, attachments: extracted.attachments, source: "interactive" };
    }
    if (msg.msgType === "image" && typeof json.image_key === "string" && json.image_key) {
      attachments.push({ kind: "image", fileKey: json.image_key });
      collectAttachments(json, attachments);
      return { text: "", attachments, source: "image" };
    }
    if (msg.msgType === "file" && typeof json.file_key === "string" && json.file_key) {
      attachments.push({
        kind: "file",
        fileKey: json.file_key,
        fileName: typeof json.file_name === "string" ? json.file_name : undefined,
      });
      collectAttachments(json, attachments);
      return { text: "", attachments, source: "file" };
    }
    collectAttachments(json, attachments);
    if (attachments.length) return { text: "", attachments, source: msg.msgType };
  } catch {}
  // 未知类型：不要静默丢弃，至少给 agent 一个占位
  if (msg.msgType === "text") return { text: msg.content, attachments, source: "text-raw" };
  if (msg.msgType === "interactive") {
    return {
      text: `[interactive]\n${(msg.content || "").slice(0, 1500)}`,
      attachments,
      source: "interactive-fallback",
    };
  }
  return { text: `[${msg.msgType}]`, attachments, source: "unknown" };
}

export function parseBotCommand(text: string): BotCommand | undefined {
  const trimmed = text.trim();
  const normalized = trimmed.replace(/\s+/g, " ");
  if (normalized === "/new") return { name: "new" };
  if (normalized === "/resume") return { name: "resume" };
  const renameMatch = trimmed.match(/^\/rename(?:\s+([\s\S]+))?$/);
  if (renameMatch) {
    return { name: "rename", title: renameMatch[1]?.trim() || undefined };
  }
  if (normalized === "/model") return { name: "model" };
  if (normalized === "/thinking") return { name: "thinking" };
  if (normalized === "/stop") return { name: "stop" };
  if (normalized === "/status") return { name: "status" };
  if (normalized === "/mcp") return { name: "mcp" };
  if (normalized === "/commands") return { name: "commands" };
  if (normalized === "/delivery") return { name: "delivery" };
  // /sched：定时任务管理面板；后面可以带子命令或「时间 | 任务内容」一句话建任务
  if (normalized === "/sched") return { name: "sched", args: "" };
  const schedMatch = trimmed.match(/^\/sched(?:\s+([\s\S]+))?$/);
  if (schedMatch) return { name: "sched", args: (schedMatch[1] || "").trim() };

  // /compact [压缩重点]：Pi 原生会话压缩（session.compact）。重点可选、可多行，
  // 原样作为 customInstructions 传给 Pi 的总结提示词；不带参数就是默认压缩。
  const compactMatch = trimmed.match(/^\/compact(?:\s+([\s\S]+))?$/);
  if (compactMatch) {
    const instructions = (compactMatch[1] || "").trim();
    return instructions ? { name: "compact", instructions } : { name: "compact" };
  }
  // /approvals：待我审批的单子（tenant token 代查，点击者本人的 open_id）
  if (normalized === "/approvals") return { name: "approvals" };
  // /search <关键词>：以本人用户身份搜可见消息（仅私聊、仅本人；首次需 OAuth 授权）
  const searchMatch = trimmed.match(/^\/search(?:\s+([\s\S]+))?$/);
  if (searchMatch) return { name: "search", query: (searchMatch[1] || "").trim() };
  // /setup：新工作区配置体检（配置/权限/审批/指令注册/连接健康，仅私聊）
  if (normalized === "/setup") return { name: "setup" };
  // /setup <子命令>：引导向导（wizard/done/code/create/confirm-create/skip-token/token/reset），
  // 与卡片按钮完全等价；未知子命令回用法说明，不静默吞掉。
  const setupWizardMatch = trimmed.match(/^\/setup\s+([\s\S]+)$/);
  if (setupWizardMatch) return { name: "setup", wizard: parseSetupWizardCommand(setupWizardMatch[1]) };
  // /meeting：会议机器人（join/leave/say/status/events，仅私聊、仅发起人；门在 meeting-service fail-closed）
  const meetingMatch = trimmed.match(/^\/meeting(?:\s+([\s\S]+))?$/);
  if (meetingMatch) return { name: "meeting", args: (meetingMatch[1] || "").trim() };
  // /restart：重启桥接进程（保留会话上下文）。force = 有回复在生成时强行中止后重启。
  if (normalized === "/restart") return { name: "restart" };
  if (normalized === "/restart force") return { name: "restart", force: true };
  const workspaceMatch = trimmed.match(/^\/workspace(?:\s+(.+))?$/s);
  if (workspaceMatch) {
    return { name: "workspace", path: workspaceMatch[1]?.trim() };
  }
  // 需求清单：/req-analysis、/req-dev、/req-test、/req-release、/req-by <姓名>（/req-p0~p3 已随优先级功能删除）
  const requirementList = parseRequirementListCommand(trimmed);
  if (requirementList) return { name: "requirement-list", query: requirementList };
  // 任务池：/pool-new、/pool-temp、/pool-version、/pool-push、/pool-move、/version-list
  const poolCommand = parsePoolCommand(trimmed);
  if (poolCommand) return { name: "requirement-pool", command: poolCommand };
  // 阶段固定 @ 人：/stage-owners 开发中 @张三 @李四
  const stageOwnerCommand = parseStageOwnerCommand(trimmed);
  if (stageOwnerCommand) return { name: "stage-owners", command: stageOwnerCommand };
  const configMatch = trimmed.match(/^\/config(?:\s+(.+))?$/s);
  if (configMatch) {
    const rest = (configMatch[1] || "").trim();
    if (!rest) return { name: "config" };
    const parts = rest.split(/\s+/);
    if (parts[0] === "clear") {
      return { name: "config", clearTarget: parts[1] || "all" };
    }
    const key = parts[0];
    const value = rest.slice(key.length).trim();
    return { name: "config", key, value: value || undefined };
  }
  return undefined;
}

export function getCommandList(): string {
  return [
    "【桥接命令】由桥接直接处理",
    "/new — 新建会话",
    "/resume — 恢复历史会话（卡片选择）",
    "/rename <名称> — 给当前会话起一个简短名字",
    "/model — 切换模型",
    "/thinking — 调整当前会话的思考强度",
    "/workspace [path] — 切换工作区",
    "/status — 查看当前模型、思考强度、目录和状态",
    "/mcp — 查看 MCP 配置与连通状态",
    "/stop — 停止当前生成",
    "/compact [压缩重点] — 压缩当前会话的模型上下文（完整历史保留；正在生成时请先 /stop；仅私聊）",
    "/delivery — 设置「正在生成时又收到新消息」怎么处理（排队 / 立即打断，仅私聊）",
    "/sched — 定时任务：到点让 Pi 跑一轮并把结果发回会话（面板 / 新建 / 一句话建任务）",
    "/approvals — 待我审批的单子（卡片里直接同意/拒绝）",
    "/search <关键词> — 搜你可见的消息（片段/会话/链接/时间，可翻页；仅私聊、仅本人，首次需授权）",
    "/setup — 工作区配置体检：配置/权限/审批定义/指令注册/连接健康，一张卡给修复指引（仅私聊）",
    "/setup wizard — 引导式配置向导：开始/恢复，人类步骤给深链+探针，agent 步骤自动跑（仅私聊、仅发起人）",
    "/setup done — 复检当前人类步骤，探针通过才前进；/setup create → /setup confirm-create 走 Path A 建定义",
    "/setup code <approval_code> — Path B：控制台建好定义后交 code；/setup skip-token 跳过可选加固；/setup reset 重置向导",
    "/meeting — 会议机器人：join <会议号> / leave / say <文本> / status / events（仅私聊、仅发起人；入离会能力灰度中，未开通回指引卡）",
    "/restart — 重启桥接进程，加载最新代码（保留会话上下文；/restart force 强制中止在跑的回复）",
    "/config — 查看/修改运行时配置（群触发、流式等）",
    "/config <key> <value> — 设置白名单配置并立即生效",
    "/config clear [key|all] — 清除 runtime overrides",
    "/commands — 显示命令列表",
    "",
    "【需求清单（仅私聊）】",
    "/req-analysis — 分析中的需求清单",
    "/req-dev — 开发中的需求清单",
    "/req-test — 测试中的需求清单",
    "/req-release — 待发布的需求清单",
    "/req-by <姓名> — 按需求提出人列进行中需求",
    "",
    "【任务池：只保留 /pool 面板】",
    "/pool — 任务池按钮面板：任务（建 / 看 / 改 / 换池 / 归集 / 推进 / 同步）、版本、任务集、设置（阶段 @ 人）",
    "/set [任务集] — 把会话里的需求草稿直接加入任务集（弹卡，任务名与集已预填；带了集名就以它为准）",
    "旧命令（/pool-new、/pool-push、/collection-new、/version-new、/stage-owners 等）仍可手打，但已不在斜杠面板展示。",
    "",
    "【Pi 流程命令】交回 Pi 执行（仅 Pi runtime，见 .pi/extensions/knowledge-flow）",
    "/learn [反馈原文] — 把反馈落成 .pi/ 下的规范改动（无参数则复盘本会话）",
    "/deploy-test [端名] — 测试环境部署（rust_server / quasar / quasar_h5 / quasar-offical-web / senlan-official-web）",
    "",
    "【透传给模型】/req、/kb、/test 在飞书里不派发命令处理，斜杠文本原样交给模型——直接说需求即可。",
  ].join("\n");
}

/**
 * 「谁提的」标记：桥接把本条消息的发送者身份作为**固定首行**注入 prompt。
 *
 * 用途：`/req 新` 建需求时把 open_id 落进 `manifest.json` 的 `requester`（提出人），
 * 否则需求池里的需求事后完全查不出是谁提的（见 `.pi/extensions/knowledge-flow/index.ts`
 * 的 `kb_need_create` 与 `prompts/需求-命名.md` 第 1 步）。
 *
 * 口径：群聊里这个 open_id 只是**本条消息的发送者**（同一需求可能多人接话），
 * 不等于「需求提出人」——流程侧按「拿不到就写未记录、不许猜」处理。
 * 缺字段时用「未知」占位，但标记行**必须始终存在且形状不变**（流程靠它做字符串匹配）。
 */
export function buildRequesterMarker(openId?: string, chatType?: string, name?: string): string {
  const id = openId?.trim() || "未知";
  const type = chatType?.trim() || "未知";
  const who = name?.trim();
  // name 追加在最后：`[飞书提出人] open_id=` 这个前缀形状保持不变，
  // 流程侧（需求-命名 / 需求-分析 / 需求-开发）靠它原样读 open_id，加个尾巴不影响。
  // 查不到姓名时完全退回旧形状（见 user-name.ts：缺 contact 字段权限就会查不到）。
  return who
    ? `[飞书提出人] open_id=${id} chat_type=${type} name=${who}`
    : `[飞书提出人] open_id=${id} chat_type=${type}`;
}

/** 合并用户文本与引用父消息，供 agent 调查告警卡片等场景 */
export function buildPromptWithQuote(userText: string, quoted?: { msgType: string; text: string } | null): string {
  if (!quoted?.text?.trim()) return userText;
  // 引用块**只带正文**，不带引用消息的发送者：否则「提出人」会被引用者身份污染
  // （引用别人的话去提需求，会被记成那个人的需求）。
  const blocks = [
    "[Quoted message]",
    `type: ${quoted.msgType}`,
    "---",
    quoted.text.trim(),
    "---",
    "[User]",
    userText || "(no text)",
  ];
  return blocks.join("\n");
}

function resolvePostBody(post: unknown): PostBody | undefined {
  if (isPostBody(post)) return post;
  if (!post || typeof post !== "object" || Array.isArray(post)) return undefined;

  const record = post as Record<string, unknown>;
  const candidates = [record.zh_cn, record.en_us, ...Object.values(record)];
  return candidates.find(isPostBody);
}

function isPostBody(value: unknown): value is PostBody {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.content);
}

function extractPostText(node: unknown, attachments: FeishuAttachment[]): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map((item) => extractPostText(item, attachments)).join("");

  const obj = node as Record<string, unknown>;
  const tag = typeof obj.tag === "string" ? obj.tag : undefined;

  if ((tag === "img" || tag === "image") && typeof obj.image_key === "string" && obj.image_key) {
    attachments.push({ kind: "image", fileKey: obj.image_key });
    return "";
  }

  if (tag === "at") {
    // @ 人占位：不保留名字，避免给模型引入无意义噪音
    return "";
  }

  // 有序列表 / 无序列表：飞书 post 常见 tag，避免 #4 空解析
  if (tag === "ol" || tag === "ul" || tag === "li") {
    return Object.values(obj)
      .map((item) => extractPostText(item, attachments))
      .join(tag === "li" ? "\n" : "");
  }

  if ((tag === "text" || tag === "a") && typeof obj.text === "string") {
    return obj.text;
  }

  if (typeof obj.text === "string") return obj.text;

  return Object.values(obj)
    .map((item) => extractPostText(item, attachments))
    .join("");
}

function collectAttachments(value: unknown, attachments: FeishuAttachment[]) {
  const seen = new Set(attachments.map((item) => `${item.kind}:${item.fileKey}`));
  walk(value);

  function add(attachment: FeishuAttachment) {
    const key = `${attachment.kind}:${attachment.fileKey}`;
    if (seen.has(key)) return;
    seen.add(key);
    attachments.push(attachment);
  }

  function walk(node: unknown) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    const obj = node as Record<string, unknown>;
    if (typeof obj.image_key === "string" && obj.image_key) {
      add({ kind: "image", fileKey: obj.image_key });
    }
    if (typeof obj.file_key === "string" && obj.file_key) {
      add({
        kind: "file",
        fileKey: obj.file_key,
        fileName: typeof obj.file_name === "string" ? obj.file_name : undefined,
      });
    }

    for (const item of Object.values(obj)) walk(item);
  }
}
