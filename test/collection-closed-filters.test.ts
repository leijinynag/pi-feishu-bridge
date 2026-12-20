/**
 * 已关闭任务集的下拉过滤用例（2026-12-14 黄智样）。
 *
 * 起因：黄智样问「已完成的任务集会出现在新建任务的下拉列表里面吗」—— 查证发现会，
 * 而且选了能直接建成功：下拉一律用 readCollections（不筛 state），
 * 而 isCollectionClosed 全仓只有定义、没有调用方。
 *
 * 本轮口径：
 * 1. 收任务的目标集（新建任务 / 草稿入池 / /set 卡 / 归集 / 合并目标）只列活跃集；
 * 2. 管理入口（改名 / 删除 / 合并源集 / 完成版本）仍要看得见已关闭集 —— 冻结的是收人，不是管理；
 * 3. 写入端兜底：moveTaskToCollection 与 createPlannedTask 直接拒已关闭集，不写任何字段。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handlePoolPanelAction, readArgFormData } from "../src/feishu/pool-panel-actions.ts";
import { poolPanelStatsOf } from "../src/feishu/pool-panel-list.ts";
import { buildPoolPanelCard } from "../src/feishu/pool-cards.ts";
import { buildArgFormElements } from "../src/feishu/arg-forms.ts";
import { sendCollectionIntakeCard } from "../src/feishu/pool-intent-actions.ts";
import { draftFixture } from "./pool-draft-fixture.ts";
import { readCollections, reopenCollection, writeCollectionsSafe } from "../src/feishu/collections.ts";
import { createPlannedTask, moveTaskToCollection, runPoolCommand } from "../src/feishu/requirement-pool.ts";

const roots: string[] = [];
const NOW = new Date("2026-12-14T06:00:00.000Z");
const NOW_ISO = NOW.toISOString();

/** 造一个只含 `知识库/需求池` 的工作区，返回工作区根（cwd） */
function makeWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), "pi-closed-"));
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(cwd, "知识库", "需求池", stage), { recursive: true });
  }
  roots.push(cwd);
  return cwd;
}

/** 需求池根目录（卡片回调与任务函数都吃这个） */
function poolRoot(cwd: string): string {
  return join(cwd, "知识库", "需求池");
}

