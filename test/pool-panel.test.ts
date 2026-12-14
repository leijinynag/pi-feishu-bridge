/**
 * 任务池交互优化用例：按钮面板、列表序号、撤销推进。
 * 只测纯逻辑与磁盘读写，不联网。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPlannedTask,
  formatPoolList,
  parsePoolCommand,
  planningTaskList,
  promoteToVersion,
  readPoolTasks,
  resolveTaskRefs,
  runPoolCommand,
  undoTask,
} from "../src/feishu/requirement-pool.ts";
import { ensureCollection, readCollections } from "../src/feishu/collections.ts";
import {
  buildPoolPanelCard,
  parsePoolPanelActionValue,
  poolHelpText,
} from "../src/feishu/pool-cards.ts";
import { handlePoolPanelAction } from "../src/feishu/pool-panel-actions.ts";

const roots: string[] = [];

/** 递归收集卡片里所有 button 元素（按钮可能在 column_set 的列里，逐层硬编码太脆） */
function buttonsOf(card: any): any[] {
  const out: any[] = [];
  const walk = (node: any): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node.tag === "button") out.push(node);
    Object.values(node).forEach(walk);
  };
  walk(card?.body ?? card);
  return out;
}

test("TC-POOL-94 面板新建任务必须选任务集（池下拉已删）", () => {
  // 有任务集：只剩任务集下拉，直接列现有集（集不属于池，只显示集名）
  // 建任务表单现在是「表单子视图」，不再和面板根层共存
  const card = buildPoolPanelCard(
    {
      tempCount: 1,
      versionCount: 0,
      collectionCount: 1,
      looseCount: 0,
      collections: [{ name: "测试集" }],
    },
    { form: { kind: "new-task" } },
  );
  const form = ((card as any).body.elements as any[]).find((el) => el.name === "pool_new_form");
  assert.ok(form, "缺新建任务表单");
  // 2026-12-14 黄智样要求「新建任务去掉选池子，直接选任务集」
  assert.equal(
    (form.elements as any[]).some((el: any) => el.name === "pool"),
    false,
    "新建任务表单不该再有池下拉",
  );
  const select = (form.elements as any[]).find((el: any) => el.name === "collection");
  assert.ok(select, "有任务集时应出现任务集下拉");
  assert.equal(select.required, true, "任务集必选");
  assert.deepEqual(
    (select.options as any[]).map((opt) => opt.value),
    ["测试集"],
    "不再放「不归集」哨兵",
  );
  assert.equal(select.options[0].text.content, "测试集", "集名全局唯一，不再带池后缀");

  // 从旧卡片来的空值仍解析成空串（handler 会拦下并要求重选）
  assert.deepEqual(parsePoolPanelActionValue({ op: "new" }, { desc: "X", collection: "__none__" }), {
    op: "new",
    pool: "临时池",
    desc: "X",
    collection: "",
  });
  // 选了集就带进创建入参
  assert.deepEqual(parsePoolPanelActionValue({ op: "new" }, { desc: "X", collection: "测试集" }), {
    op: "new",
    pool: "临时池",
    desc: "X",
    collection: "测试集",
  });

  // 没建过任何集：不给一个只能选「不归集」的下拉，改成「先建任务集」的入口
  const bare = buildPoolPanelCard(
    { tempCount: 0, versionCount: 0, collectionCount: 0, looseCount: 0 },
    { form: { kind: "new-task" } },
  );
  const bareForm = ((bare as any).body.elements as any[]).find((el) => el.name === "pool_new_form");
  assert.equal(bareForm, undefined, "没有任务集就不渲染建任务表单");
  const bareText = JSON.stringify(bare.body);
  assert.ok(bareText.includes("还没有任务集"), bareText.slice(0, 300));
  assert.ok(bareText.includes("collection-new"), "要能直接去建集");
});

function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-panel-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return root;
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date("2026-12-02T03:00:00.000Z");

