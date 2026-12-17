/**
 * 「群类型」判据单测（TC-BRIDGE-CHATMODE-*）
 *
 * 回归背景（2026-12，第二轮复核 N1/MUST-4）：官方推荐的**话题模式群**是
 * `chat_mode = "group"` + `group_message_type = "thread"`，**不是** `chat_mode = "topic"`。
 * 只看 `chat_mode` 会把这类群当普通群 → 整群并成一个会话、卡片平铺到主消息流；
 * 而 0.8.75（修复前）是按 `thread_id` 分会话的，所以这是回归。
 *
 * 这里不 mock 上层：真的调 `transport.getChatMode`，再把拿到的 chatMode 喂给
 * `conversationKey` / `isTopicMessage` / 路由链，断言「判定 → 分会话 → 卡片落点」整条链；
 * TC-07/08 再把整条链接到定时任务的真业务入口（`FeishuScheduleService.handleAction`）。
 *
 * **数据目录必须隔离**：`FeishuBridgeStore` 默认落 `<工作区>/.pi/feishu/bridge.pi.json`
 * （见 config.getRuntimeSource），不隔离就会把 oc_thread / oc_flat 这些假路由写进
 * 真实工作区的路由表。所以这里先设 `FEISHU_DATA_DIR` 再动态 import（与
 * conversation-key.test.ts / compact.test.ts 同手法）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-chatmode-"));
process.env.FEISHU_DATA_DIR = dataDir;

const { FeishuTransport } = await import("../src/feishu/transport.ts");
const { conversationKey } = await import("../src/feishu/messages.ts");
const { isTopicMessage } = await import("../src/feishu/command-card.ts");
const { FeishuBridgeStore } = await import("../src/feishu/bridge-store.ts");
const { resolveCardTarget } = await import("../src/feishu/reply-card.ts");
const { FeishuScheduleService } = await import("../src/feishu/schedule-service.ts");
const { ScheduleStore } = await import("../src/feishu/schedule-store.ts");
import type { FeishuMessage } from "../src/feishu/types.ts";

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

type ChatData = { chat_mode?: string; group_message_type?: string; name?: string };

/** 假 SDK：只实现 im.v1.chat.get 与会话名查询，并记下 get 的调用次数 */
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
    // chatInfo 里的会话名查询（requestApi → sdkClient.request）
    request: async () => ({ code: 0, data: { name: "测试群" } }),
  };
  // isRunning() = running && !wsFailed；不置位的话业务层会直接走「没连上飞书」分支
  (transport as any).running = true;
  return {
    transport,
    get calls() {
      return calls;
    },
    mode: (chatId: string) => (transport as any).getChatMode(chatId, "group") as Promise<string>,
    unknownUntil: () => (transport as any).chatModeUnknownUntil as Map<string, number>,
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

  // 隔离证据：路由只落在临时目录，真实工作区的 .pi/feishu 不该被动
  assert.ok(store.getRoute(conversationKey(quoted))?.sessionKey);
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
  t.unknownUntil().set("oc_noperm", Date.now() - 1);
  assert.equal(await t.mode("oc_noperm"), "unknown");
  assert.equal(t.calls, 2);
});

test("TC-BRIDGE-CHATMODE-06 成功结果进正向缓存：同群后续消息不再查接口", async () => {
  const t = makeTransport(async () => ({ data: { chat_mode: "group", group_message_type: "thread" } }));
  assert.equal(await t.mode("oc_cache"), "topic");
  assert.equal(await t.mode("oc_cache"), "topic");
  assert.equal(t.calls, 1);
});

/**
 * 守住 transport.getChatMode 成功分支里的 `chatModeUnknownUntil.delete(chatId)`：
 * 那句「成功就清负缓存」以前没有任何断言看着（删掉它整套测试照样绿）。
 * 这里直接盯这条负缓存条目本身 —— 行为和状态一起断言，删了那句立刻红。
 */
test("TC-BRIDGE-CHATMODE-07 失败后转成功要清掉负缓存条目（不能留脏状态）", async () => {
  let fail = true;
  const t = makeTransport(async () => {
    if (fail) throw new Error("ECONNRESET");
    return { data: { chat_mode: "topic" } };
  });

  assert.equal(await t.mode("oc_flip"), "unknown");
  const until = t.unknownUntil();
  assert.equal(until.has("oc_flip"), true, "失败必须写入负缓存，否则缺权限的群会被每条消息白打一次接口");
  assert.ok((until.get("oc_flip") ?? 0) > Date.now(), "负缓存条目必须是「未来过期」，否则等于没缓存");
  assert.equal(t.calls, 1);

  // 负缓存期内的再次询问：不再打接口
  assert.equal(await t.mode("oc_flip"), "unknown");
  assert.equal(t.calls, 1);

  // 过期后重试并成功 → 必须把负缓存条目删掉，且正向缓存接管后续询问
  until.set("oc_flip", Date.now() - 1);
  fail = false;
  assert.equal(await t.mode("oc_flip"), "topic");
  assert.equal(until.has("oc_flip"), false, "成功查询必须清掉负缓存条目（getChatMode 里的 delete）");

  assert.equal(await t.mode("oc_flip"), "topic");
  assert.equal(t.calls, 2, "之后走正向缓存，不再打接口");
});

/** 定时任务落点：真 transport.getChatMode + 真 FeishuScheduleService.handleAction */
async function scheduleHarness(handler: () => Promise<{ data: ChatData }>) {
  const t = makeTransport(handler);
  const store = new ScheduleStore(join(dataDir, `schedules-${Math.random().toString(36).slice(2)}.pi.json`));
  const service = new FeishuScheduleService({
    store,
    scheduler: {} as any,
    getTransport: () => t.transport,
    now: () => Date.now(),
  });
  return { ...t, store, service };
}

test("TC-BRIDGE-CHATMODE-08 话题模式群里点「改通知到这里」落到当前话题，不是群主消息流", async () => {
  const t = await scheduleHarness(async () => ({ data: { chat_mode: "group", group_message_type: "thread" } }));
  const job = t.store.create({
    name: "日报",
    prompt: "生成日报",
    kind: "cron",
    cron: "0 9 * * *",
    timeLabel: "每天 09:00",
    target: { chatId: "oc_old", chatType: "group" },
  });

  await t.service.handleAction({
    messageId: "om_btn_in_topic",
    chatId: "oc_thread",
    operatorOpenId: "ou_user",
    value: { action: "pi_feishu_sched_notify", id: job.id },
  });

  const target = t.store.get(job.id)!.target;
  assert.equal(target.chatId, "oc_thread");
  assert.equal(target.threadMessageId, "om_btn_in_topic", "话题模式群必须把通知挂回当前话题（chat_mode=group 但 group_message_type=thread）");
});

test("TC-BRIDGE-CHATMODE-09 普通群里点「改通知到这里」仍回群主消息流", async () => {
  const t = await scheduleHarness(async () => ({ data: { chat_mode: "group", group_message_type: "chat" } }));
  const job = t.store.create({
    name: "日报",
    prompt: "生成日报",
    kind: "cron",
    cron: "0 9 * * *",
    timeLabel: "每天 09:00",
    target: { chatId: "oc_old", chatType: "group" },
  });

  await t.service.handleAction({
    messageId: "om_btn_flat",
    chatId: "oc_flat",
    operatorOpenId: "ou_user",
    value: { action: "pi_feishu_sched_notify", id: job.id },
  });

  const target = t.store.get(job.id)!.target;
  assert.equal(target.chatId, "oc_flat");
  assert.equal(target.threadMessageId, undefined, "普通群不能把通知挂到某条消息的回复链上");
});
