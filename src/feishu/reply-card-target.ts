import type { CardKitTarget } from "./cardkit-stream.ts";

/**
 * 这张卡发到哪里。
 * chatId 优先（平铺一条新消息）；话题群/回复链必须用 replyToMessageId。
 */
export type ReplyCardTarget =
  | (CardKitTarget & { replyInThread?: boolean })
  | { chatId: string; replyToMessageId?: string; replyInThread?: boolean };

/** 路由快照：只取 resolveCardTarget 需要的字段，便于单测 */
export type CardRouteLike = {
  chatId: string;
  chatType: "p2p" | "group";
  threadMessageId?: string;
  lastMessageId: string;
};

/**
 * 决定卡片发到哪里（**唯一入口**，所有发卡路径都必须走它）。
 *
 * 回归背景：回答卡与选择题卡都 reply 同一条用户消息时，飞书把它们归成同一个
 * 回复簇，主聊天流只留最后一条预览 —— 先到的卡看起来被后到的「刷掉」了。
 * 因此普通会话改成平铺发新消息；只有话题群/回复链必须留在 reply 里，
 * 否则 create 会另开一个话题。
 */
export function resolveCardTarget(route: CardRouteLike): ReplyCardTarget {
  // replyInThread 必须跟着走：话题群里 reply 不带它，图片会落到群主消息流，
  // 用户在话题里看不到（文字卡片是 CardKit reply，不受影响，于是只丢图）
  if (route.threadMessageId) {
    return { replyToMessageId: route.lastMessageId, replyInThread: true };
  }
  return { chatId: route.chatId };
}
