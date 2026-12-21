/**
 * 版本发布面板卡片与版本关闭链路用例。
 *
 * 覆盖 TC-F-RELEASE-002-30（进度计数）、-31（卡片结构与按钮可见性）、-43（表单提交关闭版本可观测）、
 * -44（混合批次推进：只给真正推进的需求建群）。
 * 全部用假 transport / 假会话运行时，不连飞书。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCompleteCard,
  buildReviewPickCard,
  buildVersionRows,
  buildVersionsCard,
  parseReviewPickCardVersion,
  REVIEW_SUBMIT_BUTTON_NAME,
} from "../src/feishu/release-cards.ts";
import { formatCompleteCollectionReply } from "../src/feishu/release-complete.ts";
import { completeCollection, completeCollectionWithNotice } from "../src/feishu/collection-complete.ts";
import { readArgFormData } from "../src/feishu/pool-panel-actions.ts";
import { createCardActionHandler } from "../src/feishu/card-actions.ts";
import { poolRootOf, runPoolCommand } from "../src/feishu/requirement-pool.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";
import type { ConversationRuntime } from "../src/feishu/runtime.ts";

const roots: string[] = [];

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

/** 造一个工作区：`<base>/知识库/需求池`，返回工作区根（卡片 value.cwd 用这个） */
function makeWorkspace(): { cwd: string; root: string } {
  const base = mkdtempSync(join(tmpdir(), "pi-release-cards-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return { cwd: base, root };
}

function addNeed(root: string, stage: string, id: string, extra: Record<string, unknown> = {}): void {
  const dir = join(root, stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id, name: `需求${id}`, stage, ...extra }), "utf8");
}

function texts(card: any): string {
  return JSON.stringify(card);
}

/**
 * 递归收集卡上的按钮（含 2.0 的 body.elements 与 column_set 里的按钮）。
 * 2.0 按钮的回传值在 `behaviors[].value` 里，顶层 `value` 会被飞书丢掉，所以两种都要认。
 */
function buttons(card: any): Array<{ text: string; value: Record<string, unknown> }> {
  const out: Array<{ text: string; value: Record<string, unknown> }> = [];
  const walk = (node: any): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node.tag === "button") {
      const callback = (node.behaviors ?? []).find((item: any) => item.type === "callback");
      out.push({ text: node.text?.content ?? "", value: callback?.value ?? node.value ?? {} });
      return;
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(card.body ?? card);
  return out;
}