test("TC-POOL-29 /pool 与 /pool-undo 解析", () => {
  assert.deepEqual(parsePoolCommand("/pool"), { kind: "panel" });
  assert.deepEqual(parsePoolCommand("/pool-undo 3"), { kind: "undo", ref: "3" });
  assert.deepEqual(parsePoolCommand("/pool-undo #2"), { kind: "undo", ref: "#2" });
  assert.deepEqual(parsePoolCommand("/pool-undo R-20261201-登录页"), { kind: "undo", ref: "R-20261201-登录页" });
  // 带多余参数不认；不带参数则发参数卡片（不再是「提示用法」）
  assert.equal(parsePoolCommand("/pool 额外"), undefined);
  assert.deepEqual(parsePoolCommand("/pool-undo"), { kind: "form", form: "pool-undo" });
  assert.deepEqual(parsePoolCommand("/pool-move"), { kind: "retired", name: "pool-move" });
  assert.deepEqual(parsePoolCommand("/task-move"), { kind: "form", form: "task-move" });
  assert.deepEqual(parsePoolCommand("/collection-move"), { kind: "retired", name: "collection-move" });
  assert.deepEqual(parsePoolCommand("/collection-rename"), { kind: "form", form: "collection-rename" });
  assert.deepEqual(parsePoolCommand("/collection-new"), { kind: "form", form: "collection-new" });
  // 只给一半参数仍然算非法（发卡片只发生在「完全没参数」时）
  assert.deepEqual(parsePoolCommand("/pool-move 3"), { kind: "retired", name: "pool-move" });
  assert.equal(parsePoolCommand("/task-move 3"), undefined);
  assert.equal(parsePoolCommand("pool"), undefined);
});

test("TC-POOL-30 面板任务页：四页导航 + 操作按钮，表单只作为子视图", () => {
  const card = buildPoolPanelCard(
    { tempCount: 3, versionCount: 5, collectionCount: 2, looseCount: 4 },
    { page: "tasks" },
  );
  assert.equal((card.header as any).title.content, "任务池面板");
  const json = JSON.stringify(card);
  // 摘要按新口径：任务总数 + 任务集数 + 未归集 + 规划中
  for (const expect of ["任务 8 条", "任务集 2 个", "未归集 4 条"]) {
    assert.ok(json.includes(expect), `卡片缺少摘要「${expect}」`);
  }
  const elements = (card as any).body.elements as any[];
  // 2.0 已废弃 `action` 容器，按钮改成 column_set 分栏摆放（见官方按钮文档）
  assert.equal(elements.some((el) => el.tag === "action"), false, "2.0 不能再用 action 容器");
  // 一级菜单是四个折叠面板（2026-12-03：切页改成客户端本地展开，不再走卡片回调）
  const panels = elements.filter((el) => el.tag === "collapsible_panel");
  assert.deepEqual(
    panels.map((el: any) => el.element_id),
    ["panel_tasks", "panel_versions", "panel_collections", "panel_settings"],
  );
  assert.deepEqual(
    panels.map((el: any) => el.expanded),
    [true, false, false, false],
    "只默认展开当前页",
  );
  assert.ok(String(panels[0].header.title.content).startsWith("**任务** · "), String(panels[0].header.title.content));
  // 任务页把「池子命令」全换成了按钮（2026-12-09 起：清单 / 建 / 改说明 / 归集 / 草稿 / 同步）
  const rows = (panels[0].elements as any[]).filter((el) => el.tag === "column_set");
  assert.ok(rows.length >= 3, "任务页至少三行操作按钮");
  const ops = rows
    .flatMap((el: any) => el.columns)
    .flatMap((col: any) => col.elements)
    .map((btn: any) => btn.behaviors[0].value.op);
  assert.deepEqual(ops, [
    // 行1：看全部任务 / ＋新建任务 / 改任务说明
    "list",
    "form",
    "form",
    // 行2：移入集 / 移出集 / 改名
    "form",
    "form",
    "form",
    // 行3：删除 / 最近删除 / 草稿入池 / 同步
    "form",
    "trash-list",
    "draft-open",
    "pool-sync",
  ]);
  // 建任务 / 建任务集都改成了表单子视图：根层不再常驻 form（2.0 的 form 只能放根层且一次只显示一个）
  assert.equal(elements.filter((el) => el.tag === "form").length, 0);
});

