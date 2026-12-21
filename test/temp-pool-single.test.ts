/**
 * 唯一临时任务池 + hotfix 挂钩（2026-12-21 苏文广口径）。
 *
 * 口径：
 * - 全系统只保留一个「临时任务集」，不允许再建临时类任务集（含日期后缀/临时池）；
 * - 临时任务集专供 hotfix 发版：不出现在普通发版面板 / 完成版本入口，普通发版也不关闭它；
 * - hotfix 关闭临时任务集后，下次归集/新建任务会自动重开，不要求另建第二个临时集。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TEMPORARY_COLLECTION_NAME,
  activeCollections,
  ensureCollection,
  readCollections,
  writeCollectionsSafe,
} from "../src/feishu/collections.ts";
import { buildVersionRows } from "../src/feishu/release-cards.ts";
import { completeCollection } from "../src/feishu/collection-complete.ts";
import { createPlannedTask, moveTaskToCollection, runPoolCommand } from "../src/feishu/requirement-pool.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

const roots: string[] = [];
const NOW = new Date("2026-12-21T06:00:00.000Z");
const NOW_ISO = NOW.toISOString();

function makeWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), "pi-temp-pool-"));
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"]) {
    mkdirSync(join(cwd, "知识库", "需求池", stage), { recursive: true });
  }
  roots.push(cwd);
  return cwd;
}
const poolRoot = (cwd: string) => join(cwd, "知识库", "需求池");
const stubTransport = { requestApi: async () => ({ data: { message_id: "om_stub" } }) } as unknown as FeishuTransport;

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test("临时任务池只允许一个：临时类名字不能新建，规范名已存在只返回一次", () => {
  const root = poolRoot(makeWorkspace());
  for (const bad of ["临时任务集（12.21）", "临时任务集（12.14） 临时池", "临时任务池", "临时池"]) {
    const res = ensureCollection(root, bad, NOW);
    assert.equal(res.ok, false, `${bad} 应被拒绝`);
    assert.match(res.error ?? "", /临时任务池只有一个/);
  }
  const first = ensureCollection(root, TEMPORARY_COLLECTION_NAME, NOW);
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  const again = ensureCollection(root, TEMPORARY_COLLECTION_NAME, NOW);
  assert.equal(again.created, false);
  assert.equal(readCollections(root).filter((c) => c.name === TEMPORARY_COLLECTION_NAME).length, 1);

  const versionSet = ensureCollection(root, "1.4.1", NOW);
  assert.equal(versionSet.created, true, "普通版本任务集仍可新建");
});

test("临时任务池关闭后下次使用自动重开：仍只有一个，不要求另建", () => {
  const cwd = makeWorkspace();
  const root = poolRoot(cwd);
  writeCollectionsSafe(root, [
    {
      name: TEMPORARY_COLLECTION_NAME,
      created_at: NOW_ISO,
      state: "已关闭",
      closed_at: NOW_ISO,
      closed_reason: "hotfix 发版完成",
    },
  ]);
  assert.ok(
    activeCollections(root).some((c) => c.name === TEMPORARY_COLLECTION_NAME),
    "关闭的临时任务集仍保留在收任务下拉里",
  );

  const created = createPlannedTask(root, { desc: "新 hotfix 任务", pool: "临时池", collection: "", now: NOW });
  assert.equal(created.ok, true);
  const moved = moveTaskToCollection(root, created.id!, TEMPORARY_COLLECTION_NAME, NOW);
  assert.equal(moved.ok, true, moved.error);
  const record = readCollections(root).find((c) => c.name === TEMPORARY_COLLECTION_NAME);
  assert.equal(record?.state, "活跃", "移入时自动重开唯一临时任务集");
  assert.equal(readCollections(root).length, 1);
});

test("临时任务池与 hotfix 挂钩：普通发版面板不列、完成版本拒绝", async () => {
  const cwd = makeWorkspace();
  const root = poolRoot(cwd);
  writeCollectionsSafe(root, [
    { name: TEMPORARY_COLLECTION_NAME, created_at: NOW_ISO, state: "活跃" },
    { name: "1.4.1", created_at: NOW_ISO, state: "活跃" },
  ]);
  mkdirSync(join(root, "待发布", "R-TMP"), { recursive: true });
  writeFileSync(
    join(root, "待发布", "R-TMP", "manifest.json"),
    JSON.stringify({ id: "R-TMP", name: "临时任务", stage: "待发布", collection: TEMPORARY_COLLECTION_NAME }),
    "utf8",
  );
  const rows = buildVersionRows(root);
  assert.deepEqual(rows.map((row) => row.record.name), ["1.4.1"], "普通版本发版面板不含临时任务集");

  const result = await completeCollection({ transport: stubTransport, poolRoot: root, collection: TEMPORARY_COLLECTION_NAME });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /hotfix/);

  const reply = runPoolCommand(cwd, { kind: "collection-new", name: "临时任务集（12.22）" });
  assert.match(reply, /临时任务池只有一个/);
});
