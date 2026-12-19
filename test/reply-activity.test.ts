/** 主回复与独立卡共用真实会话分流和快照合并，只替换 Pi 输入、时间与飞书传输。 */
import test from "node:test";
import assert from "node:assert/strict";
import { PiConversationRuntime } from "../src/adapters/pi/PiConversationRuntime.ts";
import { ReplyActivity } from "../src/adapters/pi/reply-activity.ts";
import { SubagentStatusMonitor } from "../src/adapters/pi/subagent-status-bridge.ts";
import { SUBAGENT_SNAPSHOT_KIND, SUBAGENT_WIDGET_KEY, SUBAGENT_WIDGET_PREFIX } from "../src/feishu/subagent-status.ts";

const now = Date.parse("2026-12-19T12:55:40Z");
const start = "tool_execution_start", end = "tool_execution_end";

function harness() {
  const runtime = new PiConversationRuntime(process.cwd()) as any;
  const opens: string[] = [], updates: string[] = [];
  runtime.setSubagentStatusCardOps({
    openCard: async (key: string, card: object) => {
      opens.push(JSON.stringify(card));
      return `om_${key}`;
    },
    updateCard: async (id: string, card: object) => { updates.push(JSON.stringify([id, card])); },
  });
  runtime.independentSubagentCard = () => true;
  const key = "group:demo:thread:root";
  const monitor = new SubagentStatusMonitor({ key, onView: view => runtime.onSubagentView(key, view), log() {} });
  runtime.subagentMonitors.set(key, monitor);
  const widget = (runs: object[], omitted = {}) => monitor.handleWidget(SUBAGENT_WIDGET_KEY,
    [SUBAGENT_WIDGET_PREFIX + JSON.stringify({ kind: SUBAGENT_SNAPSHOT_KIND, version: 1, runs, omitted })]);
  const send = (toolName: string, type: string, toolCallId: string, rest: object = {}) =>
    runtime.forwardSessionEvent(key, monitor, { type, toolName, toolCallId, ...rest }, runtime.activeRuns.get(key)?.status);
  const flush = () => runtime.subagentCards.get(key)?.flush();
  async function turn(perform: (read: () => string) => void) {
    let source: (() => string) | undefined;
    const forwarded: string[] = [], finished: string[] = [];
    const status = {
      setSubagentStatusSource: (get: () => string) => { source = get; },
      updateFromEvent: (event: object) => forwarded.push(JSON.stringify(event)),
      finish: async (result: string) => { finished.push(result); },
    };
    const read = () => source?.() ?? "";
    runtime.ensureSessionFresh = async () => ({ sessionId: key, messages: [], prompt: async () => perform(read) });
    await runtime.promptWithImages(key, "核对", [], async () => {}, status);
    await flush();
    assert.deepEqual(finished, ["done"]);
    return { read, forwarded };
  }
  return { turn, send, widget, flush, opens, updates, dispose: () => runtime.disposeSubagentSession(key) };
}

test("主卡 58 步：工具重报去重，空闲刷新不改活动时间，主会话独立工作不开人数卡", async t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const h = harness();
  t.after(h.dispose);
  const frames: string[] = [];
  await h.turn(read => {
    frames.push(read());
    for (let i = 1; i <= 58; i++) {
      h.send("bash", start, `t${i}`);
      h.send("bash", end, `t${i}`);
    }
    h.send("bash", start, "t58");
    frames.push(read());
    t.mock.timers.tick(16_000);
    frames.push(read());
    h.send("bash", end, "t58");
    frames.push(read());
  });
  assert.match(frames[0], /主会话执行中.*子代理未派发\n.*已执行 0 步/);
  assert.match(frames[1], /已执行 58 步 · 最近活动 20:55:40/);
  assert.equal(frames[2], frames[1]);
  assert.match(frames[3], /已执行 58 步 · 最近活动 20:55:56/);
  assert.equal(h.opens.length, 0);
});

