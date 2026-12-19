/** 慢调用只有一种展示方式；这里从真实事件入口核对，不依赖本机时钟和网络。 */
import test from "node:test";
import assert from "node:assert/strict";
import { ReplyCard } from "../src/feishu/reply-card.ts";

function setup() {
  let final: any;
  const card = new ReplyCard("group:chat", "incoming", {
    replyCard: async () => "m1",
    updateCard: async (_, content) => { final = content; },
  }, { enabled: false });
  function start(id: string, toolName = "bash") {
    card.updateFromEvent({ type: "tool_execution_start", toolCallId: id, toolName, args: { command: `run-${id}` } });
  }
  function end(id: string, durationMs?: number, error = false, toolName = "bash") {
    card.updateFromEvent({ type: "tool_execution_end", toolCallId: id, toolName, durationMs, isError: error,
      result: { content: [{ type: "text", text: `output-${id}` }] } });
  }
  return { card, start, end, final: () => JSON.stringify(final) };
}

test("默认筛选只留两条：Pi 实测 13888ms、2001ms 优先于回调时钟，18 条短调用只计数", async () => {
  const h = setup();
  await h.card.start();
  h.start("git"); h.end("git", 2001);
  for (let i = 0; i < 18; i++) { h.start(`fast-${i}`); h.end(`fast-${i}`, 999); }
  h.start("install"); h.end("install", 13888);
  assert.match(h.card.progressText, /🔴.*13\.89s.*run-install[\s\S]*🟡.*2\.00s.*run-git/);
  assert.doesNotMatch(h.card.progressText, /fast-/);
  await h.card.completeWithAnswer("完成");
  assert.match(h.final(), /已执行 20 步 · 2 条慢调用/);
  assert.match(h.final(), /run-install.*output-install.*run-git.*output-git/);
  assert.doesNotMatch(h.final(), /fast-/);
});

test("999.99ms 不入榜，1s、10s 黄色，超过 10s 红色；失败标记独立于耗时", () => {
  const h = setup();
  for (const [i, ms] of [999.99, 1000, 10000, 10001].entries()) {
    h.start(String(i)); h.end(String(i), ms, i === 2);
  }
  const text = h.card.progressText;
  assert.doesNotMatch(text, /run-0/);
  assert.match(text, /🟡.*1\.00s.*run-1/);
  assert.match(text, /🟡.*10\.00s.*❌.*run-2/);
  assert.match(text, /🔴.*run-3/);
});

test("等待选择、等待子代理和委派不会挤入慢调用；等待中的耗时也不露出", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const h = setup();
  for (const tool of ["feishu_ask", "ask_user_question", "subagent_wait", "subagent", "subagent_workflow",
    "subagent_resume", "subagent_spawn_budget", "bg_wait"]) {
    h.start(tool, tool);
    t.mock.timers.tick(50000);
    assert.equal(h.card.progressText, "");
    h.end(tool, 50000, false, tool);
    assert.equal(h.card.progressText, "");
  }
  h.start("git"); h.end("git", 1200);
  assert.match(h.card.progressText, /run-git/);
  assert.doesNotMatch(h.card.progressText, /ask|subagent|wait/);
});

test("缺失、负数或非法耗时回落起止时间；合法 0ms 优先于等待 30 秒的墙钟", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const h = setup();
  for (const [i, ms] of [undefined, -2, NaN, Infinity, 0].entries()) {
    h.start(String(i));
    t.mock.timers.tick(30000);
    h.end(String(i), ms);
  }
  assert.equal(h.card.progressText.match(/30\.00s/g)?.length, 4);
  assert.doesNotMatch(h.card.progressText, /run-4|NaN|Infinity/);
});

test("并发调用按 id 配对，重复结束和缺失开始不改结果；超过六条以慢调用总数提示", async () => {
  const h = setup();
  await h.card.start();
  for (let i = 1; i <= 8; i++) h.start(`job${i}`);
  h.start("job2");
  h.end("unknown", 50000);
  for (const i of [3, 1, 8, 4, 7, 5, 2, 6]) h.end(`job${i}`, i * 1000);
  h.end("job1", 80000);
  h.end("job8", 0, true);
  await h.card.finish("failed", "失败");
  for (const text of [h.card.progressText, h.final()]) {
    assert.deepEqual(text.match(/run-job\d/g), [8, 7, 6, 5, 4, 3].map(i => `run-job${i}`));
    assert.doesNotMatch(text, /unknown|❌/);
  }
  assert.match(h.final(), /已执行 8 步 · 8 条慢调用.*6 条/);
});

test("停止后仍能定位未结束的慢调用，取消前不足一秒则不展示", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const h = setup();
  await h.card.start();
  h.start("slow");
  t.mock.timers.tick(10100);
  h.start("fast");
  assert.match(h.card.progressText, /🔴.*10\.10s.*⏳.*run-slow/);
  await h.card.finish("stopped");
  h.end("slow", 11000);
  for (const text of [h.card.progressText, h.final()]) {
    assert.match(text, /10\.10s.*⛔.*run-slow/);
    assert.doesNotMatch(text, /run-fast|⏳/);
  }
});

test("自动展示前遮住常见凭据，命令和错误类型仍可用于定位", async () => {
  const h = setup();
  await h.card.start();
  const command = `curl -H 'Authorization: Bearer demo-bearer' https://user:demo-pass@example.invalid?access_token=demo-query`;
  const result = `请求失败：{"appSecret":"demo-secret"}\nAPI_KEY=demo-key`;
  h.card.updateFromEvent({ type: "tool_execution_start", toolCallId: "http", toolName: "bash", args: { command } });
  h.card.updateFromEvent({ type: "tool_execution_end", toolCallId: "http", toolName: "bash", durationMs: 1900,
    isError: true, result: { content: result } });
  await h.card.finish("failed");
  for (const text of [h.card.progressText, h.final()]) {
    assert.match(text, /curl.*example\.invalid[\s\S]*请求失败/);
    assert.doesNotMatch(text, /demo-(bearer|pass|query|secret|key)/);
  }
});
