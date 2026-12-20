/**
 * TC-POOL-50~54：需求草稿 → `/pool-add` 入池这条链路。
 *
 * 重点覆盖用户明确担心的两类问题：
 * 1. 草稿会不会变成垃圾 —— 落库即删、超 7 天自动清；
 * 2. 会不会重复入池 —— 每个会话独立单文件、入池后同一份不会再被读到。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DRAFT_STALE_HOURS,
  clearPoolDraft,
  isDraftStale,
  poolDraftPath,
  pruneExpiredDraft,
  readPoolDraft,
  writePoolDraft,
} from "../src/feishu/pool-draft.ts";
import { parsePoolCommand, readPoolTasks, runPoolCommand } from "../src/feishu/requirement-pool.ts";
import {
  buildCollectionIntakeCard,
  buildDraftIntakeCard,
  parseCollectionIntakeValue,
  parseDraftIntakeValue,
} from "../src/feishu/pool-cards.ts";
import { buildPoolIntentCard } from "../src/feishu/nl-pool-card.ts";
import { handleDraftAddCard, withInferredSubmitOp } from "../src/feishu/pool-intent-actions.ts";
import { draftFixture } from "./pool-draft-fixture.ts";

/** 造一个只含 `知识库/需求池` 的工作区 */
function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-pooldraft-"));
  for (const stage of ["规划中", "分析中"]) {
    mkdirSync(join(root, "知识库", "需求池", stage), { recursive: true });
  }
  return root;
}

