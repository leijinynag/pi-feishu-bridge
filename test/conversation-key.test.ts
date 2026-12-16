/**
 * 「一条消息归属哪个 Pi 会话」单测（TC-BRIDGE-CONVKEY-*）
 *
 * 回归背景（2026-12）：普通群里「引用回复一条消息再 @ 机器人」会另起一个 Pi 会话，
 * 之前的上下文全断。根因在 conversationKey：它先判 `threadId || rootId || parentId`，
 * 再判 `chatMode === "topic"`，而飞书对普通群的引用回复同样会透传 root_id / parent_id，
 * 于是会话 key 从 `group:<chatId>` 变成 `group:<chatId>:thread:<id>`。
 *
 * 口径（owner 明确要求）：普通群 = 整群共用一个会话；话题群 = 按话题分会话。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conversationKey } from "../src/feishu/messages.ts";
import { FeishuScheduleService } from "../src/feishu/schedule-service.ts";
import { ScheduleStore } from "../src/feishu/schedule-store.ts";
import type { FeishuScheduler } from "../src/feishu/scheduler.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";
import type { FeishuMessage } from "../src/feishu/types.ts";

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
  assert.equal(flat, quoted);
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

/** 定时任务落点判定：只有话题群才记话题，普通群引用回复回落群主消息流 */
test("TC-BRIDGE-CONVKEY-06 定时任务落点：普通群引用回复不挂回复链，话题群记话题", async () => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-convkey-"));
  const store = new ScheduleStore(join(dir, "schedules.pi.json"));
  const transport = {
    isRunning: () => true,
    replyCard: async () => "om_reply",
    replyText: async () => "om_text",
    requestApi: async () => ({ code: 0, data: { name: "测试群", chat_mode: "group" } }),
  } as unknown as FeishuTransport;
  const service = new FeishuScheduleService({
    store,
    scheduler: {} as unknown as FeishuScheduler,
    getTransport: () => transport,
    now: () => new Date(2026, 10, 22, 10, 30, 0).getTime(),
  });

  try {
    await service.handleCommand(
      msg({
        messageId: "om_norm_2",
        chatMode: "group",
        rootId: "om_norm_1",
        parentId: "om_norm_1",
      }),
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
