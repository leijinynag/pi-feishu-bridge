import assert from "node:assert/strict";
import test from "node:test";

import { buildCardKitCardJson } from "../src/feishu/card-builder.ts";
import { SubagentBanner, formatElapsed } from "../src/feishu/subagent-banner.ts";

const T0 = 1_700_000_000_000;

test("开始派一个前台 subagent：横幅立刻有名字，工具结束就消失", () => {
  const banner = new SubagentBanner();
  banner.startFromToolArgs("tc1", { agent: "kb-scout", task: "摸清认证模块入口" }, T0);
  assert.equal(banner.render(T0 + 5_000), "🤖 正在跑 1 个：kb-scout 摸清认证模块入口 5s");
  banner.endTool("tc1");
  assert.equal(banner.render(T0 + 9_000), "");
});

test("后台委派：工具返回后仍留在横幅上，直到完成通知命中 agent", () => {
  const banner = new SubagentBanner();
  banner.startFromToolArgs("tc2", { agent: "kb-dev", task: "改入口", async: true }, T0);
  // 异步工具调用几乎立刻返回，不能当成「跑完」
  banner.endTool("tc2", 'Async: kb-dev [029baf9d-0777-487e-b4f6-729eca5c9069]');
  assert.equal(banner.size, 1);
  assert.equal(banner.render(T0 + 65_000), "🤖 正在跑 1 个：kb-dev 改入口 1:05");
  banner.completeFromText("Background task completed: **kb-dev**\n\n结论…");
  assert.equal(banner.size, 0);
});

test("完成通知带 run id 时按 id 精确收尾，不受同名 agent 影响", () => {
  const banner = new SubagentBanner();
  banner.startFromToolArgs("tc3", { agent: "kb-dev", task: "A", async: "true" }, T0);
  banner.startFromToolArgs("tc4", { agent: "kb-dev", task: "B", async: true }, T0 + 1000);
  banner.endTool("tc3", "Async: kb-dev [11111111-2222-3333-4444-555555555555]");
  banner.endTool("tc4", "Async: kb-dev [99999999-8888-7777-6666-555555555555]");
  banner.completeFromText("run 11111111-2222-3333-4444-555555555555 done");
  assert.equal(banner.size, 1);
  assert.equal(banner.render(T0 + 2_000).includes("B"), true);
});

test("真实入参 {args:{…}} 与并行清单：只列前 3 个，其余写「等 N 个」", () => {
  const banner = new SubagentBanner();
  banner.startFromToolArgs(
    "tc5",
    {
      args: {
        parallel: [{ agent: "kb-dev" }, { agent: "kb-reviewer" }, { agent: "kb-gate" }, { agent: "kb-scout" }],
        task: "并行改三个模块并各自复核一遍这个很长的任务描述",
      },
    },
    T0,
  );
  assert.equal(banner.size, 4);
  const line = banner.render(T0 + 3_000);
  assert.equal(line.startsWith("🤖 正在跑 4 个：kb-dev"), true);
  assert.equal(line.includes("等 4 个"), true);
  assert.equal(line.includes("kb-scout"), false);
});

test("横幅超长时截断，不把卡片刷成一大段", () => {
  const banner = new SubagentBanner(40);
  banner.startFromToolArgs("tc6", { agent: "kb-reviewer", task: "审一遍这个非常非常长的任务描述内容" }, T0);
  const line = banner.render(T0 + 1_000);
  assert.equal(line.length <= 40, true);
  assert.equal(line.endsWith("…"), true);
});

test("耗时格式：秒 / 分:秒 / 小时", () => {
  assert.equal(formatElapsed(5_000), "5s");
  assert.equal(formatElapsed(65_000), "1:05");
  assert.equal(formatElapsed(3_725_000), "1h02");
});

test("卡片建卡即预留 subagents 元件（否则 CardKit 后面 PUT 不上去）", () => {
  const card: any = buildCardKitCardJson({
    status: "running",
    body: "正文",
    key: "k",
    streaming: true,
    progress: "耗时 1.50s",
    subagents: "",
  });
  const ids = card.body.elements
    .filter((el: any) => el.tag !== "button")
    .map((el: any) => el.element_id)
    .filter(Boolean);
  assert.deepEqual(ids, ["subagents", "progress_panel", "content"]);
  assert.equal(card.body.elements[0].content, " ");
  // 不传就不插元件（旧行为不变）
  const plain: any = buildCardKitCardJson({ status: "done", body: "x" });
  assert.equal(JSON.stringify(plain).includes("subagents"), false);
});

test("后台委派跑完后通知清单定格：isBackground 认出异步，onSettled 回调带 key", () => {
  const settled: string[] = [];
  const banner = new SubagentBanner(undefined, { onSettled: (key) => settled.push(key) });
  banner.startFromToolArgs("tc9", { args: { agent: "kb-dev", task: "改入口", async: true } }, T0);
  assert.equal(banner.isBackground("tc9"), true);
  banner.endTool("tc9", "Async: kb-dev [11111111-2222-4333-8444-555555555555]");
  // 工具返回了但 agent 还在跑：横幅还在，且不触发定格
  assert.equal(banner.size, 1);
  assert.deepEqual(settled, []);
  banner.completeFromText("Background task completed: **kb-dev**\n\n结论…");
  assert.deepEqual(settled, ["tc9"]);
});

test("前台委派 isBackground 为 false，并行时任一后台算后台", () => {
  const banner = new SubagentBanner();
  banner.startFromToolArgs("tcA", { agent: "scout", task: "只读" }, T0);
  assert.equal(banner.isBackground("tcA"), false);
  banner.startFromToolArgs("tcB", { parallel: [{ agent: "scout" }, { agent: "worker" }], async: true }, T0);
  assert.equal(banner.isBackground("tcB"), true);
  assert.equal(banner.isBackground("nope"), false);
});
