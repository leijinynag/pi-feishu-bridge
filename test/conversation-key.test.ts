/**
 * 「一条消息归属哪个 Pi 会话 / 卡片落到哪里」单测（TC-BRIDGE-CONVKEY-*）
 *
 * 回归背景（2026-12）：普通群里「引用回复一条消息再 @ 机器人」会另起一个 Pi 会话，
 * 之前的上下文全断。根因在 conversationKey：它先判 `threadId || rootId || parentId`，
 * 再判 `chatMode === "topic"`，而飞书对普通群的引用回复同样会透传 root_id / parent_id，
 * 于是会话 key 从 `group:<chatId>` 变成 `group:<chatId>:thread:<id>`。
 *
 * 口径（owner 明确要求）：普通群 = 整群共用一个会话；话题群 = 按话题分会话。
 * 群类型拿不到（缺 `im:chat` 权限，`chatMode = "unknown"`）时退回「有 thread_id 即话题」，
 * 否则话题群会把所有话题并成一个会话、卡片还会另开新话题。
 *
 * 本文件同时覆盖 MUST-2 的整链断言：`bindConversation → getRoute → resolveCardTarget`，
 * 也就是「普通群的回答卡不嵌进回复链」真正生效的那个 gate。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-convkey-"));
process.env.FEISHU_DATA_DIR = dataDir;
const { conversationKey, isTopicContext, topicRootOf } = await import("../src/feishu/messages.ts");
const { isTopicMessage } = await import("../src/feishu/command-card.ts");
const { FeishuBridgeStore } = await import("../src/feishu/bridge-store.ts");
const { resolveCardTarget } = await import("../src/feishu/reply-card.ts");
const { FeishuScheduleService } = await import("../src/feishu/schedule-service.ts");
const { ScheduleStore } = await import("../src/feishu/schedule-store.ts");
import type { FeishuScheduler } from "../src/feishu/scheduler.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";
import type { FeishuMessage } from "../src/feishu/types.ts";

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

function msg(patch: Partial<FeishuMessage> = {}): FeishuMessage {
  return {
    messageId: "om_1",
    chatId: "oc_group",
    chatType: "group",
    // transport 给每条消息都带上 chatMode（p2p/group/topic/unknown），测试里别省
    chatMode: "group",
    senderOpenId: "ou_user",
    msgType: "text",
    content: "{}",
    ...patch,
  } as FeishuMessage;
}

test("TC-BRIDGE-CONVKEY-01 私聊 key 只看发送者，带回复链字段也不变", () => {
  const flat = msg({ chatType: "p2p", chatMode: "p2p", messageId: "om_a" });
  const quoted = msg({
    chatType: "p2p",
    chatMode: "p2p",
    messageId: "om_b",
    rootId: "om_a",
    parentId: "om_a",
    threadId: "omt_p2p",
  });
  assert.equal(conversationKey(flat), "p2p:ou_user");
  assert.equal(conversationKey(quoted), "p2p:ou_user");
});

test("TC-BRIDGE-CONVKEY-02 普通群：引用回复（rootId+parentId）与平铺消息是同一个会话", () => {
  const flat = conversationKey(msg({ messageId: "om_1" }));
  const quoted = conversationKey(
    msg({ messageId: "om_2", rootId: "om_1", parentId: "om_1", threadId: "omt_x" }),
  );
  const another = conversationKey(msg({ messageId: "om_3" }));

  assert.equal(flat, "group:oc_group"); // 普通群就是 group:<chatId>，不带 :thread:
  assert.equal(flat, quoted); // 连异常透传的 threadId 也不该分裂会话
  assert.equal(flat, another);
  assert.equal(quoted.includes(":thread:"), false);
});

test("TC-BRIDGE-CONVKEY-03 普通群 key 精确形态：group:<chatId>", () => {
  assert.equal(conversationKey(msg({ chatId: "oc_abc" })), "group:oc_abc");
  assert.equal(
    conversationKey(msg({ chatId: "oc_abc", rootId: "om_root", parentId: "om_parent" })),
    "group:oc_abc",
  );
});

test("TC-BRIDGE-CONVKEY-04 话题群：不同话题不同会话，同话题内引用回复仍是同一个", () => {
  const topicA = conversationKey(msg({ chatMode: "topic", messageId: "om_a1" }));
  const topicB = conversationKey(msg({ chatMode: "topic", messageId: "om_b1" }));
  assert.equal(topicA, "group:oc_group:thread:om_a1");
  assert.equal(topicB, "group:oc_group:thread:om_b1");
  assert.notEqual(topicA, topicB);

  // 话题内引用回复：飞书带的 root_id 就是话题根
  const quotedInA = conversationKey(
    msg({ chatMode: "topic", messageId: "om_a2", rootId: "om_a1", parentId: "om_a1" }),
  );
  assert.equal(quotedInA, topicA);

  // thread_id 优先于 root/parent（飞书话题群 threadId 才是话题标识）
  const withThread = conversationKey(
    msg({ chatMode: "topic", messageId: "om_a3", threadId: "omt_a1", rootId: "om_a1", parentId: "om_a1" }),
  );
  assert.equal(withThread, "group:oc_group:thread:omt_a1");
});

test("TC-BRIDGE-CONVKEY-05 话题群与普通群的 key 不互通", () => {
  const normal = conversationKey(msg({ chatMode: "group" }));
  const topic = conversationKey(msg({ chatMode: "topic", rootId: "om_root" }));
  assert.notEqual(normal, topic);
  assert.equal(topic, "group:oc_group:thread:om_root");
});

/**
 * 群类型未知 = 缺 `im:chat` 权限（本仓已把它定为非必需，扫码建应用也不申请）。
 * 兜底口径：只有 `thread_id` 才算话题。
 *   · 话题群：飞书给话题内每条消息都带 thread_id → 仍按话题分会话，不并成一个会话；
 *   · 普通群引用回复：只带 root_id / parent_id、**不带 thread_id** → 仍回落到群会话，
 *     所以原来的 bug 不会被放回来。
 * 这也是 `chatMode` 未知时**不**按 root/parent 判话题的理由：那样等于把 2984f757
 * 修掉的 bug 原样还回去。
 */
