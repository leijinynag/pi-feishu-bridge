/**
 * 「命令面板卡片发到哪里」单测（TC-BRIDGE-CMDCARD-*）
 *
 * 回归背景（2026-12-11）：话题群里 `/set` 的入池面板用 createCard 平铺发送，
 * 卡片落到群主消息流，用户在话题详情里看不到。
 *
 * 覆盖两块：
 *   1. isTopicMessage —— 哪些消息算「话题上下文」（私聊一律不算）
 *   2. sendCommandCard —— 话题内走 replyCard，其余走 createCard
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isTopicMessage, sendCommandCard } from "../src/feishu/command-card.ts";
import type { FeishuMessage } from "../src/feishu/types.ts";

function msg(patch: Partial<FeishuMessage>): FeishuMessage {
  return {
    messageId: "om_msg",
    chatId: "oc_chat",
    chatType: "group",
    senderOpenId: "ou_user",
    msgType: "text",
    content: "{}",
    ...patch,
  } as FeishuMessage;
}

/** 只记「谁被调用」的假 transport，够断言分支即可 */
function fakeTransport() {
  const calls: string[] = [];
  return {
    calls,
    transport: {
      async replyCard(messageId: string) {
        calls.push(`reply:${messageId}`);
        return "om_reply";
      },
      async createCard(chatId: string) {
        calls.push(`create:${chatId}`);
        return "om_create";
      },
    } as any,
  };
}

test("TC-BRIDGE-CMDCARD-01 私聊一律不算话题（即使事件带了 threadId）", () => {
  assert.equal(isTopicMessage(msg({ chatType: "p2p", threadId: "omt_x" })), false);
});

test("TC-BRIDGE-CMDCARD-02 普通群即使带 threadId / rootId / parentId 也不算话题（引用回复不另开会话）", () => {
  assert.equal(isTopicMessage(msg({ threadId: "omt_x" })), false);
  assert.equal(isTopicMessage(msg({ rootId: "om_root" })), false);
  assert.equal(isTopicMessage(msg({ parentId: "om_parent" })), false);
  assert.equal(
    isTopicMessage(msg({ chatMode: "group", rootId: "om_root", parentId: "om_parent" })),
    false,
  );
});

test("TC-BRIDGE-CMDCARD-02b 话题群里带回复链字段（同话题内引用回复）仍算话题", () => {
  assert.equal(isTopicMessage(msg({ chatMode: "topic", rootId: "om_root" })), true);
  assert.equal(
    isTopicMessage(msg({ chatMode: "topic", parentId: "om_parent", threadId: "omt_t1" })),
    true,
  );
});

test("TC-BRIDGE-CMDCARD-03 话题群（chatMode=topic）无线程字段也算话题", () => {
  assert.equal(isTopicMessage(msg({ chatMode: "topic" })), true);
  assert.equal(isTopicMessage(msg({ chatMode: "group" })), false);
});

test("TC-BRIDGE-CMDCARD-04 话题内发卡走 replyCard（落进话题详情）", async () => {
  const { calls, transport } = fakeTransport();
  await sendCommandCard({ transport, msg: msg({ chatMode: "topic", threadId: "omt_x" }), card: { a: 1 } });
  assert.deepEqual(calls, ["reply:om_msg"]);
});

test("TC-BRIDGE-CMDCARD-04b 普通群的引用回复继续平铺 createCard", async () => {
  const { calls, transport } = fakeTransport();
  await sendCommandCard({
    transport,
    msg: msg({ chatMode: "group", rootId: "om_root", parentId: "om_parent" }),
    card: { a: 1 },
  });
  assert.deepEqual(calls, ["create:oc_chat"]);
});

test("TC-BRIDGE-CMDCARD-05 普通群与私聊继续平铺 createCard", async () => {
  const { calls, transport } = fakeTransport();
  await sendCommandCard({ transport, msg: msg({}), card: { a: 1 } });
  await sendCommandCard({ transport, msg: msg({ chatType: "p2p" }), card: { a: 1 } });
  assert.deepEqual(calls, ["create:oc_chat", "create:oc_chat"]);
});

test("TC-BRIDGE-CMDCARD-06 topic 显式覆盖判定（草稿自动弹卡只有 chatId/messageId）", async () => {
  const { calls, transport } = fakeTransport();
  await sendCommandCard({ transport, msg: msg({}), card: { a: 1 }, topic: true });
  assert.deepEqual(calls, ["reply:om_msg"]);
});
