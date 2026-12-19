/** 飞书允许 HTTP 200 + 非零业务码；用真实请求结构验证节流、续流与同卡降级。 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { CardKitStream, type CardKitStreamOptions } from "../src/feishu/cardkit-stream.ts";
import { resolveStreamOptions } from "../src/feishu/reply-card-options.ts";

type Call = { path: string; method: string; data: any };
const body = "/elements/content/content";
const status = "/elements/subagents/content";
const progress = "/elements/progress/content";
const title = "/elements/progress_panel";
const settings = "/settings";
const whole = "";
const opened = (c: Call) => c.path === settings && JSON.parse(c.data.settings).config.streaming_mode;

async function start(t: TestContext, respond: (c: Call) => number | Response | Promise<number> = () => 0,
                     options: CardKitStreamOptions = {}) {
  const calls: Call[] = [];
  let sent = 0, created = 0, fallback = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/internal")) return Response.json({ code: 0, tenant_access_token: "fake", expire: 7200 });
    if (pathname.endsWith("/cards")) {
      created++;
      return Response.json({ code: 0, data: { card_id: "same" } });
    }
    if (pathname.includes("/messages")) {
      sent++;
      return Response.json({ code: 0, data: { message_id: "original" } });
    }
    const path = pathname.replace(/^\/open-apis\/cardkit\/v1\/cards\/same/, "");
    const call = { path, method: init.method!, data: JSON.parse(String(init.body)) };
    calls.push(call);
    const result = await respond(call);
    return result instanceof Response ? result : Response.json({ code: result });
  });
  const stream = new CardKitStream("demo", "fake", "feishu", "incoming", async () => { fallback++; }, {
    conversationKey: "group:chat", runId: "r1", subagentsEnabled: true, ...options,
  });
  const live = { step: 44 };
  stream.setSubagentsSource(() => `运行 2 人 · 已执行 ${live.step} 步`);
  stream.setProgressSource(() => ({ title: "已执行 1 步 · 1 条慢调用", body: "初始命令" }));
  await stream.startImmediately();
  // 建卡已确认初始预览，模拟首轮刷新时正文和标题都变更，覆盖各个更新通道的关流恢复。
  stream.setProgressSource(() => ({ title: "1 条慢调用", body: `命令 ${live.step}` }));
  const tick = () => (stream as any).tick() as Promise<void>;
  const cards = () => calls.filter(c => c.path === whole).map(c => JSON.parse(c.data.card.data));
  const count = (path: string) => calls.filter(c => c.path === path).length;
  function check() {
    assert.deepEqual([created, sent, fallback], [1, 1, 0]);
    assert.equal(new Set(calls.map(c => c.data.uuid)).size, calls.length);
    for (const [i, c] of calls.entries()) {
      assert.ok(c.data.sequence > (calls[i - 1]?.data.sequence ?? 0));
      assert.ok(c.data.uuid && c.data.uuid.length <= 50);
      assert.equal(c.method, c.path === settings || c.path === title ? "PATCH" : "PUT");
    }
  }
  return { calls, live, stream, tick, cards, count, check };
}

for (const [element, code] of [[body, 300309], [status, 200850], [progress, 300309], [title, 200850]] as const) {
  test(`${element} 收到 ${code}：只开一次，重取在途变化，补齐正文、人数、步骤和标题`, async t => {
    let expired = true;
    const h = await start(t, call => {
      if (call.path === element && expired) { expired = false; return code; }
      if (opened(call)) {
        h.live.step = 120;
        h.stream.append("最新结论");
      }
      return 0;
    });
    h.stream.append("第一段");
    await h.tick();
    assert.equal(h.calls.filter(opened).length, 1);
    const replay = h.calls.slice(h.calls.findIndex(opened) + 1);
    assert.deepEqual(replay.map(c => c.path), [body, status, progress, title]);
    assert.deepEqual(replay.slice(0, 3).map(c => c.data.content), ["第一段最新结论", "运行 2 人 · 已执行 120 步", "命令 120"]);
    assert.equal(JSON.parse(replay[3].data.partial_element).header.title.content, "1 条慢调用");
    const before = h.calls.length;
    await h.tick();
    assert.equal(h.calls.length, before, "确认后的内容不重发");
    await h.stream.close();
    assert.equal(h.calls.filter(opened).length, 1);
    assert.equal(h.cards().at(-1).config.streaming_mode, false);
    h.check();
  });
}

test("同卡再过十分钟还能再次恢复，不因第一次成功永久禁止续流", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let expired = false;
  const h = await start(t, call => {
    if (expired && call.path === status) { expired = false; return 300309; }
    return 0;
  });
  h.stream.append("未变化的正文");
  await h.tick();
  for (let round = 1; round <= 2; round++) {
    expired = true;
    t.mock.timers.tick(601_000);
    h.live.step++;
    await h.tick();
    assert.equal(h.calls.filter(opened).length, round);
    assert.equal(h.count(body), round + 1);
  }
  await h.stream.close();
  h.check();
});

for (const failure of ["业务拒绝", "网络失败", "HTTP 失败", "补发仍关闭", "补发失败"]) {
  test(`恢复${failure}：原卡普通更新，保留停止按钮、最新状态、折叠清单及暂停/已选终态`, async t => {
    let attempts = 0;
    const h = await start(t, call => {
      if (call.path === body) return ++attempts === 1 || failure !== "补发失败" ? 300309 : 300317;
      if (!opened(call)) return 0;
      if (failure === "业务拒绝") return 200810;
      if (failure === "网络失败") throw new Error("无网络");
      if (failure === "HTTP 失败") return Response.json({ code: 0 }, { status: 503 });
      return 0;
    });
    h.stream.append("初始正文");
    await h.tick();
    assert.equal(h.cards().length, 1);
    await h.tick();
    assert.equal(h.cards().length, 1, "普通更新不重复发送相同内容");
    h.live.step = 121;
    h.stream.append("、新段落");
    await h.tick();
    assert.equal(h.cards().length, 2);
    const card = h.cards()[1];
    assert.equal(card.config.streaming_mode, false);
    assert.equal(card.header.title.content, "回复中");
    const [banner, panel, text, stop] = card.body.elements;
    assert.match(banner.content, /运行 2 人 · 已执行 121 步/);
    assert.equal(panel.expanded, false);
    assert.equal(panel.elements[0].content, "命令 121");
    assert.equal(text.content, "初始正文、新段落");
    assert.equal(stop.behaviors[0].value.runId, "r1");
    assert.equal(stop.behaviors[0].value.key, "group:chat");
    await h.stream.close(undefined, "paused");
    await h.stream.updateFinal("answered");
    assert.equal(h.cards()[2].header.title.content, "等你选择");
    assert.equal(h.cards()[3].header.title.content, "已选择");
    assert.equal(h.calls.filter(opened).length, 1);
    assert.equal(attempts, failure.startsWith("补发") ? 2 : 1);
    h.check();
  });
}

test("普通更新失败限次重试，变更后恢复；大段中文和 JSON 转义不能撑爆 30KB", async t => {
  let reject = true;
  const h = await start(t, call => call.path === body ? 300309 : opened(call) || (call.path === whole && reject) ? 200810 : 0);
  h.stream.append("长正文\n\"😀".repeat(8000) + "最新尾部");
  for (let i = 0; i < 8; i++) await h.tick();
  assert.equal(h.count(whole), 3, "同一失败快照合计最多三次");
  reject = false;
  h.live.step++;
  await h.tick();
  await h.tick();
  assert.equal(h.count(whole), 4);
  for (const card of h.cards()) {
    assert.ok(Buffer.byteLength(JSON.stringify(card)) < 30 * 1024);
    assert.match(JSON.stringify(card), /最新尾部/);
    assert.equal(card.body.elements.at(-1).element_id, "stop");
  }
  assert.match(JSON.stringify(h.cards().at(-1)), /已执行 45 步/);
  await h.stream.close();
  h.check();
});

test("普通业务拒绝、非 JSON 及 HTTP 异常不重开、不误记正文为成功", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const failures = [300317, 200810, new Response("bad"), Response.json({ code: 0 }, { status: 503 })];
  const h = await start(t, call => call.path === body ? failures.shift() ?? 0 : 0);
  h.stream.append("相同正文");
  for (let i = 0; i < 6; i++) {
    await h.tick();
    t.mock.timers.tick(30_000);
  }
  assert.equal(h.count(body), 5);
  assert.equal(h.count(settings), 0);
  assert.equal(h.count(whole), 0);
  await h.stream.close();
  h.check();
});

test("30 秒内只攒字，边界只推最新一批；暂停立即定格且不再刷新", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 10_000 });
  const h = await start(t);
  h.stream.append("一");
  t.mock.timers.tick(29_999);
  await settle();
  assert.equal(h.calls.length, 0);
  h.stream.append("二");
  h.live.step++;
  t.mock.timers.tick(1);
  await settle();
  assert.equal(h.count(body), 1);
  assert.equal(h.calls[0].data.content, "一二");
  assert.equal(h.count(status), 1);
  assert.equal(h.count(progress), 1);
  h.live.step++;
  t.mock.timers.tick(29_999);
  await settle();
  assert.equal(h.count(status), 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(h.count(status), 2);
  assert.equal(h.count(body), 1);
  h.stream.append("三");
  await h.stream.close(undefined, "paused");
  const total = h.calls.length;
  t.mock.timers.tick(90_000);
  await settle();
  assert.equal(h.calls.length, total);
  assert.match(JSON.stringify(h.cards().at(-1)), /一二三/);
  h.check();
});

test("缺省和旧的高频配置均为 30 秒，较长自定义周期保留", () => {
  assert.equal(resolveStreamOptions().pushIntervalMs, 30_000);
  for (const n of [1, 120, NaN, 2 ** 31]) assert.equal(resolveStreamOptions({ pushIntervalMs: n }).pushIntervalMs, 30_000);
  assert.equal(resolveStreamOptions({ pushIntervalMs: 60_000 }).pushIntervalMs, 60_000);
});

test("重开在途时多轮刷新合并，暂停优先，不补播旧状态或覆盖终态", async t => {
  const gate = Promise.withResolvers<number>();
  const h = await start(t, c => opened(c) ? gate.promise : c.path === status ? 300309 : 0);
  const refreshing = h.tick();
  await settle();
  const next = h.tick();
  await settle();
  const paused = h.stream.close("等待选择", "paused");
  await settle();
  assert.equal(h.count(whole), 0, "暂停要等在途写入完成");
  gate.resolve(0);
  await Promise.all([refreshing, next, paused]);
  assert.equal(h.calls.filter(opened).length, 1);
  assert.equal(h.count(status), 1);
  assert.equal(h.count(whole), 1);
  assert.equal(h.calls.at(-1)?.path, whole);
  assert.equal(h.cards()[0].header.title.content, "等你选择");
  h.check();
});

test("关流时才发现已过期：不再开启流式，直接更新终态", async t => {
  const h = await start(t, c => c.path === body ? 300309 : 0);
  await h.stream.close("完成回复", "done");
  assert.equal(h.calls.filter(opened).length, 0);
  assert.equal(h.count(status), 0);
  assert.equal(h.count(whole), 1);
  assert.match(JSON.stringify(h.cards()[0]), /完成回复/);
  h.check();
});

test("两卡并行：甲卡重开等待、降级期间，乙卡按原周期独立更新，不串内容", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000 });
  const gate = Promise.withResolvers<number>();
  const calls: Call[] = [];
  let created = 0, sent = 0, fallback = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/internal")) return Response.json({ code: 0, tenant_access_token: "test", expire: 7200 });
    if (pathname.endsWith("/cards")) return Response.json({ code: 0, data: { card_id: `c${++created}` } });
    if (pathname.includes("/messages")) return Response.json({ code: 0, data: { message_id: `m${++sent}` } });
    const path = pathname.split("/cards/")[1];
    calls.push({ path, method: init.method!, data: JSON.parse(String(init.body)) });
    if (path === `c1${body}`) return Response.json({ code: 300309 });
    return Response.json({ code: path === `c1${settings}` ? await gate.promise : 0 });
  });
  const [a, b] = ["甲", "乙"].map(key => new CardKitStream("demo", "test", "feishu", key,
    async () => { fallback++; }, { conversationKey: key, runId: key }));
  await a.startImmediately();
  await b.startImmediately();
  for (let n = 1; n <= 3; n++) {
    a.append(`甲${n}`);
    b.append(`乙${n}`);
    t.mock.timers.tick(30_000);
    await settle();
    if (n === 2) {
      assert.deepEqual(calls.filter(c => c.path.startsWith("c1")).map(c => c.path), [`c1${body}`, `c1${settings}`]);
      gate.resolve(200810);
      await settle();
    }
  }
  assert.deepEqual(calls.filter(c => c.path.startsWith("c2")).map(c => c.data.content), ["乙1", "乙1乙2", "乙1乙2乙3"]);
  const ordinary = calls.filter(c => c.path === "c1").map(c => JSON.parse(c.data.card.data));
  assert.deepEqual(ordinary.map(c => c.body.elements[0].content), ["甲1甲2", "甲1甲2甲3"]);
  await Promise.all([a.close(), b.close()]);
  assert.deepEqual([created, sent, fallback], [2, 2, 0]);
  for (const c of calls) assert.doesNotMatch(JSON.stringify(c.data), c.path.startsWith("c1") ? /乙/ : /甲/);
});