test("TC-BRIDGE-CONVKEY-06 群类型未知：带 threadId 按话题分，只有 root/parent 仍归群", () => {
  const viaThread = conversationKey(msg({ chatMode: "unknown", messageId: "om_u1", threadId: "omt_u1" }));
  assert.equal(viaThread, "group:oc_group:thread:omt_u1");
  assert.equal(isTopicContext(msg({ chatMode: "unknown", threadId: "omt_u1" })), true);
  assert.equal(isTopicMessage(msg({ chatMode: "unknown", threadId: "omt_u1" })), true);
  assert.equal(topicRootOf(msg({ chatMode: "unknown", threadId: "omt_u1", messageId: "om_u1" })), "omt_u1");

  const viaRootOnly = msg({ chatMode: "unknown", messageId: "om_u2", rootId: "om_1", parentId: "om_1" });
  assert.equal(conversationKey(viaRootOnly), "group:oc_group");
  assert.equal(isTopicContext(viaRootOnly), false);
  assert.equal(isTopicMessage(viaRootOnly), false);
  assert.equal(topicRootOf(viaRootOnly), undefined);

  // 没有 chatMode 字段的调用方等价于未知
  assert.equal(conversationKey(msg({ chatMode: undefined, threadId: "omt_u1" })), "group:oc_group:thread:omt_u1");
  assert.equal(conversationKey(msg({ chatMode: undefined, rootId: "om_1", parentId: "om_1" })), "group:oc_group");
});

test("TC-BRIDGE-CONVKEY-07 普通群的回答卡平铺（bindConversation → getRoute → resolveCardTarget）", () => {
  const store = new FeishuBridgeStore();
  const key = conversationKey(msg({ messageId: "om_2", rootId: "om_1", parentId: "om_1" }));
  store.bindConversation(key, msg({ messageId: "om_2", rootId: "om_1", parentId: "om_1" }));

  const route = store.getRoute(key);
  assert.ok(route);
  assert.equal(route.threadMessageId, undefined);
  assert.deepEqual(resolveCardTarget(route), { chatId: "oc_group" });
});

test("TC-BRIDGE-CONVKEY-08 话题群的回答卡留在话题里（replyInThread）", () => {
  const store = new FeishuBridgeStore();
  const quoted = msg({ chatMode: "topic", messageId: "om_t2", rootId: "om_t1", parentId: "om_t1" });
  const key = conversationKey(quoted);
  store.bindConversation(key, quoted);

  const route = store.getRoute(key);
  assert.ok(route);
  assert.equal(route.threadMessageId, "om_t1");
  assert.deepEqual(resolveCardTarget(route), { replyToMessageId: "om_t2", replyInThread: true });
});

