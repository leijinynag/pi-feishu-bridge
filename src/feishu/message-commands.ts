/**
 * 斜杠命令处理（从 message-handler.ts 拆出来，2026-12-11）。
 *
 * 拆的原因只有一个：message-handler.ts 已到 540 行、越过 500 行硬上限，
 * 本轮还要往里加 `/set` 的新行为，按 Skill file-size 的要求「先拆再加」。
 * 本文件是**纯搬移**（`this.conversations` → 入参 `conversations` 等），不改任何行为。
 */
import { buildDeliveryCard, buildModelCard, buildResumeCard, buildThinkingCard } from "./cards.ts";
import { buildCompactFailureCard, buildCompactSuccessCard } from "./compact-cards.ts";
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import { handleConfigCommand } from "./config-command.ts";
import { buildMcpStatusReport } from "./mcp-status.ts";
import { buildRequirementListReply } from "./requirement-list.ts";
import { getCommandList, parseBotCommand } from "./messages.ts";
import { poolRootOf } from "./requirement-pool.ts";
import { renderPoolPanel, renderTaskListPanel } from "./pool-panel-actions.ts";
import type { PoolPanelPage } from "./pool-panel-types.ts";
import { sendCollectionIntakeCard } from "./pool-intent-actions.ts";
import { bindDraftCard } from "./pool-draft-route.ts";
import { isTopicMessage, sendCommandCard } from "./command-card.ts";
import { formatWsConnectionStatus } from "./ws-status.ts";
import type { ConversationRuntime, McpSessionStatus } from "./runtime.ts";
import type { FeishuBridgeStore } from "./bridge-store.ts";
import type { FeishuScheduleService } from "./schedule-service.ts";
import type { FeishuApprovalService } from "./approval-service.ts";
import type { FeishuSetupService } from "./setup-service.ts";
import type { FeishuMeetingService } from "./meeting-service.ts";
import type { FeishuSearchService } from "./search-service.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuMessage } from "./types.ts";

/** `/restart` 的宿主实现由 Pi 适配器注入（只有它知道 daemon 启动形状与扩展入口） */
export type RestartRequest = {
  trigger: { messageId: string; chatId: string };
  force?: boolean;
  hasActiveRun: boolean;
};

export type FeishuMessageHandlerHooks = {
  restart?: (request: RestartRequest) => Promise<{ ok: boolean; error?: string }>;
  /**
   * 交给模型之前的进程级前置门（当前只有「安装漂移」用它）。
   *
   * 放在 handle 里而不是包住 transport 回调：去重/认领、空消息、重复内容、斜杠命令都先跑完，
   * 只有真的要走模型的那一条才会碰到这里（否则群里的每条事件都能触发重启）。
   *
   * 返回值：undefined = 不管，继续原流程；`""` = 已处理，无需再回（如重启卡片已发）；
   * 其他字符串 = 已处理，把这段文字回复到原消息（同时把「收到」表情和去重标记收尾）。
   */
  beforePrompt?: (input: { msg: FeishuMessage; key: string }) => Promise<string | undefined>;
  /** 定时任务服务：/sched 命令交给它处理（卡片面板、新建、一句话建任务） */
  schedule?: FeishuScheduleService;
  /** 审批闭环服务：/approvals 命令查「待我审批」（卡片里直接同意/拒绝） */
  approvals?: FeishuApprovalService;
  /** 配置体检服务：/setup 命令跑体检并发汇总卡（仅私聊） */
  setup?: FeishuSetupService;
  /** 会议机器人服务：/meeting 命令入离会/发言/状态/事件（仅私聊、仅发起人，fail-closed） */
  meeting?: FeishuMeetingService;
  /** 消息搜索服务：/search 以本人用户身份搜可见消息（仅私聊、仅本人，首次需 OAuth 授权） */
  search?: FeishuSearchService;
};

/** 命令处理需要的能力（都是 message-handler 已有的字段，只做透传） */
export type CommandHandlerDeps = {
  conversations: ConversationRuntime;
  getTransport: () => FeishuTransport | undefined;
  hooks: FeishuMessageHandlerHooks;
  /** 预留：部分命令以后可能要读会话路由，目前未使用 */
  bridgeStore?: FeishuBridgeStore;
};