test("主卡与独立卡：调度不算人数，后台不等于等待，结束保留瞬时峰值且不泄露任务", async t => {
  const h = harness();
  t.after(h.dispose);
  const frames: string[] = [];
  const flow = (...states: string[]) => h.widget([{ id: "flow", kind: "workflow", state: "running",
    children: states.map((state, i) => ({ id: `lane-${i}`, kind: "step", state, agent: "角色甲", progressText: "内部内容" })),
  }]);
  const { forwarded } = await h.turn(read => {
    h.send("subagent_workflow", start, "w", { args: { script: "内部内容", args: { async: false } } });
    frames.push(read());
    flow("running", "queued");
    h.send("subagent_workflow", end, "w", { result: { details: { asyncId: "flow" } } });
    h.send("subagent_wait", start, "watch", { args: { nonBlocking: true } });
    frames.push(read());
    h.send("subagent_wait", end, "watch");
    h.send("subagent_wait", start, "a");
    h.send("subagent_wait", start, "b");
    h.send("subagent_wait", end, "a");
    h.send("subagent_wait", "tool_execution_update", "b", { partialResult: { content: "内部内容" } });
    flow("running", "running", "queued");
    frames.push(read());
    h.send("subagent_wait", end, "b");
    flow("complete", "running", "complete");
    frames.push(read());
    flow("complete", "complete", "complete");
    frames.push(read());
    h.widget([]);
    frames.push(read());
  });
  assert.match(frames[0], /主会话执行中\n.*正在调度/);
  assert.match(frames[1], /主会话执行中\n.*1 个运行中 · 1 个排队/);
  assert.match(frames[2], /主会话等待子代理返回\n.*2 个运行中 · 1 个排队/);
  assert.match(frames[3], /主会话执行中\n.*1 个运行中/);
  assert.match(frames[4], /正在调度/);
  assert.match(frames[5], /主会话继续执行\n.*子代理已结束.*并发峰值：2 个/);
  assert.equal(h.opens.length, 1);
  assert.match(h.updates.at(-1)!, /子代理已结束.*并发峰值：2 个/);
  assert.deepEqual(forwarded, []);
  assert.doesNotMatch([...frames, ...h.opens, ...h.updates].join(""), /角色甲|lane-|内部内容/);
});

test("主卡跨轮仅继承还在跑的批次，不复用旧步数、旧终态或上一张卡的回调", async t => {
  const h = harness();
  t.after(h.dispose);
  const live = { id: "bg", kind: "subagent", state: "running" };
  const first = await h.turn(() => {
    h.send("read", start, "r");
    h.widget([live], { children: 3 });
  });
  const old = first.read();
  assert.match(old, /至少 1 个运行中\n.*已执行 1 步/);
  let inherited = "";
  const second = await h.turn(read => {
    inherited = read();
    h.widget([{ ...live, state: "failed" }]);
  });
  assert.match(inherited, /至少 1 个运行中\n.*已执行 0 步/);
  assert.match(second.read(), /⚠️ 子代理已结束.*峰值：至少 1 个.*失败/);
  assert.equal(first.read(), old);
  const third = await h.turn(() => {});
  assert.match(third.read(), /子代理未派发/);
  assert.doesNotMatch(third.read(), /峰值|失败/);
  assert.equal(h.opens.length, 1);
});

test("回执未交接：主卡不报告成功；断流后与独立卡都显示未知", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const h = harness();
  t.after(h.dispose);
  let initial = "", receipt = "";
  const { read } = await h.turn(frame => {
    h.send("subagent", start, "s", { args: { tasks: [{ agent: "甲" }, { agent: "乙" }] } });
    initial = frame();
    h.send("subagent", end, "s", { result: { details: { asyncId: "missing" } } });
    receipt = frame();
    t.mock.timers.tick(10_001);
  });
  assert.match(initial, /正在派发 2 个/);
  assert.doesNotMatch(initial, /2 个运行中/);
  assert.match(receipt, /正在调度/);
  assert.match(read(), /已停止跟踪.*未知/);
  assert.doesNotMatch(read(), /✅|已结束/);
  assert.match(h.updates.at(-1)!, /未知/);
});

test("只在确实阻塞时显示等待：兼容前台嵌套参数、校验、非阻塞订阅和中断清理", t => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const activity = new ReplyActivity();
  const base = { type: start, toolCallId: "call", toolName: "subagent" };
  activity.observe({ ...base, args: { async: false, validate: true } }, true);
  assert.doesNotMatch(activity.render(), /等待/);
  activity.observe({ ...base, args: { args: { async: false } } }, true);
  assert.match(activity.render(), /主会话等待子代理返回/);
  activity.observe({ type: "agent_settled" }, false);
  assert.doesNotMatch(activity.render(), /等待/);
  activity.observe({ ...base, toolName: "subagent_wait", args: { nonBlocking: true } }, true);
  assert.doesNotMatch(activity.render(), /等待/);
  t.mock.timers.tick(1000);
  activity.touch();
  assert.match(activity.render(), /最近活动 20:55:41/);
});
