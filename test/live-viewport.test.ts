/**
 * 运行中定高过程视窗：
 * - 飞书 CardKit 2.0 没有 max-height，用固定行数/字节预算的尾部窗口控制卡片高度；
 * - 思考流、工具实时输出、工具前旁白归入过程视窗，收尾只保留最终答复与折叠汇总；
 * - 上游“只展示慢调用”的口径保持不变，只有运行中的实时活动才启用视窗。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import {
  LiveViewport,
  clampViewportLines,
  clipTailLines,
} from "../src/feishu/live-viewport.ts";
import { buildCardKitCardJson } from "../src/feishu/card-builder.ts";
import { byteLength, type ProgressStepDetail } from "../src/feishu/progress-note.ts";
import { ReplyCardProgress } from "../src/feishu/reply-card-progress.ts";
import { CardKitStream } from "../src/feishu/cardkit-stream.ts";
import { ReplyCard } from "../src/feishu/reply-card.ts";

function makeStep(over: Partial<ProgressStepDetail> = {}): ProgressStepDetail {
  return {
    toolName: "bash",
    ok: true,
    aborted: false,
    running: false,
    ms: 350,
    summary: "git status",
    args: "git status",
    ...over,
  };
}

function stubTransport() {
  return {
    replyCard: async () => "m1",
    createCard: async () => "m1",
    updateCard: async () => {},
  };
}

test("clipTailLines 截断更早的行与字符，只保留最新尾部", () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\n");
  const res = clipTailLines(lines, 4, 200);
  assert.equal(res.truncated, true);
  assert.equal(res.droppedLines, 16);
  assert.equal(res.text, "line-17\nline-18\nline-19\nline-20");

  const charClipped = clipTailLines("a".repeat(500), 4, 60);
  assert.equal(charClipped.truncated, true);
  assert.equal(charClipped.text.length, 60);
});

test("clampViewportLines 严格守住最大行数与字节上限，并修补被切开的代码块围栏", () => {
  const lines = [
    "step 1",
    "step 2",
    "```",
    "log 1",
    "log 2",
    "log 3",
    "log 4",
    "log 5",
    "log 6",
    "```",
  ];
  const clamped = clampViewportLines(lines, 6, 2000);
  const outLines = clamped.split("\n");
  assert.ok(outLines.length <= 6, `行数超出硬上限: ${outLines.length}`);
  assert.match(outLines[0], /更早过程已滚动省略/);
  assert.equal(outLines.filter((line) => line.trim() === "```").length % 2, 0);

  const byteClamped = clampViewportLines(
    Array.from({ length: 10 }, (_, i) => `中文日志行-${i}-${"很长".repeat(40)}`),
    10,
    300,
  );
  assert.ok(byteLength(byteClamped) <= 300, `字节数超出上限: ${byteLength(byteClamped)}`);
});

test("LiveViewport 多步骤 + 长日志 + 思考流始终控制在定高窗口内", () => {
  const vp = new LiveViewport({ maxVisibleSteps: 4, maxTotalLines: 14, maxBytes: 2200 });
  const steps: ProgressStepDetail[] = Array.from({ length: 12 }, (_, i) =>
    makeStep({
      summary: `cmd-${i + 1}`,
      running: i === 11,
      ms: i === 11 ? 6500 : 120 * (i + 1),
      liveOutput:
        i === 11
          ? Array.from({ length: 30 }, (__, j) => `stdout-line-${j + 1}`).join("\n")
          : undefined,
    }),
  );

  const title = vp.renderTitle(steps, 10000);
  assert.match(title, /⏳ 执行中：bash/);
  assert.match(title, /第 12 步/);
  assert.match(title, /6\.00s/);

  const body = vp.renderBody(steps, 10000);
  assert.ok(body.split("\n").length <= 14);
  assert.ok(byteLength(body) <= 2200);
  assert.match(body, /stdout-line-30/);
  assert.doesNotMatch(body, /cmd-1\b/);
});

test("LiveViewport 思考流实时滚动并遮住凭据，收尾输出思考摘要", () => {
  const vp = new LiveViewport({ maxThinkingLines: 3, maxThinkingChars: 160 });
  vp.onThinkingStart(1000);
  vp.onThinkingDelta(
    "第一行思考\n第二行思考\nAuthorization: Bearer demo-secret\n第五行最新思考",
    1500,
  );

  const title = vp.renderTitle([], 5500);
  assert.match(title, /💭 思考中/);
  assert.match(title, /4\.00s/);

  const body = vp.renderBody([], 5500);
  assert.match(body, /第五行最新思考/);
  assert.doesNotMatch(body, /第一行思考|demo-secret/);

  vp.finish(6000);
  const summary = vp.finalThinkingSummary(6000);
  assert.ok(summary);
  assert.equal(summary!.ms, 5000);
  assert.match(summary!.text, /第五行最新思考/);
  assert.doesNotMatch(summary!.text, /demo-secret/);
});

test("ReplyCardProgress 快调用仍不插面板；运行中实时输出进入展开的定高视窗", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const progress = new ReplyCardProgress("p2p:u", "r1");
  let source: (() => { title: string; body: string; expanded?: boolean }) | undefined;
  const cardkit = {
    setProgressSource(next: typeof source) { source = next; return this; },
    setSubagentsSource() { return this; },
  };
  progress.bind(cardkit as any, () => true);
  progress.updateFromEvent({
    type: "tool_execution_start", toolCallId: "fast", toolName: "read", args: { path: "a.ts" },
  });
  progress.updateFromEvent({
    type: "tool_execution_end", toolCallId: "fast", toolName: "read",
    durationMs: 400, isError: false, result: { content: "ok" },
  });
  assert.equal(source!().body, "");

  progress.updateFromEvent({
    type: "tool_execution_start", toolCallId: "slow", toolName: "bash", args: { command: "npm test" },
  });
  t.mock.timers.tick(1500);
  progress.updateFromEvent({
    type: "tool_execution_update",
    toolCallId: "slow",
    toolName: "bash",
    partialResult: {
      content: [{ type: "text", text: `Authorization: Bearer demo-secret\n${"日志\n".repeat(20)}最后一行` }],
    },
  });
  const snap = source!();
  assert.equal(snap.expanded, true);
  assert.match(snap.title, /执行中：bash/);
  assert.match(snap.body, /最后一行/);
  assert.doesNotMatch(snap.body, /demo-secret/);
  assert.ok(snap.body.split("\n").length <= 14);
  assert.ok(byteLength(snap.body) <= 2200);

  progress.updateFromEvent({
    type: "tool_execution_end",
    toolCallId: "slow",
    toolName: "bash",
    durationMs: 1600,
    isError: false,
    result: { content: "done" },
  });
  assert.match(progress.progressText, /1\.60s/);
});

test("等待类工具不进入视窗；思考完成后即使尚未执行工具也能看到摘要", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 20_000 });
  const progress = new ReplyCardProgress("p2p:u", "r1");
  let source: (() => { title: string; body: string; expanded?: boolean }) | undefined;
  progress.bind({
    setProgressSource(next: typeof source) { source = next; return this; },
    setSubagentsSource() { return this; },
  } as any, () => true);
  progress.updateFromEvent({
    type: "tool_execution_start", toolCallId: "w", toolName: "subagent_wait", args: {},
  });
  t.mock.timers.tick(50_000);
  assert.equal(source!().body, "");
  progress.updateFromEvent({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta: "先看关键约束\n再总结" },
  });
  progress.updateFromEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_end" } });
  const snap = source!();
  assert.equal(snap.expanded, true);
  assert.match(snap.title, /思考完成/);
  assert.match(snap.body, /再总结/);
});

test("终态卡把思考摘要与慢调用合并为单个默认收起的折叠面板", () => {
  const done = buildCardKitCardJson({
    status: "done",
    body: "最终结论",
    steps: [makeStep({ ms: 4200, summary: "git log", output: "abc123" })],
    thinking: { text: "先检查提交历史再总结", ms: 4200 },
  }) as any;
  const panels = done.body.elements.filter((e: any) => e.tag === "collapsible_panel");
  assert.equal(panels.length, 1);
  assert.equal(panels[0].expanded, false);
  assert.match(panels[0].header.title.content, /已执行 1 步.*思考 4\.20s/);
  assert.equal(panels[0].elements.length, 2);

  const thinkingOnly = buildCardKitCardJson({
    status: "done",
    body: "你好",
    steps: [],
    thinking: { text: "简单问候", ms: 900 },
  }) as any;
  const onlyPanels = thinkingOnly.body.elements.filter((e: any) => e.tag === "collapsible_panel");
  assert.equal(onlyPanels.length, 1);
  assert.equal(onlyPanels[0].expanded, false);
  assert.match(onlyPanels[0].header.title.content, /思考过程.*0\.90s/);

  const running = buildCardKitCardJson({
    status: "running",
    body: "",
    key: "k",
    progress: "💭 思考中",
    progressTitle: "💭 思考中…",
    progressExpanded: true,
    streaming: true,
  }) as any;
  const live = running.body.elements.find((e: any) => e.element_id === "progress_panel");
  assert.equal(live.expanded, true);
});

test("调用工具前的旁白折叠进视窗，feishu_ask 保留正文，空回复兜底不丢内容", async () => {
  const card = new ReplyCard("p2p:u1", { chatId: "oc_1" }, stubTransport(), { enabled: false });
  await card.start();
  card.append("Let me verify the commits first.");
  card.updateFromEvent({
    type: "message_update",
    assistantMessageEvent: {
      type: "toolcall_start",
      contentIndex: 0,
      partial: { content: [{ name: "bash" }] },
    },
  });
  assert.equal(card.bodyText, "");
  assert.match((card as any).progress.liveSnapshot().body, /Let me verify/);

  card.updateFromEvent({
    type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "true" },
  });
  card.updateFromEvent({
    type: "tool_execution_end", toolCallId: "t1", toolName: "bash",
    durationMs: 200, isError: false, result: { content: "ok" },
  });
  await card.completeWithAnswer("No response.");
  assert.equal(card.bodyText, "Let me verify the commits first.");

  const ask = new ReplyCard("p2p:u2", "m0", stubTransport(), { enabled: false });
  await ask.start();
  ask.append("开始前需要你确认两个选项：");
  ask.updateFromEvent({
    type: "tool_execution_start",
    toolCallId: "ask1",
    toolName: "feishu_ask",
    args: { questions: [{ header: "方案", question: "选哪个？", options: [{ label: "A" }] }] },
  });
  assert.equal(ask.bodyText, "开始前需要你确认两个选项：");
});

test("模型失败提示不会被已折叠旁白覆盖", async () => {
  const card = new ReplyCard("p2p:u3", "m0", stubTransport(), { enabled: false });
  await card.start();
  card.append("准备检查");
  card.updateFromEvent({
    type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "false" },
  });
  await card.completeWithAnswer("⚠️ 模型调用失败：429 rate limited");
  assert.match(card.bodyText, /模型调用失败：429/);
  assert.doesNotMatch(card.bodyText, /准备检查/);
});

test("暂停续段后再折叠旁白，空回复兜底仍按当前段保留正文", async () => {
  const card = new ReplyCard("p2p:u4", "m0", stubTransport(), { enabled: false });
  await card.start();
  card.append("第一段");
  await card.pauseForAsk();
  await card.resume();
  card.append("过程旁白");
  card.updateFromEvent({
    type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "true" },
  });
  card.updateFromEvent({
    type: "tool_execution_end", toolCallId: "t1", toolName: "bash",
    durationMs: 100, isError: false, result: { content: "ok" },
  });
  await card.completeWithAnswer("No response.");
  assert.equal(card.bodyText, "过程旁白");
});

type FetchCall = { path: string; method: string; data: any };

function stubCardKitFetch(calls: FetchCall[]) {
  return async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    calls.push({
      path: `${path}${url.search}`,
      method: init?.method ?? "GET",
      data: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (path.endsWith("/internal")) {
      return Response.json({ code: 0, tenant_access_token: "t", expire: 7200 });
    }
    if (path.endsWith("/cards")) {
      return Response.json({ code: 0, data: { card_id: "card-live" } });
    }
    if (path.includes("/messages")) {
      return Response.json({ code: 0, data: { message_id: "out-live" } });
    }
    return Response.json({ code: 0 });
  };
}

test("CardKitStream.resetContent 用空格清空已推送的过程旁白", async () => {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = stubCardKitFetch(calls) as typeof fetch;
  try {
    const stream = new CardKitStream("a", "s", "feishu", { chatId: "oc" }, async () => {}, {
      conversationKey: "p2p:u",
      runId: "r1",
    });
    await stream.startImmediately();
    stream.append("Let me check...");
    await (stream as any).tick();
    stream.resetContent();
    await settle();
    await settle();
    stream.append("最终答复");
    await (stream as any).tick();
    const contents = calls
      .filter((call) => call.path.endsWith("/elements/content/content"))
      .map((call) => call.data.content);
    assert.deepEqual(contents, ["Let me check...", " ", "最终答复"]);
    await stream.close("最终答复", "done");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("运行中过程视窗按 1 秒独立刷新，正文仍等主卡 30 秒周期", async t => {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 10_000 });
  globalThis.fetch = stubCardKitFetch(calls) as typeof fetch;
  try {
    let snap = { title: "", body: "", expanded: false };
    const stream = new CardKitStream("a", "s", "feishu", { chatId: "oc" }, async () => {}, {
      conversationKey: "p2p:u",
      runId: "r1",
      pushIntervalMs: 30_000,
      progressRefreshMs: 1_000,
    });
    stream.setProgressSource(() => snap);
    await stream.startImmediately();

    snap = { title: "⏳ 执行中：bash", body: "⏳ **bash** `npm test`", expanded: true };
    stream.append("正文稍后到");
    t.mock.timers.tick(1_000);
    await settle();
    await settle();

    const inserts = calls.filter((call) => call.path.endsWith("/elements"));
    assert.equal(inserts.length, 1);
    assert.ok(inserts[0].path.endsWith("/card-live/elements"));
    assert.equal(inserts[0].method, "POST");
    const panel = JSON.parse(inserts[0].data.elements)[0];
    assert.equal(panel.expanded, true);
    assert.equal(panel.header.title.content, "⏳ 执行中：bash");
    assert.equal(panel.elements[0].content, "⏳ **bash** `npm test`");
    assert.equal(calls.filter((call) => call.path.endsWith("/elements/content/content")).length, 0);
    await stream.close("正文稍后到", "done");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
