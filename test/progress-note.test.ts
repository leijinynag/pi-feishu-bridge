/**
 * 工具执行过程清单的单测。
 *
 * 覆盖：四档渲染、去重、折叠、中断兜底、命令单行化与截断。
 * 这些都是纯函数，不需要网络或卡片，所以单测能全部盖住。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  ProgressTracker,
  byteLength,
  formatDuration,
  formatProgressLine,
  inlineCode,
  progressNeedsElement,
  summarizeToolArgs,
  toolDetailLimit,
  trimProgressToBytes,
} from "../src/feishu/progress-note.ts";
import { buildCardKitCardJson } from "../src/feishu/card-builder.ts";

/** 固定起点，避免测试依赖真实时间 */
const T0 = 1_700_000_000_000;

function tracker(mode: "off" | "steps" | "action" | "timeout", extra?: Record<string, unknown>) {
  return new ProgressTracker({
    mode,
    maxLines: 50,
    timeoutSeconds: 30,
    ...extra,
  } as any);
}

/** 卡片里带 element_id 的内容元件（按钮不算，停止按钮的 id 固定为 stop） */
function idsOf(card: any): string[] {
  return (card?.body?.elements ?? [])
    .filter((e: any) => e.tag !== "button")
    .map((e: any) => e.element_id)
    .filter(Boolean);
}

test("summarizeToolArgs 优先取 command/path，并压成单行", () => {
  assert.equal(summarizeToolArgs({ command: "rg -n   foo\n  src" }), "rg -n foo src");
  assert.equal(summarizeToolArgs({ path: "src/a.ts", offset: 1 }), "src/a.ts");
  assert.equal(summarizeToolArgs(undefined), "");
  assert.equal(summarizeToolArgs(""), "");
});

test("summarizeToolArgs 超长命令中部省略", () => {
  const cmd = `${"a".repeat(150)}${"b".repeat(150)}`;
  const out = summarizeToolArgs(cmd, 200);
  assert.equal(out.length, 200);
  assert.match(out, /…/);
  assert.equal(out.startsWith("a"), true);
  assert.equal(out.endsWith("b"), true);
});

test("summarizeToolArgs 无常见字段时退回 JSON", () => {
  assert.equal(summarizeToolArgs({ foo: "bar" }), '{"foo":"bar"}');
});

