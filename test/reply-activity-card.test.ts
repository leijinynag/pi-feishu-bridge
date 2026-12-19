/** 断言发送给 CardKit 的实际 JSON、更新目标和大小；所有网络都由内存替身接管。 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ReplyCard } from "../src/feishu/reply-card.ts";
import { ReplyActivity } from "../src/adapters/pi/reply-activity.ts";
import { describeSubagentStatus } from "../src/feishu/subagent-status.ts";
import { ElementTextChannel, ProgressChannel } from "../src/feishu/progress-channel.ts";
import { OVERSIZE_PROGRESS_BYTES } from "../src/feishu/progress-note.ts";
import { getRuntimeSource, setRuntimeSource } from "../src/feishu/config.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

async function open(t: TestContext, progressMode: "steps" | "off" = "steps") {
  const previous = getRuntimeSource();
  const configPath = join(process.env.FEISHU_DATA_DIR!, "activity-test.json");
  writeFileSync(configPath, JSON.stringify({ appId: "test", appSecret: "fake" }));
  setRuntimeSource({ ...previous, envPrefix: "ACTIVITY_TEST", configPath });
  t.after(() => setRuntimeSource(previous));
  const calls: { path: string; method?: string; data: any }[] = [];
  let seq = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method, data: JSON.parse(String(init.body)) });
    if (path.endsWith("/internal")) return Response.json({ code: 0, tenant_access_token: "fake", expire: 7200 });
    if (path.endsWith("/cards")) return Response.json({ code: 0, data: { card_id: `card-${++seq}` } });
    if (path.endsWith("/reply")) return Response.json({ code: 0, data: { message_id: `out-${seq}` } });
    return Response.json({ code: 0 });
  });
  const card = new ReplyCard("group:demo", "incoming", {
    replyCard: async () => "static", updateCard: async () => {},
  }, { enabled: true, progressMode, pushIntervalMs: 60000 });
  const activity = new ReplyActivity();
  const stream = () => (card as any).cardkit;
  await card.start();
  await stream().startImmediately();
  t.after(async () => { await card.finish("stopped"); });
  card.setSubagentStatusSource(() => activity.render());
  function step(i: number, command: string) {
    for (const type of ["tool_execution_start", "tool_execution_end"]) {
      const ev = { type, toolName: "bash", toolCallId: `tool-${i}`, args: { command }, result: { content: `result-${i}` } };
      activity.observe(ev, false);
      card.updateFromEvent(ev);
    }
  }
  const texts = (name: string) => calls.filter(c => c.path.endsWith(`/elements/${name}/content`)).map(c => c.data.content as string);
  const created = () => JSON.parse(calls.filter(c => c.path.endsWith("/cards")).at(-1)!.data.data);
  const final = () => JSON.parse(calls.filter(c => c.path.endsWith(`/cards/card-${seq}`)).at(-1)!.data.card.data);
  return { card, calls, activity, step, texts, created, final, ready: () => stream().startImmediately(), tick: () => stream().tick() };
}

test("流式主卡仅一个默认折叠面板，顶部状态在第 12 → 58 步继续更新，正文和停止按钮仍可见", async t => {
  const h = await open(t);
  const elements = h.created().body.elements;
  assert.deepEqual(elements.map((e: any) => e.element_id), ["subagents", "progress_panel", "content", "stop"]);
  assert.equal(elements[1].tag, "collapsible_panel");
  assert.equal(elements[1].expanded, false);
  assert.equal(elements[1].header.title.content, "查看执行过程");
  assert.equal(elements[1].elements[0].element_id, "progress");
  assert.equal(elements[3].tag, "button");
  await h.tick();
  assert.match(h.texts("subagents").at(-1)!, /子代理未派发/);
  for (let i = 1; i <= 58; i++) {
    h.step(i, `echo ${i}`);
    if (i === 12 || i === 58) await h.tick();
  }
  assert.match(h.texts("subagents").at(-2)!, /已执行 12 步/);
  assert.match(h.texts("subagents").at(-1)!, /已执行 58 步/);
  assert.match(h.texts("progress").at(-1)!, /echo 58/);
  assert.equal(h.calls.filter(c => c.path.endsWith("/elements") && c.method === "POST").length, 0);
  await h.card.completeWithAnswer("结论");
  const done = h.final();
  assert.doesNotMatch(JSON.stringify(done), /主会话执行中|子代理未派发/);
  const detail = done.body.elements.find((e: any) => e.tag === "collapsible_panel");
  assert.equal(detail.expanded, false);
  assert.match(detail.header.title.content, /共 58 步/);
  assert.match(JSON.stringify(detail), /入参.*出参/);
  assert.ok(Buffer.byteLength(JSON.stringify(done)) < 30 * 1024);
});

test("折叠步骤超出预算只保留完整步骤，最新命令仍可读，状态栏按真实总数计步", async t => {
  const h = await open(t);
  for (let i = 1; i <= 80; i++) h.step(i, `cmd-${i} ${"中文".repeat(120)}\n下一行`);
  await h.tick();
  const text = h.texts("progress").at(-1)!;
  assert.ok(Buffer.byteLength(text) <= OVERSIZE_PROGRESS_BYTES);
  assert.match(text, /未展示|省略/);
  assert.match(text, /cmd-80/);
  assert.match(text.split("\n")[1], /✅ \*\*bash\*\*/);
  assert.equal((text.match(/^```$/gm) ?? []).length % 2, 0);
  assert.match(h.texts("subagents").at(-1)!, /已执行 80 步/);
  await h.card.finish("stopped");
  assert.doesNotMatch(JSON.stringify(h.final()), /主会话执行中/);
});

test("不展示执行过程也能看人数；暂停时不定格运行中，续段继续显示，出错终态清除", async t => {
  const h = await open(t, "off");
  h.step(1, "不应公开");
  h.activity.setAgents(describeSubagentStatus({ active: [{ id: "a", agent: "角色甲", state: "running" }],
    activeCount: 1, totalRuns: 1, hasFailure: false }, { phase: "active" }));
  await h.tick();
  assert.match(h.texts("subagents").at(-1)!, /1 个运行中\n.*已执行 1 步/);
  assert.equal(h.texts("progress").length, 0);
  assert.doesNotMatch(JSON.stringify(h.calls), /角色甲|不应公开|progress_panel/);
  await h.card.pauseForAsk();
  assert.doesNotMatch(JSON.stringify(h.final()), /主会话执行中|1 个运行中/);
  await h.card.resume();
  await h.ready();
  assert.match(h.created().body.elements[0].content, /1 个运行中/);
  await h.card.finish("failed", "出错了");
  assert.doesNotMatch(JSON.stringify(h.final()), /主会话执行中|1 个运行中/);
});

function channelDeps() {
  let seq = 0;
  return { enabled: true, collapsed: false, baseUrl: () => "https://example.invalid", cardId: () => "fake",
    nextSequence: () => ++seq, getToken: async () => "fake" };
}

test("HTTP 200 业务拒绝不能记成成功；限速重试后相同状态不重复发", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  const attempts = new Map<string, number>();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const attempt = (attempts.get(url) ?? 0) + 1;
    attempts.set(url, attempt);
    return Response.json({ code: attempt === 1 ? 99991400 : 0 });
  });
  const banner = new ElementTextChannel(channelDeps(), "subagents");
  banner.setSource(() => "1 个运行中");
  const list = new ProgressChannel(channelDeps());
  list.setSource(() => ({ title: "", body: "执行记录" }));
  for (const channel of [banner, list]) {
    await channel.tick();
    await channel.tick();
    assert.equal([...attempts.values()].at(-1), 1);
    t.mock.timers.tick(1000);
    await channel.tick();
    await channel.tick();
    assert.equal([...attempts.values()].at(-1), 2);
  }
  assert.equal(attempts.size, 2);
});

test("慢请求期间不并发重播；收尾等在途请求后清掉横幅", async t => {
  const contents: string[] = [];
  const reply = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    contents.push(JSON.parse(String(init.body)).content);
    await reply.promise;
    return Response.json({ code: 0 });
  });
  const channel = new ElementTextChannel(channelDeps(), "subagents");
  let status = "等待中";
  channel.setSource(() => status);
  const first = channel.tick();
  status = "继续执行";
  const second = channel.tick();
  status = "";
  const closing = channel.flush();
  reply.resolve();
  await Promise.all([first, second, closing]);
  await channel.flush();
  assert.deepEqual(contents, ["等待中", " "]);
});