/** 一个活跃集 + 一个已关闭集：所有用例的前置数据 */
function seedCollections(root: string): void {
  writeCollectionsSafe(root, [
    { name: "活跃集", created_at: NOW_ISO, state: "活跃" },
    {
      name: "v1.3.6",
      created_at: NOW_ISO,
      state: "已关闭",
      closed_at: NOW_ISO,
      closed_by_name: "黄智样",
      closed_reason: "v1.3.6 发版完成",
    },
  ]);
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test("TC-POOL-199 面板新建任务的下拉只列活跃集，顶部计数仍数全部集", () => {
  const cwd = makeWorkspace();
  const root = poolRoot(cwd);
  seedCollections(root);

  const stats = poolPanelStatsOf(root, []);
  assert.deepEqual(
    stats.collections?.map((item) => item.name),
    ["活跃集"],
    "新建任务下拉不能列出已关闭的集",
  );
  assert.equal(stats.collectionCount, 2, "「任务集 N 个」要数全部：关掉的集也是集，用户得知道它存在");

  // 走一遍真实卡片：下拉选项里不能出现已关闭集的名字
  const card = buildPoolPanelCard(stats, { form: { kind: "new-task" } });
  const json = JSON.stringify(card);
  assert.ok(json.includes("活跃集"), "活跃集必须在下拉里");
  assert.equal(json.includes("v1.3.6"), false, "已关闭集不该出现在新建任务下拉里");

  // 全部集都关闭时：没有可选的活跃集，退回「先去建集」入口，而不是渲染一个只有已关闭集的空表单
  writeCollectionsSafe(root, [{ name: "v1.3.6", created_at: NOW_ISO, state: "已关闭" }]);
  const onlyClosed = buildPoolPanelCard(poolPanelStatsOf(root, []), { form: { kind: "new-task" } });
  const onlyClosedJson = JSON.stringify(onlyClosed);
  assert.ok(onlyClosedJson.includes("还没有任务集"), onlyClosedJson.slice(0, 300));
});

test("TC-POOL-200 参数表单：目标集下拉只列活跃集，管理入口（改名）仍列已关闭集", () => {
  const cwd = makeWorkspace();
  const root = poolRoot(cwd);
  seedCollections(root);

  const data = readArgFormData(root);
  assert.deepEqual(
    data.collections.map((item) => item.name),
    ["活跃集", "v1.3.6"],
    "collections 保留全部集：改名 / 删除 / 合并源集 / 完成版本都要能选到已关闭的",
  );
  assert.deepEqual(
    data.activeCollections?.map((item) => item.name),
    ["活跃集"],
    "activeCollections 只留活跃集",
  );

  // 归集表单的第二个下拉（目标集）只列活跃集
  data.planning = [];
  data.promoted = [{ id: "R-1", name: "任务一", stage: "分析中", collection: "" }];
  const moveForm = buildArgFormElements("task-move", data, { cwd });
  assert.ok(moveForm, "有已推进任务时必须出表单");
  const targetSelect = moveForm.elements.find(
    (el: any) => el.tag === "select_static" && el.name === "v2",
  ) as any;
  assert.ok(targetSelect, "归集表单必须有目标集下拉");
  assert.deepEqual(
    targetSelect.options.map((option: any) => option.text.content),
    ["活跃集"],
    "归集目标只能是活跃集",
  );

  // 改名表单的源集下拉仍要含已关闭集（否则关掉的集永远改不了名）
  const renameForm = buildArgFormElements("collection-rename", data, { cwd });
  assert.ok(renameForm);
  const sourceSelect = renameForm.elements.find(
    (el: any) => el.tag === "select_static" && el.name === "v1",
  ) as any;
  assert.deepEqual(
    sourceSelect.options.map((option: any) => option.text.content),
    ["活跃集", "v1.3.6"],
    "管理入口必须看得见已关闭集",
  );
});

test("TC-POOL-201 草稿入池卡与 /set 卡的下拉都不含已关闭集", async () => {
  const cwd = makeWorkspace();
  seedCollections(poolRoot(cwd));
  const draft = draftFixture(cwd, "draft-add", { desc: "草稿：某个需求" });

  // 面板「草稿入池」卡
  const draftCard = await handlePoolPanelAction({
    action: { ...draft.action, value: { op: "draft-open" } },
    conversations: draft.conversations,
    panelAction: { op: "draft-open" } as any,
    cwd,
  });
  const draftJson = JSON.stringify(draftCard);
  assert.ok(draftJson.includes("活跃集"), draftJson.slice(0, 300));
  assert.equal(draftJson.includes("v1.3.6"), false, "已关闭集不能出现在草稿入池下拉里");

  // `/set` 命令发出的草稿卡
  const cards: any[] = [];
  const transport = {
    replyText: async () => undefined,
    replyCard: async (_messageId: string, card: any) => {
      cards.push(card);
    },
    createCard: async (_chatId: string, card: any) => {
      cards.push(card);
      return "om_set";
    },
  } as any;
  await sendCollectionIntakeCard({ transport, chatId: "oc_chat", messageId: "om_x", cwd,
    key: "group:oc_chat", conversations: draft.conversations });
  assert.equal(cards.length, 1, "有草稿时必须发出 /set 卡");
  const setJson = JSON.stringify(cards[0]);
  assert.ok(setJson.includes("活跃集"), setJson.slice(0, 300));
  assert.equal(setJson.includes("v1.3.6"), false, "已关闭集不能出现在 /set 卡下拉里");
});

test("TC-POOL-202 /task-move 移到已关闭集：直接拒绝且不写归属字段", () => {
  const cwd = makeWorkspace();
  const root = poolRoot(cwd);
  seedCollections(root);

  const created = createPlannedTask(root, { desc: "任务甲", pool: "临时池", now: NOW });
  assert.equal(created.ok, true, created.error);
  const id = created.id!;

  const moved = moveTaskToCollection(root, id, "v1.3.6", NOW);
  assert.equal(moved.ok, false, "已关闭集不能再收任务");
  assert.match(moved.error ?? "", /已关闭/);

  const manifest = JSON.parse(readFileSync(join(root, "规划中", id, "manifest.json"), "utf8"));
  assert.equal(manifest.collection ?? "", "", "拒绝时不能把归属写进 manifest");
});

test("TC-POOL-203 带已关闭集建任务：直接拒绝且不建目录", () => {
  const cwd = makeWorkspace();
  const root = poolRoot(cwd);
  seedCollections(root);

  const created = createPlannedTask(root, {
    desc: "任务乙",
    pool: "临时池",
    collection: "v1.3.6",
    now: NOW,
  });
  assert.equal(created.ok, false, "已关闭集不能进新任务");
  assert.match(created.error ?? "", /已关闭/);
  assert.equal(readdirSync(join(root, "规划中")).length, 0, "拒绝时不能留下空目录");
});

test("TC-POOL-204 /collection-new 撞上同名已关闭集：明说已关闭，不说「不用重复建」", () => {
  const cwd = makeWorkspace();
  seedCollections(poolRoot(cwd));

  const closedHit = runPoolCommand(cwd, { kind: "collection-new", name: "v1.3.6" });
  assert.match(closedHit, /已关闭/);
  assert.equal(closedHit.includes("不用重复建"), false, "已关闭集收不进任务，不能提示「不用重复建」");

  // 同名活跃集仍走原来的「已存在，不用重复建」
  const activeHit = runPoolCommand(cwd, { kind: "collection-new", name: "活跃集" });
  assert.match(activeHit, /已存在，不用重复建/);

  // 全新名字照常建出来
  const brandNew = runPoolCommand(cwd, { kind: "collection-new", name: "v1.3.7" });
  assert.match(brandNew, /已新建任务集/);
});

test("TC-POOL-205 面板新建任务集撞上同名已关闭集：提示已关闭并给两条出路", async () => {
  const cwd = makeWorkspace();
  const root = poolRoot(cwd);
  seedCollections(root);

  const card = await handlePoolPanelAction({
    action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: {} } as any,
    panelAction: { op: "collection-new", name: "v1.3.6" } as any,
    cwd,
  });
  const json = JSON.stringify(card);
  assert.ok(json.includes("已关闭"), json.slice(0, 400));
  assert.equal(json.includes("不用重复建"), false, "已关闭集不能提示「不用重复建」");

  // 新建成功与同名活跃集仍走原提示
  const created = JSON.stringify(
    await handlePoolPanelAction({
      action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: {} } as any,
      panelAction: { op: "collection-new", name: "v1.3.7" } as any,
      cwd,
    }),
  );
  assert.ok(created.includes("已建任务集"), created.slice(0, 400));
});

