/** 组装飞书业务服务和回传通道；每次发送都读取当前连接，不能捕获启动前的空值。 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CONFIG_PI_PATH, loadConfig } from "../../feishu/config.ts";
import type { FeishuBridgeStore } from "../../feishu/bridge-store.ts";
import type { FeishuTransport } from "../../feishu/transport.ts";
import type { PiConversationRuntime } from "./PiConversationRuntime.ts";
import { terminateLauncherParent } from "./pi-daemon.ts";
import { requestRestart, type RestartTrigger } from "../../feishu/restart.ts";
import { debugLog } from "../../feishu/debug.ts";
import { FEISHU_UI_NOTIFY_EVENT, setFeishuUiNotifySink, type FeishuUiNotifyPayload } from "../../feishu/ui-notify.ts";
import { detectInstallDrift, type InstallDrift } from "../../feishu/install-watch.ts";
import { createInstallDriftGuard } from "../../feishu/install-drift-guard.ts";
import { FeishuMessageHandler } from "../../feishu/message-handler.ts";
import { FeishuScheduleService } from "../../feishu/schedule-service.ts";
import { FeishuApprovalService } from "../../feishu/approval-service.ts";
import { FeishuSetupService } from "../../feishu/setup-service.ts";
import { FeishuSetupWizardService } from "../../feishu/setup-wizard-service.ts";
import { SetupWizardStore } from "../../feishu/setup-wizard-store.ts";
import { FeishuSearchService } from "../../feishu/search-service.ts";
import { SearchStore } from "../../feishu/search-store.ts";
import { FeishuScheduler } from "../../feishu/scheduler.ts";
import { ScheduleStore } from "../../feishu/schedule-store.ts";
import { FeishuMeetingService } from "../../feishu/meeting-service.ts";
import { MeetingStore } from "../../feishu/meeting-store.ts";
import { createSdkMeetingVcApi } from "../../feishu/meeting-api.ts";
import { LearnApprovalClient } from "../../feishu/learn-approval.ts";
import { markStageNoticed, planStageNotice } from "../../feishu/stage-notice.ts";
import { ReplyCard, resolveCardTarget } from "../../feishu/reply-card.ts";

export function createFeishuServices(
  pi: ExtensionAPI,
  extensionEntry: string,
  conversations: PiConversationRuntime,
  bridgeStore: FeishuBridgeStore,
  getTransport: () => FeishuTransport | undefined,
) {
  const scheduleStore = new ScheduleStore();
  const scheduler = new FeishuScheduler({
    store: scheduleStore,
    conversations,
    getTransport,
    getBridgeStore: () => bridgeStore,
  });
  const scheduleService = new FeishuScheduleService({
    store: scheduleStore,
    scheduler,
    getTransport,
  });
  // 审批闭环：同意/拒绝/催办/撤回卡片 + 状态推送（轮询兜底）+ 缺配置/缺权限引导卡
  const approvalService = new FeishuApprovalService({
    getTransport,
    getConfig: () => loadConfig(),
    configPath: CONFIG_PI_PATH,
  });
  // 配置体检（/setup）：新工作区的配置/权限/审批/指令注册/连接健康诊断 + 引导卡片
  // 引导向导（/setup wizard 等子命令）：阶段状态机落盘，重启可恢复；owner+私聊门 fail-closed
  const setupWizardService = new FeishuSetupWizardService({
    getTransport,
    getConfig: () => loadConfig(),
    configPath: CONFIG_PI_PATH,
    store: new SetupWizardStore(),
  });
  const setupService = new FeishuSetupService({
    getTransport,
    getConfig: () => loadConfig(),
    configPath: CONFIG_PI_PATH,
    wizard: setupWizardService,
  });
  // 会议机器人（/meeting）：入离会/发言/状态/事件。入离会能力灰度中，未开通 vc 权限时
  // 各命令回「去授权/申请开通」指引卡（fail-closed）；状态落盘 meeting.pi.json，重启可恢复。
  const meetingVcApi = createSdkMeetingVcApi(() => loadConfig());
  const meetingService = new FeishuMeetingService({
    getTransport,
    getConfig: () => loadConfig(),
    getVcApi: () => (loadConfig()?.appId ? meetingVcApi : undefined),
    store: new MeetingStore(),
  });
  // 消息搜索（/search）：以本人 user_access_token 搜可见消息；OAuth 授权 + 令牌生命周期 + owner/私聊门 fail-closed
  const searchService = new FeishuSearchService({
    getTransport,
    getConfig: () => loadConfig(),
    store: new SearchStore(),
  });
  /**
   * 进程仍在旧 release 上跑（pi 已升级、旧目录被删）时，懒加载的 bundle chunk 会 import 失败，
   * 表现为模型调用报错、飞书侧只剩 "No response."（2026-12-12 事故）。
   *
   * 判定在 install-watch（比版本号），动作在 install-drift-guard（不抢正在生成的回复、
   * 每进程只触发一次、失败可重试）。这里只做两件事：给探测加 60s 缓存、把重启接到
   * `/restart` 同一套票据 + worker 机制上。
   */
  const INSTALL_DRIFT_TTL_MS = 60_000;
  let installDriftProbe: { at: number; drift: InstallDrift } | undefined;

  function probeInstallDrift(): InstallDrift {
    const now = Date.now();
    if (installDriftProbe && now - installDriftProbe.at < INSTALL_DRIFT_TTL_MS) return installDriftProbe.drift;
    const drift = detectInstallDrift();
    installDriftProbe = { at: now, drift };
    return drift;
  }

  const guardInstallDrift = createInstallDriftGuard({
    probe: probeInstallDrift,
    isDaemon: () => process.env.PI_FEISHU_DAEMON === "1",
    hasAnyActiveRun: () => conversations.hasAnyActiveRun?.() ?? false,
    restart: async ({ messageId, chatId, hasActiveRun }) => {
      const activeTransport = getTransport();
      if (!activeTransport) return { ok: false, error: "飞书连接未就绪。" };
      const result = await requestRestart({
        transport: activeTransport,
        trigger: { messageId, chatId },
        extensionPath: extensionEntry,
        cwd: process.cwd(),
        hasActiveRun,
        force: false,
      });
      return result.ok ? { ok: true } : { ok: false, error: result.error };
    },
    shutdown: () => {
      terminateLauncherParent();
      process.kill(process.pid, "SIGTERM");
    },
    debug: (event, payload) => debugLog(event, payload),
  });
  const messageHandler = new FeishuMessageHandler(conversations, getTransport, bridgeStore, {
    /**
     * 进程级前置门：daemon 还跑在被替换掉的 Pi release 上时，先告知用户并用 `/restart`
     * 的票据机制换新代码。放在去重/命令过滤之后、调模型之前（见 message-handler）。
     */
    beforePrompt: async ({ msg }) => guardInstallDrift(msg),
    // /sched：定时任务的建/改/删/跑全在飞书里完成
    schedule: scheduleService,
    // /approvals：待我审批的单子（卡片里直接同意/拒绝，安全校验同审批卡）
    approvals: approvalService,
    // /setup：配置体检汇总卡（仅私聊；卡片按钮另有服务端私聊门）
    setup: setupService,
    // /meeting：会议机器人（仅私聊、仅发起人；私聊门+owner 门在 service 里 fail-closed）
    meeting: meetingService,
    // /search：以本人用户身份搜可见消息（仅私聊、仅本人；首次需 OAuth 授权）
    search: searchService,
    /**
     * 飞书里 `/restart`：换一份新代码继续跑，会话上下文不丢。
     *
     * 只在 daemon 里允许 —— TUI 里重启桥接是 `/feishu restart`，那条路径完全在进程内，
     * 走这里反而会把用户的交互式会话一起杀掉。
     */
    restart: async (request) => {
      const activeTransport = getTransport();
      if (!activeTransport) return { ok: false, error: "飞书连接未就绪，无法重启。" };
      if (process.env.PI_FEISHU_DAEMON !== "1") {
        return { ok: false, error: "当前 Pi 不是桥接 daemon。在 Pi 终端里请用 `/feishu restart`。" };
      }
      const trigger: RestartTrigger = request.trigger;
      const result = await requestRestart({
        transport: activeTransport,
        trigger,
        extensionPath: extensionEntry,
        cwd: process.cwd(),
        hasActiveRun: request.hasActiveRun,
        force: request.force,
      });
      if (!result.ok) return result;
      // 卡片已发出、worker 已在等我们死：留 1.2s 让消息落库，然后**发 SIGTERM 给自己**而不是
      // 直接 process.exit —— 只有信号路径会经过 installExitFlush()，把别的会话在跑的「回复中」
      // 卡片统一收尾；直接 exit 会让那些卡永久停在「正在回复…」（2026-10-14 事故同因）。
      // launcher 一起收，否则 `bash -lc 'tail -f /dev/null | exec pi …'` 的壳会残留。
      setTimeout(() => {
        terminateLauncherParent();
        process.kill(process.pid, "SIGTERM");
      }, 1200);
      return result;
    },
  });

  // 扩展 UI 输出回传：knowledge-flow 等 Pi 扩展的 ctx.ui.notify 走这里回到飞书会话。
  // 以进程级 sink 为准：每个飞书会话各自的 DefaultResourceLoader 有独立的 pi.events 总线，
  // 而 notify 发生在会话内的扩展实例上（详见 ui-notify.ts 的说明）。
  setFeishuUiNotifySink((payload) => conversations.pushUiNotify(payload));
  // 选择题卡片发送器：模型调 feishu_ask 时，把卡片发到该会话。
  // 走 resolveCardTarget：普通会话平铺（避免与回答卡归成同一个回复簇、把先到的卡挤掉），
  // 话题群/回复链必须 reply（create 会另开一个话题）。
  conversations.setAskSender(async (key, card) => {
    const activeTransport = getTransport();
    if (!activeTransport) throw new Error("飞书连接未启动");
    const route = bridgeStore.getRoute(key);
    if (!route) throw new Error("找不到该会话的路由");
    const target = resolveCardTarget(route);
    // 返回卡片消息 ID：超时后要拿它 patch 同一张卡
    if ("chatId" in target && target.chatId) return activeTransport.createCard(target.chatId, card);
    if (!route.lastMessageId) throw new Error("找不到该会话最近的消息");
    return activeTransport.replyCard(route.lastMessageId, card);
  });
  // 超时后把提问卡片原地刷成「已超时」，避免留一张还能点、点了没反应的僵尸卡
  conversations.setAskCardUpdater(async (messageId, card) => {
    const activeTransport = getTransport();
    if (!activeTransport) throw new Error("飞书连接未启动");
    await activeTransport.updateCard(messageId, card);
  });
  // 父轮结束后的「后台子任务」状态卡：同一张卡原地更新，单写者由 SubagentStatusCardController 管
  conversations.setSubagentStatusCardOps({
    openCard: async (key, card) => {
      const activeTransport = getTransport();
      if (!activeTransport) {
        debugLog("feishu.subagent.card_no_transport", { key });
        return undefined;
      }
      const route = bridgeStore.getRoute(key);
      if (!route) {
        debugLog("feishu.subagent.card_no_route", { key });
        return undefined;
      }
      const target = resolveCardTarget(route);
      if ("chatId" in target && target.chatId) return activeTransport.createCard(target.chatId, card);
      if (!route.lastMessageId) {
        debugLog("feishu.subagent.card_no_anchor", { key });
        return undefined;
      }
      return activeTransport.replyCard(route.lastMessageId, card);
    },
    updateCard: async (messageId, card) => {
      const activeTransport = getTransport();
      if (!activeTransport) return;
      await activeTransport.updateCard(messageId, card);
    },
  });
  // 阶段「提前 @」：分析完成/开发完成那一刻由模型调 feishu_stage_notify 主动发，
  // 不等桥接那轮 5 分钟的目录轮询（轮询只能看到「已经进阶段了」，那时活儿已经开始了）。
  // 发送成功才记本地运行态状态里的 noticed_stages；发失败不记，下次进阶段那条播报照旧 @ 人，不会漏通知。
  conversations.setStageNoticeSender(async (_key, needId, stage, note) => {
    const activeTransport = getTransport();
    if (!activeTransport) return { ok: false, message: "飞书连接未启动，跳过阶段 @，继续原流程。" };
    const plan = planStageNotice({ cwd: process.cwd(), needId, stage, note });
    if (!plan.ok) {
      return { ok: false, message: `${plan.reason ?? "规划失败"}（跳过阶段 @，继续原流程）` };
    }
    if (!plan.chatId || !plan.text || !plan.needDir) {
      return { ok: false, message: "阶段 @ 规划结果不完整（缺群或文案），跳过阶段 @，继续原流程。" };
    }
    await activeTransport.sendText(plan.chatId, plan.text);
    if (!markStageNoticed(plan.needDir, stage)) {
      debugLog("feishu.stage_notice.mark_missing", { needId, stage, needDir: plan.needDir });
    }
    return { ok: true, message: `已在需求群提前 @ 「${stage}」责任人（进阶段那条播报将不再重复 @ 同一人）。` };
  });
  // 外部唤醒轮的兜底卡：异步子 agent 跑完 / 后台任务回传会唤醒会话再跑一轮，
  // 那一轮没有 prompt 调用方（不收消息、不返回值），这里给它开一张流式卡片，
  // 否则结果只停在进程里，用户永远等不到通知。
  conversations.setExternalCardOpener(async (key, meta) => {
    const activeTransport = getTransport();
    if (!activeTransport) {
      debugLog("feishu.external_card.no_transport", { key, reason: meta.reason });
      return undefined;
    }
    const route = bridgeStore.getRoute(key);
    if (!route) {
      debugLog("feishu.external_card.no_route", { key, reason: meta.reason });
      return undefined;
    }
    const cfg = loadConfig();
    const useStreaming = cfg?.streamingReply !== false;
    const card = new ReplyCard(key, resolveCardTarget(route), activeTransport, {
      enabled: useStreaming,
      printFrequencyMs: cfg?.streamPrintFrequencyMs,
      printStep: cfg?.streamPrintStep,
      pushIntervalMs: cfg?.streamPushIntervalMs,
    });
    // 标题标明是后台回传：用户很容易把它当成「对某句话的回复」，说清来源
    card.setTitle("🔔 后台任务回传");
    await card.start();
    debugLog("feishu.external_card.open", { key, reason: meta.reason, streaming: useStreaming });
    return card;
  });
  // 进化审批：把 /learn 的落地变成一道必须过的飞书审批。
  // 审批单的审批人、表单结构在飞书审批定义里；这里只负责拿配置与发起人。
  // 提交与查询拆开：提交只建单、立即返回实例号，绝不在一次工具调用里等审批人。
  const buildLearnApprovalClient = (): LearnApprovalClient => {
    const activeTransport = getTransport();
    if (!activeTransport) throw new Error("飞书连接未启动，无法发起审批");
    const approval = loadConfig()?.learnApproval;
    if (!approval) {
      throw new Error(
        "未配置进化审批：请在飞书审批后台建一个带「多行文本」控件的审批，"
        + `再把它的 approval_code 写进 ${CONFIG_PI_PATH} 的 learnApproval.approvalCode`,
      );
    }
    return new LearnApprovalClient({
      api: { request: (args) => activeTransport.requestApi(args) },
      config: approval,
      log: (event, data) => debugLog(event, (data ?? {}) as Record<string, unknown>),
    });
  };

  // 【提交】只建单：发起人取自该会话最近一条消息的发送者（审批单里要显示是谁要进化）
  // 建单成功 → 发审批卡到发起会话（同意/拒绝/催办/撤回）；失败 → 发配置引导卡/授权卡，
  // 而不是只回一段文本（owner 要求：机器人帮配置，缺权限发卡片确认授权）。
  conversations.setLearnApprovalSubmitter(async (key, body) => {
    const route = bridgeStore.getRoute(key);
    try {
      const client = buildLearnApprovalClient();
      const senderOpenId = route?.senderOpenId;
      if (!senderOpenId) throw new Error("拿不到该会话的发送人 open_id，无法发起审批");
      const result = await client.create({ body, applicantOpenId: senderOpenId });
      if (result.ok && result.instanceCode && route?.chatId) {
        await approvalService.trackCreated({
          instanceCode: result.instanceCode,
          chatId: route.chatId,
          applicantOpenId: senderOpenId,
          body,
        });
      } else if (!result.ok && route?.chatId) {
        await approvalService.handleSubmitFailure(route.chatId, { detail: result.detail ?? "未知原因", code: result.code });
      }
      return result;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (route?.chatId) {
        await approvalService.handleSubmitFailure(route.chatId, { detail }).catch(() => undefined);
      }
      throw error;
    }
  });

  // 【查询】按实例号查一次状态：给「超时 / 被打断后用同一张单续查」用，不重发
  conversations.setLearnApprovalQuerier(async (_key, instanceCode) => {
    return buildLearnApprovalClient().query(instanceCode);
  });
  // 事件总线仅作为同总线场景（扩展与桥接在同一 loader 下）的补充
  try {
    (pi as any).events?.on?.(FEISHU_UI_NOTIFY_EVENT, (payload: FeishuUiNotifyPayload) => {
      conversations.pushUiNotify(payload);
    });
  } catch (error) {
    debugLog("feishu.ui.notify_bridge_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { scheduler, scheduleService, approvalService, setupService, searchService, messageHandler };
}
