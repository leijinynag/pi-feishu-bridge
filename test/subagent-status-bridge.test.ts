/**
 * 会话级 pi-subagents 监视器测试：widget 快照解析、ready/RPC status 兜底、隔离与清理。
 * 用假 eventBus，不依赖 pi-subagents 运行时或网络。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { SubagentStatusMonitor } from "../src/adapters/pi/subagent-status-bridge.ts";
import { SUBAGENT_WIDGET_KEY, SUBAGENT_WIDGET_PREFIX } from "../src/feishu/subagent-status.ts";

class FakeBus {
  private handlers = new Map<string, Set<(data: unknown) => void>>();
  emitted: Array<{ event: string; data: any }> = [];
  on(event: string, handler: (data: unknown) => void) {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
    return () => set!.delete(handler);
  }
  emit(event: string, data: unknown) {
    this.emitted.push({ event, data });
    for (const handler of [...(this.handlers.get(event) ?? [])]) handler(data);
  }
}

const T0 = 1_700_000_000_000;

function snapshot() {
  return {
    kind: "pi-subagents.async-status-snapshot",
    version: 1,
    runs: [
      {
        id: "run-1",
        kind: "subagent",
        label: "reviewer",
        state: "running",
        startedAt: T0,
        children: [
          {
            id: "step:0",
            kind: "step",
            label: "reviewer",
            state: "running",
            agent: "reviewer",
            startedAt: T0,
            progressText: "正在独立评审",
            activity: { currentTool: "bash" },
          },
        ],
      },
    ],
  };
}

test("widget 快照：只认 subagent-async，解析后回调 onView；dispose 后不再回调", () => {
  const bus = new FakeBus();
  const views: Array<{ count: number; source: string }> = [];
  const monitor = new SubagentStatusMonitor({
    key: "p2p:u1",
    bus: bus as any,
    onView: (view, _snap, source) => views.push({ count: view.activeCount, source }),
    log: () => {},
  });

  monitor.handleWidget("other", [`${SUBAGENT_WIDGET_PREFIX}${JSON.stringify(snapshot())}`]);
  assert.equal(views.length, 0);

  monitor.handleWidget(SUBAGENT_WIDGET_KEY, [`${SUBAGENT_WIDGET_PREFIX}${JSON.stringify(snapshot())}`]);
  assert.equal(views.length, 1);
  assert.equal(views[0].count, 1);
  assert.equal(views[0].source, "widget");
  assert.equal(monitor.getView().active[0].agent, "reviewer");
  assert.equal(monitor.getView().active[0].activity, "正在独立评审 · bash");

  monitor.handleWidget(SUBAGENT_WIDGET_KEY, undefined);
  assert.equal(monitor.getView().activeCount, 0);

  monitor.dispose();
  monitor.handleWidget(SUBAGENT_WIDGET_KEY, [`${SUBAGENT_WIDGET_PREFIX}${JSON.stringify(snapshot())}`]);
  assert.equal(views.length, 2, "dispose 后不再回调");
});

test("ready 后发 RPC status，收到 asyncSnapshot 可播种状态；失败回复不崩", () => {
  const bus = new FakeBus();
  const views: string[] = [];
  const monitor = new SubagentStatusMonitor({
    key: "p2p:u2",
    bus: bus as any,
    onView: (_view, _snap, source) => views.push(source),
    log: () => {},
  });

  bus.emit("subagents:rpc:v1:ready", {
    version: 1,
    capabilities: { status: true, fleetStatus: { version: 1 }, asyncStatusSnapshot: { version: 1 } },
  });
  const request = bus.emitted.find((item) => item.event === "subagents:rpc:v1:request");
  assert.ok(request, "ready 后应发起一次 status RPC");
  assert.equal(request!.data.method, "status");
  assert.equal(request!.data.version, 1);

  bus.emit(`subagents:rpc:v1:reply:${request!.data.requestId}`, {
    version: 1,
    requestId: request!.data.requestId,
    success: true,
    data: { asyncSnapshot: snapshot(), fleet: { entries: [] } },
  });
  assert.equal(monitor.getView().activeCount, 1);
  assert.match(views.join(","), /rpc-snapshot/);

  // 再收到成功但无 snapshot 的回复（fleet 兜底）→ 不抛错
  bus.emit("subagent:jobs-changed", { version: 1 });
  const second = bus.emitted.filter((item) => item.event === "subagents:rpc:v1:request").at(-1);
  bus.emit(`subagents:rpc:v1:reply:${second!.data.requestId}`, {
    version: 1,
    requestId: second!.data.requestId,
    success: true,
    data: { asyncSnapshot: null, fleet: { entries: [{ key: "fleet-1", agent: "worker", startedAt: T0 }] } },
  });
  // 当前 view 仍有活跃节点时，fleet 仅作降级、不覆盖已有快照
  assert.equal(monitor.getView().activeCount, 1);

  monitor.dispose();
});

test("没有 eventBus / 旧版 SDK：构造与调用都不抛错", () => {
  const monitor = new SubagentStatusMonitor({ key: "p2p:u3", log: () => {} });
  assert.doesNotThrow(() => monitor.handleWidget(SUBAGENT_WIDGET_KEY, []));
  assert.equal(monitor.getView().activeCount, 0);
  monitor.dispose();
});

function widget(monitor: SubagentStatusMonitor, runs: unknown[]) {
  monitor.handleWidget(SUBAGENT_WIDGET_KEY, [SUBAGENT_WIDGET_PREFIX + JSON.stringify({ ...snapshot(), runs })]);
}

test("同名的前台子代理按 runId 去重，普通并行进度按 index 对齐，空后台快照不抹掉前台", () => {
  const bus = new FakeBus();
  const monitor = new SubagentStatusMonitor({ key: "a", bus: bus as any, log() {} });
  const other = new SubagentStatusMonitor({ key: "b", bus: new FakeBus() as any, log() {} });
  const life = (id: string, status: string) => bus.emit("task:subagent:lifecycle", { id, agent: "scout", mode: "foreground", status });
  life("x", "started");
  life("y", "started");
  life("x", "started");
  widget(monitor, []);
  assert.equal(monitor.getView().activeCount, 2);
  assert.equal(other.getView().activeCount, 0);
  const tool = { toolName: "subagent", toolCallId: "c" };
  monitor.handleSessionEvent({ ...tool, type: "tool_execution_start", args: { tasks: [{ agent: "scout" }, { agent: "scout" }], async: false } });
  monitor.handleSessionEvent({ ...tool, type: "tool_execution_update", partialResult: { details: {
    runId: "p", mode: "parallel", results: [{ index: 8, progress: { status: "running" } }, { index: 3, progress: { status: "pending" } }],
  } } });
  assert.equal(monitor.getView().active.filter(x => x.state === "running").length, 3);
  assert.equal(monitor.getView().active.filter(x => x.state === "queued").length, 1);
  life("y", "completed");
  life("x", "aborted");
  monitor.handleSessionEvent({ ...tool, type: "tool_execution_update", partialResult: { details: {
    runId: "p", mode: "parallel", progress: [{ index: 3, status: "running" }, { index: 8, status: "completed" }],
  } } });
  assert.equal(monitor.getView().activeCount, 1);
  monitor.handleSessionEvent({ ...tool, type: "tool_execution_end" });
  assert.equal(monitor.getView().activeCount, 0);
  monitor.dispose();
  life("z", "started");
  assert.equal(monitor.getView().activeCount, 0);
  other.dispose();
});

test("workflow 的前台事件、工具进度与异步快照交叠时只计一次，按父 ID 隔离同名步骤", () => {
  const bus = new FakeBus();
  const monitor = new SubagentStatusMonitor({ key: "p", bus: bus as any, log() {} });
  const tool = { toolName: "subagent_workflow", toolCallId: "call" };
  monitor.handleSessionEvent({ ...tool, type: "tool_execution_start", args: { async: false } });
  const life = { id: "child", parentWorkflowRunId: "w", workflowKey: "a", agent: "scout", mode: "foreground" };
  bus.emit("task:subagent:lifecycle", { ...life, status: "started" });
  monitor.handleSessionEvent({ ...tool, type: "tool_execution_update", partialResult: { details: {
    mode: "workflow", workflowChildren: { workflowRunId: "w", children: [{ childId: "a", runId: "child", state: "running" }] },
  } } });
  const flow = { id: "w", kind: "workflow", state: "running", children: [{ id: "a", kind: "step", state: "running" }] };
  widget(monitor, [flow, { ...flow, id: "other" }]);
  assert.equal(monitor.getView().activeCount, 2);
  bus.emit("task:subagent:lifecycle", { ...life, status: "completed" });
  monitor.handleSessionEvent({ ...tool, type: "tool_execution_end" });
  widget(monitor, [{ ...flow, id: "other" }]);
  assert.equal(monitor.getView().activeCount, 1);
  widget(monitor, []);
  assert.equal(monitor.getView().activeCount, 0);
  monitor.dispose();
});

test("旧的 RPC 同毫秒回包不能覆盖新 widget；在途提示会补读，历史失败不污染新批次", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  const bus = new FakeBus();
  const monitor = new SubagentStatusMonitor({ key: "p", bus: bus as any, log() {} });
  const requests = () => bus.emitted.filter(item => item.event === "subagents:rpc:v1:request");
  const reply = (i: number, runs: unknown[]) => bus.emit(`subagents:rpc:v1:reply:${requests()[i].data.requestId}`,
    { success: true, data: { asyncSnapshot: { ...snapshot(), runs } } });
  bus.emit("subagents:rpc:v1:ready", { capabilities: { status: true } });
  widget(monitor, [...snapshot().runs, { id: "history", state: "failed" }]);
  assert.equal(monitor.getView().hasFailure, false);
  bus.emit("subagent:jobs-changed", { version: 1 });
  t.mock.timers.tick(300);
  reply(0, []);
  assert.equal(monitor.getView().activeCount, 1);
  t.mock.timers.tick(701);
  assert.equal(requests().length, 2);
  reply(1, [{ id: "run-1", state: "failed" }]);
  assert.equal(monitor.getView().activeCount, 0);
  assert.equal(monitor.getView().hasFailure, true);
  monitor.dispose();
});

test("前台转后台的回执没有 asyncId 时也不断档，生命周期终态才归零", () => {
  const bus = new FakeBus();
  const m = new SubagentStatusMonitor({ key: "p", bus: bus as any, log() {} });
  const event = { toolName: "subagent", toolCallId: "tool" };
  const run = { id: "detached", mode: "foreground" };
  m.handleSessionEvent({ ...event, type: "tool_execution_start", args: { agent: "scout", async: false } });
  bus.emit("task:subagent:lifecycle", { ...run, status: "started" });
  m.handleSessionEvent({ ...event, type: "tool_execution_update", partialResult: { details: {
    runId: run.id, mode: "single", progress: [{ index: 0, status: "running" }],
  } } });
  assert.equal(m.getView().activeCount, 1);
  m.handleSessionEvent({ ...event, type: "tool_execution_end", result: { details: { runId: run.id, results: [{ detached: true }] } } });
  m.handleSessionEvent({ type: "agent_settled" });
  assert.equal(m.getView().activeCount, 1);
  bus.emit("task:subagent:lifecycle", { ...run, status: "completed" });
  assert.equal(m.getView().activeCount, 0);
  m.dispose();
});

test("前台工作流的运行意向还没有子代理身份时，不提前算作已启动", () => {
  const m = new SubagentStatusMonitor({ key: "p", log() {} });
  const event = { toolName: "subagent_workflow", toolCallId: "tool" };
  m.handleSessionEvent({ ...event, type: "tool_execution_start", args: {} });
  m.handleSessionEvent({ ...event, type: "tool_execution_update", partialResult: { details: {
    workflowChildren: { workflowRunId: "w", children: [{ childId: "first", state: "running" }] },
  } } });
  assert.equal(m.getView().active.filter(row => row.state === "running").length, 0);
  m.handleSessionEvent({ type: "agent_settled" });
  assert.equal(m.getView().hasFailure, true);
  assert.equal(m.getView().coordinating, false);
  m.dispose();
});
