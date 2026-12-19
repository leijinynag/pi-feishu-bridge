/**
 * 工具执行过程清单的单测。
 *
 * 覆盖：单一慢调用规则、去重、中断、命令单行化与字节预算。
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
  summarizeToolArgs,
  toolDetailLimit,
  trimProgressToBytes,
} from "../src/feishu/progress-note.ts";
import { buildCardKitCardJson } from "../src/feishu/card-builder.ts";

/** 固定起点，避免测试依赖真实时间 */
const T0 = 1_700_000_000_000;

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
  const t = new ProgressTracker();
  t.start("c1", "bash", { command: `${"a".repeat(80)}${"b".repeat(80)}` }, T0);
  const text = t.preview(T0 + 1000).body;
  // 行内代码不折行，长命令会被中部省略吃掉关键参数；超过 60 字改代码块后能看全
  assert.equal(text.includes("b".repeat(70)), true);
  assert.match(text, /🟡.*1\.00s.*⏳.*bash/);
  assert.match(text, /```/);
  // 一行摘要（detail）仍按 60 字收，供收尾卡面板标题用
  const detail = formatProgressLine(t.stepDetails(T0 + 1000)[0]);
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

test("耗时统一两位小数，超过 60 秒也可直接按秒定位", () => {
  assert.equal(formatDuration(13888), "13.89s");
  assert.equal(formatDuration(2001), "2.00s");
  assert.equal(formatDuration(65000), "65.00s");
});

test("状态符号优先级：中断 > 进行中 > 失败 > 成功", () => {
  const base = { toolName: "bash", args: "", summary: "test", ms: 4000, ok: true, running: false, aborted: false };
  assert.match(formatProgressLine(base), /✅/);
  assert.match(formatProgressLine({ ...base, ok: false }), /❌/);
  assert.match(formatProgressLine({ ...base, running: true, ok: false }), /⏳/);
  assert.match(formatProgressLine({ ...base, running: true, aborted: true, ok: false }), /⛔/);
});

test("清单行用 markdown：工具名加粗 + 命令走行内代码", () => {
  const line = formatProgressLine({
    toolName: "bash", args: "", summary: 'rg -n "*foo*" src/',
    ms: 1200, running: false, ok: true, aborted: false,
  });
  assert.equal(line, '🟡 **1.20s** · ✅ **bash**  `rg -n "*foo*" src/`');
});

test("inlineCode 把 markdown 特殊字符隔离在代码段里", () => {
  // 不包代码段的话 *foo* 会被渲染成斜体、_bar_ 会变斜体，命令看不出来
  assert.equal(inlineCode('rg -n "*foo*" src/'), '`rg -n "*foo*" src/`');
  assert.equal(inlineCode(""), "");
});

test("命令自带反引号时用双反引号包裹，代码段不被提前闭合", () => {
  assert.equal(inlineCode("echo `date`"), "`` echo `date` ``");
});

test("同一 id 重报只算一步，未知结束事件不插入记录，实测耗时的首次结果生效", () => {
  const t = new ProgressTracker();
  t.start("c1", "bash", { command: "npm test" }, T0);
  t.start("c1", "bash", { command: "不重复记录" }, T0 + 500);
  t.end("ghost", false, T0 + 3000);
  t.end("c1", true, T0 + 1200);
  t.end("c1", false, T0 + 20000);
  assert.equal(t.size, 1);
  const preview = t.preview();
  assert.equal(preview.title, "已执行 1 步 · 1 条慢调用");
  assert.match(preview.body, /1\.20s.*✅.*npm test/);
  assert.doesNotMatch(preview.body, /重复|ghost/);
});

test("运行中到 1 秒才出现，中断时对未结束项定格；快项不带参数输出", () => {
  const t = new ProgressTracker();
  t.start("c1", "read", { path: "file" }, T0);
  assert.equal(t.preview(T0 + 999).body, "");
  assert.match(t.preview(T0 + 1000).body, /⏳.*file/);
  t.start("c2", "bash", { command: "fast" }, T0 + 1400);
  assert.equal(t.abortAll(T0 + 1500), 2);
  assert.equal(t.abortAll(T0 + 2000), 0);
  t.attachOutput("c2", "不要公开");
  const snap = t.preview(T0 + 50000);
  assert.match(snap.body, /1\.50s.*⛔.*已中断/);
  assert.doesNotMatch(snap.body, /fast|⏳/);
  assert.doesNotMatch(JSON.stringify(t.stepDetails()), /fast|不要公开/);
});

test("入参换行保留，超长出参有截断提示；空输出和未知 id 忽略", () => {
  const t = new ProgressTracker();
  t.start("a", "bash", { command: "npm test\nexit" }, T0);
  t.end("a", true, T0 + 1500);
  t.attachOutput("ghost", "no");
  t.attachOutput("a", "   ");
  assert.equal(t.stepDetails()[0].output, undefined);
  t.attachOutput("a", "字".repeat(3000));
  const [step] = t.stepDetails();
  assert.equal(step.args, "npm test\nexit");
  assert.equal(step.ms, 1500);
  assert.match(step.output!, /已截断/);
  assert.ok(step.output!.length < 1300);
  assert.equal(t.size, 1);
});

test("运行面板有内容才插入，固定 ID、顺序、默认折叠、内部 markdown 与停止可用", () => {
  const input = { status: "running" as const, key: "k", streaming: true, body: "正文" };
  for (const progress of ["", "   ", undefined]) {
    assert.deepEqual(idsOf(buildCardKitCardJson({ ...input, progress })), ["content"]);
  }
  const card: any = buildCardKitCardJson({ ...input, progressTitle: "1 条慢调用", progress: "npm test" });
  assert.deepEqual(idsOf(card), ["progress_panel", "content"]);
  const panel = card.body.elements[0];
  assert.equal(panel.tag, "collapsible_panel");
  assert.equal(panel.expanded, false);
  assert.equal(panel.header.title.content, "1 条慢调用");
  assert.equal(panel.elements[0].element_id, "progress");
  assert.equal(panel.elements[0].content, "npm test");
  assert.equal(card.body.elements.at(-1).element_id, "stop");
});

test("运行预览保留最慢六条完整代码块；工具自带围栏不能截断卡片", () => {
  const t = new ProgressTracker();
  for (let i = 0; i < 100; i++) {
    t.start(`c${i}`, "bash", { command: `cmd-${i} \n\x60\x60\x60\n${"🚀".repeat(1000)}` }, T0);
    t.end(`c${i}`, true, T0 + 100000 - i * 1000);
    t.attachOutput(`c${i}`, "输出\n```\n" + "字".repeat(1500));
  }
  const { title, body } = t.preview();
  assert.match(title, /100 条慢调用.*6 条/);
  assert.ok(byteLength(body) <= 8192);
  assert.equal(body.match(/^```$/gm)?.length, 24);
  assert.deepEqual(body.match(/cmd-\d+/g), [0, 1, 2, 3, 4, 5].map(i => `cmd-${i}`));
  assert.equal(body.includes("�"), false);
});

test("字节预算不足保留最慢的开头，UTF-8 不切坏中英文和表情，空输入不占位", () => {
  const text = "最慢🔴\n次慢\n末尾";
  assert.equal(trimProgressToBytes(text, 100), text);
  assert.equal(trimProgressToBytes("", 5), "");
  assert.equal(trimProgressToBytes(text, 10), "最慢…");
  for (let budget = 0; budget <= 40; budget++) {
    const out = trimProgressToBytes(text, budget);
    assert.ok(byteLength(out) <= budget);
    assert.doesNotMatch(out, /�/);
  }
});
