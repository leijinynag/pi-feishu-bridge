/**
 * 参数表单卡片：命令缺参数时发的那张卡。
 * 只测结构与「选项 → 等价命令文本」的组装；回调执行见 `test/release-cards.test.ts`（`version-close` 走
 * `card-actions` 的 arg-form 分支 → `completeVersionWithNotice`，其余仍走 `runPoolCommand`）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildArgFormCard, buildArgFormCommand, isArgFormKind, MAX_FORM_TASKS } from "../src/feishu/arg-forms.ts";
import { parsePoolCommand } from "../src/feishu/requirement-pool.ts";
import { readArgFormActionValue } from "../src/feishu/pool-arg-form-submit.ts";

const planning = [1, 2, 3].map((index) => ({
  id: `R-20261201-任务${index}`,
  name: `任务${index}`,
  pool: "临时池",
  collection: "",
  version: "",
  createdAt: `2026-12-01T0${index}:00:00.000Z`,
  dir: `/tmp/需求池/规划中/R-20261201-任务${index}`,
}));

const data = {
  planning,
  promoted: [{ id: "R-20261130-已推进", name: "已推进", stage: "测试中" }],
  collections: [{ name: "线上问题", pool: "临时池" }],
  versions: [
    { name: "1.4.0", state: "进行中" },
    { name: "1.3.0", state: "已关闭" },
  ],
};

test("TC-POOL-45 每张参数卡片都有表单与提交按钮，标题按命令区分", () => {
  const kinds = ["pool-move", "task-move", "collection-move", "collection-rename", "collection-delete", "collection-new", "pool-undo", "version-new", "version-close"] as const;
  for (const kind of kinds) {
    const card = buildArgFormCard(kind, data);
    assert.ok(card, `${kind} 应该能出卡片`);
    const json = JSON.stringify(card);
    assert.ok(json.includes('"arg_form"'), `${kind} 缺表单`);
    assert.ok(json.includes('"arg-form"'), `${kind} 缺提交回调值`);
    assert.ok((card as any).header.title.content.length > 0, `${kind} 缺标题`);
    // 提交按钮必须在 form 容器内，否则飞书直接 400（230099/300123：there is no submit button in the form container）
    const form = (card as any).elements.find((el: any) => el.tag === "form");
    assert.ok(form, `${kind} 缺表单容器`);
    const submit = (form.elements as any[]).find((el: any) => el.tag === "button" && el.action_type === "form_submit");
    assert.ok(submit, `${kind} 的提交按钮必须在 form 容器内`);
    // 顶层不能再残留一个 form 外的 action 容器（那就是把按钮挂错位置的老写法）
    assert.equal((card as any).elements.length, 2, `${kind} 顶层应只有说明 + 表单两个元素`);
  }
  assert.equal(isArgFormKind("pool-move"), true);
  assert.equal(isArgFormKind("pool-push"), false);
});

test("TC-POOL-46 没有可选项时不出卡片（让调用方回文本提示）", () => {
  const empty = { planning: [], promoted: [], collections: [], versions: [] };
  for (const kind of ["pool-move", "task-move", "collection-move", "pool-undo", "version-close"] as const) {
    assert.equal(buildArgFormCard(kind, empty), undefined, `${kind} 空数据应返回 undefined`);
  }
  // 只要输入框就能干活的两条，空数据也给卡
  assert.ok(buildArgFormCard("version-new", empty));
  assert.ok(buildArgFormCard("collection-new", empty));
});

test("TC-POOL-47 卡片选项组装成等价命令，且能被 parsePoolCommand 认回", () => {
  const cases: Array<[Parameters<typeof buildArgFormCommand>[0], Record<string, unknown>, string]> = [
    ["pool-move", { v1: "2", v2: "版本池" }, "/pool-move 2 版本池"],
    ["task-move", { v1: "1", v2: "线上问题" }, "/task-move 1 线上问题"],
    ["collection-move", { v1: "线上问题", v2: "版本池" }, "/collection-move 线上问题 版本池"],
    ["collection-rename", { v1: "线上问题", text: "线上bug" }, "/collection-rename 线上问题 线上bug"],
    ["collection-delete", { v1: "线上问题", v2: "force" }, "/collection-delete 线上问题 --force"],
    ["collection-delete", { v1: "线上问题", v2: "only-empty" }, "/collection-delete 线上问题"],
    ["collection-new", { text: "支付问题" }, "/collection-new 支付问题"],
    // 表单没有池选项；就算老回调带了 v2（如版本池/临时池），也不能把池名拼进任务集名字里
    ["collection-new", { text: "支付问题", v2: "版本池" }, "/collection-new 支付问题"],
    ["collection-new", { text: "支付问题", v2: "临时池" }, "/collection-new 支付问题"],
    ["pool-undo", { v1: "R-20261130-已推进" }, "/pool-undo R-20261130-已推进"],
    ["version-new", { text: "1.5.0" }, "/version-new 1.5.0"],
    ["version-close", { v1: "1.4.0" }, "/version-close 1.4.0"],
  ];
  for (const [kind, formValue, expect] of cases) {
    const text = buildArgFormCommand(kind, formValue);
    assert.equal(text, expect);
    const parsed = text ? parsePoolCommand(text) : undefined;
    assert.ok(parsed && parsed.kind !== "form", `${expect} 应被解析成可执行命令`);
  }
  // 缺必填项时不组装
  assert.equal(buildArgFormCommand("pool-move", { v1: "2" }), undefined);
  assert.equal(buildArgFormCommand("version-new", { text: "  " }), undefined);
  assert.equal(buildArgFormCommand("collection-delete", undefined), undefined);
});

test("TC-POOL-48 选项超过上限时提示改用手输", () => {
  const many = Array.from({ length: MAX_FORM_TASKS + 3 }, (_, index) => ({
    id: `R-20261201-批量${index}`,
    name: `批量${index}`,
    pool: "临时池",
    collection: "",
    version: "",
    createdAt: "2026-12-01T00:00:00.000Z",
    dir: `/tmp/规划中/R-20261201-批量${index}`,
  }));
  const card = JSON.stringify(buildArgFormCard("pool-move", { ...data, planning: many }));
  assert.ok(card.includes("选项过多"), card.slice(0, 200));
  // 只列前 40 条
  assert.ok(!card.includes("批量43"), "超出上限的任务不应出现在选项里");
});

test("TC-POOL-143 归集下拉含全部已推进任务（含未归集），换池/改描述仍只列规划中", () => {
  const withCollection = {
    ...data,
    promoted: [
      { id: "R-20261130-已推进", name: "已推进", stage: "分析中", collection: "v1.3.7" },
      { id: "R-20261130-无集", name: "无集", stage: "分析中", collection: "" },
    ],
  };
  const moveJson = JSON.stringify(buildArgFormCard("task-move", withCollection));
  assert.ok(moveJson.includes("R-20261130-已推进"), "归集下拉要能选到已推进且已归集的任务");
  // 2026-12-06 黄智样：所有任务都要能移到另一个任务集 → 未归集的已推进任务也必须能选到
  assert.ok(moveJson.includes("R-20261130-无集"), "没有集归属的已推进任务也要出现在归集下拉里");
  const poolMoveJson = JSON.stringify(buildArgFormCard("pool-move", withCollection));
  assert.ok(poolMoveJson.includes("R-20261201-任务1"), "换池仍要列规划中任务");
  assert.ok(!poolMoveJson.includes("R-20261130-已推进"), "换池只改 pool 字段，不该混进已推进任务");
  // 详情页进来要预选当前任务，否则用户得在几十条里手找
  const presetJson = JSON.stringify(buildArgFormCard("task-move", withCollection, { presetTaskId: "R-20261130-已推进" }));
  assert.ok(presetJson.includes("initial_option") && presetJson.includes("R-20261130-已推进"), presetJson);
});

test("TC-POOL-174 行内「移入任务集」打开表单：预选该任务，并预选它当前所在的集", () => {
  const collected = {
    ...data,
    planning: planning.map((task) => (task.id === "R-20261201-任务1" ? { ...task, collection: "线上问题" } : task)),
  };
  const card = buildArgFormCard("task-move", collected, { presetTaskId: "R-20261201-任务1" });
  assert.ok(card, "有任务集时应该出卡片");
  const form = (card as any).elements.find((el: any) => el.tag === "form");
  const selects = (form.elements as any[]).filter((el: any) => el.tag === "select_static");
  assert.equal(selects.length, 2, "任务 + 任务集两个下拉");
  const [taskSelect, collectionSelect] = selects;
  // 值统一用需求ID：规划中任务不能再用序号，否则行内按钮传来的需求ID 永远命不中
  assert.deepEqual(
    taskSelect.options.map((option: any) => option.value),
    [...planning.map((task) => task.id), "R-20261130-已推进"],
  );
  assert.equal(taskSelect.initial_option, "R-20261201-任务1", "打开表单要默认选中被点的那个任务");
  assert.equal(collectionSelect.initial_option, "线上问题", "任务集下拉要预选它当前所在的集");

  // 未归集的任务：只预选任务本身，任务集下拉不许瞎选一个
  const blank = buildArgFormCard(
    "task-move",
    { ...data, collections: [{ name: "线上问题", pool: "临时池" }, { name: "版本集", pool: "版本池" }] },
    { presetTaskId: "R-20261201-任务2" },
  );
  const blankForm = (blank as any).elements.find((el: any) => el.tag === "form");
  const blankSelects = (blankForm.elements as any[]).filter((el: any) => el.tag === "select_static");
  assert.equal(blankSelects[0].initial_option, "R-20261201-任务2");
  assert.equal(blankSelects[1].initial_option, undefined, "未归集的任务不该被预选到任何集");
});

test("TC-POOL-175 面板（2.0 卡）内表单提交：回传值写在 behaviors 里，name 带表单类型", () => {
  const panel = buildArgFormCard("task-move", data, { panel: true, cwd: "/tmp/ws" });
  assert.ok(panel);
  const panelForm = (panel as any).elements.find((el: any) => el.tag === "form");
  assert.ok(panelForm, "面板表单要有 form 容器");
  const button = (panelForm.elements as any[]).find((el: any) => el.tag === "button");
  assert.ok(button, "面板表单要有提交按钮");
  // 2026-12-10 根因：2.0 卡的按钮把回传值放在顶层 value 会被飞书整块丢弃，
  // 回调 action.value 为空 → 认不出是哪个表单 → 用户点「执行」毫无反应。
  assert.equal(button.value, undefined, "面板模式不能再写顶层 value（2.0 卡会丢弃）");
  assert.deepEqual(button.behaviors, [
    { type: "callback", value: { op: "arg-form", form: "task-move", panel: true, cwd: "/tmp/ws" } },
  ]);
  assert.equal(button.name, "arg_form_submit_panel_task-move", "name 要带表单类型，供回调兜底认回");
  assert.equal(button.action_type, "form_submit");
  assert.equal(button.form_action_type, "submit");

  // 1.0 独立卡反过来：behaviors 不生效，必须写 action_type + 顶层 value
  const standalone = buildArgFormCard("task-move", data, { cwd: "/tmp/ws" });
  assert.ok(standalone);
  const plainForm = (standalone as any).elements.find((el: any) => el.tag === "form");
  assert.ok(plainForm, "独立卡也有 form 容器");
  const plainButton = (plainForm.elements as any[]).find((el: any) => el.tag === "button");
  assert.equal(plainButton.behaviors, undefined, "1.0 卡不能只写 behaviors");
  assert.deepEqual(plainButton.value, { op: "arg-form", form: "task-move", cwd: "/tmp/ws" });
  assert.equal(plainButton.name, "arg_form_submit");
});

test("TC-POOL-176 表单回调 value 丢失时按按钮 name 认回表单类型（第二道防线）", () => {
  // 正常路径：value 里有 op/form，原样返回
  assert.deepEqual(readArgFormActionValue({ op: "arg-form", form: "task-move", panel: true }), {
    op: "arg-form",
    form: "task-move",
    panel: true,
  });
  // value 整块丢失（2.0 卡片曾经的表现）：靠 name 兜底，仍按面板模式处理
  assert.deepEqual(readArgFormActionValue(undefined, "arg_form_submit_panel_task-move"), {
    op: "arg-form",
    form: "task-move",
    panel: true,
  });
  assert.deepEqual(readArgFormActionValue({}, "arg_form_submit_panel_collection-new"), {
    op: "arg-form",
    form: "collection-new",
    panel: true,
  });
  // 认不出的一律不认，别把别的按钮当表单提交
  assert.equal(readArgFormActionValue(undefined, "arg_form_submit"), undefined);
  assert.equal(readArgFormActionValue(undefined, "pool_page_tasks"), undefined);
  assert.equal(readArgFormActionValue(undefined, "arg_form_submit_panel_不存在"), undefined);
});
