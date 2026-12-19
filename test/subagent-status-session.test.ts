/** 走真实会话宿主的卡片分流；只替换 Pi 事件来源与飞书传输，不启动 daemon。 */
import test from "node:test";
import assert from "node:assert/strict";
import { PiConversationRuntime } from "../src/adapters/pi/PiConversationRuntime.ts";
import { SubagentStatusMonitor } from "../src/adapters/pi/subagent-status-bridge.ts";
import { SUBAGENT_WIDGET_KEY, SUBAGENT_WIDGET_PREFIX } from "../src/feishu/subagent-status.ts";

function harness() {
  const key = "group:chat:thread:root";
  const runtime = new PiConversationRuntime(process.cwd()) as any;
  const opened: string[] = [], updates: string[] = [], forwarded: string[] = [];
  runtime.setSubagentStatusCardOps({
    openCard: async (target: string, card: object) => {
      opened.push(JSON.stringify([target, card]));
      return "om_card";
    },
    updateCard: async (id: string, card: object) => { updates.push(JSON.stringify([id, card])); },
  });
  const monitor = new SubagentStatusMonitor({ key, onView: view => runtime.onSubagentView(key, view), log() {} });
  runtime.subagentMonitors.set(key, monitor);
  const status = { updateFromEvent: (event: any) => forwarded.push(event.toolName) };
  const send = (toolName: string, type: string, data: object = {}) => runtime.forwardSessionEvent(key, monitor,
    { toolName, type, toolCallId: "dispatch", ...data }, status);
  const flush = () => runtime.subagentCards.get(key)?.flush();
  const widget = (runs: object[]) => monitor.handleWidget(SUBAGENT_WIDGET_KEY, [SUBAGENT_WIDGET_PREFIX + JSON.stringify({
    kind: "pi-subagents.async-status-snapshot", version: 1, runs,
  })]);
  return { key, runtime, monitor, opened, updates, forwarded, send, widget, flush };
}

test("真实两路 workflow 轨迹：主回复尚未结束就发到对应话题，调度间隙和跨轮不另开卡", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
  const { runtime, key, opened, updates, forwarded, send, widget, flush } = harness();
  send("subagent_agents", "tool_execution_start");
  send("subagent_status", "tool_execution_start");
  send("subagent_workflow", "tool_execution_start", { args: { validate: true } });
  send("read", "tool_execution_start");
  await flush();
  assert.equal(opened.length, 0);
  send("subagent_workflow", "tool_execution_start", { args: { script: "内部任务" } });
  await flush();
  assert.equal(opened.length, 1);
  assert.ok(opened[0].includes(key));
  assert.match(opened[0], /派发|调度/);
  const root = { id: "w", kind: "workflow", state: "running" };
  widget([{ ...root, state: "queued" }]);
  send("subagent_workflow", "tool_execution_end", { result: { details: { asyncId: "w" } } });
  send("subagent_wait", "tool_execution_update", { partialResult: { content: "内部任务" } });
  async function step(...states: string[]) {
    widget([{ ...root, children: states.map((state, i) => ({ id: `lane-${i}`, agent: "scout", kind: "step", state })) }]);
    await flush();
    t.mock.timers.tick(30_000);
    await flush();
    return updates.at(-1)!;
  }
  assert.match(await step("running", "queued"), /1 个运行中 · 1 个排队/);
  assert.match(await step("running", "running"), /2 个运行中/);
  runtime.afterSubagentTurn(key);
  assert.match(await step("complete", "running"), /1 个运行中/);
  assert.doesNotMatch(await step("complete", "complete"), /已结束|1 个运行中/);
  assert.match(await step("complete", "complete", "running"), /1 个运行中/);
  widget([]);
  await flush();
  assert.equal(opened.length, 1);
  assert.match(updates.at(-1)!, /已结束.*峰值.*2 个/);
  assert.ok(updates.every(row => row.includes("om_card")));
  assert.doesNotMatch([...opened, ...updates].join(""), /内部任务|scout|lane-/);
  assert.ok(forwarded.includes("read"));
  assert.ok(!forwarded.includes("subagent_wait"));
  runtime.disposeSubagentSession(key);
});

