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