test("TC-POOL-50 草稿写入与读回：单文件覆盖写、空描述拒绝", () => {
  const cwd = makeWorkspace();
  try {
    const first = writePoolDraft(cwd, { desc: "第一版需求", doc: "## 背景\n原文" }, "pi-a");
    if (!first.ok) throw new Error(first.error);
    assert.match(readFileSync(poolDraftPath(cwd, "pi-a")!, "utf8"), /第一版需求/);

    // 再写一次：同一文件被覆盖，不会出现第二份草稿
    const second = writePoolDraft(cwd, { desc: "第二版需求", pool: "版本池" }, "pi-a");
    if (!second.ok) throw new Error(second.error);
    const draft = readPoolDraft(cwd, "pi-a");
    assert.equal(draft?.desc, "第二版需求");
    assert.equal(draft?.pool, "版本池");
    assert.equal(draft?.doc, undefined);

    // 空描述直接拒绝，不写坏文件
    const bad = writePoolDraft(cwd, { desc: "   " }, "pi-a");
    assert.equal(bad.ok, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("TC-POOL-51 过时与过期：超 24h 标过时、超 7 天自动清", () => {
  const cwd = makeWorkspace();
  try {
    const old = new Date(Date.now() - (DRAFT_STALE_HOURS + 1) * 3600 * 1000);
    writePoolDraft(cwd, { desc: "旧草稿", createdAt: old.toISOString() }, "pi-a");
    const draft = readPoolDraft(cwd, "pi-a");
    assert.ok(draft);
    assert.equal(isDraftStale(draft), true);
    // 只是过时，还没到 7 天：不该被删
    assert.equal(pruneExpiredDraft(cwd), false);
    assert.ok(existsSync(poolDraftPath(cwd, "pi-a")!));

    // 8 天前：自动清理
    const expired = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    writePoolDraft(cwd, { desc: "过期草稿", createdAt: expired.toISOString() }, "pi-a");
    assert.equal(pruneExpiredDraft(cwd), true);
    assert.equal(existsSync(poolDraftPath(cwd, "pi-a")!), false);
    assert.equal(readPoolDraft(cwd, "pi-a"), undefined);

    // 新草稿：不过时
    writePoolDraft(cwd, { desc: "新草稿" }, "pi-a");
    const fresh = readPoolDraft(cwd, "pi-a");
    assert.ok(fresh);
    assert.equal(isDraftStale(fresh), false);
    clearPoolDraft(cwd, "pi-a");
    assert.equal(readPoolDraft(cwd, "pi-a"), undefined);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("TC-POOL-52 坏 JSON 不抛异常：当作没有草稿，且不删文件（便于人工排查）", () => {
  const cwd = makeWorkspace();
  try {
    const file = poolDraftPath(cwd, "pi-a")!;
    mkdirSync(join(cwd, ".pi", "feishu"), { recursive: true });
    writeFileSync(file, "{ 这不是 JSON", "utf8");
    assert.equal(readPoolDraft(cwd, "pi-a"), undefined);
    assert.ok(existsSync(file));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("TC-POOL-53 /pool-add 解析：不带参数发卡片、带池名+任务集解析为兼容命令", () => {
  assert.deepEqual(parsePoolCommand("/pool-add"), { kind: "draft-card" });
  assert.deepEqual(parsePoolCommand("/pool-add 版本池"), { kind: "add", pool: "版本池", collection: "" });
  assert.deepEqual(parsePoolCommand("/pool-add 临时池 线上问题"), {
    kind: "add",
    pool: "临时池",
    collection: "线上问题",
  });
  // 池名写错：不认（否则会把「谢谢」这种词当池名）
  assert.equal(parsePoolCommand("/pool-add 谢谢"), undefined);
  // 没有前导斜杠不算命令
  assert.equal(parsePoolCommand("pool-add"), undefined);
});

test("TC-POOL-54 入池：建任务写正文、草稿随即删除、再发一次提示没有草稿", async () => {
  const cwd = makeWorkspace();
  try {
    const draft = draftFixture(cwd, "draft-add", {
      desc: "任务池支持草稿入池",
      doc: "## 背景\n用户想聊完直接入池\n\n## 验收\n发 /pool-add 能落库",
      title: "草稿入池",
    });
    const replies: string[] = [];
    const transport = {
      sendText: async (_id: string, text: string) => replies.push(text),
      requestApi: async () => ({ code: 1, msg: "离线模拟建群失败" }),
    };
    const submit = () => handleDraftAddCard({
      conversations: draft.conversations, transport: transport as never,
      action: { ...draft.action, formValue: { collection: "线上问题" } },
    });
    assert.match(runPoolCommand(cwd, { kind: "add", pool: "临时池", collection: "" }, "黄智样"), /还没有需求草稿/);
    await submit();
    assert.match(replies[0], /已按草稿建任务/);

    // readPoolTasks 收的是「需求池根」，不是工作区根
    const poolRoot = join(cwd, "知识库", "需求池");
    const tasks = readPoolTasks(poolRoot);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].collection, "线上问题");
    const doc = readFileSync(join(tasks[0].dir, "01-需求.md"), "utf8");
    assert.match(doc, /## 1、需求原文/);
    assert.match(doc, /任务池支持草稿入池/);
    assert.match(doc, /## 2、需求说明/);
    assert.match(doc, /发 \/pool-add 能落库/);

    // 同一张卡重放不会重复建任务，无会话的旧文本入口也不能认领当前草稿。
    assert.equal(readPoolDraft(cwd, draft.sessionId), undefined);
    await submit();
    assert.match(replies.at(-1)!, /\/set/);
    assert.equal(readPoolTasks(poolRoot).length, 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("TC-POOL-55 入池卡片：池下拉已删，只选任务集 + 确认按钮，回调只认任务集", () => {
  const card = buildDraftIntakeCard(
    { draftId: "version-1", title: "草稿入池", desc: "任务池支持草稿入池", doc: "背景说明", pool: "版本池" },
    false,
    "2026-12-01T00:00:00.000Z",
  ) as any;
  const form = card.body.elements.find((e: any) => e.tag === "form");
  assert.equal(form.name, "draft_form");
  // 2026-12-14 黄智样要求「新建任务去掉选池子，直接选任务集」：池已退役，卡上不再有池下拉
  assert.equal(
    (form.elements as any[]).some((e: any) => e.name === "pool"),
    false,
    "入池卡不该再出现池下拉",
  );
  const input = form.elements.find((e: any) => e.tag === "input");
  assert.equal(input.name, "collection");
  assert.equal(input.max_length, 30);
  assert.equal(input.required, true, "任务集必选：还没建过集时也得自己打一个集名");
  const button = form.elements.find((e: any) => e.tag === "button");
  assert.equal(button.action_type, "form_submit");
  assert.equal(button.value.op, "draft-add");
  // 卡片正文带上草稿内容，用户点之前能看见
  const markdown = card.body.elements.find((e: any) => e.tag === "markdown").content as string;
  assert.match(markdown, /草稿入池/);
  assert.match(markdown, /背景说明/);

  // 只解析任务集：旧卡片里残留的 pool 字段被忽略
  assert.deepEqual(parseDraftIntakeValue({ op: "draft-add" }, {}), { collection: "" });
  assert.deepEqual(parseDraftIntakeValue({ op: "draft-add" }, { pool: "版本池", collection: "线上问题" }), {
    collection: "线上问题",
  });
  // 别的操作不认（比如推进卡片、面板按钮）
  assert.equal(parseDraftIntakeValue({ op: "push" }, {}), undefined);

  // 过时草稿要在卡片上给出提示，避免用户照着三天前的草稿落库
  const staleCard = buildDraftIntakeCard({ draftId: "version-1", title: "旧", desc: "旧草稿" }, true, "2026-11-20T00:00:00.000Z") as any;
  const staleMarkdown = staleCard.body.elements.find((e: any) => e.tag === "markdown").content as string;
  assert.match(staleMarkdown, /可能已过时/);
});

test("TC-POOL-117 有现成任务集时入池卡的任务集变下拉，旧「不归集」哨兵不再当集名写库", () => {
  // 2026-12-03 用户要求「能改成下拉的也下拉」：手打集名容易打错还容易建出重复集
  const card = buildDraftIntakeCard({ draftId: "version-1", title: "草稿", desc: "一句话" }, false, "2026-12-01T00:00:00.000Z", {
    collections: [{ name: "线上问题" }, { name: "性能优化" }],
  }) as any;
  const form = card.body.elements.find((e: any) => e.tag === "form");
  const selects = form.elements.filter((e: any) => e.tag === "select_static");
  assert.equal(selects.length, 1, "只剩任务集一个下拉（池下拉 2026-12-14 已删）");
  const collection = selects[0];
  assert.equal(collection.name, "collection");
  assert.equal(collection.required, true, "任务集必选");
  assert.deepEqual(
    collection.options.map((o: any) => o.value),
    ["线上问题", "性能优化"],
    "不再放「不归集」哨兵，直接列现有集",
  );
  // 旧卡片残留的「不归集」哨兵仍归成空串（handler 会拦下并要求重选）
  assert.deepEqual(parseDraftIntakeValue({ op: "draft-add" }, { collection: "__none__" }), { collection: "" });
});

test("TC-POOL-173 /set 解析：命令最短、集名可带；卡片把草稿的集与任务名预填好", () => {
  // 2026-12-10 黄智样：「增加添加到任务集的指令(飞书斜杠命令越短越好)，弹出面板，能填的信息先预填」
  assert.deepEqual(parsePoolCommand("/set"), { kind: "draft-set", collection: undefined });
  assert.deepEqual(parsePoolCommand("/set v1.3.6"), { kind: "draft-set", collection: "v1.3.6" });

  // 草稿里已有集：下拉直接选中它（initial_option 必须是 options 里的 value）
  const card = buildCollectionIntakeCard(
    { draftId: "version-1", title: "历史音效", desc: "关掉滑动音效", doc: "背景说明", collection: "v1.3.6" },
    { collections: [{ name: "v1.3.6" }, { name: "线上问题" }] },
  ) as any;
  const form = card.body.elements.find((e: any) => e.tag === "form");
  assert.equal(form.name, "set_form");
  const desc = form.elements.find((e: any) => e.name === "set_desc");
  assert.equal(desc.default_value, "关掉滑动音效", "任务名预填草稿描述");
  assert.equal(desc.max_length, 200);
  const select = form.elements.find((e: any) => e.name === "set_collection");
  assert.equal(select.tag, "select_static");
  assert.equal(select.initial_option, "v1.3.6", "草稿里的集要预选上");
  assert.deepEqual(select.options.map((o: any) => o.value), ["v1.3.6", "线上问题"]);
  const button = form.elements.find((e: any) => e.name === "set_submit");
  assert.equal(button.value.op, "draft-set");
  assert.equal(button.value.draftId, "version-1");
  assert.equal(button.value.cwd, undefined);

  // 命令带的集名优先于草稿；没登记过也要作为选项出现并标「新建」
  const hintCard = buildCollectionIntakeCard(
    { draftId: "version-1", title: "草稿", desc: "一句话", collection: "旧集" },
    { collections: [{ name: "线上问题" }], collectionHint: "新集" },
  ) as any;
  const hintSelect = hintCard.body.elements
    .find((e: any) => e.tag === "form")
    .elements.find((e: any) => e.name === "set_collection");
  assert.equal(hintSelect.initial_option, "新集");
  assert.match(hintSelect.options[0].text.content, /新建任务集/);

  // 一个集都没有：退回输入框（可顺手新建），不再是下拉
  const emptyCard = buildCollectionIntakeCard({ draftId: "version-1", title: "草稿", desc: "一句话" }, {
    collections: [],
  }) as any;
  const emptyInput = emptyCard.body.elements
    .find((e: any) => e.tag === "form")
    .elements.find((e: any) => e.name === "set_collection");
  assert.equal(emptyInput.tag, "input");
  assert.equal(emptyInput.max_length, 30);

  // 回调解析：缺 op 不认；字段平铺与包在 form 里都认
  assert.equal(parseCollectionIntakeValue({ op: "draft-set" }, {}).desc, "");
  assert.deepEqual(parseCollectionIntakeValue({ op: "draft-set" }, { set_desc: " 一句话 ", set_collection: "新集" }), {
    desc: "一句话",
    collection: "新集",
  });
  assert.deepEqual(
    parseCollectionIntakeValue({ op: "draft-set" }, { form: { set_desc: "包一层", set_collection: "a" } }),
    { desc: "包一层", collection: "a" },
  );
  assert.equal(parseCollectionIntakeValue({ op: "draft-add" }, {}), undefined);
});

test("TC-POOL-196 表单提交按钮把回传值写进 behaviors，顶层 value 丢了也能按按钮 name 认回 op", () => {
  // 2026-12-11 黄智样点 `/set` 卡的「确认加入任务集」没反应：飞书回调 name=set_submit、有 form_value，
  // 但 value 整个为空（2.0 卡片顶层 value 会被丢弃），分派认不出 op 就静默丢掉了整次提交。
  // 两道防线一起断言：①按钮 behaviors 带 op；②万一 behaviors 也丢，handler 能按 name 反推。
  const draft = buildDraftIntakeCard({ draftId: "version-1", title: "草稿", desc: "一句话" }, false, "2026-12-01T00:00:00.000Z") as any;
  const draftButton = draft.body.elements.find((e: any) => e.tag === "form").elements.find((e: any) => e.tag === "button");
  assert.equal(draftButton.name, "draft_submit");
  assert.deepEqual(draftButton.behaviors, [{ type: "callback", value: { op: "draft-add", draftId: "version-1" } }]);

  const setCard = buildCollectionIntakeCard(
    { draftId: "version-2", title: "草稿", desc: "一句话", collection: "v1.3.6" },
    { collections: [{ name: "v1.3.6" }] },
  ) as any;
  const setButton = setCard.body.elements.find((e: any) => e.tag === "form").elements.find((e: any) => e.name === "set_submit");
  assert.deepEqual(setButton.behaviors, [
    { type: "callback", value: { op: "draft-set", draftId: "version-2" } },
  ]);

  const nlCard = buildPoolIntentCard(
    { kind: "new", desc: "一句话", doc: "正文", wantGroup: true } as never,
    { collections: [], cwd: "/tmp/ws", sessionKind: "p2p" } as never,
  ) as any;
  // 这张是 1.0 卡（顶层 elements）：顶层 value 不会丢，别画蛇添足加 behaviors
  const nlButton = nlCard.elements.find((e: any) => e.tag === "form").elements.find((e: any) => e.name === "nl_submit");
  assert.equal(nlButton.behaviors, undefined);
  assert.deepEqual(nlButton.value, { op: "nl-new", session: "p2p", cwd: "/tmp/ws" });

  // 兜底：value 整个缺失时按按钮 name 反推（三个表单按钮都覆盖）
  const empty = { chatId: "oc_chat", name: "set_submit" } as never;
  assert.equal((withInferredSubmitOp(empty).value as { op: string }).op, "draft-set");
  assert.equal((withInferredSubmitOp({ chatId: "oc", name: "draft_submit" } as never).value as { op: string }).op, "draft-add");
  assert.equal((withInferredSubmitOp({ chatId: "oc", name: "nl_submit" } as never).value as { op: string }).op, "nl-new");
  // 已有 op 不被覆盖；非表单按钮（面板按钮等）保持原样，不能凭空造出 op
  const keep = withInferredSubmitOp({ chatId: "oc", name: "set_submit", value: { op: "panel", page: "tasks" } } as never);
  assert.equal((keep.value as { op: string }).op, "panel");
  const other = withInferredSubmitOp({ chatId: "oc", name: "noop_button" } as never);
  assert.equal(other.value, undefined);
});
