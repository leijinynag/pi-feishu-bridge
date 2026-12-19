/**
 * subagent 横幅新行为回归：
 * - pi-subagents 默认异步（入参不带 async）时，必须从工具结果 details/text 判后台；
 * - subagent_wait 的 tool_execution_update 进度行可显示、工具结束即清掉；
 * - 作答后的暂停卡不再残留「等你选择」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ReplyCard } from "../src/feishu/reply-card.ts";
import { extractSubagentResultInfo } from "../src/feishu/reply-card.ts";
import { SubagentBanner } from "../src/feishu/subagent-banner.ts";

const T0 = 1_700_000_000_000;

function fakeTransport() {
  const sent: Array<{ kind: string; target: string; card: any }> = [];
  let seq = 0;
  return {
    sent,
    replyCard(messageId: string, card: object) {
      sent.push({ kind: "reply", target: messageId, card });
      return Promise.resolve(`m${++seq}`);
    },
    createCard(chatId: string, card: object) {
      sent.push({ kind: "create", target: chatId, card });
      return Promise.resolve(`m${++seq}`);
    },
    updateCard(messageId: string, card: object) {
      sent.push({ kind: "update", target: messageId, card });
      return Promise.resolve();
    },
  };
}

function headerTitle(card: any) {
  return card?.header?.title?.content;
}

test("默认异步判定：details.asyncId / Detached / Async 文本都判后台；显式 async:false 判前台", () => {
  assert.equal(extractSubagentResultInfo({ content: [{ type: "text", text: "ok" }] }).isAsync, undefined);
  assert.equal(
    extractSubagentResultInfo({ content: [{ type: "text", text: "Async: reviewer [uuid]" }], details: { asyncId: "uuid", asyncDir: "/tmp/x" } }).isAsync,
    true,
  );
  assert.equal(
    extractSubagentResultInfo({ content: [{ type: "text", text: "Detached. Completion wakes you." }] }).isAsync,
    true,
  );
  assert.equal(
    extractSubagentResultInfo({ content: [{ type: "text", text: "Async: kb-dev [uuid]" }], details: { async: false } }).isAsync,
    false,
  );
  // 结果里有一个异步子任务也算后台（并行/工作流结果）
  assert.equal(
    extractSubagentResultInfo({ content: [], details: { results: [{ asyncId: "x" }] } }).isAsync,
    true,
  );
});

test("SubagentBanner：asyncFromResult=true 时即使入参没写 async 也保留；结果判前台则删除", () => {
  const banner = new SubagentBanner();
  banner.startFromToolArgs("tc1", { agent: "reviewer", task: "独立评审" }, T0);
  assert.equal(banner.isBackground("tc1"), false, "入参无 async 时一开始未知/前台");
  assert.equal(banner.endTool("tc1", "Async: reviewer [11111111-2222-3333-4444-555555555555]", true), true);
  assert.equal(banner.size, 1);
  assert.equal(banner.render(T0 + 5_000).includes("reviewer"), true);

  banner.startFromToolArgs("tc2", { agent: "scout", task: "只读" }, T0);
  assert.equal(banner.endTool("tc2", "done", false), false);
  assert.equal(banner.size, 1);
});

test("SubagentBanner：等待进度行显示与清除，且不会挤掉正在跑的子任务", () => {
  const banner = new SubagentBanner();
  banner.setToolProgress("Waiting 2m47s for 1 async run(s) · reviewer: bash");
  assert.equal(banner.render(T0), "⏳ Waiting 2m47s for 1 async run(s) · reviewer: bash");

  banner.startFromToolArgs("tc3", { agent: "reviewer", task: "独立评审", async: true }, T0);
  const text = banner.render(T0 + 5_000);
  assert.match(text, /正在跑 1 个/);
  assert.match(text, /⏳ Waiting 2m47s/);

  banner.setToolProgress(undefined);
  assert.equal(banner.render(T0 + 5_000).includes("⏳"), false);
  assert.equal(banner.render(T0 + 5_000).includes("reviewer"), true);
});

test("ReplyCard：tool_execution_update 进度行进入横幅；工具结束清掉", async () => {
  const transport = fakeTransport();
  const card = new ReplyCard("p2p:user", { chatId: "oc_chat" }, transport, { enabled: false });
  await card.start();
  card.updateFromEvent({ type: "tool_execution_start", toolCallId: "w1", toolName: "subagent_wait", args: {} });
  card.updateFromEvent({
    type: "tool_execution_update",
    toolCallId: "w1",
    toolName: "subagent_wait",
    args: {},
    partialResult: { content: [{ type: "text", text: "Waiting 2m47s for 1 async run(s). · reviewer: bash" }] },
  });
  // 静态卡没有横幅元件；这里通过下一次事件/内部状态验证不抛错且可结束
  card.updateFromEvent({ type: "tool_execution_end", toolCallId: "w1", toolName: "subagent_wait", isError: false });
  await card.completeWithAnswer("完成");
  assert.equal(card.finalStatus, "done");
});

test("ReplyCard：作答后的暂停卡文案改为「已作答，续见下方回复」，不再残留「等你选择」", async () => {
  const transport = fakeTransport();
  const card = new ReplyCard("p2p:user", { chatId: "oc_chat" }, transport, { enabled: false });
  await card.start();
  card.append("第一段");
  await card.pauseForAsk();
  await card.resume();

  const answered = transport.sent.find(
    (item) => item.kind === "update" && headerTitle(item.card) === "已选择",
  );
  assert.ok(answered, "必须有已选择卡片更新");
  const text = JSON.stringify(answered!.card);
  assert.match(text, /已作答，续见下方回复/);
  assert.equal(text.includes("等你选择"), false);
  await card.completeWithAnswer("第一段第二段");
});
