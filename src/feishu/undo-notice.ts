/**
 * 撤销推进（/pool-undo）之后要照顾的两件事。
 *
 * 背景（2026-12-01 复盘）：撤销只把任务搬回 `规划中` 并清 version/plan_at/avatar_stage，
 * 带来两个副作用——
 * 1. 群头像会停在撤销前的颜色，群里看着还像在开发；
 * 2. 群里没有任何通知，成员不知道任务被撤了。
 *
 * 所以撤销改成走这里：先撤销，再把群头像改回「规划中」（2026-12-21 起规划中有专属头像，
 * 不再借用「分析中」）、往群里发一条退回说明。
 * 失败一律只影响提示文案，不回滚撤销结果（任务已经在规划中，硬失败比不一致更糟）。
 */
import type { FeishuTransport } from "./transport.ts";
import { debugLog } from "./debug.ts";
import { avatarCachePath, applyGroupStageAvatar } from "./group-stage.ts";
import { sendGroupAnnouncement } from "./group-provision.ts";
import {
  findNeedBrief,
  poolRootOf,
  setNeedAvatarStage,
  undoTask,
} from "./requirement-pool.ts";

/** 撤销后发到群里的说明（@所有人，因为状态变化影响全组） */
export function buildUndoNoticeText(need: { id: string; name: string; fromStage?: string }): string {
  return [
    `<at user_id="all">所有人</at> 【状态更新】${need.name}（${need.id}）已退回「规划中」，等待重新排期。`,
    need.fromStage ? `撤销前阶段：${need.fromStage}；版本信息已清空。` : "版本信息已清空。",
    "群保留，历史消息可继续查看。",
  ].join("\n");
}

/**
 * 撤销 + 群侧收尾。
 * 返回给用户看的文本（撤销失败时就是错误文案）。
 */
export async function undoTaskWithNotice(
  transport: FeishuTransport,
  cwd: string,
  ref: string,
): Promise<string> {
  const root = poolRootOf(cwd);
  if (!root) return "当前工作区下没有 知识库/需求池，无法撤销。";

  const undone = undoTask(root, ref, new Date());
  if (!undone.ok) return undone.error ?? "撤销失败";

  const id = undone.id ?? ref;
  const name = undone.name ?? id;
  const lines = [`已把「${name}」（${id}）从${undone.fromStage}退回规划中，版本信息已清空。`];

  if (!undone.groupChatId) {
    lines.push("这条任务还没有群，不需要额外通知。");
    return lines.join("\n");
  }

  const chatId = undone.groupChatId;
  // 1) 头像回退：撤销后任务回到规划中，立刻换成「规划中」图（失败也有定时同步兜底）
  const avatarOk = await applyGroupStageAvatar(transport, chatId, "规划中", avatarCachePath(cwd));
  const brief = findNeedBrief(root, id);
  if (avatarOk) {
    if (brief) setNeedAvatarStage(brief.dir, "规划中");
    lines.push("群头像已改回「规划中」。");
  } else {
    lines.push("群头像没改成功（接口调用失败），稍后 5 分钟一轮的同步会继续补，也可手工改。");
  }

  // 2) 群里说明一句，免得大家以为还在做
  const sent = await sendGroupAnnouncement(transport, chatId, buildUndoNoticeText({ id, name, fromStage: undone.fromStage }));
  if (sent.ok) {
    lines.push("已在群里 @所有人 说明已退回规划中。");
  } else {
    lines.push(`群内通知失败：${sent.error}`);
  }

  debugLog("feishu.pool.undo_notified", { id, chatId, avatarOk, noticeOk: sent.ok });
  return lines.join("\n");
}
