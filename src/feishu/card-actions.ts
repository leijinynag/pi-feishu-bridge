/**
 * 飞书交互卡片回调的统一处理（/model、/thinking、/resume、停止按钮、复制按钮）。
 * 只依赖 ConversationRuntime 接口与飞书公共层，各 Runtime 适配器直接复用。
 */
import { buildCardKitCardJson } from "./card-builder.ts";
import { answerAsk, askInputName, buildAskCard, type AskSettleStatus } from "./ask.ts";
import {
  buildDeliveryCard,
  buildModelCard,
  buildResumeCard,
  buildThinkingCard,
  parseDeliveryActionValue,
  parseModelActionValue,
  parseResumePageActionValue,
  parseResumeSelectActionValue,
  parseThinkingActionValue,
} from "./cards.ts";
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import { setRuntimeConfig } from "./runtime-config.ts";
import { isScheduleActionValue } from "./schedule-cards.ts";
import { isApprovalActionValue } from "./approval-cards.ts";
import type { FeishuApprovalService } from "./approval-service.ts";
import { isSetupActionValue } from "./setup-cards.ts";
import type { FeishuSetupService } from "./setup-service.ts";
import { isSearchActionValue } from "./search-cards.ts";
import type { FeishuSearchService } from "./search-service.ts";
import { buildDraftIntakeCard, parseDraftIntakeValue } from "./pool-cards.ts";
import { renderPoolPanel } from "./pool-panel-actions.ts";
import { handlePoolCardCallback } from "./pool-panel-callbacks.ts";
import { createPlannedTask, poolRootOf, promoteToVersion } from "./requirement-pool.ts";
import { provisionGroupsFor } from "./provision-groups.ts";
import { isVersionClosed } from "./versions.ts";
import { isArgFormKind } from "./arg-forms.ts";
import { readArgFormActionValue, submitArgForm } from "./pool-arg-form-submit.ts";
import { readPoolIntentForm } from "./nl-pool-intent.ts";
import {
  buildCompleteCard,
  buildReviewPickCard,
  buildVersionRows,
  buildVersionsCard,
  isReviewStartCardValue,
  parseReleaseActionValue,
  parseReviewPickCardVersion,
  REVIEW_SUBMIT_BUTTON_NAME,
  type ReleaseCardAction,
} from "./release-cards.ts";
import { completeVersion, formatCompleteReply } from "./release-complete.ts";
import { parseReviewSelection } from "./release-review.ts";
import { sendDevNotifyText } from "./dev-notify.ts";
import { sendReviewMarkdownToGroup } from "./dev-notify-file.ts";
import type { ReviewNotify } from "./release-review-runner.ts";
import { formatReviewSuiteReply, runVersionReview, type ScheduledRouteBinder } from "./release-review-runner.ts";
import { canCompleteVersion, completionBlockers } from "./release-tasks.ts";
import { parseStopTaskActionValue } from "./reply-card.ts";
import { handleProdReleaseCardAction, isProdReleaseActionValue } from "./prod-release-card.ts";
import { resolveUserName } from "./user-name.ts";
import type { ConversationRuntime } from "./runtime.ts";
import type { FeishuScheduleService } from "./schedule-service.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuCardAction } from "./types.ts";
import {
  kindsFromFormValue,
  messageContentUrl,
  parseAskAnswerActionValue,
  parseAskInputActionValue,
  parseCopyMarkdownActionValue,
  readFormInput,
  recoverReviewSubmitAction,
  settledAskNotice,
  settledCardStatus,
} from "./card-action-values.ts";