test("选择题工具参数出标题与题数，不打 JSON", () => {
  const args = {
    questions: [
      {
        header: "推送方案",
        question: "异步子 agent 完成后要怎么推？",
        options: [{ label: "a" }, { label: "b" }],
      },
      { header: "上线方式", options: [{ label: "c" }] },
    ],
  };
  // 两个工具名都走结构化摘要
  assert.equal(summarizeToolArgs(args, 200, "feishu_ask"), "推送方案（2 题 / 2 项）");
  assert.equal(summarizeToolArgs(args, 200, "ask_user_question"), "推送方案（2 题 / 2 项）");
  // 未登记的普通工具仍走 JSON（回归保护：不能把所有工具都结构化）
  assert.match(summarizeToolArgs(args, 200, "read"), /\{"questions":/);
});

test("选择题参数缺 questions 时回落到 JSON", () => {
  assert.equal(summarizeToolArgs({ foo: "bar" }, 200, "feishu_ask"), '{"foo":"bar"}');
  assert.equal(summarizeToolArgs({ questions: [] }, 200, "feishu_ask"), '{"questions":[]}');
});

test("选择题无 header 时用 question 前 16 字", () => {
  const args = { questions: [{ question: "要不要现在就发版 0.8.5 并装到本工作区？", options: [{}, {}, {}] }] };
  const out = summarizeToolArgs(args, 200, "feishu_ask");
  // question 走中部省略（保开头与结尾），所以省略号不在末尾
  assert.match(out, /（1 题 \/ 3 项）$/);
  assert.equal(out.includes("…"), true);
  assert.equal(out.includes("{"), false);
});

test("toolDetailLimit 按工具类型收紧且不放大配置小值", () => {
  assert.equal(toolDetailLimit("bash", 200), 60);
  assert.equal(toolDetailLimit("shell", 200), 60);
  assert.equal(toolDetailLimit("feishu_ask", 200), 40);
  assert.equal(toolDetailLimit("read", 200), 200);
  assert.equal(toolDetailLimit("bash", 30), 30);
});

test("长命令改用代码块显示全，行内摘要仍按 60 字截断", () => {
  const t = tracker("steps");
  t.start("c1", "bash", { command: `${"a".repeat(80)}${"b".repeat(80)}` }, T0);
  const text = t.render(T0 + 1000) ?? "";
  // 行内代码不折行，长命令会被中部省略吃掉关键参数；超过 60 字改代码块后能看全
  assert.equal(text.includes("b".repeat(70)), true);
  assert.match(text, /^(?:✅|⏳) \*\*bash\*\*/);
  assert.match(text, /```/);
  // 一行摘要（detail）仍按 60 字收，供收尾卡面板标题用
  const detail = formatProgressLine(t["entries"][0], T0 + 1000);
  assert.equal(detail.includes("…"), true);
});

test("委派工具参数出「谁 · 干什么」，不打 JSON", () => {
  const args = {
    agent: "reviewer",
    async: false,
    options: {
      context: "fresh",
      task: "对需求 R-20261124-充值订单页查询区重做 一一 ④ 有无阻断 / 重要级问题",
      output: "x",
    },
    label: "代码评审",
  };
  const out = summarizeToolArgs(args, 60, "subagent");
  assert.equal(out.startsWith("reviewer · 对需求"), true);
  assert.equal(out.includes("{"), false);
  assert.equal(out.length <= 60, true);
  assert.equal(toolDetailLimit("subagent", 200), 60);
});

test("委派工具真实入参是 {args:{…}}：内层优先，后台/多 agent 都能认", () => {
  // pi-subagents 只声明了 args 一个字段，模型真实调用就是这个形状
  assert.equal(
    summarizeToolArgs({ args: { agent: "kb-scout", task: "摸清认证模块入口" } }, 60, "subagent"),
    "kb-scout · 摸清认证模块入口",
  );
  // async 是字符串 "true" 也要当成后台
  assert.equal(
    summarizeToolArgs({ args: { agent: "kb-dev", task: "改入口", async: "true" } }, 60, "subagent"),
    "kb-dev · 改入口 · 后台",
  );
  // 并行：只报数量与前两个名字，不贴 task 全文
  const parallel = summarizeToolArgs(
    { args: { parallel: [{ agent: "kb-dev" }, { agent: "kb-reviewer" }, { agent: "kb-gate" }], task: "并行改三个模块" } },
    60,
    "subagent",
  );
  assert.equal(parallel.startsWith("3 个 agent：kb-dev+kb-reviewer"), true);
  // 管理动作只有 action，没有 agent
  assert.equal(
    summarizeToolArgs({ args: { action: "status", id: "r-1" } }, 60, "subagent"),
    "status",
  );
});

test("委派参数顶层 task 也认，没有 agent/task 时回落 JSON", () => {
  assert.equal(summarizeToolArgs({ agent: "worker", task: "修单测" }, 40, "subagent"), "worker · 修单测");
  assert.equal(summarizeToolArgs({ foo: "bar" }, 40, "subagent"), '{"foo":"bar"}');
});

test("formatDuration 分档格式化", () => {
  assert.equal(formatDuration(320), "320ms");
  assert.equal(formatDuration(1240), "1.2s");
  assert.equal(formatDuration(65_000), "1m5s");
});

test("formatProgressLine 状态符号优先级：中断 > 进行中 > 失败 > 成功", () => {
  const base = {
    toolCallId: "t1",
    toolName: "bash",
    detail: "npm test",
    startedAt: T0,
  };
  assert.match(formatProgressLine({ ...base }), /^⏳/);
  assert.match(formatProgressLine({ ...base, endedAt: T0 + 1200, ok: true }), /^✅/);
  assert.match(formatProgressLine({ ...base, endedAt: T0 + 1200, ok: false }), /^❌/);
  assert.match(
    formatProgressLine({ ...base, endedAt: T0 + 1200, aborted: true, ok: false }),
    /^⛔/,
  );
});

test("清单行用 markdown：工具名加粗 + 命令走行内代码", () => {
  const line = formatProgressLine({
    toolCallId: "t1",
    toolName: "bash",
    detail: 'rg -n "*foo*" src/',
    startedAt: T0,
    endedAt: T0 + 1200,
    ok: true,
  });
  assert.equal(line, '✅ **bash**  `rg -n "*foo*" src/`  · 1.2s');
});

test("inlineCode 把 markdown 特殊字符隔离在代码段里", () => {
  // 不包代码段的话 *foo* 会被渲染成斜体、_bar_ 会变斜体，命令看不出来
  assert.equal(inlineCode('rg -n "*foo*" src/'), '`rg -n "*foo*" src/`');
  assert.equal(inlineCode(""), "");
});

test("命令自带反引号时用双反引号包裹，代码段不被提前闭合", () => {
  assert.equal(inlineCode("echo `date`"), "`` echo `date` ``");
});

test("steps 档渲染累积清单，含工具名、完整命令、耗时", () => {
  const t = tracker("steps");
  t.start("t1", "read", { path: "src/feishu/reply-card.ts" }, T0);
  t.end("t1", true, T0 + 200);
  t.start("t2", "bash", { command: 'rg -n "tool_execution" src/' }, T0 + 300);

  const out = t.render(T0 + 300);
  assert.ok(out);
  assert.match(out, /✅ \*\*read\*\*/);
  assert.match(out, /src\/feishu\/reply-card\.ts/);
  assert.match(out, /· 200ms/);
  assert.match(out, /⏳ \*\*bash\*\*/);
  assert.match(out, /rg -n "tool_execution" src\//);
  // 进行中的行不带耗时，避免每 push 都变
  assert.equal(out.split("\n")[1].includes("·"), false);
});

test("同一 toolCallId 重复 start 不新增行", () => {
  const t = tracker("steps");
  t.start("t1", "bash", { command: "a" }, T0);
  t.start("t1", "bash", { command: "b" }, T0 + 10);
  assert.equal(t.size, 1);
  assert.match(t.render(T0)!, /`b`/);
});

test("未知 toolCallId 的 end 被忽略，不凭空补行", () => {
  const t = tracker("steps");
  t.end("nope", true, T0);
  assert.equal(t.size, 0);
  assert.equal(t.render(T0), undefined);
});

test("steps 档超上限时留最近的步 + 耗时最长的步，中间只报数量", () => {
  const t = tracker("steps", { maxLines: 5 });
  for (let i = 0; i < 12; i += 1) {
    t.start(`t${i}`, "bash", { command: `cmd-${i}` }, T0 + i);
    // 第 2、3 步故意跑得久：它们是「值得回看」的重点，不能被按位置截掉
    t.end(`t${i}`, true, T0 + i + (i === 2 || i === 3 ? 5000 : 1));
  }
  const text = t.render(T0 + 20)!;
  const lines = text.split("\n");
  assert.equal(lines[0], "… 更早 7 步已省略 …");
  assert.match(text, /cmd-11/);
  assert.match(text, /cmd-2/); // 慢步骤被保留
  assert.match(text, /cmd-3/);
  assert.equal(text.includes("cmd-5"), false); // 又快又旧：省略
});

test("off 档不渲染，也不需要卡片预留元件", () => {
  const t = tracker("off");
  t.start("t1", "bash", { command: "npm test" }, T0);
  t.end("t1", true, T0 + 100);
  assert.equal(t.render(T0 + 200), undefined);
  assert.equal(progressNeedsElement("off"), false);
  assert.equal(progressNeedsElement("steps"), true);
  assert.equal(progressNeedsElement("action"), true);
  assert.equal(progressNeedsElement("timeout"), true);
});

test("action 档只显示当前工具；超阈值才带耗时", () => {
  const t = tracker("action");
  t.start("t1", "read", { path: "a.ts" }, T0);
  t.end("t1", true, T0 + 100);
  t.start("t2", "bash", { command: "npm test" }, T0 + 200);

  // 未超阈值：只有一行，没有耗时
  const early = t.render(T0 + 1000)!;
  assert.equal(early.split("\n").length, 1);
  assert.equal(early.includes("耗时"), false);

  // 超阈值：多出一行耗时
  const late = t.render(T0 + 31_000)!;
  assert.match(late, /耗时/);
});

test("action 档无进行中工具时显示最后一个已完成工具", () => {
  const t = tracker("action");
  t.start("t1", "read", { path: "a.ts" }, T0);
  t.end("t1", true, T0 + 100);
  const out = t.render(T0 + 200)!;
  assert.match(out, /✅ \*\*read\*\*/);
});

test("timeout 档平时不显示，超阈值才提示已执行多久", () => {
  const t = tracker("timeout");
  t.start("t1", "bash", { command: "npm run build" }, T0);
  assert.equal(t.render(T0 + 1000), undefined);
  assert.match(t.render(T0 + 31_000)!, /⚠️ \*\*bash\*\* 已执行/);
  // 工具结束后不再提示
  t.end("t1", true, T0 + 40_000);
  assert.equal(t.render(T0 + 50_000), undefined);
});

test("耗时按 5 秒量化，保证文本不会每 tick 都变", () => {
  const t = tracker("timeout");
  t.start("t1", "bash", { command: "npm test" }, T0);
  const a = t.render(T0 + 31_000);
  const b = t.render(T0 + 34_000); // 同一 5 秒桶内
  assert.equal(a, b);
  assert.notEqual(t.render(T0 + 36_000), a); // 跨桶后变化
});

test("abortAll 把所有进行中的行标成已中断（session.abort 不发 end 的兜底）", () => {
  const t = tracker("steps");
  t.start("t1", "read", { path: "a.ts" }, T0);
  t.end("t1", true, T0 + 100);
  t.start("t2", "bash", { command: "sleep 300" }, T0 + 200);

  assert.equal(t.abortAll(T0 + 5000), 1);
  const out = t.render(T0 + 5000)!;
  assert.match(out, /✅ \*\*read\*\*/);
  assert.match(out, /⛔ \*\*bash\*\*/);
  assert.match(out, /已中断/);
  // 二次调用不应重复计数
  assert.equal(t.abortAll(T0 + 6000), 0);
});

test("steps 档不加引用前缀（面板边框已隔离，代码块套引用块会渲染坏）", () => {
  const t = tracker("steps");
  t.start("t1", "read", { path: "src/a.ts" }, T0);
  t.end("t1", true, T0 + 200);
  t.start("t2", "bash", { command: "npm test" }, T0 + 300);

  const lines = t.render(T0 + 300)!.split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines.some((l) => l.startsWith(">")), false);
  assert.match(lines[0], /^✅ \*\*read\*\*/);
});

test("action 档的输出同样带引用前缀", () => {
  const t = tracker("action");
  t.start("t1", "bash", { command: "npm test" }, T0);
  const lines = t.render(T0 + 1000)!.split("\n");
  assert.equal(lines.every((l) => l.startsWith("> ")), true);
});

test("steps 档的省略行是单独一行，不带引用前缀", () => {
  const t = tracker("steps", { maxLines: 4 });
  for (let i = 0; i < 10; i += 1) {
    t.start(`t${i}`, "bash", { command: `cmd-${i}` }, T0 + i);
    t.end(`t${i}`, true, T0 + i + 1);
  }
  const lines = t.render(T0 + 20)!.split("\n");
  assert.equal(lines.some((l) => l.startsWith(">")), false);
  assert.match(lines[0], /… 更早 \d+ 步已省略 …/);
});

test("CardKit 卡把清单收进折叠面板，且排在 content 之前", () => {
  const card: any = buildCardKitCardJson({
    status: "running",
    body: "正文",
    key: "k1",
    progress: "✅ bash  npm test · 1.2s",
    progressTitle: "执行过程（正在执行 bash）",
    streaming: true,
  });
  // 运行卡里还有一个停止按钮（element_id=stop），先滤掉，只看内容元件
  const ids = idsOf(card);
  assert.deepEqual(ids, ["progress_panel", "content"]);

  const panel = card.body.elements[0];
  assert.equal(panel.tag, "collapsible_panel");
  // 默认收起：50 行清单铺开会把对话淹没
  assert.equal(panel.expanded, false);
  assert.match(panel.header.title.content, /正在执行 bash/);
  // 内层保留 progress 这个 id，推送内容的 PUT 路径才不用变
  assert.equal(panel.elements[0].element_id, "progress");
  assert.match(panel.elements[0].content, /npm test/);
});

test("progressCollapsed=false 时不包折叠面板（action / timeout 档只有一行）", () => {
  const card: any = buildCardKitCardJson({
    status: "running",
    body: "正文",
    key: "k1",
    progress: "⏳ bash  npm test",
    progressCollapsed: false,
  });
  const ids = idsOf(card);
  assert.deepEqual(ids, ["progress", "content"]);
  assert.equal(card.body.elements[0].tag, "markdown");
});

test("progress 传空串时插占位元件（否则后续 PUT 没地方落）", () => {
  const card: any = buildCardKitCardJson({ status: "running", body: "", key: "k1", progress: "" });
  const ids = idsOf(card);
  assert.deepEqual(ids, ["progress_panel", "content"]);
  assert.equal(card.body.elements[0].elements[0].content, " ");
});

test("progress 为 undefined 时不插元件（progressMode=off 零开销）", () => {
  const card: any = buildCardKitCardJson({ status: "running", body: "", key: "k1" });
  const ids = idsOf(card);
  assert.deepEqual(ids, ["content"]);
});

test("终态卡保留定格清单", () => {
  const card: any = buildCardKitCardJson({
    status: "done",
    body: "最终回复",
    progress: "✅ bash  npm test · 1.2s",
  });
  const ids = idsOf(card);
  assert.deepEqual(ids, ["progress_panel", "content"]);
});

test("trimProgressToBytes 未超限时原样返回", () => {
  const text = "✅ bash  npm test · 1.2s";
  assert.equal(trimProgressToBytes(text, 1024), text);
});

test("trimProgressToBytes 超限时丢头部、保末尾（最近执行的步骤优先）", () => {
  const lines = Array.from({ length: 100 }, (_, i) => `✅ bash  cmd-${i}  · 1.0s`);
  const trimmed = trimProgressToBytes(lines.join("\n"), 200);
  assert.ok(byteLength(trimmed) <= 200, `超出预算: ${byteLength(trimmed)}`);
  assert.match(trimmed, /因卡片体积超限未展示/);
  assert.match(trimmed, /cmd-99/);
  assert.equal(trimmed.split("\n").includes("✅ bash  cmd-0  · 1.0s"), false);
});

test("trimProgressToBytes 连一行都放不下时按字节硬切（不切坏多字节字符）", () => {
  const trimmed = trimProgressToBytes(`✅ 中文命令 ${"测".repeat(200)}`, 50);
  assert.ok(byteLength(trimmed) <= 50, `超出预算: ${byteLength(trimmed)}`);
  assert.match(trimmed, /…$/);
  // 不出现替换字符，说明没把多字节字符切一半
  assert.equal(trimmed.includes("\uFFFD"), false);
});

test("trimProgressToBytes 空输入或零预算返回空", () => {
  assert.equal(trimProgressToBytes("", 100), "");
  assert.equal(trimProgressToBytes("abc", 0), "");
});

test("异步委派在清单里保持「后台跑」，直到 settle 才定格", () => {
  const tracker = new ProgressTracker({ mode: "steps", maxLines: 50 });
  tracker.start("tc1", "subagent", { args: { agent: "kb-dev", task: "改入口", async: true } }, T0);
  // 工具调用返回，但人还在跑
  tracker.end("tc1", true, T0 + 1_000, true);
  const running = tracker.render(T0 + 65_000) ?? "";
  assert.match(running, /🛰/);
  assert.match(running, /后台跑 1m5s/);
  assert.doesNotMatch(running, /✅/);
  // 完成通知到达
  tracker.settle("tc1", true, T0 + 70_000);
  const done = tracker.render(T0 + 71_000) ?? "";
  assert.match(done, /✅/);
  assert.doesNotMatch(done, /后台跑/);
});

test("stepDetails 导出每一步的完整入参与出参（出参按上限截断）", () => {
  const t = tracker("steps");
  const long = "x".repeat(3000);
  t.start("c1", "bash", { command: "npm test -- --grep 慢" }, T0);
  t.attachOutput("c1", long);
  t.end("c1", true, T0 + 1500);
  t.start("c2", "bash", { command: "ls" }, T0 + 2000);

  const steps = t.stepDetails(T0 + 3000);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].toolName, "bash");
  assert.equal(steps[0].args, "npm test -- --grep 慢"); // 完整入参，不压成 60 字
  assert.equal(steps[0].ms, 1500);
  assert.equal(steps[0].ok, true);
  assert.match(steps[0].output ?? "", /已截断/);
  assert.equal((steps[0].output ?? "").length < 3000, true);
  // 还在跑的步骤：running=true，耗时按当前时间算
  assert.equal(steps[1].running, true);
  assert.equal(steps[1].ms, 1000);
  assert.equal(steps[1].output, undefined);
});

test("attachOutput 对未知 id 与空文本都不记，避免面板被噪声撑满", () => {
  const t = tracker("steps");
  t.start("c1", "bash", { command: "ls" }, T0);
  t.attachOutput("nope", "ghost");
  t.attachOutput("c1", "   ");
  assert.equal(t.stepDetails(T0 + 1)[0].output, undefined);
});