test("普通 tasks 派发不把请求数算成运行，启动失败不留活卡，空闲会话收到后台快照也可开卡", async () => {
  const { runtime, key, opened, updates, forwarded, send, widget, flush } = harness();
  send("subagent", "tool_execution_start", { args: { tasks: [{ agent: "x" }, { agent: "x" }] } });
  await flush();
  assert.match(opened[0], /派发 2 个/);
  assert.doesNotMatch(opened[0], /2 个运行中/);
  send("subagent", "tool_execution_end", { result: { details: { startFailed: true } }, isError: true });
  await flush();
  assert.match(updates.at(-1)!, /失败/);
  assert.ok(!forwarded.includes("subagent"));
  widget([{ id: "another", kind: "subagent", state: "running" }]);
  await flush();
  assert.equal(opened.length, 2);
  runtime.disposeSubagentSession(key);
  await flush();
});

test("异步回执早于首帧：不把工具返回当完成，断流不报成功", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
  const { runtime, key, opened, updates, send, widget, flush } = harness();
  function dispatch(id: string) {
    send("subagent", "tool_execution_start", { args: { agent: "scout" } });
    send("subagent", "tool_execution_end", { result: { details: { asyncId: id } } });
    runtime.afterSubagentTurn(key);
  }
  dispatch("bg");
  await flush();
  assert.equal(opened.length, 1);
  assert.equal(updates.length, 0);
  widget([{ id: "bg", state: "running", kind: "subagent" }]);
  await flush();
  assert.equal(updates.length, 0);
  t.mock.timers.tick(30_000);
  await flush();
  assert.match(updates.at(-1)!, /1 个运行中/);
  widget([]);
  await flush();
  assert.match(updates.at(-1)!, /已结束.*峰值.*1 个/);
  assert.equal(opened.length, 1);
  dispatch("lost");
  await flush();
  t.mock.timers.tick(10_001);
  await flush();
  assert.match(updates.at(-1)!, /未知/);
  assert.equal(opened.length, 2);
  runtime.disposeSubagentSession(key);
});

test("独立卡关闭时保留原回复事件；会话替换后旧监视器不再开卡", async () => {
  const { runtime, key, opened, send, widget, flush, forwarded } = harness();
  runtime.independentSubagentCard = () => false;
  send("subagent", "tool_execution_start", { args: { agent: "scout" } });
  send("subagent_wait", "tool_execution_update");
  await flush();
  assert.deepEqual(forwarded, ["subagent", "subagent_wait"]);
  runtime.disposeSubagentSession(key);
  runtime.independentSubagentCard = () => true;
  widget([{ id: "r", state: "running", kind: "subagent" }]);
  await flush();
  assert.equal(opened.length, 0);
});

test("两路 workflow 的突发变化：首卡立即显示，30 秒只补最后人数，结束立即显示峰值", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
  const { runtime, key, opened, updates, send, widget, flush } = harness();
  const frame = (...states: string[]) => widget([{ id: "flow", kind: "workflow", state: "running",
    children: states.map((state, i) => ({ kind: "step", id: `part${i}`, state })),
  }]);
  send("subagent_workflow", "tool_execution_start", { args: { async: true } });
  await flush();
  t.mock.timers.tick(238);
  frame("queued");
  send("subagent_workflow", "tool_execution_end", { result: { details: { asyncId: "flow" } } });
  await flush();
  t.mock.timers.tick(22);
  frame("running", "queued");
  await flush();
  t.mock.timers.tick(6);
  frame("running", "running");
  await flush();
  t.mock.timers.tick(29_999 - 266);
  await flush();
  assert.equal(opened.length, 1);
  assert.equal(updates.length, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(updates.length, 1);
  assert.match(updates.at(-1)!, /2 个运行中/);
  frame("running", "complete");
  widget([]);
  await flush();
  assert.match(updates.at(-1)!, /已结束.*峰值.*2 个/);
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(updates.length, 2);
  runtime.disposeSubagentSession(key);
});

test("同批两个回执只有一个收到快照，另一个失联时不能把整批标记为成功", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
  const { runtime, key, opened, updates, send, widget, flush } = harness();
  for (const id of ["seen", "lost"]) {
    send("subagent", "tool_execution_start", { toolCallId: id, args: { agent: "scout" } });
    send("subagent", "tool_execution_end", { toolCallId: id, result: { details: { asyncId: id } } });
  }
  widget([{ id: "seen", kind: "subagent", state: "running" }]);
  await flush();
  t.mock.timers.tick(10_001);
  await flush();
  widget([]);
  await flush();
  assert.equal(opened.length, 1);
  assert.doesNotMatch(updates.at(-1)!, /✅|green/);
  assert.match(updates.at(-1)!, /未知/);
  runtime.disposeSubagentSession(key);
});
