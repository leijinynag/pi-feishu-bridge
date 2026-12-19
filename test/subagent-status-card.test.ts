/**
 * 「后台子任务」状态卡控制器测试：单写者状态机、节流、冻结/恢复、收尾与退出。
 */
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

test("父轮结束后有活跃子任务才开卡，清空后翻成已结束并停止更新", async () => {
  let now = T0;
  const fake = fakeOps();
  const controller = new SubagentStatusCardController({
    ...fake.ops,
    now: () => now,
    throttleMs: 2_000,
    log: () => {},
  });

  // 没有活跃任务：不开卡
  controller.afterTurn(view(0));
  await controller.flush();
  assert.equal(fake.opened.length, 0);

  controller.afterTurn(view(1));
  await controller.flush();
  assert.equal(fake.opened.length, 1);
  assert.equal(controller.phase, "live");
  assert.equal(controller.cardMessageId, "card-1");
  assert.match(JSON.stringify(fake.opened[0]), /后台子任务（1 个进行中）/);

  // 视图变化但节流窗口内只记录、不推送，不急着拍飞书接口
  now += 1_000;
  controller.setView(view(1, { activity: "read" }));
  await controller.flush();
  assert.equal(fake.updates.length, 0);

  // 过了节流窗口且内容变化 → 更新同一张卡
  now += 5_000;
  controller.setView(view(1, { activity: "read" }));
  await controller.flush();
  assert.equal(fake.updates.length, 1);
  assert.equal(fake.updates[0].messageId, "card-1");
  assert.match(JSON.stringify(fake.updates[0].card), /read/);

  // 活跃清空 → 终态卡，之后不再更新
  controller.setView(view(0));
  await controller.flush();
  assert.equal(controller.phase, "closed");
  assert.equal(controller.cardMessageId, undefined);
  assert.match(JSON.stringify(fake.updates.at(-1)!.card), /已结束/);
});

test("新一轮开始冻结状态卡，结束后有活跃任务恢复更新、无任务定格", async () => {
  let now = T0;
  const fake = fakeOps();
  const controller = new SubagentStatusCardController({ ...fake.ops, now: () => now, throttleMs: 0, log: () => {} });
  controller.afterTurn(view(1));
  await controller.flush();
  assert.equal(controller.phase, "live");

  controller.beforeTurn();
  await controller.flush();
  assert.equal(controller.phase, "frozen");
  assert.match(JSON.stringify(fake.updates.at(-1)!.card), /转入当前回复/);

  // 冻结期间监视器更新不写这张卡，避免和当前回复卡同时刷新同一个子任务
  const updatesBefore = fake.updates.length;
  controller.setView(view(1, { activity: "edit" }));
  await controller.flush();
  assert.equal(fake.updates.length, updatesBefore);

  // 新轮结束仍有活跃 → 解冻恢复
  controller.afterTurn(view(1, { activity: "edit" }));
  await controller.flush();
  assert.equal(controller.phase, "live");
  assert.equal(fake.updates.length, updatesBefore + 1);

  // 新轮结束已无活跃 → 收尾
  controller.afterTurn(view(0));
  await controller.flush();
  assert.equal(controller.phase, "closed");
  assert.match(JSON.stringify(fake.updates.at(-1)!.card), /已结束/);
});

test("开卡失败不崩且下次可重试；关闭开关时不发卡", async () => {
  const fake = fakeOps(true);
  const controller = new SubagentStatusCardController({ ...fake.ops, throttleMs: 0, log: () => {} });
  controller.afterTurn(view(1));
  await controller.flush();
  assert.equal(controller.phase, "idle");
  assert.equal(fake.opened.length, 1);

  fake.setOpenOk(true);
  controller.afterTurn(view(1));
  await controller.flush();
  assert.equal(controller.phase, "live");
  assert.equal(fake.opened.length, 2);

  const disabledFake = fakeOps();
  const disabled = new SubagentStatusCardController({
    ...disabledFake.ops,
    isEnabled: () => false,
    log: () => {},
  });
  disabled.afterTurn(view(1));
  await disabled.flush();
  assert.equal(disabledFake.opened.length, 0);
});

test("daemon 退出：LiveCardSink.finish 把状态卡翻成「桥接已重启」", async () => {
  const fake = fakeOps();
  const controller = new SubagentStatusCardController({ ...fake.ops, throttleMs: 0, log: () => {} });
  controller.afterTurn(view(1));
  await controller.flush();
  await controller.finish("stopped", "服务重启中");
  assert.match(JSON.stringify(fake.updates.at(-1)!.card), /桥接已重启/);
  assert.equal(controller.cardMessageId, undefined);
});
