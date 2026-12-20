/**
 * `/set` 没有需求草稿时的自动补草稿（2026-12-11 黄智样提出）。
 *
 * 背景：`/set` 原来是「把会话里的草稿加进任务集」，没草稿就只回一句「先去存草稿」，
 * 用户还得自己让 pi 存一次草稿再重发命令。现在改成一件事做完：
 *   1. 桥接发现 `/set` 且当前没有草稿 → 不弹空表单，而是把这条消息改写成给 pi 的指令；
 *   2. pi 按会话内容整理草稿、调用 `kb_pool_draft` 落盘；
 *   3. 这一轮跑完，桥接自己检查草稿文件，存在就直接弹「加入任务集」卡（预填命令里带的集名）。
 *
 * 为什么由桥接在跑完之后发卡、而不是让模型自己发：
 * 模型可能忘了调、也可能在没想清楚时乱编草稿。桥接侧只看文件在不在，
 * 在就是可入集、不在就明确告诉用户缺什么 —— 行为可预期，也便于单测。
 */
import { existsSync } from "node:fs";
import { parseBotCommand } from "./messages.ts";
import { readPoolDraft } from "./pool-draft.ts";
import type { DraftRuntime } from "./pool-draft-route.ts";
import { sendCollectionIntakeCard } from "./pool-intent-actions.ts";
import { poolRootOf } from "./requirement-pool.ts";
import { debugLog } from "./debug.ts";
import type { FeishuTransport } from "./transport.ts";

/** 命中 `/set` 且当前没有草稿时返回集名提示（无集名则空对象），否则 undefined */
export type PendingIntake = {
  /** 命令里带的集名（`/set v1.3.6`），用于预填卡片 */
  collection?: string;
  /** 会话工作区根：卡片与草稿都按它定位，跑这一轮期间可能切换工作区，所以先记住 */
  cwd: string;
  sessionId?: string;
  startedAt: number;
};

export function detectSetWithoutDraft(text: string, cwd: string, sessionId?: string): PendingIntake | undefined {
  const command = parseBotCommand(text);
  if (!command || command.name !== "requirement-pool") return undefined;
  if (command.command.kind !== "draft-set") return undefined;
  // 没有需求池的目录（pi 跑在别的工作区）不接管：老路径会给出明确提示，这里不抢它的活
  const root = poolRootOf(cwd);
  if (!root || !existsSync(root)) return undefined;
  // 有草稿就走老路径：卡片直接预填草稿里的任务名与正文
  if (readPoolDraft(cwd, sessionId)) return undefined;
  return { cwd, sessionId, startedAt: Date.now(), ...(command.command.collection ? { collection: command.command.collection } : {}) };
}

/** 改写后交给 pi 的提示词：要求它先把草稿落地，再让桥接弹卡 */
export function buildIntakeDraftInstruction(input: { collection?: string }): string {
  const collection = (input.collection ?? "").trim();
  const lines = [
    "【桥接提示，不是用户原话】用户刚发了 `/set`，但当前 Pi 会话没有需求草稿，所以没有可入任务集的东西。",
    "请你按下面三步做，不要反过来让用户再发一次 `/set`：",
    "1. 从本次会话里已经有结论的内容整理出一份需求草稿：desc 写一句任务名（≤20 字），doc 写清背景 / 要做的事 / 验收标准；",
    `2. 调用 kb_pool_draft 保存草稿${collection ? `，collection 填「${collection}」` : ""}；`,
    "3. 回一句话说明草稿已存，卡马上弹出。",
    "如果这次会话还没形成可落地的需求（缺关键信息），不要编：直接说清还缺哪几点，不要调用 kb_pool_draft，也不要手写草稿文件。",
  ];
  return lines.join("\n");
}

/**
 * 这一轮跑完后调用：草稿在 → 弹入集卡；不在 → 明确回一句缺什么。
 *
 * 不抛异常：发卡失败只留痕 + 回一句人话，消息处理链路上的报错只会变成「飞书里没反应」。
 */
export async function sendIntakeCardAfterDraft(input: {
  /** 执行补稿的真实会话；未收到本轮回答时不能靠当前会话猜归属。 */
  turnSessionId: string | undefined;
  key: string;
  conversations: DraftRuntime;
  transport: FeishuTransport;
  chatId: string;
  messageId: string;
  chatType?: string;
  /** 话题上下文：卡片回复原消息，落进话题详情 */
  topic?: boolean;
  pending: PendingIntake;
}): Promise<void> {
  const { transport, chatId, messageId, pending } = input;
  const sessionId = await input.conversations.getSessionId?.(input.key);
  if (!input.turnSessionId || sessionId !== input.turnSessionId ||
      (pending.sessionId && sessionId !== pending.sessionId) ||
      input.conversations.getStatus(input.key).cwd !== pending.cwd) {
    await transport.sendText(chatId, "会话或工作区已切换，未发送其他会话的草稿。请回原会话发 /set。");
    return;
  }
  const draft = readPoolDraft(pending.cwd, sessionId);
  // 第一条命令就发 /set 时还没有 Pi ID，只接受本轮开始后才生成的草稿，不能捡到恢复会话的旧稿。
  if (!draft || (!pending.sessionId && Date.parse(draft.createdAt) < pending.startedAt)) {
    debugLog("feishu.pool.intake_auto.no_draft", { chatId, collection: pending.collection });
    await transport.sendText(
      chatId,
      "这一轮没有生成需求草稿（需求还没聊成形？）。补齐关键信息后再发 /set，或者在 /pool 面板「＋新建任务」里手填一句话先建上。",
    );
    return;
  }
  try {
    await sendCollectionIntakeCard({
      key: input.key,
      conversations: input.conversations,
      sessionId,
      draftId: draft.draftId,
      transport,
      chatId,
      messageId,
      cwd: pending.cwd,
      ...(input.chatType ? { chatType: input.chatType } : {}),
      ...(input.topic ? { topic: true } : {}),
      ...(pending.collection ? { collectionHint: pending.collection } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    debugLog("feishu.pool.intake_auto.card_failed", { chatId, error: message });
    await transport.sendText(chatId, `草稿已存好，但入集卡没发出去（${message}）。可以再发一次 /set 重试。`);
  }
}
