/**
 * WS 重新连接后「历史消息全部丢弃」的回归用例（TC-BRIDGE-HISTORY-*）。
 *
 * 背景：飞书 WS 断线重连（含桥接重启后重新建连）时，服务端会把断连期间积压/待重推的
 * 消息补发过来；这些消息的 create_time 早于当前连接就绪时刻，不应在连接恢复后
 * 突然触发一轮新回复。
 *
 * 覆盖：
 * 1. onReady 后：早于就绪时刻（超出时钟容差）的消息丢弃、不触发 onMessage、落日志；
 * 2. 就绪后新消息正常处理；就绪前 2 秒内的消息按时钟偏差容忍保留；
 * 3. onReconnecting 期间一律丢弃；onReconnected 刷新就绪时刻后，断连前创建的消息丢弃、
 *    重连后创建的消息放行；
 * 4. 时间戳缺失 fail-open；秒/微秒口径与 header 兜底时间戳可识别；
 * 5. stop() 清空就绪时刻，不再拦截。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-ws-history-"));
process.env.FEISHU_DATA_DIR = dataDir;
const { FeishuTransport, WS_HISTORY_CLOCK_SKEW_MS } = await import("../src/feishu/transport.ts");

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

type Received = { messageId: string; chatId: string };

function makeTransport() {
  const received: Received[] = [];
  const t: any = Object.create(FeishuTransport.prototype);
  t.config = { appId: "cli_test", appSecret: "secret", domain: "feishu" };
  t.running = true;
  t.wsFailed = false;
  t.wsReadyEpochMs = 0;
  t.wsReconnecting = false;
  t.chatModeCache = new Map();
  t.chatModeUnknownUntil = new Map();
  t.botOutboundMessageIds = new Set();
  t.onMessage = async (msg: Received) => {
    received.push(msg);
  };
  t.onCardAction = async () => undefined;
  return { t, received };
}

/** SDK 的 EventDispatcher.parse 会把 header + event 平铺到顶层，这里按实际形态造事件 */
function makeEvent(message: Record<string, unknown>, headerCreateTime?: string) {
  return {
    event_type: "im.message.receive_v1",
    create_time: headerCreateTime ?? String(message.create_time ?? ""),
    message,
    sender: { sender_type: "user", sender_id: { open_id: "ou_user" } },
  };
}

function makeMessage(over: Record<string, unknown> = {}) {
  return {
    message_id: "om_1",
    chat_id: "oc_1",
    chat_type: "p2p",
    message_type: "text",
    content: JSON.stringify({ text: "你好" }),
    create_time: String(Date.now()),
    ...over,
  };
}

