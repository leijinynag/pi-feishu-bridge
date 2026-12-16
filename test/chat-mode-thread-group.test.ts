/**
 * 「群类型」判据单测（TC-BRIDGE-CHATMODE-*）
 *
 * 回归背景（2026-12，第二轮复核 N1/MUST-4）：官方推荐的**话题模式群**是
 * `chat_mode = "group"` + `group_message_type = "thread"`，**不是** `chat_mode = "topic"`。
 * 只看 `chat_mode` 会把这类群当普通群 → 整群并成一个会话、卡片平铺到主消息流；
 * 而 0.8.75（修复前）是按 `thread_id` 分会话的，所以这是回归。
 *
 * 这里不 mock 上层：真的调 `transport.getChatMode`（私有方法，测试里用 any 进），
 * 再把拿到的 chatMode 喂给 `conversationKey` / `isTopicMessage` / 路由链，
 * 断言「判定 → 分会话 → 卡片落点」整条链。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { FeishuTransport } from "../src/feishu/transport.ts";
import { conversationKey } from "../src/feishu/messages.ts";
import { isTopicMessage } from "../src/feishu/command-card.ts";
import { FeishuBridgeStore } from "../src/feishu/bridge-store.ts";
import { resolveCardTarget } from "../src/feishu/reply-card.ts";
import type { FeishuMessage } from "../src/feishu/types.ts";

type ChatData = { chat_mode?: string; group_message_type?: string; name?: string };

/** 假 SDK：只实现 im.v1.chat.get，并记下调用次数 */
function makeTransport(handler: () => Promise<{ data: ChatData }>) {
  let calls = 0;
  const transport = new FeishuTransport({} as any, async () => {}, async () => {});
  (transport as any).sdkClient = {
    im: {
      v1: {
        chat: {
          get: async () => {
            calls++;
            return handler();
          },
        },
      },
    },
  };
  return {
    transport,
    get calls() {
      return calls;
    },
    mode: (chatId: string) => (transport as any).getChatMode(chatId, "group") as Promise<string>,
  };
}

function msg(patch: Partial<FeishuMessage> = {}): FeishuMessage {
  return {
    messageId: "om_1",
    chatId: "oc_group",
    chatType: "group",
    chatMode: "group",
    senderOpenId: "ou_user",
    msgType: "text",
    content: "{}",
    ...patch,
  } as FeishuMessage;
}

test("TC-BRIDGE-CHATMODE-01 话题模式群（chat_mode=group + group_message_type=thread）判为话题", async () => {
  const t = makeTransport(async () => ({ data: { chat_mode: "group", group_message_type: "thread" } }));
  assert.equal(await t.mode("oc_thread"), "topic");

  // 判定 → 会话 key：按 thread_id 分会话（不是整群一个会话）
  const inTopic = msg({ chatId: "oc_thread", chatMode: "topic", messageId: "om_2", threadId: "omt_t1" });
  assert.equal(conversationKey(inTopic), "group:oc_thread:thread:omt_t1");
  assert.equal(isTopicMessage(inTopic), true);
  // 同话题内引用回复仍留在同一个会话
  const quoted = msg({
    chatId: "oc_thread",
    chatMode: "topic",
    messageId: "om_3",
    threadId: "omt_t1",
    rootId: "om_1",
    parentId: "om_1",
  });
  assert.equal(conversationKey(quoted), conversationKey(inTopic));

  // 卡片落点：回到话题里（replyInThread），不是平铺到主消息流
  const store = new FeishuBridgeStore();
  store.bindConversation(conversationKey(quoted), quoted);
  assert.deepEqual(resolveCardTarget(store.getRoute(conversationKey(quoted))!), {
    replyToMessageId: "om_3",
    replyInThread: true,
  });
});

test("TC-BRIDGE-CHATMODE-02 group_message_type=chat 仍是普通群：整群一个会话、卡片平铺", async () => {
  const t = makeTransport(async () => ({ data: { chat_mode: "group", group_message_type: "chat" } }));
  assert.equal(await t.mode("oc_flat"), "group");

  const quoted = msg({ chatId: "oc_flat", chatMode: "group", messageId: "om_2", rootId: "om_1", parentId: "om_1" });
  assert.equal(conversationKey(quoted), "group:oc_flat");
  assert.equal(isTopicMessage(quoted), false);

  const store = new FeishuBridgeStore();
  store.bindConversation(conversationKey(quoted), quoted);
  assert.equal(store.getRoute("group:oc_flat")?.threadMessageId, undefined);
  assert.deepEqual(resolveCardTarget(store.getRoute("group:oc_flat")!), { chatId: "oc_flat" });
});

test("TC-BRIDGE-CHATMODE-03 老口径 chat_mode=topic 仍是话题（不能被新分支盖掉）", async () => {
  const t = makeTransport(async () => ({ data: { chat_mode: "topic" } }));
  assert.equal(await t.mode("oc_topic"), "topic");
});

test("TC-BRIDGE-CHATMODE-04 群信息缺失时按普通群（chat_mode 没有值）", async () => {
  const t = makeTransport(async () => ({ data: {} }));
  assert.equal(await t.mode("oc_empty"), "group");
});

test("TC-BRIDGE-CHATMODE-05 查询失败返回 unknown 并负缓存：不谎报 group、不重复打接口", async () => {
  const t = makeTransport(async () => {
    throw new Error("im:chat permission denied");
  });
  assert.equal(await t.mode("oc_noperm"), "unknown");
  assert.equal(t.calls, 1);

  // 失败不能当成普通群：消息带 thread_id 时仍按话题分会话
  const inTopic = msg({ chatId: "oc_noperm", chatMode: "unknown", threadId: "omt_n1" });
  assert.equal(conversationKey(inTopic), "group:oc_noperm:thread:omt_n1");

  // 负缓存生效：紧接着的消息不再打一次注定失败的接口
  assert.equal(await t.mode("oc_noperm"), "unknown");
  assert.equal(t.calls, 1);

  // 负缓存过期后会重试
  const until = (t.transport as any).chatModeUnknownUntil as Map<string, number>;
  until.set("oc_noperm", Date.now() - 1);
  assert.equal(await t.mode("oc_noperm"), "unknown");
  assert.equal(t.calls, 2);
});

test("TC-BRIDGE-CHATMODE-06 成功结果进正向缓存：同群后续消息不再查接口", async () => {
  const t = makeTransport(async () => ({ data: { chat_mode: "group", group_message_type: "thread" } }));
  assert.equal(await t.mode("oc_cache"), "topic");
  assert.equal(await t.mode("oc_cache"), "topic");
  assert.equal(t.calls, 1);
});