/**
 * 返回 true = 已处理（调用方不再把这条消息交给大模型）。
 * 没有需求池、解析不命中、发卡失败，一律返回 false 让原流程继续，绝不吞消息。
 */
export async function handleFeishuCommand(
  deps: CommandHandlerDeps,
  msg: FeishuMessage,
  key: string,
  text: string,
): Promise<boolean> {
  const { conversations, getTransport, hooks } = deps;
  const command = parseBotCommand(text);
  if (!command) return false;

  const transport = getTransport();
  if (!transport) return true;

  if (command.name === "new") {
    await conversations.newConversation(key, async (reply) => {
      await transport.replyText(msg.messageId, reply);
    }, { resetModel: true });
    return true;
  }

  if (command.name === "model") {
    const models = await conversations.getAvailableModels();
    if (!models.length) {
      await transport.replyText(msg.messageId, "当前没有可用模型。请先在 Pi 里完成模型登录或 API Key 配置。");
      return true;
    }
    const currentModel = await conversations.getSelectedModel(key);
    await transport.replyCard(msg.messageId, buildModelCard(key, models, currentModel));
    return true;
  }

  if (command.name === "thinking") {
    const [currentModel, thinking] = await Promise.all([
      conversations.getSelectedModel(key),
      conversations.getThinkingStatus(key),
    ]);
    await transport.replyCard(msg.messageId, buildThinkingCard(key, currentModel, thinking));
    return true;
  }

  if (command.name === "resume") {
    const page = await conversations.listResumeSessions(key, "current", 0);
    await transport.replyCard(msg.messageId, buildResumeCard(page));
    return true;
  }

  if (command.name === "rename") {
    if (!conversations.renameConversation) {
      await transport.replyText(msg.messageId, "当前运行时不支持重命名会话。");
      return true;
    }
    await conversations.renameConversation(key, command.title, async (reply) => {
      await transport.replyText(msg.messageId, reply);
    });
    return true;
  }

  if (command.name === "stop") {
    await conversations.stopConversation(key, async (reply) => {
      await transport.replyText(msg.messageId, reply);
    });
    return true;
  }

  if (command.name === "compact") {
    // 私聊门（fail-closed）：压缩会改变会话的模型上下文，群聊里任何人不得动全员共用的会话
    if (msg.chatType !== "p2p") {
      await transport.replyText(msg.messageId, "/compact 仅支持在与机器人的私聊中使用（压缩会改变会话上下文，不外溢到群）。");
      return true;
    }
    // 身份门（fail-closed）：拿不到发送者身份一律拒绝，与 /search、/meeting 同口径
    const sender = String(msg.senderOpenId ?? "").trim();
    if (!sender) {
      await transport.replyText(msg.messageId, "无法确认发送者身份，已拒绝执行（fail-closed）。");
      return true;
    }
    // owner 门（fail-closed）：私聊会话 key 必须就是发送者本人的 p2p key，
    // 只压本人会话；接线异常导致 key 与身份不一致时宁可拒绝，绝不压别人的会话
    if (key !== `p2p:${sender}`) {
      await transport.replyText(msg.messageId, "无法确认该会话属于你本人，已拒绝执行（fail-closed）。");
      return true;
    }
    // 空闲时才预告「正在压缩」：busy 会被 runtime 立即拒绝，不该先喊一嗓子再拒绝
    if (!conversations.getStatus(key).hasActiveRun) {
      await transport.replyText(msg.messageId, "⏳ 正在压缩会话上下文（Pi 调模型生成总结，可能需要几十秒）…");
    }
    const result = await conversations.compactConversation(key, command.instructions);
    if (result.status === "compacted") {
      await transport.replyCard(msg.messageId, buildCompactSuccessCard(result));
    } else if (result.status === "failed") {
      await transport.replyCard(msg.messageId, buildCompactFailureCard(result.message));
    } else {
      // busy / no_session / nothing：预期内结局，直接回可读原因（与 /stop、/resume 同口径）
      await transport.replyText(msg.messageId, result.message);
    }
    return true;
  }

  if (command.name === "workspace") {
    await conversations.switchWorkspace(key, command.path, async (reply) => {
      await transport.replyText(msg.messageId, reply);
    });
    return true;
  }

  if (command.name === "status") {
    const st = conversations.getStatus(key);
    const ctx = await conversations.getContextStatus(key);
    const model = await conversations.getActualModel(key);
    const thinking = await conversations.getThinkingStatus(key);
    const formatTokens = (n: number) => {
      if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
      if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
      return `${n}`;
    };
    const ctxLine = ctx && ctx.tokens !== null && ctx.contextWindow
      ? `${(ctx.percent ?? 0).toFixed(1)}% / ${formatTokens(ctx.contextWindow)} (↑${formatTokens(ctx.tokens ?? 0)} tokens)`
      : "暂无数据（发送一条消息后才会显示）";
    const stateLine = st.hasActiveRun
      ? (st.activeStopped ? "⏹ 已停止" : "🟢 正在生成回复")
      : "⚪ 空闲";
    // WS 连接健康度：旧版假 transport 没有该方法，可选调用兼容
    const wsLine = formatWsConnectionStatus(transport.getWsConnectionStatus?.());
    await transport.replyText(
      msg.messageId,
      [
        "📊 当前状态",
        "",
        `状态: ${stateLine}`,
        `连接: ${wsLine}`,
        `目录: ${st.cwd}`,
        `模型: ${model}`,
        `thinking: ${thinking.available ? thinking.currentLevel || "(unknown)" : "(unavailable)"}`,
        `上下文: ${ctxLine}`,
      ].join("\n"),
    );
    return true;
  }

  if (command.name === "mcp") {
    // 私聊门（fail-closed）：报告含配置路径与会话状态，群聊里发会暴露给全群（与 /setup 同口径）
    if (msg.chatType !== "p2p") {
      await transport.replyText(msg.messageId, "/mcp 仅支持在与机器人的私聊中使用（报告含配置路径与会话状态）。");
      return true;
    }
    // 身份门（fail-closed）：拿不到发送者身份一律拒绝，与 /compact、/search 同口径
    const sender = String(msg.senderOpenId ?? "").trim();
    if (!sender) {
      await transport.replyText(msg.messageId, "无法确认发送者身份，已拒绝执行（fail-closed）。");
      return true;
    }
    // owner 门（fail-closed）：只查本人会话的工作区配置，接线异常导致 key 与身份不一致时宁可拒绝
    if (key !== `p2p:${sender}`) {
      await transport.replyText(msg.messageId, "无法确认该会话属于你本人，已拒绝执行（fail-closed）。");
      return true;
    }
    // 与 /status 共用工作区，读取同一个 key 的快照，禁止为查询新建会话或访问服务。
    const workspaceCwd = conversations.getStatus(key).cwd;
    let snapshot: McpSessionStatus | undefined;
    try {
      snapshot = conversations.getMcpStatus?.(key);
    } catch {
      debugLog("feishu.mcp.snapshot_unavailable", { fallback: "config" });
    }
    const report = await buildMcpStatusReport(workspaceCwd, snapshot);
    await transport.replyText(msg.messageId, report);
    return true;
  }

  if (command.name === "requirement-list") {
    // 需求池只在私聊可查：群聊里回清单会给全群刷屏，且清单里可能含未公开需求
    if (msg.chatType !== "p2p") {
      await transport.replyText(msg.messageId, "该命令仅在私聊可用。");
      return true;
    }
    // 需求池挂在会话当前工作区下，cwd 与 /status 同源
    const { cwd } = conversations.getStatus(key);
    await transport.replyText(msg.messageId, buildRequirementListReply(cwd, command.query));
    return true;
  }

  // 绑定出站卡片而非触发命令的消息。原地翻页不会更换消息 ID。
  const sendPoolPanel = async (card: object, cwd: string) => {
    const sessionId = await conversations.getSessionId?.(key);
    const messageId = await sendCommandCard({ transport, msg, card });
    if (sessionId) bindDraftCard(conversations, messageId, { key, cwd, sessionId, chatId: msg.chatId });
  };

  if (command.name === "stage-owners") {
    // 2026-12-03 起并入 /pool 面板「设置页」：选阶段 + 填姓名绑定，另有「解绑阶段 @ 人」。
    // 面板里不依赖 @ 语法，直接填姓名（后端去可见成员里反查 open_id），比群里 @ 更好用。
    const { cwd } = conversations.getStatus(key);
    const root = poolRootOf(cwd);
    if (!root) {
      await transport.replyText(msg.messageId, "当前工作区下没有 知识库/需求池，无法打开任务池面板。");
      return true;
    }
    // 话题群里必须回复原消息，否则面板掉到群主消息流、话题详情里看不到
    await sendPoolPanel(renderPoolPanel(root, {
      cwd,
      page: "settings",
      notice: {
        level: "info",
        content:
          "`/stage-owners` 已并入 /pool 面板的「设置」页：「阶段固定 @ 人」绑定、「解绑阶段 @ 人」解除，不用再记命令。",
      },
    }), cwd);
    return true;
  }

  if (command.name === "requirement-pool") {
    const { cwd } = conversations.getStatus(key);
    const root = poolRootOf(cwd);
    if (!root) {
      await transport.replyText(msg.messageId, "当前工作区下没有 知识库/需求池，无法打开任务池面板。");
      return true;
    }

    // /pool：发按钮面板。统计现算，卡片本身不读盘；
    // 首屏直接把「全部任务」清单带出来（用户要求：打开面板不仅展开任务二级菜单，还要自动查全部任务）
    if (command.command.kind === "panel") {
      await sendPoolPanel(renderTaskListPanel(root, { cwd }), cwd);
      return true;
    }

    // `/set [任务集]`：草稿直接入任务集（集选错会建错群，所以先弹预填卡确认）
    if (command.command.kind === "draft-set") {
      const hint = command.command.collection;
      await sendCollectionIntakeCard({
        conversations,
        key,
        transport,
        chatId: msg.chatId,
        messageId: msg.messageId,
        cwd,
        chatType: msg.chatType,
        topic: isTopicMessage(msg),
        ...(hint ? { collectionHint: hint } : {}),
      });
      return true;
    }

    // 2026-12-03 起任务池只剩 /pool 一个入口：其余命令全部并入面板分页。
    // 旧命令不静默丢弃 —— 回一张面板卡（带「已并入」提示并跳到对应页），
    // 否则用户敲完命令一片安静，会以为机器人没听见。
    // 从原文里取回用户敲的命令名（只在提示里用，取不到就写成 /pool 自己）
    const typed = (/\/[A-Za-z][A-Za-z0-9-]*/.exec(msg.content ?? "") || ["/pool"])[0];
    const page: PoolPanelPage = command.command.kind.startsWith("version-")
      ? "versions"
      : command.command.kind.startsWith("collection-")
        ? "collections"
        : "tasks";
    debugLog("feishu.pool.legacy_command", { command: typed, kind: command.command.kind });
    await sendPoolPanel(renderPoolPanel(root, {
      cwd,
      page,
      notice: {
        level: "info",
        content: `\`${typed}\` 已并入 /pool 面板：看清单、建任务、改说明、撤销推进、换池、归集、版本与任务集操作都在面板按钮里，不用再记命令。`,
      },
    }), cwd);
    return true;
  }

  if (command.name === "delivery") {
    // 该配置是全局的（runtime-overrides.json），群聊里改会连带影响所有人，所以限私聊
    if (msg.chatType !== "p2p") {
      await transport.replyText(
        msg.messageId,
        "为避免群聊成员改到所有人的消息处理方式，/delivery 仅支持在与机器人的私聊中使用。",
      );
      return true;
    }
    await transport.replyCard(msg.messageId, buildDeliveryCard(loadConfig()?.messageDelivery));
    return true;
  }

  if (command.name === "restart") {
    // 重启会把当前连接掐断、所有会话的卡片收尾，群聊里手滑一次就影响全员
    if (msg.chatType !== "p2p") {
      await transport.replyText(
        msg.messageId,
        "为避免群聊成员重启服务影响所有人，/restart 仅支持在与机器人的私聊中使用。",
      );
      return true;
    }
    const restart = hooks.restart;
    if (!restart) {
      await transport.replyText(msg.messageId, "当前运行方式不支持在聊天里重启。请在 Pi 终端执行 `/feishu restart`。");
      return true;
    }
    const status = conversations.getStatus(key);
    if (status.hasActiveRun && command.force) {
      await conversations.stopConversation(key, async (reply) => {
        await transport.replyText(msg.messageId, reply);
      });
    }
    const result = await restart({
      trigger: { messageId: msg.messageId, chatId: msg.chatId },
      force: command.force,
      hasActiveRun: status.hasActiveRun && !command.force,
    });
    if (!result.ok) {
      await transport.replyText(msg.messageId, `❌ 无法重启：${result.error || "未知原因"}`);
    }
    return true;
  }

  if (command.name === "sched") {
    const schedule = hooks.schedule;
    if (!schedule) {
      await transport.replyText(msg.messageId, "定时任务未启用（当前运行方式没有挂载调度器）。");
      return true;
    }
    await schedule.handleCommand(msg, command.args);
    return true;
  }

  if (command.name === "approvals") {
    const approvals = hooks.approvals;
    if (!approvals) {
      await transport.replyText(msg.messageId, "审批闭环未启用（当前运行方式没有挂载审批服务）。");
      return true;
    }
    // 待办列表是个人数据：群聊里发会暴露给全群，只在私聊可用
    if (msg.chatType !== "p2p") {
      await transport.replyText(msg.messageId, "/approvals 仅支持在与机器人的私聊中使用（待办列表是个人数据）。");
      return true;
    }
    await transport.replyCard(msg.messageId, await approvals.pendingListCard(msg.senderOpenId));
    return true;
  }

  if (command.name === "search") {
    const search = hooks.search;
    if (!search) {
      await transport.replyText(msg.messageId, "消息搜索未启用（当前运行方式没有挂载搜索服务）。");
      return true;
    }
    // 搜索结果是个人数据：群聊里发会暴露给全群，只在私聊可用（service 层另有 fail-closed 复核）
    if (msg.chatType !== "p2p") {
      await transport.replyText(msg.messageId, "/search 仅支持在与机器人的私聊中使用（搜索结果是个人数据）。");
      return true;
    }
    const result = await search.handleCommand(msg, { query: command.query });
    if (typeof result === "string") await transport.replyText(msg.messageId, result);
    else await transport.replyCard(msg.messageId, result);
    return true;
  }

  if (command.name === "setup") {
    const setup = hooks.setup;
    if (!setup) {
      await transport.replyText(msg.messageId, "配置体检未启用（当前运行方式没有挂载体检服务）。");
      return true;
    }
    // 体检报告含配置与权限细节，只在私聊可用（卡片按钮另有服务端私聊门，fail-closed）
    if (msg.chatType !== "p2p") {
      await transport.replyText(msg.messageId, "/setup 仅支持在与机器人的私聊中使用（体检报告含配置与权限细节）。");
      return true;
    }
    // 裸 /setup = 体检卡；/setup <子命令> = 引导向导（owner 门在向导服务里，fail-closed）
    const result = await setup.handleCommand(msg, command.wizard);
    if (typeof result === "string") await transport.replyText(msg.messageId, result);
    else await transport.replyCard(msg.messageId, result);
    return true;
  }

  if (command.name === "meeting") {
    const meeting = hooks.meeting;
    if (!meeting) {
      await transport.replyText(msg.messageId, "会议机器人未启用（当前运行方式没有挂载会议服务）。");
      return true;
    }
    // 私聊门 + owner 门都在 meeting-service 里 fail-closed（纵深防御，不信任命令侧）
    await meeting.handleCommand(msg, command.args);
    return true;
  }

  if (command.name === "commands") {
    await transport.replyText(msg.messageId, `可用命令：\n${getCommandList()}`);
    return true;
  }

  if (command.name === "config") {
    await handleConfigCommand({ msg, transport, command });
    return true;
  }

  return false;
}