test("TC-POOL-206 重开已关闭任务集：状态回活跃、关闭信息清空、留重开痕迹", () => {
  const cwd = makeWorkspace();
  const root = poolRoot(cwd);
  seedCollections(root);

  const result = reopenCollection(root, "v1.3.6", NOW, { reopenedBy: "ou_huang", reopenedByName: "黄智样" });
  assert.equal(result.ok, true);
  assert.equal(result.already ?? false, false);

  const record = readCollections(root).find((item) => item.name === "v1.3.6");
  assert.ok(record, "重开不删台账行");
  assert.equal(record.state, "活跃", "重开后必须回到活跃态，否则还是收不进任务");
  assert.equal(record.closed_at, undefined, "重开要清掉关闭时间，台账不能自相矛盾");
  assert.equal(record.closed_by_name, undefined);
  assert.equal(record.closed_reason, undefined);
  assert.equal(record.reopened_at, NOW_ISO);
  assert.equal(record.reopened_by, "ou_huang");
  assert.equal(record.reopened_by_name, "黄智样");

  // 活跃集照旧：另一个集没被顺手改掉
  const active = readCollections(root).find((item) => item.name === "活跃集");
  assert.ok(active);
  assert.equal(active.reopened_at, undefined);
});

test("TC-POOL-207 重开活跃集是幂等空操作：already=true 且一个字节都不改台账", () => {
  const cwd = makeWorkspace();
  const root = poolRoot(cwd);
  seedCollections(root);
  const before = readFileSync(join(root, "任务集.json"), "utf8");

  const result = reopenCollection(root, "活跃集", new Date("2026-12-15T00:00:00.000Z"));
  assert.equal(result.ok, true);
  assert.equal(result.already, true, "本来就活跃要如实说「不用重开」，不能假装重开成功");
  assert.equal(readFileSync(join(root, "任务集.json"), "utf8"), before, "空操作不许刷 reopened_at");
});

test("TC-POOL-208 重开没登记过的任务集：报错且不新建台账条目", () => {
  const cwd = makeWorkspace();
  const root = poolRoot(cwd);
  seedCollections(root);

  const result = reopenCollection(root, "根本不存在的集", NOW);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /没有登记过/);
  assert.equal(readCollections(root).length, 2, "重开不能顺手建集");

  // 空名字同样拦住
  assert.equal(reopenCollection(root, "   ", NOW).ok, false);
});

test("TC-POOL-209 面板任务集页只给已关闭集「重开」按钮，重开后集回到收任务下拉", async () => {
  const cwd = makeWorkspace();
  const root = poolRoot(cwd);
  seedCollections(root);
  const action = { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_huang", value: {} } as any;

  // 关闭态：任务集页有「重开」按钮，但收任务下拉里没有它
  const closedJson = JSON.stringify(
    await handlePoolPanelAction({ action, panelAction: { op: "collections" } as any, cwd }),
  );
  assert.ok(closedJson.includes('"重开"'), closedJson.slice(0, 600));
  assert.deepEqual(
    poolPanelStatsOf(root, []).collections?.map((item) => item.name),
    ["活跃集"],
  );

  // 点「重开」：卡片回到任务集页并给成功提示
  const reopenedJson = JSON.stringify(
    await handlePoolPanelAction({ action, panelAction: { op: "collection-reopen", name: "v1.3.6" } as any, cwd }),
  );
  assert.ok(reopenedJson.includes("已重开任务集"), reopenedJson.slice(0, 600));
  assert.equal(reopenedJson.includes('"重开"'), false, "重开后不该再给「重开」按钮");

  // 重开后重新出现在收任务下拉与 activeCollections 里
  assert.deepEqual(
    poolPanelStatsOf(root, []).collections?.map((item) => item.name).sort(),
    ["v1.3.6", "活跃集"].sort(),
  );
  assert.ok(
    readArgFormData(root).activeCollections?.some((item) => item.name === "v1.3.6"),
    "重开后归集表单要能选到它",
  );

  // 同一个「重开」再点一次：如实说不用重开
  const againJson = JSON.stringify(
    await handlePoolPanelAction({ action, panelAction: { op: "collection-reopen", name: "v1.3.6" } as any, cwd }),
  );
  assert.ok(againJson.includes("本来就是活跃的"), againJson.slice(0, 600));
});
