/**
 * 任务池的卡片、建群与 feedback 入池（纯逻辑部分）。
 * 覆盖：勾选卡片的表单结构与上限、回调 value 解析、群名与 @所有人 文案、多维表格字段压缩。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CARD_TASKS,
  MAX_CARD_VERSIONS,
  buildPoolPushCard,
  normalizeVersion,
  parsePoolPushActionValue,
} from "../src/feishu/pool-cards.ts";
import { buildAnnouncementText, buildGroupName } from "../src/feishu/group-provision.ts";
import { parseFeedbackRecords } from "../src/feishu/feedback-intake.ts";
import { isPoolCommandName, parsePoolCommand, type PoolTask } from "../src/feishu/requirement-pool.ts";

function task(i: number): PoolTask {
  return {
    id: `R-20261130-t${i}`,
    name: `任务${i}`,
    pool: "版本池",
    version: "",
    createdAt: "2026-11-30T02:00:00.000Z",
    dir: `/tmp/x/${i}`,
  };
}

test("TC-POOL-12 勾选卡片：表单含多选/版本号/提交按钮，且选项不超过上限", () => {
  const card = buildPoolPushCard([task(1), task(2)]) as any;
  assert.ok(card);
  const form = card.body.elements.find((e: any) => e.tag === "form");
  assert.ok(form, "必须用 form 容器，否则提交拿不到表单字段");
  const names = form.elements.map((e: any) => e.name);
  assert.deepEqual(names, ["ids", "version", "submit"]);
  const select = form.elements[0];
  assert.equal(select.tag, "multi_select_static", "勾选必须靠多选控件");
  assert.equal(select.options.length, 2);
  const input = form.elements[1];
  assert.equal(input.max_length, 20);
  assert.equal(form.elements[2].action_type, "form_submit");

  const many = buildPoolPushCard(Array.from({ length: MAX_CARD_TASKS + 5 }, (_, i) => task(i + 1))) as any;
  const manyForm = many.body.elements.find((e: any) => e.tag === "form");
  assert.equal(manyForm.elements[0].options.length, MAX_CARD_TASKS);
  assert.equal(buildPoolPushCard([]), undefined, "没有任务不该发空白卡片");
});

test("TC-POOL-96 推进卡片版本号：下拉预选最近版本、手填优先、两者都空不认", () => {
  const form = (card: any) => card.body.elements.find((e: any) => e.tag === "form");

  // 有进行中版本：多出一个下拉，并且预选第一个（openVersionNames 已排好序）
  const card = buildPoolPushCard([task(1)], ["1.6.0", "1.5.0"]) as any;
  const fields = form(card);
  assert.deepEqual(
    fields.elements.map((e: any) => e.name),
    ["ids", "version_pick", "version", "submit"],
    "下拉必须放在版本号输入框前面",
  );
  const picker = fields.elements[1];
  assert.equal(picker.tag, "select_static");
  assert.equal(picker.initial_option, "1.6.0", "默认预选最近登记的进行中版本");
  assert.deepEqual(picker.options.map((o: any) => o.value), ["1.6.0", "1.5.0"]);
  assert.equal(fields.elements[2].required, false, "选了下拉就不该再要求手填");
  assert.ok(fields.elements[2].placeholder.content.includes("1.6.0"), "输入框要写明留空用哪个版本");

  // 没有进行中版本：不出下拉，保持旧结构（手填必不拦，靠回调提示）
  const noPicker = buildPoolPushCard([task(1)]) as any;
  assert.deepEqual(form(noPicker).elements.map((e: any) => e.name), ["ids", "version", "submit"]);

  // 版本名去重与上限
  const many = buildPoolPushCard([task(1)], Array.from({ length: MAX_CARD_VERSIONS + 3 }, (_, i) => `2.0.${i}`)) as any;
  assert.equal(form(many).elements[1].options.length, MAX_CARD_VERSIONS);
  const dup = buildPoolPushCard([task(1)], ["1.7.0", "1.7.0"]) as any;
  assert.equal(form(dup).elements[1].options.length, 1);

  // 回调解析：手填优先，否则用下拉选中的
  assert.deepEqual(parsePoolPushActionValue({ ids: ["R-a"], version_pick: "1.5.0" }), { ids: ["R-a"], version: "1.5.0" });
  assert.deepEqual(parsePoolPushActionValue({ form: { ids: ["R-a"], version_pick: "1.5.0", version: " 1.6.0 " } }), {
    ids: ["R-a"],
    version: "1.6.0",
  });
  assert.equal(parsePoolPushActionValue({ ids: ["R-a"] }), undefined, "两者都空时不能猜默认值去推进");
  assert.equal(parsePoolPushActionValue({ ids: ["R-a"], version_pick: "1.5.0", version: "bad version" }), undefined, "手填非法不回落");
});

test("TC-POOL-13 卡片回调解析：认 formValue/平铺两种形态，去重并校验版本号", () => {
  assert.deepEqual(parsePoolPushActionValue({ ids: ["R-b", "R-a", "R-a"], version: "1.2.0" }), {
    ids: ["R-b", "R-a"],
    version: "1.2.0",
  });
  assert.deepEqual(parsePoolPushActionValue({ form: { ids: ["R-a"], version: "v1.2" } }), {
    ids: ["R-a"],
    version: "v1.2",
  });
  assert.equal(parsePoolPushActionValue({ ids: [], version: "1.2.0" }), undefined);
  assert.equal(parsePoolPushActionValue({ ids: ["R-a"], version: "1.2.0; rm -rf /" }), undefined);
  assert.equal(parsePoolPushActionValue("junk"), undefined);
  assert.equal(normalizeVersion("  1.2.0 "), "1.2.0");
  assert.equal(normalizeVersion("1.2.0/../x"), undefined);
});

test("TC-POOL-14 群名与群内文案：需求名在前、版本在后、@所有人 与背景", () => {
  const need = { id: "R-20261206-水果机优化", name: "水果机优化" };
  assert.equal(buildGroupName("1.3.6", need), "水果机优化-R-20261206-v1.3.6");
  assert.equal(buildGroupName("v1.4.0", need), "水果机优化-R-20261206-v1.4.0", "已经带 v 的不重复加");
  assert.equal(buildGroupName("  ", need), "水果机优化-R-20261206", "没版本号时没有多余分隔符");
  assert.equal(buildGroupName("1.2", { id: "R-20260101-X", name: "完整名称" }), "完整名称-R-20260101-X-v1.2");
  assert.equal(buildGroupName("1.2", { id: need.id, name: need.id }), "水果机优化-R-20261206-v1.2");
  assert.equal(buildGroupName("1.2", { id: need.id, name: " " }), "水果机优化-R-20261206-v1.2");
  assert.equal(buildGroupName("1.2", { id: "R-1", name: "R-1" }), "R-1-v1.2");
  const prefix = "长".repeat(41);
  const name = prefix + "🍎".repeat(20);
  const long = buildGroupName("v1.3.6", { id: `R-20261201-${name}`, name });
  assert.equal(long, `${prefix}-R-20261201-v1.3.6`, "不能截掉编号、版本或留下半个表情");
  const text = buildAnnouncementText({ id: "R-20261130-a", name: "任务管理面板", desc: "要把池子管起来" });
  assert.ok(text.includes('<at user_id="all">所有人</at>'));
  assert.ok(text.includes("【需求背景】") && text.includes("要把池子管起来"));
  assert.ok(buildAnnouncementText({ id: "x", name: "空描述" }).includes("需求描述待补充"));
});

test("TC-POOL-15 feedback 记录解析：富文本数组/缺字段回退/非数组返回空", () => {
  const records = parseFeedbackRecords({
    data: {
      items: [
        { record_id: "rec1", fields: { 问题描述: [{ type: "text", text: "闪退" }], 类型: "Bug反馈", 反馈时间: 1790000000000 } },
        { record_id: "rec2", fields: { 问题描述: "登录失败", 反馈时间: "1791447120000" } },
        { fields: { 问题描述: "没有记录ID要跳过" } },
      ],
    },
  });
  assert.equal(records.length, 2);
  assert.equal(records[0].desc, "闪退");
  assert.equal(records[0].type, "Bug反馈");
  assert.ok(records[0].reportedAt?.startsWith("2026-"));
  assert.equal(records[1].desc, "登录失败");
  // 实测 fields 里「反馈时间」是字符串时间戳，必须也能转成 ISO
  assert.ok(records[1].reportedAt?.startsWith("2026-"), `字符串时间戳没转成 ISO：${records[1].reportedAt}`);
  assert.deepEqual(parseFeedbackRecords({}), []);
});

test("TC-POOL-16 命令解析：/pool-push 已退役、/pool-sync 与面板名单", () => {
  assert.deepEqual(parsePoolCommand("/pool-push"), { kind: "retired", name: "pool-push" });
  assert.deepEqual(parsePoolCommand("/pool-sync"), { kind: "sync" });
  assert.equal(parsePoolCommand("/pool-sync 多余参数"), undefined);
  assert.deepEqual(parsePoolCommand("/pool-push R-a 1.2.0"), { kind: "retired", name: "pool-push" });
  assert.ok(isPoolCommandName("pool-sync"));
});