function logEvents(): Array<{ event: string; details?: Record<string, unknown> }> {
  try {
    return readFileSync(join(dataDir, "debug.pi.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test("TC-BRIDGE-HISTORY-01 onReady 后：早于就绪时刻的历史消息直接丢弃", async () => {
  const { t, received } = makeTransport();
  const params = t.buildWsClientParams({ LoggerLevel: { error: 1 } }, "https://open.feishu.cn");
  params.onReady();
  const readyAt = t.wsReadyEpochMs;
  assert.ok(readyAt > 0, "onReady 必须记录连接就绪时刻");

  const old = makeMessage({ message_id: "om_old", create_time: String(readyAt - 60_000) });
  await t.handleRawMessage(makeEvent(old));

  assert.equal(received.length, 0, "历史消息不能触发 onMessage");
  assert.ok(
    logEvents().some((l) => l.event === "feishu.message.discarded_history" && l.details?.messageId === "om_old"),
    "必须落 feishu.message.discarded_history 日志",
  );
});

test("TC-BRIDGE-HISTORY-02 就绪后的新消息正常处理；容差内的消息不误杀", async () => {
  const { t, received } = makeTransport();
  const params = t.buildWsClientParams({ LoggerLevel: { error: 1 } }, "https://open.feishu.cn");
  params.onReady();
  const readyAt = t.wsReadyEpochMs;

  const fresh = makeMessage({ message_id: "om_fresh", create_time: String(readyAt + 500) });
  await t.handleRawMessage(makeEvent(fresh));
  assert.deepEqual(received.map((m) => m.messageId), ["om_fresh"]);

  // 本机时钟略快于服务端时，刚发的消息 create_time 可能略早于 readyAt：容差内必须放行
  const nearEdge = makeMessage({
    message_id: "om_edge",
    create_time: String(readyAt - (WS_HISTORY_CLOCK_SKEW_MS - 100)),
  });
  await t.handleRawMessage(makeEvent(nearEdge));
  assert.deepEqual(received.map((m) => m.messageId), ["om_fresh", "om_edge"]);

  // 略超出容差即判历史丢弃
  const justOld = makeMessage({
    message_id: "om_just_old",
    create_time: String(readyAt - (WS_HISTORY_CLOCK_SKEW_MS + 100)),
  });
  await t.handleRawMessage(makeEvent(justOld));
  assert.deepEqual(received.map((m) => m.messageId), ["om_fresh", "om_edge"]);
});

test("TC-BRIDGE-HISTORY-03 重连窗口：重连中一律丢弃，onReconnected 刷新后断连前消息仍丢弃", async () => {
  const { t, received } = makeTransport();
  const params = t.buildWsClientParams({ LoggerLevel: { error: 1 } }, "https://open.feishu.cn");
  params.onReady();

  // 重连中到达的消息：即使是「上一轮连接就绪之后」创建的，也属于断连期间的积压消息
  params.onReconnecting();
  const duringReconnect = makeMessage({ message_id: "om_during_reconnect", create_time: String(Date.now() + 1_000) });
  await t.handleRawMessage(makeEvent(duringReconnect));
  assert.equal(received.length, 0, "重连中到达的事件一律丢弃");

  // 模拟断连了一段时间后重连成功
  const disconnectedAt = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 20));
  params.onReconnected();
  const reconnectedAt = t.wsReadyEpochMs;
  assert.ok(reconnectedAt > disconnectedAt, "onReconnected 必须刷新连接就绪时刻");

  // 断连期间（早于重连成功时刻）创建的历史消息必须丢弃
  const backlog = makeMessage({ message_id: "om_backlog", create_time: String(reconnectedAt - 5_000) });
  await t.handleRawMessage(makeEvent(backlog));
  assert.equal(received.length, 0, "断连期间积压的消息必须丢弃");

  // 重连成功后新发的消息正常处理
  const after = makeMessage({ message_id: "om_after", create_time: String(reconnectedAt + 500) });
  await t.handleRawMessage(makeEvent(after));
  assert.deepEqual(received.map((m) => m.messageId), ["om_after"]);
});

test("TC-BRIDGE-HISTORY-04 时间戳口径兼容与缺失 fail-open", async () => {
  const { t, received } = makeTransport();
  const params = t.buildWsClientParams({ LoggerLevel: { error: 1 } }, "https://open.feishu.cn");
  params.onReady();

  // 秒级时间戳（header 兜底）也能识别为历史消息
  const nowSec = Math.floor((t.wsReadyEpochMs - 60_000) / 1000);
  const secEvent = makeEvent(makeMessage({ message_id: "om_sec", create_time: undefined }), String(nowSec));
  await t.handleRawMessage(secEvent);
  assert.equal(received.length, 0, "秒级 header 时间戳也要判成历史消息");

  // 微秒级时间戳也能识别
  const oldMicros = String((t.wsReadyEpochMs - 60_000) * 1000);
  const microsEvent = makeEvent(makeMessage({ message_id: "om_micros", create_time: undefined }), oldMicros);
  await t.handleRawMessage(microsEvent);
  assert.equal(received.length, 0, "微秒级 header 时间戳也要判成历史消息");

  // 时间戳完全缺失：无法判断历史，保持原有行为放行
  const noTsMsg = makeMessage({ message_id: "om_no_ts", create_time: undefined });
  const noTsEvent = { event_type: "im.message.receive_v1", message: noTsMsg, sender: { sender_type: "user", sender_id: { open_id: "ou_user" } } };
  await t.handleRawMessage(noTsEvent);
  assert.deepEqual(received.map((m) => m.messageId), ["om_no_ts"]);
});

test("TC-BRIDGE-HISTORY-05 stop() 清空就绪时刻，停止后不再拦截", async () => {
  const { t, received } = makeTransport();
  const params = t.buildWsClientParams({ LoggerLevel: { error: 1 } }, "https://open.feishu.cn");
  params.onReady();
  await t.stop();
  assert.equal(t.wsReadyEpochMs, 0);
  assert.equal(t.wsReconnecting, false);

  const old = makeMessage({ message_id: "om_after_stop", create_time: String(Date.now() - 60_000) });
  await t.handleRawMessage(makeEvent(old));
  assert.deepEqual(received.map((m) => m.messageId), ["om_after_stop"]);
});