test("TC-BRIDGE-CONVKEY-08b 群类型未知的话题消息也不丢话题落点", () => {
  const store = new FeishuBridgeStore();
  const quoted = msg({ chatMode: "unknown", messageId: "om_u2", threadId: "omt_u1" });
  const key = conversationKey(quoted);
  store.bindConversation(key, quoted);

  const route = store.getRoute(key);
  // 落点用消息自身 id（这条消息已经在话题里，reply_in_thread 会留在本话题），
  // 关键是「有落点」+ replyInThread，不能退化成平铺另开新话题
  assert.equal(route?.threadMessageId, "om_u2");
  assert.deepEqual(resolveCardTarget(route!), { replyToMessageId: "om_u2", replyInThread: true });
});

test("TC-BRIDGE-CONVKEY-09 旧 route 里的 threadMessageId 不会被粘性继承（普通群）", () => {
  const store = new FeishuBridgeStore();
  const key = "group:oc_sticky";
  // 模拟升级前留下的脏路由：带 threadMessageId
  store.bindScheduledRoute(key, { chatId: "oc_sticky", chatType: "group", threadMessageId: "om_old_thread" });
  assert.equal(store.getRoute(key)?.threadMessageId, "om_old_thread");

  // 群里下一条普通消息（引用回复也好、平铺也好）都必须把它清空
  store.bindConversation(key, msg({ chatId: "oc_sticky", messageId: "om_new", rootId: "om_old", parentId: "om_old" }));
  assert.equal(store.getRoute(key)?.threadMessageId, undefined);
  assert.deepEqual(resolveCardTarget(store.getRoute(key)!), { chatId: "oc_sticky" });
});

/** 定时任务落点：只有话题才算话题，普通群引用回复回落群主消息流 */
function scheduleService(now: number) {
  const store = new ScheduleStore(join(dataDir, `schedules-${now}.pi.json`));
  const transport = {
    isRunning: () => true,
    replyCard: async () => "om_reply",
    replyText: async () => "om_text",
    requestApi: async () => ({ code: 0, data: { name: "测试群", chat_mode: "group" } }),
    // 话题判定走 transport.getChatMode（与 conversationKey 同源）
    getChatMode: async () => "group",
  } as unknown as FeishuTransport;
  const service = new FeishuScheduleService({
    store,
    scheduler: {} as unknown as FeishuScheduler,
    getTransport: () => transport,
    now: () => now,
  });
  return { store, service };
}

const SCHED_NOW = new Date(2026, 10, 22, 10, 30, 0).getTime();

test("TC-BRIDGE-CONVKEY-10 定时任务落点：普通群引用回复不挂回复链，话题群记话题", async () => {
  const { store, service } = scheduleService(SCHED_NOW);

  await service.handleCommand(
    msg({ messageId: "om_norm_2", chatMode: "group", rootId: "om_norm_1", parentId: "om_norm_1" }),
    "每天 9:00 | 生成昨日订单日报",
  );
  const normalJob = store.list()[0];
  assert.ok(normalJob, "普通群应该建出任务");
  assert.equal(normalJob.target.threadMessageId, undefined);

  await service.handleCommand(
    msg({ messageId: "om_topic_2", chatMode: "topic", rootId: "om_topic_1", parentId: "om_topic_1" }),
    "每天 10:00 | 检查测服健康状态",
  );
  const topicJob = store.list().find((job) => job.id !== normalJob.id);
  assert.ok(topicJob, "话题群应该建出任务");
  assert.equal(topicJob.target.threadMessageId, "om_topic_1");
});

/**
 * 话题群里只有 parent_id（拿不到 thread/root）也要跟到被引用消息，而不是 messageId：
 * 两者都在同一话题内，但 parentId 更精确（scheduler 直接拿它当 replyToMessageId）。
 */
test("TC-BRIDGE-CONVKEY-11 定时任务落点：话题群只有 parentId 时跟到 parentId", async () => {
  const { store, service } = scheduleService(SCHED_NOW + 1000);
  await service.handleCommand(
    msg({ messageId: "om_p2", chatMode: "topic", parentId: "om_p1" }),
    "每天 11:00 | 汇总本周工单",
  );
  const job = store.list()[0];
  assert.ok(job);
  assert.equal(job.target.threadMessageId, "om_p1");
});

test("TC-BRIDGE-CONVKEY-12 定时任务落点：群类型未知时按 threadId 兜底", async () => {
  const { store, service } = scheduleService(SCHED_NOW + 2000);
  await service.handleCommand(
    msg({ messageId: "om_k2", chatMode: "unknown", threadId: "omt_k1" }),
    "每天 12:00 | 巡检",
  );
  const job = store.list()[0];
  assert.ok(job);
  assert.equal(job.target.threadMessageId, "omt_k1");
});