test("TC-POOL-31 面板回调解析：新建 / 看池 / 帮助 / 未知", () => {
  assert.deepEqual(
    parsePoolPanelActionValue({ op: "new" }, { desc: "  登录页 卡顿 ", pool: "版本池" }),
    { op: "new", pool: "版本池", desc: "登录页 卡顿", collection: "" },
  );
  // 描述为空也走回调：交给 createPlannedTask 回一句「任务说明不能为空」，
  // 否则用户点了「建任务」卡片毫无反应，只能猜哪里错了。
  assert.deepEqual(parsePoolPanelActionValue({ op: "new" }, { desc: "   " }), {
    op: "new",
    pool: "临时池",
    desc: "",
    collection: "",
  });
  // 池缺省落临时池，任务集缺省 = 不归集
  assert.deepEqual(parsePoolPanelActionValue({ op: "new" }, { desc: "X" }), {
    op: "new",
    pool: "临时池",
    desc: "X",
    collection: "",
  });
  assert.deepEqual(parsePoolPanelActionValue({ op: "list", pool: "版本池" }), { op: "list", pool: "版本池" });
  assert.deepEqual(parsePoolPanelActionValue({ op: "help" }), { op: "help" });
  assert.equal(parsePoolPanelActionValue({ op: "不存在" }), undefined);
  assert.equal(parsePoolPanelActionValue(undefined), undefined);
});

test("TC-POOL-32 序号解析：数字 / #数字 / 逗号混合 / 越界", () => {
  const root = makePool();
  const a = createPlannedTask(root, { desc: "任务A", pool: "临时池", now: NOW });
  const b = createPlannedTask(root, { desc: "任务B", pool: "版本池", now: NOW });
  const c = createPlannedTask(root, { desc: "任务C", pool: "临时池", now: NOW });
  const list = planningTaskList(root);
  assert.deepEqual(
    list.map((t) => t.id),
    [c.id, b.id, a.id], // 按创建时间倒序
  );

  assert.deepEqual(resolveTaskRefs(root, ["1"]).ids, [c.id]);
  assert.deepEqual(resolveTaskRefs(root, ["#2"]).ids, [b.id]);
  assert.deepEqual(resolveTaskRefs(root, ["1", "3"]).ids, [c.id, a.id]);
  // 非数字按 ID 原样透传
  assert.deepEqual(resolveTaskRefs(root, ["R-20260101-x"]).ids, ["R-20260101-x"]);
  const out = resolveTaskRefs(root, ["9"]);
  assert.equal(out.ids.length, 0);
  assert.ok(out.errors[0].includes("超出范围"));
});

test("TC-POOL-33 撤销推进：分析中退回规划中并清版本，重复撤销报错", () => {
  const root = makePool();
  const task = createPlannedTask(root, { desc: "推错了", pool: "版本池", now: NOW });
  const pushed = promoteToVersion(root, [task.id!], "1.4.0", NOW);
  assert.deepEqual(pushed.promoted, [task.id!]);

  const undone = undoTask(root, task.id!, NOW);
  assert.equal(undone.ok, true);
  assert.equal(undone.fromStage, "分析中");
  const manifest = JSON.parse(readFileSync(join(root, "规划中", task.id!, "manifest.json"), "utf8"));
  assert.equal(manifest.stage, "规划中");
  assert.equal(manifest.version, undefined);
  assert.equal(manifest.avatar_stage, undefined);
  // 池不变，还留在版本池
  assert.equal(manifest.pool, "版本池");

  // 再撤一次：本来就在规划中
  const again = undoTask(root, task.id!, NOW);
  assert.equal(again.ok, false);
  assert.ok((again.error ?? "").includes("本来就在规划中"));
});

