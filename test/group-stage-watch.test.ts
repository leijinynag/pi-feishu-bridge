/**
 * 需求池阶段变化监听（watchStageChanges）用例（不联网、不真调飞书）。
 *
 * 背景：2026-12-20 用户反馈「流转到测试中 群聊头像没改」——头像同步与状态播报搭 5 分钟轮询，
 * 阶段推进后最多迟到 5 分钟。这里监听需求池目录，阶段真的变了（快照变化）才立即回调；
 * 写文档（manifest 不变）不触发，避免白跑 20 多个群的头像核验。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageSnapshot, watchStageChanges } from "../src/feishu/group-stage.ts";

const roots: string[] = [];

function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-stage-watch-"));
  roots.push(base);
  const poolRoot = join(base, "需求池");
  for (const stage of ["分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(poolRoot, stage), { recursive: true });
  }
  return poolRoot;
}

function writeNeed(poolRoot: string, stage: string, id: string, chatId = "oc_test"): void {
  const dir = join(poolRoot, stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    `${JSON.stringify({ id, name: id, stage, group_chat_id: chatId }, null, 2)}\n`,
    "utf8",
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type FakeWatch = {
  listeners: Array<() => void>;
  closed: number;
  watchImpl: typeof watch;
};

/** 假 watch：不监听真实文件系统事件，用例手动触发 listener，保证测试确定性 */
function makeFakeWatch(): FakeWatch {
  const listeners: Array<() => void> = [];
  const state = { listeners, closed: 0 };
  const watchImpl = ((_root: string, _opts: unknown, listener: () => void) => {
    listeners.push(listener);
    return {
      on: () => {},
      close: () => {
        state.closed += 1;
      },
    };
  }) as unknown as typeof watch;
  return Object.assign(state, { watchImpl });
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test("TC-STAGE-01 阶段快照：需求换阶段后会变，写文档不变", () => {
  const poolRoot = makePool();
  writeNeed(poolRoot, "开发中", "R-1");
  const before = stageSnapshot(poolRoot);

  // 写文档不改 manifest 的阶段 → 快照不变
  writeFileSync(join(poolRoot, "开发中", "R-1", "01-需求.md"), "需求正文", "utf8");
  assert.equal(stageSnapshot(poolRoot), before);

  // 需求目录移动到测试中并更新 manifest.stage → 快照变化
  renameSync(join(poolRoot, "开发中", "R-1"), join(poolRoot, "测试中", "R-1"));
  writeFileSync(
    join(poolRoot, "测试中", "R-1", "manifest.json"),
    `${JSON.stringify({ id: "R-1", name: "R-1", stage: "测试中", group_chat_id: "oc_test" })}\n`,
    "utf8",
  );
  assert.notEqual(stageSnapshot(poolRoot), before);
});

test("TC-STAGE-02 监听：只改文档不回调，需求换阶段后回调一次，停止后不再回调", async () => {
  const poolRoot = makePool();
  writeNeed(poolRoot, "开发中", "R-1");
  const fake = makeFakeWatch();
  let calls = 0;
  const stop = watchStageChanges(poolRoot, () => {
    calls += 1;
  }, { debounceMs: 10, watchImpl: fake.watchImpl });
  assert.equal(fake.listeners.length, 1);

  // 只写文档（阶段没变）→ 触发事件也不回调
  writeFileSync(join(poolRoot, "开发中", "R-1", "01-需求.md"), "需求正文", "utf8");
  for (const listener of fake.listeners) listener();
  await sleep(40);
  assert.equal(calls, 0);

  // 目录移到测试中 + 改 manifest.stage → 回调一次
  renameSync(join(poolRoot, "开发中", "R-1"), join(poolRoot, "测试中", "R-1"));
  writeFileSync(
    join(poolRoot, "测试中", "R-1", "manifest.json"),
    `${JSON.stringify({ id: "R-1", name: "R-1", stage: "测试中", group_chat_id: "oc_test" })}\n`,
    "utf8",
  );
  for (const listener of fake.listeners) listener();
  await sleep(40);
  assert.equal(calls, 1);

  // 同一次事件重复到达（防抖合并）不会再回调
  for (const listener of fake.listeners) listener();
  await sleep(40);
  assert.equal(calls, 1);

  stop();
  assert.equal(fake.closed, 1);
  for (const listener of fake.listeners) listener();
  await sleep(40);
  assert.equal(calls, 1);
});

test("TC-STAGE-03 目录不存在或 watch 抛错：返回空关闭函数，不抛异常", () => {
  const missing = join(tmpdir(), `pi-stage-watch-missing-${Date.now()}`);
  const off = watchStageChanges(missing, () => {});
  assert.equal(typeof off, "function");
  off();

  const poolRoot = makePool();
  const throwing = (() => {
    throw new Error("watch unavailable");
  }) as unknown as typeof watch;
  const off2 = watchStageChanges(poolRoot, () => {}, { watchImpl: throwing });
  assert.equal(typeof off2, "function");
  off2();
});
