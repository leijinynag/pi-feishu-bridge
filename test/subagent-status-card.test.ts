import test from "node:test";
import assert from "node:assert/strict";
import { SubagentStatusCardController } from "../src/feishu/subagent-status-card.ts";
import type { SubagentStatusView } from "../src/feishu/subagent-status.ts";

const T0 = 1_700_000_000_000;

function view(activeCount: number, opts: { hasFailure?: boolean; activity?: string } = {}): SubagentStatusView {
  const active = Array.from({ length: activeCount }, (_, i) => ({
    id: `run-${i}`,
    agent: `agent${i}`,
    state: "running",
    activity: opts.activity ?? "bash",
    startedAt: T0,
  }));
  return { active, activeCount, totalRuns: activeCount, hasFailure: Boolean(opts.hasFailure) };
}

function fakeOps(initialOpenFailure = false) {
  const opened: any[] = [];
  const updates: Array<{ messageId: string; card: any }> = [];
  let openOk = !initialOpenFailure;
  let seq = 0;
  const ops = {
    openCard: async (card: object) => {
      opened.push(card);
      if (!openOk) return undefined;
      return `card-${++seq}`;
    },
    updateCard: async (messageId: string, card: object) => {
      updates.push({ messageId, card });
    },
  };
  return {
    ops,
    opened,
    updates,
    setOpenOk(value: boolean) {
      openOk = value;
    },
  };
}

test("轮内派发即开卡、跨轮不冻结、同一批原地更新，人数而非活动触发刷新", async () => {
  const fake = fakeOps();
  const controller = new SubagentStatusCardController({ ...fake.ops, throttleMs: 0, log() {} });
  controller.setView(view(0));
  await controller.flush();
  assert.equal(fake.opened.length, 0);
  controller.setView(view(1));
  await controller.flush();
  assert.equal(controller.cardMessageId, "card-1");
  assert.match(JSON.stringify(fake.opened[0]), /1 个运行中/);
  controller.afterTurn(view(1));
  controller.setView(view(1, { activity: "edit" }));
  await controller.flush();
  assert.equal(fake.updates.length, 0);
  controller.setView(view(2));
  await controller.flush();
  assert.match(JSON.stringify(fake.updates.at(-1)?.card), /2 个运行中/);
  controller.setView(view(0));
  await controller.flush();
  assert.equal(controller.phase, "closed");
  assert.equal(controller.cardMessageId, undefined);
  assert.match(JSON.stringify(fake.updates.at(-1)?.card), /已结束.*峰值.*2 个/);
  assert.ok(fake.updates.every(row => row.messageId === "card-1"));
  controller.setView(view(1));
  controller.setView(view(0));
  await controller.flush();
  assert.equal(fake.opened.length, 2);
  assert.match(JSON.stringify(fake.updates.at(-1)), /card-2.*峰值.*1 个/);
});

test("开卡网络在途时已结束，仍在该卡收尾，峰值、失败和下一批互不覆盖", async () => {
  const fake = fakeOps();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const controller = new SubagentStatusCardController({ ...fake.ops, log() {},
    openCard: async (card) => { await pending; return fake.ops.openCard(card); },
  });
  controller.setView(view(1));
  await Promise.resolve();
  controller.setView(view(3, { hasFailure: true }));
  controller.setView(view(0));
  controller.setView(view(2));
  release();
  await controller.flush();
  assert.equal(fake.opened.length, 2);
  assert.match(JSON.stringify(fake.updates.at(0)), /card-1.*orange.*峰值.*3 个/);
  assert.equal(controller.cardMessageId, "card-2");
  controller.setView(view(0));
  await controller.flush();
  assert.match(JSON.stringify(fake.updates.at(-1)), /card-2.*green.*峰值.*2 个/);
});

test("节流窗口内合并为最后一次人数，末次没有新事件也能发出；迟到定时器不能覆盖终态", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  const fake = fakeOps();
  const controller = new SubagentStatusCardController({ ...fake.ops, throttleMs: 500, log() {} });
  controller.setView(view(1));
  await controller.flush();
  controller.setView(view(3));
  controller.setView(view(2));
  await controller.flush();
  assert.equal(fake.updates.length, 0);
  t.mock.timers.tick(500);
  await controller.flush();
  assert.equal(fake.updates.length, 1);
  assert.match(JSON.stringify(fake.updates[0]), /2 个运行中/);
  controller.setView(view(1));
  controller.afterTurn(view(0));
  await controller.flush();
  t.mock.timers.tick(2000);
  await controller.flush();
  assert.equal(fake.updates.length, 2);
  assert.match(JSON.stringify(fake.updates.at(-1)), /已结束.*峰值.*3 个/);
});

test("开卡失败可重试，关闭开关不开卡，退出后不再推送", async () => {
  const fake = fakeOps(true);
  const controller = new SubagentStatusCardController({ ...fake.ops, throttleMs: 0, log() {} });
  controller.setView(view(1));
  await controller.flush();
  assert.equal(fake.opened.length, 1);
  fake.setOpenOk(true);
  controller.afterTurn(view(1));
  await controller.flush();
  assert.equal(controller.phase, "live");
  await controller.finish("stopped", "服务重启中");
  assert.match(JSON.stringify(fake.updates.at(-1)), /桥接已重启/);
  controller.setView(view(1));
  const disabled = new SubagentStatusCardController({ ...fake.ops, isEnabled: () => false, log() {} });
  disabled.setView(view(2));
  disabled.afterTurn(view(2));
  await Promise.all([disabled.flush(), controller.flush()]);
  assert.equal(fake.opened.length, 2);
});

test("开卡期间退出仍要收尾；终态写入失败原卡重试，不重发新消息", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const fake = fakeOps();
  let attempts = 0;
  const controller = new SubagentStatusCardController({ log() {},
    openCard: async card => { await pending; return fake.ops.openCard(card); },
    updateCard: async (id, card) => {
      if (++attempts === 1) throw new Error("更新失败");
      await fake.ops.updateCard(id, card);
    },
  });
  controller.setView(view(2));
  await Promise.resolve();
  const finished = controller.finish("stopped");
  release();
  await finished;
  assert.equal(attempts, 2);
  assert.equal(fake.opened.length, 1);
  assert.match(JSON.stringify(fake.updates), /card-1.*桥接已重启/);
});