test("TC-POOL-34 撤销支持序号，且 runPoolCommand 直接可用", () => {
  const base = mkdtempSync(join(tmpdir(), "pi-panel-cwd-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  const created = runPoolCommand(base, { kind: "new", pool: "临时池", desc: "按序号撤销" });
  assert.ok(created.includes("已登记"), created);
  const pushed = runPoolCommand(base, { kind: "push", ids: ["1"], version: "1.5.0" });
  assert.ok(pushed.includes("已推进到"), pushed);
  const text = runPoolCommand(base, { kind: "undo", ref: "1" });
  assert.ok(text.includes("退回规划中"), text);
  // 规划中清单里还能看到它
  const list = runPoolCommand(base, { kind: "list", pool: "临时池" });
  assert.ok(list.includes("按序号撤销"), list);
  assert.ok(list.includes("可以直接用序号"), list);
});

test("TC-POOL-35 命令说明讲清四页操作（不再教用户敲斜杠命令）", () => {
  const help = poolHelpText();
  // 2026-12-03 起任务池只保留 /pool：说明改成「哪一页能做什么」，不再列命令清单
  for (const expect of ["任务页", "发版页", "任务集页", "设置页", "不再另发消息"]) {
    assert.ok(help.includes(expect), `说明缺少「${expect}」`);
  }
  // 2026-12-14：池退役后建任务必须选集，说明里不能再说「可不选 = 不归集」
  assert.ok(help.includes("建任务必须选任务集"), help);
  assert.equal(help.includes("可不选"), false, help);
  for (const legacy of ["/pool-new", "/pool-undo", "/collection-new", "/version-new", "/stage-owners"]) {
    assert.equal(help.includes(legacy), false, `命令 ${legacy} 已并入面板，说明里不该再出现`);
  }
  // 不存在 /pool-list 这条命令，说明里也不能写它
  assert.equal(help.includes("/pool-list"), false, "help 里不能出现不存在的 /pool-list");
});

test("TC-POOL-35b 新建任务提示把序号指向真实命令（不出现 /pool-list）", () => {
  const base = mkdtempSync(join(tmpdir(), "pi-panel-hint-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  const text = runPoolCommand(base, { kind: "new", pool: "临时池", desc: "测试提示语" });
  assert.ok(text.includes("移入任务集"), text);
  assert.equal(text.includes("/pool-temp"), false, "退役命令不该再出现在提示里");
  assert.equal(text.includes("/pool-list"), false, text);
});

test("TC-POOL-36 面板回调解析：看任务集 / 建任务集（含空名）", () => {
  // 「看任务集」不带参数
  assert.deepEqual(parsePoolPanelActionValue({ op: "collections" }), { op: "collections" });
  // 建任务集：集名去空白；旧卡片残留的 collection_pool 字段被忽略（任务集不属于池）
  assert.deepEqual(
    parsePoolPanelActionValue(
      { op: "collection-new" },
      { collection_name: "  测试集 ", collection_pool: "版本池" },
    ),
    { op: "collection-new", name: "测试集" },
  );
  assert.deepEqual(
    parsePoolPanelActionValue({ op: "collection-new" }, { collection_name: "测试集" }),
    { op: "collection-new", name: "测试集" },
  );
  // 空名字不能返回 undefined（否则点了按钮什么反应都没有），要交给上层报错
  assert.deepEqual(
    parsePoolPanelActionValue({ op: "collection-new" }, { collection_name: "   " }),
    { op: "collection-new", name: "" },
  );
  // 超长集名按 30 字截断，避免写进 任务集.json 后被 ensureCollection 拒
  const long = parsePoolPanelActionValue(
    { op: "collection-new" },
    { collection_name: "甲".repeat(40) },
  );
  assert.equal(long && long.op === "collection-new" ? long.name.length : -1, 30);
});

test("TC-POOL-37 池里没任务时，清单也要露出任务集", () => {
  const root = makePool();
  assert.equal(ensureCollection(root, "测试集", NOW).created, true);
  // 传了 poolRoot：空池也要带出集名，否则「建过集却哪儿都看不到」
  const text = formatPoolList("临时池", [], root);
  assert.ok(text.includes("暂无任务"), text);
  assert.ok(text.includes("测试集"), text);
  // 不传 poolRoot 保持旧文案，老调用点与老断言不受影响
  assert.equal(formatPoolList("临时池", []), "临时池 · 暂无任务。");
  // 集不属于池：另一个池的空清单也会列出同一个集（这是本次改造的预期行为）
  assert.ok(formatPoolList("版本池", [], root).includes("测试集"));
});

test("TC-POOL-38 面板就地刷新：2.0 结构 + 结果进折叠面板 + 提示条", () => {
  const card = buildPoolPanelCard(
    { tempCount: 1, versionCount: 2, collectionCount: 0, looseCount: 3 },
    {
      view: { title: "临时池清单（1 条）", content: "1. 登录页卡顿" },
      notice: { level: "success", content: "已加入临时池：R-20261203-x" },
    },
  ) as any;
  // 2.0 卡必须显式带 schema，否则飞书按 v1 解析、不认识 body
  assert.equal(card.schema, "2.0");
  assert.equal(card.config.update_multi, true, "update_multi 打开才能反复就地刷新同一张卡");
  assert.equal(card.elements, undefined, "2.0 的元素在 body.elements，顶层不能再有 elements");
  const elements = card.body.elements as any[];
  // 2.0 传不支持的属性会直接报错：notice 这类 v1 展示组件仍然禁用
  assert.equal(elements.some((el) => el.tag === "notice"), false);
  // 一级菜单的四个折叠面板：只有当前页默认展开，且标题是「分组名 · 用途」
  const pagePanels = elements.filter((el) => String(el.element_id ?? "").startsWith("panel_"));
  assert.equal(pagePanels.length, 4, "一级菜单四个折叠面板");
  assert.equal(pagePanels.filter((el) => el.expanded).length, 1, "只展开当前页");
  assert.equal(pagePanels.find((el) => el.element_id === "panel_tasks")?.expanded, true, "默认展开任务页");
  // 结果提示在统计下面一行（markdown + emoji）
  assert.ok(elements[1].content.startsWith("✅"), elements[1].content);
  // 结果区是默认展开的折叠面板（element_id 固定 pool_panel_view，不能和一级菜单面板混淆）
  const panel = elements.find((el) => el.tag === "collapsible_panel" && el.element_id === "pool_panel_view");
  assert.ok(panel, "按钮点完的结果必须就地展示在折叠面板里");
  assert.equal(panel.expanded, true);
  assert.equal(panel.header.title.content, "临时池清单（1 条）");
  assert.ok(panel.elements[0].content.includes("登录页卡顿"));
  // 两个 form 必须留在根节点（2.0 的 form 不可被嵌入），改布局时不能把它们塞进面板里
  assert.equal(panel.elements.some((el: any) => el.tag === "form"), false, "form 不能嵌进折叠面板");
  // 面板根层不再常驻表单：建任务 / 建集都是点按钮后才出现的子视图
  assert.equal(elements.filter((el) => el.tag === "form").length, 0);
  // 子视图里只出现这一个表单，字段名不与参数表单的 v1/v2 撞（formValue 按 name 合并整卡）
  const formCard = buildPoolPanelCard(
    { tempCount: 0, versionCount: 0, collectionCount: 1, looseCount: 0, collections: [{ name: "测试集" }] },
    { form: { kind: "new-task" } },
  ) as any;
  const forms = (formCard.body.elements as any[]).filter((el) => el.tag === "form");
  assert.equal(forms.length, 1, "一次只渲染一个表单");
  assert.equal(forms[0].name, "pool_new_form");
  // 输入框长度受飞书约束（≤1000），我们给 200
  assert.equal(forms[0].elements[0].max_length, 200);

  // 超长清单截断并留提示，避免整张卡超体量发不出去
  const long = buildPoolPanelCard(
    { tempCount: 0, versionCount: 0, collectionCount: 0, looseCount: 0 },
    { view: { title: "全部任务", content: "甲".repeat(4000) } },
  ) as any;
  const longPanel = long.body.elements.find(
    (el: any) => el.tag === "collapsible_panel" && el.element_id === "pool_panel_view",
  );
  const text = longPanel.elements[0].content as string;
  // 精确卡上限：只断言「有截断」在阈值被改小时会仍然绿（必红自检踩过），必须卡字位数
  assert.equal(text.slice(0, 3000), "甲".repeat(3000), "正文按 3000 字裁");
  assert.equal(text[3000], "\n", "正文后紧跟截断提示行");
  assert.ok(text.includes("内容过长已截断"), "超长必须留一句可执行提示");
  assert.ok(text.length < 3200, `截断后正文仍过长（${text.length}）`);
});

test("TC-POOL-39 表单提交靠字段名兜底分派（2.0 表单按钮可能不带 behaviors）", () => {
  // 真实场景：官方 2.0 表单示例里提交按钮不写 behaviors，回调 value 是空的
  assert.deepEqual(parsePoolPanelActionValue(undefined, { desc: "补个入口", pool: "版本池" }), {
    op: "new",
    pool: "版本池",
    desc: "补个入口",
    collection: "",
  });
  assert.deepEqual(parsePoolPanelActionValue(undefined, { collection_name: " 1.7.0 " }), {
    op: "collection-new",
    name: "1.7.0",
  });
  // 两个字段都没有 = 不是表单提交，不认
  assert.equal(parsePoolPanelActionValue(undefined, {}), undefined);
});

test("TC-POOL-40 面板回调就地刷新：建任务/看清单都返回面板卡，不再另发消息", async () => {
  // 建一个临时工作区：handlePoolPanelAction 按 cwd 往上找 知识库/需求池
  const base = mkdtempSync(join(tmpdir(), "pi-panel-act-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }

  // 2026-12-14 起建任务必须选集：先建一个任务集，不选集则直接拒绝
  assert.equal(ensureCollection(root, "测试集", new Date()).ok, true);
  const rejected = (await handlePoolPanelAction({
    action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: { op: "new" } } as any,
    panelAction: parsePoolPanelActionValue({ op: "new" }, { desc: "不选集的任务", collection: "" })!,
    cwd: base,
  })) as any;
  assert.ok(rejected, "拒绝也要返回卡片（否则用户看不到原因）");
  assert.ok(JSON.stringify(rejected.body).includes("必须先选任务集"), JSON.stringify(rejected.body).slice(0, 300));
  assert.equal(readPoolTasks(root).length, 0, "没选集不该落盘");

  // 建任务：返回的卡片里带 ✅ 结果条，且任务真的落盘了
  const created = (await handlePoolPanelAction({
    action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: { op: "new" } } as any,
    panelAction: parsePoolPanelActionValue({ op: "new" }, { desc: "面板建的任务", collection: "测试集" })!,
    cwd: base,
  })) as any;
  assert.ok(created, "建任务后必须返回卡片（否则原卡片不刷新，用户看不到结果）");
  assert.equal(created.schema, "2.0");
  const notice = (created.body.elements as any[])[1];
  assert.ok(String(notice.content).startsWith("✅"), String(notice.content));
  assert.ok(String(notice.content).includes("任务集：测试集"), String(notice.content));
  assert.equal(readPoolTasks(root).length, 1, "任务要真的写进需求池");

  // 看清单：结果是折叠面板，不是另一条消息
  const listed = (await handlePoolPanelAction({
    action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: { op: "list" } } as any,
    panelAction: parsePoolPanelActionValue({ op: "list" })!,
    cwd: base,
  })) as any;
  const panel = (listed.body.elements as any[]).find(
    (el: any) => el.tag === "collapsible_panel" && el.element_id === "pool_panel_view",
  );
  assert.ok(panel, "清单必须放在折叠面板里");
  // 2026-12-04 起清单是「标题占左列、操作按钮同一行放右列」：2026-12-09 起为 详情/移入任务集/删除
  const taskRow = (panel.elements as any[]).find(
    (el: any) => el.tag === "column_set" && el.columns?.[0]?.elements?.[0]?.tag === "markdown",
  );
  assert.ok(String(taskRow?.columns[0].elements[0].content).includes("面板建的任务"));
  const rowButtons = taskRow.columns[1].elements as any[];
  assert.deepEqual(
    rowButtons.map((btn: any) => btn.behaviors[0].value.op),
    ["task-detail", "form", "task-delete-pick"],
  );
  assert.ok(String(panel.header.title.content).includes("全部任务"));

  // 没有可推进任务时返回提示条，而不是发一句文本
  const push = (await handlePoolPanelAction({
    action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: { op: "push-card" } } as any,
    panelAction: parsePoolPanelActionValue({ op: "push-card" })!,
    cwd: base,
  })) as any;
  assert.ok(push, "推进按钮也要就地刷新");
});

test("TC-POOL-128 任务集行带「看」「删除」，删集先确认再退回未归集", async () => {
  // 临时工作区：集合行、确认页、确认执行三段都要走真实磁盘
  const base = mkdtempSync(join(tmpdir(), "pi-col-del-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  assert.equal(ensureCollection(root, "待删集", new Date()).ok, true);
  const created = createPlannedTask(root, {
    desc: "集里的任务",
    pool: "临时池",
    collection: "待删集",
    requester: "ou_x",
    requesterName: "测试",
    now: new Date("2026-12-03T02:00:00.000Z"),
  });
  assert.ok(created.ok);

  const fakeAction = { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: { op: "collections" } } as any;

  // 第一段：任务集页每个集两个按钮（看 / 删除）
  const page = (await handlePoolPanelAction({
    action: fakeAction,
    panelAction: parsePoolPanelActionValue({ op: "collections" })!,
    cwd: base,
  })) as any;
  const pageOps = buttonsOf(page).map((btn) => btn.behaviors[0].value.op);
  const lookAt = pageOps.indexOf("collection-detail");
  assert.ok(lookAt >= 0, `任务集页缺「看「X」」按钮：${pageOps.join(",")}`);
  assert.equal(pageOps[lookAt + 1], "collection-delete-pick", "「看」右边紧跟着「删除」");

  // 第二段：点删除 → 确认页把「几条任务、去哪」讲清楚，确认按钮带 force
  const confirm = (await handlePoolPanelAction({
    action: fakeAction,
    panelAction: parsePoolPanelActionValue({ op: "collection-delete-pick", name: "待删集" })!,
    cwd: base,
  })) as any;
  const confirmText = JSON.stringify(confirm.body);
  assert.ok(confirmText.includes("确认删除任务集"), "要进确认页，不能直接删");
  assert.ok(confirmText.includes("退回未归集"), "要说明任务去哪");
  const confirmBtn = buttonsOf(confirm).find((btn) => btn.behaviors[0].value.op === "collection-delete-confirm");
  assert.ok(confirmBtn, "确认页要有确认按钮");
  assert.equal(confirmBtn.behaviors[0].value.force, true, "有任务时必须带 force");
  assert.equal(readCollections(root).some((item) => item.name === "待删集"), true, "确认前集还在");

  // 第三段：确认 → 集记录消失、任务退回未归集、任务目录不动
  const done = (await handlePoolPanelAction({
    action: fakeAction,
    panelAction: parsePoolPanelActionValue({ op: "collection-delete-confirm", name: "待删集", force: true })!,
    cwd: base,
  })) as any;
  assert.ok(JSON.stringify(done.body).includes("退回未归集"), "结果要说明任务退回未归集");
  assert.equal(readCollections(root).some((item) => item.name === "待删集"), false);
  const tasks = readPoolTasks(root);
  assert.equal(tasks.length, 1, "任务本身不能删");
  assert.equal(tasks[0].collection, "", "任务的 collection 置空");
});