test("TC-F-RELEASE-002-30/31 版本列表：进行中显示进度与「发版审查」，全部上线才出现「完成版本」", async () => {
  const { cwd, root } = makeWorkspace();
  writeFileSync(
    // 2026-12-10 起发版清单读的是任务集清单（不再读已退役的 版本.json）
    join(root, "任务集.json"),
    JSON.stringify([
      { name: "1.0", state: "活跃", created_at: "2026-12-01T00:00:00.000Z" },
      { name: "0.9", state: "活跃", created_at: "2026-11-01T00:00:00.000Z" },
      { name: "0.8", state: "已关闭", created_at: "2026-10-01T00:00:00.000Z", closed_at: "2026-10-20T00:00:00.000Z", closed_by_name: "黄智样" },
    ]),
    "utf8",
  );
  // 1.0：8 条已上线 + 3 条未上线；0.9：全上线
  // 归属一律写 `collection`：现网 669 条任务里 27 条有 collection、0 条有 version（迁移已完成），
  // 卡片上「需求 N 条」按集口径算（2026-12-10 黄智样定），写 version 会被算成 0 条。
  for (let i = 0; i < 8; i += 1) addNeed(root, "已发生产", `R-UP${i}`, { collection: "1.0" });
  for (let i = 0; i < 3; i += 1) addNeed(root, "待发布", `R-LATE${i}`, { collection: "1.0" });
  addNeed(root, "已发生产", "R-OLD", { collection: "0.9" });

  const rows = buildVersionRows(root);
  assert.deepEqual(rows.map((row) => [row.record.name, row.total, row.pending]), [
    ["1.0", 11, 3],
    ["0.9", 1, 0],
    ["0.8", 0, 0],
  ]);

  const card = buildVersionsCard({ rows, cwd, poolRoot: root }) as any;
  const close1 = buttons(card).filter((btn) => btn.value.version === "1.0");
  assert.deepEqual(close1.map((btn) => btn.text), ["发版审查", "完成版本"], "完成按钮一律渲染：点了才列出卡在哪条需求");
  assert.equal(close1[1].value.op, "complete");
  assert.notEqual(close1[1].type, "primary", "没满足条件不要做成高亮主按钮，避免误点");
  const close09 = buttons(card).filter((btn) => btn.value.version === "0.9");
  assert.deepEqual(close09.map((btn) => btn.text), ["发版审查", "完成版本"]);
  assert.equal(close09[0].value.op, "review-start-card", "点「发版审查」先进勾选卡，不是直接开跑");
  assert.equal(close09[1].value.op, "complete");
  // 已关闭版本只读：没有任何挂在它上面的按钮，但要说明谁关的
  assert.equal(buttons(card).filter((btn) => btn.value.version === "0.8").length, 0);
  assert.match(texts(card), /关闭于[^"]*黄智样/);
  assert.ok(buttons(card).every((btn) => btn.value.cwd === cwd), "卡片 value 必须带 cwd：回调里的 process.cwd() 不可信");
});

test("TC-F-RELEASE-002-31 勾选卡：七套口径可多选（不预选），提交 value 带版本与 cwd", async () => {
  const card = buildReviewPickCard({ version: "1.0", cwd: "/tmp/ws" }) as any;
  const raw = JSON.stringify(card);
  assert.equal(card.header.title.content, "发版审查 · 1.0");
  for (const name of ["体验审查", "新旧版本审查", "功能冲突审查", "发布前配置审查", "货币类型使用审查", "谷歌审核风险审查", "代码性能问题审查"]) {
    assert.ok(raw.includes(name), `缺少口径 ${name}`);
  }
  // multi_select_static 与 form 都是 2.0 组件：卡结构不是 schema 2.0 时，飞书不报错但客户端
  // 只显示「请升级至最新版本客户端，以查看内容」（2026-12-10 实测，用户以为点了没反应）
  assert.equal(card.schema, "2.0", "勾选卡必须是 schema 2.0，否则 2.0 组件被客户端降级成一句提示");
  assert.ok(Array.isArray(card.body?.elements), "2.0 卡的元素挂在 body.elements 下");
  const form = card.body.elements.find((el: any) => el.tag === "form");
  const select = form?.elements.find((el: any) => el.name === "kinds");
  assert.ok(select, "勾选控件要叫 kinds，回调里按这个名字取值");
  assert.equal(select!.tag, "multi_select_static");
  assert.equal(select!.required, false, "飞书做不到「不勾禁用提交」，只能放行后由服务端拒绝");
  assert.equal(select!.options.length, 7);
  const submit = form!.elements.find((el: any) => el.tag === "button");
  assert.ok(submit, "提交按钮必须放在 form 容器内，否则飞书 400（there is no submit button in the form container）");
  assert.equal(submit!.name, REVIEW_SUBMIT_BUTTON_NAME, "behaviors 被丢时只能靠按钮 name 认回这是审查提交");
  assert.equal(submit!.action_type, "form_submit");
  assert.equal(submit!.form_action_type, "submit", "2.0 卡的提交按钮要写 form_action_type");
  const callback = (submit!.behaviors ?? []).find((item: any) => item.type === "callback");
  assert.ok(callback, "2.0 卡回传值必须写在 behaviors 里，顶层 value 会被整块丢弃");
  assert.equal(callback!.value.op, "review-start");
  assert.equal(callback!.value.version, "1.0");
  assert.equal(callback!.value.cwd, "/tmp/ws");
});

test("TC-BRIDGE-CMDCARD-07 三张发版二级卡都把面板整张换掉，必须带「← 返回任务池」且 value 带 cwd", () => {
  // 2026-12-11 黄智样反馈：版本清单 / 发版审查 / 完成版本 点进去后没有返回按钮，只能重新发 /pool
  const cwd = "/tmp/ws";
  const cards: Array<[string, any]> = [
    ["版本清单卡", buildVersionsCard({ rows: [], cwd, poolRoot: "/tmp/ws/知识库/需求池" })],
    ["发版审查勾选卡", buildReviewPickCard({ version: "1.0", cwd })],
    ["完成版本卡", buildCompleteCard({ version: "1.0", cwd, total: 0, canComplete: true, blockers: [] })],
    ["完成版本阻塞卡", buildCompleteCard({ version: "1.0", cwd, total: 1, canComplete: false, blockers: [] })],
  ];
  for (const [name, card] of cards) {
    const back = buttons(card).filter((btn) => btn.value.op === "back-to-pool");
    assert.equal(back.length, 1, `${name} 要且只要一个「返回任务池」按钮`);
    assert.equal(back[0].text, "← 返回任务池");
    assert.deepEqual(back[0].value, { op: "back-to-pool", cwd }, `${name} 的返回按钮必须带 cwd`);
  }
});

test("TC-F-RELEASE-002-50 勾选卡标题能反解版本：behaviors 丢失时靠它兜底，不是本卡就不猜", () => {
  const v2 = JSON.stringify({
    schema: "2.0",
    header: { title: { tag: "plain_text", content: "发版审查 · 临时任务集" } },
    body: { elements: [] },
  });
  assert.equal(parseReviewPickCardVersion(v2), "临时任务集", "2.0 卡要能解出版本名");
  const v1Wrapped = JSON.stringify({ card: { header: { title: { content: "发版审查 · 1.3.6" } } } });
  assert.equal(parseReviewPickCardVersion(v1Wrapped), "1.3.6", "消息体外面多包一层 card 也要能解");
  assert.equal(
    parseReviewPickCardVersion(JSON.stringify({ header: { title: { content: "版本发布面板" } } })),
    undefined,
    "不是勾选卡就不猜版本",
  );
  assert.equal(parseReviewPickCardVersion("not json"), undefined);
  assert.equal(parseReviewPickCardVersion(undefined), undefined);
});

test("TC-F-RELEASE-002-31 版本行：判据用 canCompleteVersion，且顶部报未归属条数", async () => {
  const { cwd, root } = makeWorkspace();
  writeFileSync(
    join(root, "任务集.json"),
    JSON.stringify([
      { name: "1.3.6", state: "活跃", created_at: "2026-12-01T00:00:00.000Z" },
      { name: "1.4.0", state: "活跃", created_at: "2026-12-01T00:00:00.000Z" },
    ]),
    "utf8",
  );
  addNeed(root, "已发生产", "R-OK", { collection: "1.3.6" });
  addNeed(root, "待发布", "R-FLOAT"); // 没 version 也没 collection：悬空待发布
  const rows = buildVersionRows(root);
  const row = rows.find((r) => r.record.name === "1.3.6");
  assert.ok(row);
  assert.equal(row!.pending, 0, "版本内确实都发生产了");
  assert.equal(row!.canComplete, false, "悬空待发布同样阻塞，光数版本内 pending 会误放行");
  assert.ok(row!.blockers.some((item) => item.unassigned), "阻塞清单要标出未归属那条");

  const card = buildVersionsCard({ rows, cwd, poolRoot: root }) as any;
  // 全局口径只算一次：1.3.6 / 1.4.0 两个版本行 + 唯一一条 R-FLOAT，逐行累加会数成 2 条
  assert.match(
    texts(card),
    /有 1 条需求没归属任何版本（待发布 1）/,
    "两个版本的夹具下同一条需求只能算 1 条",
  );
  assert.doesNotMatch(
    texts(card),
    /有 2 条需求没归属任何版本/,
    "同一个 R-FLOAT 不许被两个版本行各计一次（回潮即红）",
  );
  const complete = buttons(card).find((btn) => btn.text === "完成版本");
  assert.ok(complete, "「完成版本」一律渲染：不点开用户永远看不到卡在哪条需求");

  const emptyRow = rows.find((r) => r.record.name === "1.4.0");
  assert.equal(emptyRow!.canComplete, false, "空版本不能直接完成，要给 /version-complete --force 逃生门");
});

test("TC-F-RELEASE-002-31 完成确认卡：未满足条件时不出「确认完成」，只摊开阻塞项", async () => {
  const blocked = buildCompleteCard({
    version: "1.0",
    cwd: "/tmp/ws",
    total: 2,
    canComplete: false,
    blockers: [
      { task: { id: "R-LATE", name: "迟到需求", stage: "待发布" } as any, unassigned: false },
      { task: { id: "R-FLOAT", name: "悬空需求", stage: "待发布" } as any, unassigned: true },
    ],
  }) as any;
  assert.equal(buttons(blocked).filter((btn) => btn.text === "确认完成").length, 0);
  assert.match(texts(blocked), /R-LATE/);
  assert.match(texts(blocked), /未归属任何版本/);

  const ready = buildCompleteCard({ version: "1.0", cwd: "/tmp/ws", total: 0, canComplete: true, blockers: [] }) as any;
  const confirm = buttons(ready).find((btn) => btn.text === "确认完成");
  assert.ok(confirm, "条件满足才给点");
  assert.equal(confirm!.value.op, "complete-confirm", "确认与「完成版本」分开，避免点一下就关无法二次确认");
});

/** 假 transport：记录消息与 chats 调用；`/chats` 命中运营&项目沟通群时返回 oc_ops */
function fakeTransport() {
  const calls: Array<{ url: string; method: string; data?: Record<string, unknown> }> = [];
  const transport = {
    async sendText(chatId: string, text: string) {
      calls.push({ url: "/open-apis/im/v1/messages", method: "POST", data: { receive_id: chatId, content: JSON.stringify({ text }) } });
      return { ok: true };
    },
    async requestApi(req: { url: string; method?: string; data?: Record<string, unknown> }) {
      calls.push({ url: req.url, method: req.method ?? "GET", data: req.data });
      if (req.url === "/open-apis/im/v1/chats") {
        return { code: 0, data: { items: [{ chat_id: "oc_ops", name: "运营&项目沟通群" }], has_more: false } };
      }
      if (req.url === "/open-apis/im/v1/messages") return { code: 0, data: { message_id: "om_1" } };
      return { code: 0, data: {} };
    },
  } as unknown as FeishuTransport;
  return { transport, calls };
}

test("TC-F-RELEASE-002-43 表单提交「发版并关闭任务集」：只出确认卡，不发消息也不关集", async () => {
  const { cwd, root } = makeWorkspace();
  // 2026-12-09 起关闭对象是任务集：登记表换成 任务集.json，任务归属只认 collection
  writeFileSync(
    join(root, "任务集.json"),
    JSON.stringify([{ name: "1.0", created_at: "2026-12-01T00:00:00.000Z", state: "活跃" }]),
    "utf8",
  );
  // 2026-12-11 黄智样拍板：这个按钮 = 真发生产、成功后关集。所以提交只出确认卡，
  // 下面这条成员没声明 ends，计划一定拦下 → 卡片必须是「不能发版」而不是确认按钮。
  addNeed(root, "已发生产", "R-OK", { collection: "1.0" });
  const { transport, calls } = fakeTransport();
  const handler = createCardActionHandler(
    {} as ConversationRuntime,
    () => transport,
    undefined,
    () => undefined,
  );
  const card = await handler({
    chatId: "oc_me",
    operatorOpenId: "ou_boss",
    value: { op: "arg-form", form: "version-complete", cwd },
    formValue: { v1: "1.0" },
  } as any);

  assert.ok(card, "必须用回调响应换卡（面板与表单都靠它）");
  const cardText = JSON.stringify(card);
  assert.ok(cardText.includes("不能发版"), `拦下时标题要说清：${cardText.slice(0, 400)}`);
  assert.ok(cardText.includes("没有声明涉及端"), `要把原因摊开：${cardText.slice(0, 400)}`);
  assert.ok(!cardText.includes("确认发生产并关集"), "不可发时绝不能出现确认按钮");
  assert.equal(calls.length, 0, `发版前不该发任何消息：${JSON.stringify(calls)}`);

  const record = (JSON.parse(readFileSync(join(root, "任务集.json"), "utf8")) as any[])[0];
  assert.equal(record.state, "活跃", "没发版就不能关集");
  assert.equal(poolRootOf(cwd), root, "卡片里的 cwd 必须映射到同一个池根");
});

test("TC-F-RELEASE-002-43b 发版成功后关集：写 closed_by 并播报运营群", async () => {
  // 这条原来是表单提交路径覆盖的；表单现在只出确认卡，真正关集由发版成功后调用
  // completeCollectionWithNotice，所以断言搬到这个入口，覆盖不降。
  const { cwd, root } = makeWorkspace();
  writeFileSync(
    join(root, "任务集.json"),
    JSON.stringify([{ name: "1.0", created_at: "2026-12-01T00:00:00.000Z", state: "活跃" }]),
    "utf8",
  );
  addNeed(root, "已发生产", "R-OK", { collection: "1.0" });
  const { transport, calls } = fakeTransport();
  const reply = await completeCollectionWithNotice({
    transport,
    cwd,
    collection: "1.0",
    operatorOpenId: "ou_boss",
    operatorName: "黄智样",
  });

  const texts = calls
    .filter((call) => call.url === "/open-apis/im/v1/messages")
    .map((call) => String(JSON.parse(String(call.data?.content)).text));
  assert.ok(
    texts.some((text) => text.startsWith('<at user_id="all">所有人</at>')),
    `关闭成功要播报：${JSON.stringify(texts)}`,
  );
  assert.ok(reply.includes("已关闭") && reply.includes("全部上线"), `回执要说清结果：${reply}`);

  const record = (JSON.parse(readFileSync(join(root, "任务集.json"), "utf8")) as any[])[0];
  assert.equal(record.state, "已关闭");
  assert.equal(record.closed_by, "ou_boss", "操作人要落盘，出问题才知道找谁");
  assert.ok(record.closed_at);
});


test("TC-F-RELEASE-002-44 混合批次推进：只给真正被推进的需求建群，原地补版本的不建", async () => {
  const { cwd, root } = makeWorkspace();
  writeFileSync(join(root, "版本.json"), JSON.stringify([{ name: "1.0", state: "进行中", created_at: "2026-12-01T00:00:00.000Z" }]), "utf8");
  addNeed(root, "规划中", "R-A", { version: "1.0" }); // A：真推进（规划中 → 分析中）
  addNeed(root, "待发布", "R-B"); // B：早在待发布、只是缺版本号 → 原地补，不搬目录
  let seen: { promoted: string[]; assigned: string[] } | undefined;
  const reply = runPoolCommand(
    cwd,
    { kind: "push", ids: ["R-A", "R-B"], version: "1.0" },
    "黄智样",
    "ou_boss",
    (result) => {
      seen = result;
    },
  );
  assert.match(reply, /推进|补上版本号/);
  assert.deepEqual(seen?.promoted, ["R-A"], "只有 A 是真推进，建群只看它");
  assert.deepEqual(seen?.assigned, ["R-B"]);
  assert.match(readFileSync(join(root, "待发布", "R-B", "manifest.json"), "utf8"), /"version":\s*"1\.0"/, "原地补上版本号");
  assert.match(readFileSync(join(root, "分析中", "R-A", "manifest.json"), "utf8"), /"version":\s*"1\.0"/, "真推进的那条落到分析中");
});

test("TC-F-RELEASE-002-44 建群入参用推进结果 promoted，不得回退成原始 ids", async () => {
  // 静态守卫：2026-12-03 起 /pool-push 并入面板，推进提交落在 pool-panel-callbacks.ts
  // （面板「推进到版本」+ 推进卡提交），守卫跟着搬家；message-handler 已不承接推进逻辑。
  const dir = join(import.meta.dirname, "..", "src", "feishu");
  const callbacks = readFileSync(join(dir, "pool-panel-callbacks.ts"), "utf8");
  assert.match(
    callbacks,
    /provisionGroupsFor\(transport, process\.cwd\(\), result\.promoted/,
    "必须用推进结果建群",
  );
  for (const name of ["pool-panel-callbacks.ts", "card-actions.ts", "message-handler.ts"]) {
    const source = readFileSync(join(dir, name), "utf8");
    assert.ok(!/provisionGroupsFor\([^)]*\.ids/.test(source), `${name} 不许把原始 ids 传给 provisionGroupsFor`);
  }

  const handler = readFileSync(join(dir, "message-handler.ts"), "utf8");
  assert.ok(
    !/await provisionGroupsFor\(/.test(handler),
    "消息入口已不直接建群，建群只走卡片回调那条路（函数定义还留在这里供回调层引用）",
  );
});

test("TC-F-RELEASE-002-45 补归属拒绝两类：已上线需求、已关闭版本，且都不写文件", async () => {
  const { cwd, root } = makeWorkspace();
  writeFileSync(
    join(root, "版本.json"),
    JSON.stringify([
      { name: "1.0", state: "进行中", created_at: "2026-12-01T00:00:00.000Z" },
      { name: "0.8", state: "已关闭", created_at: "2026-10-01T00:00:00.000Z", closed_at: "2026-10-20T00:00:00.000Z" },
    ]),
    "utf8",
  );
  addNeed(root, "已发生产", "R-UP"); // 已上线、version 为空
  const before = readFileSync(join(root, "已发生产", "R-UP", "manifest.json"), "utf8");

  let seen: { promoted: string[]; assigned: string[] } | undefined;
  const reply = runPoolCommand(
    cwd,
    { kind: "push", ids: ["R-UP"], version: "1.0" },
    "黄智样",
    "ou_boss",
    (result) => {
      seen = result;
    },
  );
  assert.deepEqual(seen?.assigned, [], "已上线的需求不许改归属");
  assert.match(reply, /已上线，不允许改归属/);
  assert.equal(readFileSync(join(root, "已发生产", "R-UP", "manifest.json"), "utf8"), before, "拒绝就是真的没改");

  addNeed(root, "待发布", "R-NEW");
  const closedReply = runPoolCommand(cwd, { kind: "push", ids: ["R-NEW"], version: "0.8" }, "黄智样", "ou_boss");
  assert.match(closedReply, /关闭/);
  assert.doesNotMatch(readFileSync(join(root, "待发布", "R-NEW", "manifest.json"), "utf8"), /"version":\s*"0\.8"/);
});

test("TC-POOL-189 唯一临时任务池只在 hotfix 口径：普通发版清单不含临时任务集，完成版本会拒绝", async () => {
  const { root } = makeWorkspace();
  writeFileSync(
    join(root, "任务集.json"),
    JSON.stringify([
      { name: "1.3.7", state: "活跃", created_at: "2026-12-01T00:00:00.000Z" },
      { name: "临时任务集", state: "活跃", created_at: "2026-12-01T00:00:00.000Z" },
    ]),
    "utf8",
  );
  addNeed(root, "待发布", "R-TMP", { collection: "临时任务集" });

  const rows = buildVersionRows(root);
  assert.deepEqual(
    rows.map((row) => [row.record.name, row.total, row.pending]),
    [["1.3.7", 0, 0]],
    "临时任务集专供 hotfix，不出现在普通版本发版清单里",
  );

  // 普通「完成版本」入口必须拒绝临时任务集，提示走 hotfix
  const result = await completeCollection({
    transport: { requestApi: async () => ({ data: {} }) } as unknown as FeishuTransport,
    poolRoot: root,
    collection: "临时任务集",
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /hotfix/);

  // 下拉数据里仍保留任务集记录（面板其它页要用），但普通发版关闭下拉会过滤掉它
  const data = readArgFormData(root);
  assert.ok(data.collections.some((item) => item.name === "临时任务集"), "面板原始任务集清单仍能读到临时任务集");
});

test("TC-POOL-190 临时任务集不建群：关闭回复不把「找不到播报群」当失败", async () => {
  const done = formatCompleteCollectionReply(
    { ok: true, total: 3, announceError: "找不到运营&项目沟通群" } as any,
    "临时任务集",
  );
  assert.match(done, /已关闭/);
  assert.match(done, /临时任务集不建群/, "无群播报是设计如此，不能提示失败");
  assert.doesNotMatch(done, /⚠️/, "不许再让用户以为播报失败要重试");

  // 普通版本集仍按原口径报警（回归保护：别把这条兜底扩散到所有集）
  const normal = formatCompleteCollectionReply({ ok: true, total: 3, announceError: "找不到群" } as any, "1.3.7");
  assert.match(normal, /⚠️ 播报没发出去/);
});

/**
 * 现网复现（2026-12-10 黄智样）：任务集 `v1.3.6`(9 条) 与 `1.3.6`(13 条) 是两个不同的集，
 * 早先按「版本号归一」合并计数，两行都显示 22 条，看着像「还是显示的全部任务」。
 * 用户拍板用单集成员数，本用例钉住它不许回退。
 */
test("TC-POOL-195 名字仅差 v 前缀的两个任务集各算自己的成员，不合并成版本合计", () => {
  const { root } = makeWorkspace();
  writeFileSync(
    join(root, "任务集.json"),
    JSON.stringify([
      { name: "v1.3.6", state: "活跃", created_at: "2026-12-01T00:00:00.000Z" },
      { name: "1.3.6", state: "活跃", created_at: "2026-12-01T00:00:00.000Z" },
    ]),
    "utf8",
  );
  // v1.3.6 集：2 条都已发生产
  addNeed(root, "已发生产", "R-M1", { collection: "v1.3.6" });
  addNeed(root, "已发生产", "R-M2", { collection: "v1.3.6" });
  // 1.3.6 集：3 条，其中 1 条还没上线
  addNeed(root, "已发生产", "R-N1", { collection: "1.3.6" });
  addNeed(root, "测试中", "R-N2", { collection: "1.3.6" });
  addNeed(root, "待发布", "R-N3", { collection: "1.3.6" });

  const rows = buildVersionRows(root);
  assert.deepEqual(
    rows.map((row) => [row.record.name, row.total, row.pending]),
    [
      ["v1.3.6", 2, 0],
      // pending 口径是「还没发生产」：测试中与待发布都算，所以是 2 不是 1
      ["1.3.6", 3, 2],
    ],
    "两行必须各算自己的成员；出现 5/5 或 3/3 就说明又按版本号归并了",
  );
});
