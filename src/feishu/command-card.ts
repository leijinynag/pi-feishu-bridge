/**
 * 命令面板卡片发到哪里（斜杠命令 / 自然语言入池 / 草稿自动弹卡共用的唯一判定）。
 *
 * 回归背景（2026-12-11 黄智样反馈）：在话题群里发 `/set`，弹出的需求入池面板
 * 用 `createCard(chatId)` 平铺发送，飞书把它落在**群主消息流**，用户在话题详情里
 * 根本看不到，只能回到群列表里找。
 *
 * 口径与 reply-card.ts 的 `resolveCardTarget` 保持一致，也与 messages.ts 的
 * `conversationKey` 同源：
 *   · 话题群（chatMode=topic，或群类型未知但带了 thread_id）→ 回复原消息；
 *     飞书的 reply 接口会把消息归进该话题，卡片就出现在话题详情里。
 *   · 普通群与私聊继续平铺（create）—— 普通群整群共用一个会话，引用回复不改变
 *     会话归属，所以也不能因为带了 root/parent 就把卡挂进回复链；挂进回复链会和
 *     回答卡挤成同一个回复簇，主聊天流只留最后一条预览，先到的卡看起来被刷掉。
 */
import type { FeishuMessage } from "./types.ts";
import type { FeishuTransport } from "./transport.ts";
import { isTopicContext } from "./messages.ts";

/**
 * 这条消息是否处在话题（thread）上下文里。
 *
 * 判定与 messages.ts 的 `conversationKey` 同口径，统一走 `isTopicContext`：
 *   · 话题群（chatMode=topic）—— 是；消息自己就是所在话题的顶层消息（无 threadId 时）。
 *   · 群类型未知（缺 `im:chat` 权限）—— 带 thread_id 才算，否则当普通群；
 *     不兜底的话，缺权限的话题群会把卡发到群主消息流（另开新话题）。
 *   · 普通群 —— 不是。飞书普通群的引用回复也会带 rootId / parentId，但它们不改变
 *     会话归属，卡片必须继续平铺，否则观感上又像「另开了一个会话」。
 *   · 私聊 —— 不是：私聊没有话题，强行 reply 只会形成回复链。
 */
export function isTopicMessage(
  msg: Pick<FeishuMessage, "chatType" | "chatMode" | "threadId" | "rootId" | "parentId">,
): boolean {
  return isTopicContext(msg);
}

/**
 * 发一张命令卡片：话题内回复原消息，其余平铺。
 *
 * `topic` 可显式覆盖判定：调用方手里只有 chatId / messageId（例如草稿自动弹卡）
 * 时由它把消息上下文判定带下来，避免这里的 Pick 又去补一堆字段。
 */
export async function sendCommandCard(input: {
  transport: FeishuTransport;
  msg: FeishuMessage;
  card: object;
  topic?: boolean;
}): Promise<string | undefined> {
  const topic = input.topic ?? isTopicMessage(input.msg);
  if (topic) return input.transport.replyCard(input.msg.messageId, input.card);
  return input.transport.createCard(input.msg.chatId, input.card);
}
