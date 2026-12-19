/** 从实际卡片结构校验入榜、耗时顺序、体积预算及终态显示。 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildCardKitCardJson, buildReplyCard } from "../src/feishu/card-builder.ts";
import type { ProgressStepDetail } from "../src/feishu/progress-note.ts";

function step(name: string, ms: number, extra: Partial<ProgressStepDetail> = {}): ProgressStepDetail {
  return { toolName: name, ok: true, aborted: false, running: false,
    ms, summary: `cmd-${name}`, args: `cmd-${name}`, output: `result-${name}`, ...extra };
}

test("只保留最慢六条，耗时相同按开始先后，不按输出体积挤掉前项", () => {
  const steps = [step("a1", 1000), step("a2", 2000), step("a3", 4000), step("a4", 3000),
    step("a5", 1000, { output: "x".repeat(800) }), step("a6", 15000), step("a7", 10000), step("a8", 900),
    step("feishu_ask", 80000), step("subagent_wait", 90000)];
  const card: any = buildCardKitCardJson({ status: "done", body: "结果", steps });
  const panels: any[] = card.body.elements[0].elements;
  assert.equal(panels.length, 6);
  assert.deepEqual(panels.map(el => el.header.title.content.match(/a\d/)[0]), ["a6", "a7", "a3", "a4", "a2", "a1"]);
  assert.ok(panels.every(p => p.tag === "collapsible_panel" && p.expanded === false));
  assert.match(panels[0].header.title.content, /🔴.*15\.00s.*a6/);
  assert.match(panels[1].header.title.content, /🟡.*10\.00s.*a7/);
  assert.equal(steps[0].toolName, "a1", "不能改写跟踪器的原始顺序");
});

for (const status of ["done", "stopped", "failed"] as const) {
  test(`${status}：不凑数，折叠后可见总步数和慢调用数，展开可见命令、失败结果`, () => {
    const steps = [step("fast", 20), step("feishu_ask", 20000), step("test", 13000, { ok: false })];
    const input = { status, key: "test", steps, body: "用户正文" };
    const card: any = buildCardKitCardJson(input);
    const panels = card.body.elements.filter((e: any) => e.tag === "collapsible_panel");
    assert.equal(panels.length, 1);
    assert.equal(panels[0].expanded, false);
    assert.equal(panels[0].elements.length, 1);
    for (const output of [card, buildReplyCard(input)]) {
      const raw = JSON.stringify(output);
      assert.match(raw, /已执行 3 步 · 1 条慢调用/);
      assert.match(raw, /🔴.*13\.00s.*❌.*cmd-test.*result-test/);
      assert.doesNotMatch(raw, /fast|feishu_ask/);
      assert.match(raw, /用户正文/);
    }
  });
  test(`${status}：快调用只记总数，不能回退到旧清单或留空面板`, () => {
    const input = { status, key: "k", steps: [step("short", 999)], progress: "stale", body: "回答" };
    for (const output of [buildCardKitCardJson(input), buildReplyCard(input)]) {
      assert.doesNotMatch(JSON.stringify(output), /short|collapsible_panel|stale|慢调用/);
      assert.match(JSON.stringify(output), /已执行 1 步/);
    }
  });
}

test("极长中英文和转义内容不能把六条详情撑爆 30KB，最慢的命令仍排第一", () => {
  const steps = Array.from({ length: 80 }, (_, i) => step(`tool${i}`, (i + 1) * 1000, {
    args: `cmd-${i} ${'中😄"'.repeat(900)}`, output: `${'\\\n字'.repeat(800)}`,
  }));
  const input = { key: "k", status: "done" as const, steps, body: "正文".repeat(1800) };
  for (const output of [buildCardKitCardJson(input), buildReplyCard(input)]) {
    const json = JSON.stringify(output);
    assert.ok(Buffer.byteLength(json) < 30_000);
    assert.match(json, /80 条慢调用.*6 条/);
    assert.match(json, /cmd-79.*cmd-78/);
    assert.doesNotMatch(json, /cmd-73/);
  }
});

test("长正文优先保留，收尾附加的慢调用不能把原来能发的正文撑过 30KB", () => {
  const steps = Array.from({ length: 6 }, (_, i) => step(`t${i}`, (i + 1) * 1000, {
    args: `cmd-${i} ${"中".repeat(1000)}`, output: "\x01".repeat(1000),
  }));
  const input = { key: "k", status: "done" as const, body: "文".repeat(8500) + "结尾", steps };
  for (const output of [buildCardKitCardJson(input), buildReplyCard(input)]) {
    const json = JSON.stringify(output);
    assert.ok(Buffer.byteLength(json) < 30_000);
    assert.match(json, /6 条慢调用/);
    assert.match(json, /结尾/);
    assert.match(json, /6\.00s.*5\.00s/);
  }
});