export function createCardActionHandler(
  conversations: ConversationRuntime,
  getTransport: () => FeishuTransport | undefined,
  schedule?: FeishuScheduleService,
  /** 审查会话要绑群路由（回复落到审查群）；不传就只发结论不绑路由（单测/降级） */
  getBridgeStore?: () => ScheduledRouteBinder | undefined,
  /** 审批闭环（同意/拒绝/催办/撤回）；不传则审批按钮无响应（单测/降级） */
  approval?: FeishuApprovalService,
  /** 配置体检（重新检查/一键注册指令）；不传则体检按钮无响应（单测/降级） */
  setup?: FeishuSetupService,
  /** 消息搜索（翻页/重新授权）；owner+私聊门在 service 里 fail-closed；不传则搜索按钮无响应 */
  search?: FeishuSearchService,
) {
  return async (action: FeishuCardAction) => {
    const transport = getTransport();

    // 审批卡按钮：安全校验（点击者是否当前审批人/发起人）在 service 里 fail-closed
    if (isApprovalActionValue(action.value)) {
      if (!approval) return;
      return approval.handleAction(action);
    }

    // 体检卡按钮：私聊门（fail-closed）在 service 里校验，与审批列表同口径
    if (isSetupActionValue(action.value)) {
      if (!setup) return;
      return setup.handleAction(action);
    }

    // 搜索卡按钮（翻页/重新授权）：owner 门 + 私聊门（fail-closed）在 service 里校验
    if (isSearchActionValue(action.value)) {
      if (!search) return;
      return search.handleAction(action);
    }

    // 「发版并关闭任务集」确认卡：确认/取消都交给 prod-release-card.ts（本文件加功能前必须拆，见下方说明）
    if (isProdReleaseActionValue(action.value) && transport) {
      return handleProdReleaseCardAction({ action, transport });
    }

    // 定时任务卡片：暂停/恢复、立即执行、改通知、删除、新建表单，统一交给 FeishuScheduleService
    if (isScheduleActionValue(action.value)) {
      if (!schedule) return;
      try {
        return await schedule.handleAction(action);
      } catch (error) {
        debugLog("feishu.schedule.action_failed", {
          action: (action.value as any)?.action,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    }

    // 参数表单卡片：命令缺参数时单独发的那张，或面板里的表单子视图（value.panel === true）。
    // 处理逻辑抽到 pool-arg-form-submit.ts（本文件已到 500 行硬上限，加功能前必须先拆）：
    // 两条路径共用同一套「表单值 → 等价命令文本」还原逻辑，区别只在结果去哪。
    const argFormValue = readArgFormActionValue(action.value, action.name);
    if (argFormValue && isArgFormKind(argFormValue.form) && transport) {
      return submitArgForm({ action, transport, formKind: argFormValue.form, argFormValue });
    }

    // 版本发布面板：看版本 → 发版审查（勾口径）/ 完成版本。卡片自带 cwd，全部按它操作。
    if (isReviewStartCardValue(action.value)) {
      // 点「发版审查」只是换一张勾选卡，不建群、不跑任务。
      // 换卡必须走「回调响应直接返回新卡」这条路，**不能**在回调里调 im.message.patch：
      // 用户点击产生的交互期间，飞书会丢弃这次 patch（返回 code 0 但卡片内容不落地，
      // 2026-12-10 实测：同一张卡连点两次仍然停在原内容），用户看到的就是「点了没反应」。
      return buildReviewPickCard({ version: action.value.version, cwd: action.value.cwd });
    }
    let releaseAction = parseReleaseActionValue(action.value);
    // 勾选卡提交按钮的两种病要一起治：
    // ① 2.0 表单提交时 behaviors 里的 value 可能被整块丢掉（2026-12-10 实测），只剩按钮 name 与表单值；
    // ② 即使 value 没丢，我们写进去的也只有 version/cwd —— **用户勾了哪几套只存在于 formValue 里**，
    //    早先直接信 value.kinds 会出现「勾了也提示至少勾一套」。所以 name 对得上就一律校正。
    if (action.name === REVIEW_SUBMIT_BUTTON_NAME && transport) {
      if (!releaseAction) {
        releaseAction = await recoverReviewSubmitAction({ action, transport });
      } else if (releaseAction.op === "review-start") {
        releaseAction = { ...releaseAction, kinds: kindsFromFormValue(action.formValue) };
      }
    }
    if (releaseAction) {
      if (!transport) return;
      const root = poolRootOf(releaseAction.cwd);
      if (!root) {
        await transport.sendText(action.chatId ?? "", "当前工作区下没有 知识库/需求池，无法操作版本。");
        return;
      }
      if (releaseAction.op === "versions") {
        // 用户要求「在全部任务那一页里直接长出新内容」（黄智样 2026-12-10），
        // 但换卡只能靠回调响应返回新卡：交互期间 im.message.patch 会被飞书丢弃（见本文件上方说明）。
        return buildVersionsCard({ rows: buildVersionRows(root), cwd: releaseAction.cwd, poolRoot: root });
      }
      if (releaseAction.op === "review-start") {
        // 飞书卡片做不到「不勾就禁用提交」，只能提交后拒绝并说清（用户 2026-12-02 拍板）
        const selection = parseReviewSelection(releaseAction.kinds);
        if (!selection.ok) {
          await transport.sendText(action.chatId ?? "", `${selection.error}再点「开始审查」。`);
          return;
        }
        const operatorName = await resolveUserName(action.operatorOpenId ?? "", loadConfig());
        // 2026-12-11 黄智样定：不再建群；结论以 .md 文件发【开发通知群】，文件发不出去才回退 webhook 文本
        const notifyWebhook = loadConfig()?.devNotifyWebhook?.trim() ?? "";
        const notifyChatId = loadConfig()?.devNotifyChatId?.trim() || undefined;
        const notify: ReviewNotify = async ({ text, markdown, fileName }) => {
          // chat_id 命中就直接发，跳过按群名翻列表（群改名 / 权限不足都不影响）
          const fileSent = await sendReviewMarkdownToGroup({ transport, markdown, fileName, chatId: notifyChatId });
          if (fileSent.ok) return { ok: true };
          if (!notifyWebhook) return { ok: false, error: fileSent.error };
          const fallback = await sendDevNotifyText(notifyWebhook, text);
          if (fallback.ok) {
            debugLog("feishu.release.review_file_fallback_text", { reason: fileSent.error });
            return { ok: true };
          }
          return { ok: false, error: `${fileSent.error}；文本兜底也失败：${fallback.error ?? "未知原因"}` };
        };
        await transport.sendText(
          action.chatId ?? "",
          `已开始 ${selection.kinds.length} 套审查（版本 ${releaseAction.version}，操作人 ${operatorName}）：结论汇总后会以 .md 文件发到【开发通知】群，过程见下方的审查卡片。`,
        );
        // 卡片回调是同步等 URL 的：先回执，再后台跑，跑完把汇总补一条
        void runVersionReview({
          transport,
          poolRoot: root,
          version: releaseAction.version,
          kinds: selection.kinds.map((def) => def.kind),
          reportChatId: action.chatId ?? "",
          conversations,
          bridgeStore: getBridgeStore?.(),
          notify,
        })
          .then((suite) => transport.sendText(action.chatId ?? "", formatReviewSuiteReply(suite)))
          .catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            debugLog("feishu.release.review_failed", { version: releaseAction.version, error: message });
            return transport.sendText(action.chatId ?? "", `审查执行出错：${message}`);
          });
        return;
      }
      const version = releaseAction.version;
      const check = canCompleteVersion(root, version);
      if (releaseAction.op === "complete") {
        // 同上：交互期间只能用回调响应换卡，patch 会被丢弃。
        return buildCompleteCard({
          version,
          cwd: releaseAction.cwd,
          total: check.result.tasks.length,
          canComplete: check.ok,
          blockers: completionBlockers(root, version),
        });
      }
      // complete-confirm：判据交给 completeVersion 自己再算一遍（卡片可能挂了几分钟，期间状态会变），
      // 回执文案也用它算出来的原因，避免「还有需求没发生产」掩盖「未归属待发布 / 空版本」这两种真实原因
      const operatorName = await resolveUserName(action.operatorOpenId ?? "", loadConfig());
      const chatId = action.chatId ?? "";
      await transport.sendText(chatId, `正在关闭版本 ${version}，完成后会在这里回执并播报到运营群。`);
      // 后台跑不 await：翻目录 + 翻页找播报群可能很久，卡片回调不能被它拖到超时
      void completeVersion({
        transport,
        poolRoot: root,
        version,
        operatorOpenId: action.operatorOpenId,
        operatorName,
      })
        .then(async (result) => {
          await transport.updateCard(
            action.messageId,
            buildVersionsCard({ rows: buildVersionRows(root), cwd: releaseAction.cwd, poolRoot: root }),
          );
          await transport.sendText(chatId, formatCompleteReply(result, version));
          debugLog("feishu.release.complete_action", { version, ok: result.ok });
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          debugLog("feishu.release.complete_action_failed", { version, error: message });
          return transport.sendText(chatId, `关闭版本 ${version} 失败：${message}`);
        });
      return;
    }

    // 任务池相关回调（面板按钮 / 推进卡提交 / 设置页表单）统一在 pool-panel-callbacks.ts；
    // 这里只做一次分派：返回 false 说明不是池卡片，继续往下判断别的卡片类型。
    const poolResult = await handlePoolCardCallback({ action, transport, conversations });
    if (poolResult !== false) return poolResult;

    // feishu_ask 选择题：记录答案并原地刷新同一张卡
    const askAnswer = parseAskAnswerActionValue(action.value);
    if (askAnswer) {
      const result = answerAsk(askAnswer.askId, askAnswer.questionIndex, askAnswer.label);
      if (!result.found || !result.record) return;
      // 迟到的点击：这条提问已经结算（答完 / 超时 / 取消），本次点击不生效。
      // 必须刷卡片 + 回一句文本，否则用户看到的是「点了没反应」的僵尸卡片。
      if (result.settled) {
        debugLog("feishu.ask.click_after_settled", {
          askId: askAnswer.askId,
          questionIndex: askAnswer.questionIndex,
          label: askAnswer.label,
          status: result.settledStatus,
        });
        await transport?.replyPlainText(action.messageId, settledAskNotice(result.settledStatus));
        return buildAskCard(
          result.record.askId,
          result.record.questions,
          result.record.answers,
          settledCardStatus(result.settledStatus),
        );
      }
      debugLog("feishu.ask.clicked", {
        askId: askAnswer.askId,
        questionIndex: askAnswer.questionIndex,
        label: askAnswer.label,
        allAnswered: result.allAnswered,
      });
      return buildAskCard(
        askAnswer.askId,
        result.record.questions,
        result.record.answers,
        result.allAnswered ? "done" : "pending",
      );
    }

    // feishu_ask 自由输入：表单容器提交时，输入值在 action.formValue 里（key = 输入框 name）
    const askInput = parseAskInputActionValue(action.value);
    if (askInput) {
      const text = readFormInput(action.formValue, askInputName(askInput.questionIndex));
      const result = answerAsk(askInput.askId, askInput.questionIndex, text, true);
      if (!result.found || !result.record) return;
      // 同上：已结算的提问再提交，给明确提示而不是静默丢弃
      if (result.settled) {
        debugLog("feishu.ask.input_after_settled", {
          askId: askInput.askId,
          questionIndex: askInput.questionIndex,
          status: result.settledStatus,
        });
        await transport?.replyPlainText(action.messageId, settledAskNotice(result.settledStatus));
        return buildAskCard(
          result.record.askId,
          result.record.questions,
          result.record.answers,
          settledCardStatus(result.settledStatus),
        );
      }
      debugLog("feishu.ask.input_submitted", {
        askId: askInput.askId,
        questionIndex: askInput.questionIndex,
        textLength: text.trim().length,
        accepted: result.accepted,
        allAnswered: result.allAnswered,
      });
      return buildAskCard(
        askInput.askId,
        result.record.questions,
        result.record.answers,
        result.allAnswered ? "done" : "pending",
      );
    }

    const copy = parseCopyMarkdownActionValue(action.value);
    if (copy) {
      const source = transport?.getMarkdownCopySource(copy.copySourceId);
      await transport?.replyPlainText(action.messageId, source || "MD 原文已过期，请重新生成卡片。");
      return;
    }

    const stopTask = parseStopTaskActionValue(action.value);
    if (stopTask) {
      debugLog("feishu.card.stop_requested", {
        key: stopTask.key,
        runId: stopTask.runId,
        cardMessageId: action.messageId,
        chatId: action.chatId,
      });
      // 停止时由 ReplyCard.stopImmediately 更新同一张卡；回调不再另发文本
      const result = await conversations.stopConversation(stopTask.key, async () => undefined, stopTask.runId);
      const status = result.status === "stopped"
        ? "stopped"
        : result.status === "failed"
          ? "failed"
          : "inactive";
      debugLog("feishu.card.stop_final_update_done", {
        key: stopTask.key,
        runId: stopTask.runId,
        cardMessageId: action.messageId,
        result: result.status,
      });
      // CardKit 流式卡是 schema 2.0；回调必须返回 2.0，否则会 200830/200671
      // body 优先用 cardkit.close() 已写入的累计文本，避免覆盖已输出内容
      // progress 同理：不带的话，回调返回的卡会把刚看到的执行清单刷没
      return buildCardKitCardJson({
        status,
        body: "body" in result ? result.body : result.message || "已停止",
        key: stopTask.key,
        runId: stopTask.runId,
        streaming: false,
        steps: result.status === "stopped" ? result.steps : undefined,
        progress: result.status === "stopped" ? result.progress : undefined,
      });
    }

    const resumePage = parseResumePageActionValue(action.value);
    if (resumePage) {
      const page = await conversations.listResumeSessions(resumePage.key, resumePage.scope, resumePage.page);
      return buildResumeCard(page);
    }

    const resumeSelect = parseResumeSelectActionValue(action.value);
    if (resumeSelect) {
      await conversations.resumeConversation(resumeSelect.key, resumeSelect.sessionPath, async (reply) => {
        await transport?.replyText(action.messageId, reply);
      });
      const page = await conversations.listResumeSessions(resumeSelect.key, resumeSelect.scope, resumeSelect.page);
      return buildResumeCard(page);
    }

    const selectedThinking = parseThinkingActionValue(action.value);
    if (selectedThinking) {
      await conversations.selectThinkingLevel(selectedThinking.key, selectedThinking.level, async (reply) => {
        await transport?.replyText(action.messageId, reply);
      });
      const [currentModel, thinking] = await Promise.all([
        conversations.getSelectedModel(selectedThinking.key),
        conversations.getThinkingStatus(selectedThinking.key),
      ]);
      return buildThinkingCard(selectedThinking.key, currentModel, thinking);
    }

    const selectedDelivery = parseDeliveryActionValue(action.value);
    if (selectedDelivery) {
      const set = setRuntimeConfig("messageDelivery", selectedDelivery.mode);
      if (set.ok === false) {
        await transport?.replyText(action.messageId, `❌ ${set.error}`);
      } else {
        debugLog("feishu.delivery.changed", { mode: selectedDelivery.mode });
      }
      // 原地刷新同一张卡片，让当前值立刻可见
      return buildDeliveryCard(loadConfig()?.messageDelivery);
    }

    const selected = parseModelActionValue(action.value);
    if (!selected) return;
    await conversations.selectModel(selected.key, selected.provider, selected.modelId, async (reply) => {
      await transport?.replyText(action.messageId, reply);
    });
    const models = await conversations.getAvailableModels();
    const currentModel = await conversations.getSelectedModel(selected.key);
    return buildModelCard(selected.key, models, currentModel);
  };
}

// 卡片取值与兜底助手已拆到 card-action-values.ts（本文件逼近 500 行硬上限）。
// 外部仍可从本文件导入这两个 helper，保持原有调用点不变。
export { kindsFromFormValue, messageContentUrl };
