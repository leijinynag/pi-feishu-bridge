/**
 * 每步一个折叠面板（运行中就画出来）的通道单测。
 *
 * 关键行为：
 * - 工具一开始跑就先插一个默认收起的面板（标题 ⏳），插在停止按钮之前
 * - 工具结束后 PUT 同一个 element_id 换成终态（✅/❌ + 耗时 + 出参全文）
 * - 撞上卡片体积（200860）/ 元件数（300305）上限时彻底停手并回调，让调用方退回 markdown
 */
import test from "node:test";
import assert from "node:assert/strict";
import { CardKitStream } from "../src/feishu/cardkit-stream.ts";
import { StepPanelsChannel } from "../src/feishu/progress-channel.ts";
import type { ProgressStepDetail } from "../src/feishu/progress-note.ts";

type FetchCall = { url: string; init?: RequestInit };

function stubFetch(calls: FetchCall[], opts?: { insertFails?: string }) {
  return async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t", expire: 7200 }));
    }
    if (url.includes("/cards/card-1/elements")) {
      if (opts?.insertFails) {
        return new Response(JSON.stringify({ code: Number(opts.insertFails), msg: "exceed" }));
      }
      return new Response(JSON.stringify({ code: 0 }));
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
}

function makeChannel(insertBefore: () => string | undefined, onDisabled?: (r: string) => void) {
  const calls: FetchCall[] = [];
  const channel = new StepPanelsChannel({
    enabled: true,
    collapsed: false,
    baseUrl: () => "https://open.feishu.cn",
    cardId: () => "card-1",
    getToken: async () => "t",
    nextSequence: () => 1,
    insertBefore,
    onDisabled,
  });
  return { channel, calls };
}

function step(over: Partial<ProgressStepDetail> = {}): ProgressStepDetail {
  return {
    toolName: "bash",
    ok: true,
    aborted: false,
    awaiting: false,
    running: true,
    ms: 0,
    summary: "npm test",
    args: "npm test -- --grep 慢",
    output: undefined,
    ...over,
  };
}

test("工具一开始跑就插面板：默认收起、element_id 固定、插在停止按钮之前", async () => {
  const originalFetch = globalThis.fetch;
  const { channel, calls } = makeChannel(() => "stop");
  globalThis.fetch = stubFetch(calls) as typeof fetch;
  try {
    const steps = [step()];
    channel.setSource(() => steps);
    await channel.tick();

    const insert = calls.find((c) => c.url.endsWith("/cards/card-1/elements"));
    assert.ok(insert, "应该发一次新增元件");
    assert.equal(insert.init?.method, "POST");
    const body = JSON.parse(String(insert.init?.body));
    assert.equal(body.type, "insert_before");
    assert.equal(body.target_element_id, "stop");

    const [panel] = JSON.parse(body.elements);
    assert.equal(panel.tag, "collapsible_panel");
    assert.equal(panel.element_id, "st_1");
    assert.equal(panel.expanded, false, "默认收起：只有一行摘要");
    assert.match(panel.header.title.content, /⏳/);
    assert.match(panel.header.title.content, /bash/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("工具结束后 PUT 同一个元件换成终态：✅ + 耗时 + 出参全文", async () => {
  const originalFetch = globalThis.fetch;
  const { channel, calls } = makeChannel(() => "stop");
  globalThis.fetch = stubFetch(calls) as typeof fetch;
  try {
    const steps = [step()];
    channel.setSource(() => steps);
    await channel.tick();
    calls.length = 0;

    steps[0] = step({ running: false, ok: true, ms: 1234, output: "3 passing\n1 failing" });
    await channel.tick();

    const put = calls.find((c) => c.url.includes("/elements/st_1"));
    assert.ok(put, "应该整块更新 st_1");
    assert.equal(put.init?.method, "PUT");
    const element = JSON.parse(JSON.parse(String(put.init?.body)).element);
    assert.equal(element.element_id, "st_1");
    assert.match(element.header.title.content, /✅/);
    assert.match(element.header.title.content, /1\.2s|1234/);
    const text = JSON.stringify(element.elements);
    assert.match(text, /npm test/);
    assert.match(text, /3 passing/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("已定格的面板不重复 PUT（每个 tick 都在跑）", async () => {
  const originalFetch = globalThis.fetch;
  const { channel, calls } = makeChannel(() => "stop");
  globalThis.fetch = stubFetch(calls) as typeof fetch;
  try {
    const steps = [step()];
    channel.setSource(() => steps);
    await channel.tick();
    steps[0] = step({ running: false, ms: 10 });
    await channel.tick();
    calls.length = 0;
    await channel.tick();
    await channel.tick();
    assert.equal(calls.length, 0, "没有变化就不该再发请求");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("卡片体积超限（200860）：停手并回调 onDisabled，后续不再发请求", async () => {
  const originalFetch = globalThis.fetch;
  const reasons: string[] = [];
  const { channel, calls } = makeChannel(() => "stop", (r) => reasons.push(r));
  globalThis.fetch = stubFetch(calls, { insertFails: "200860" }) as typeof fetch;
  try {
    const steps = [step()];
    channel.setSource(() => steps);
    await channel.tick();
    assert.deepEqual(reasons, ["over_limit"]);
    assert.equal(channel.enabled, false);

    calls.length = 0;
    await channel.tick();
    assert.equal(calls.length, 0, "禁用后不再刷接口");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("没插占位目标（停止按钮已不在）时退回追加到卡片末尾", async () => {
  const originalFetch = globalThis.fetch;
  const { channel, calls } = makeChannel(() => undefined);
  globalThis.fetch = stubFetch(calls) as typeof fetch;
  try {
    const steps = [step()];
    channel.setSource(() => steps);
    await channel.tick();
    const body = JSON.parse(String(calls[0].init?.body));
    assert.equal(body.type, "append");
    assert.equal(body.target_element_id, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("CardKitStream 打开 stepPanels 后，旧的毫秒配置也按 30 秒推送步骤面板", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t", expire: 7200 }));
    }
    if (url.endsWith("/cardkit/v1/cards")) {
      return new Response(JSON.stringify({ code: 0, data: { card_id: "card-1" } }));
    }
    if (url.endsWith("/messages/incoming-1/reply")) {
      return new Response(JSON.stringify({ code: 0, data: { message_id: "out-1" } }));
    }
    if (url.includes("/cardkit/v1/cards/card-1")) {
      return new Response(JSON.stringify({ code: 0 }));
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  try {
    const stream = new CardKitStream("a", "s", "feishu", "incoming-1", async () => {}, {
      conversationKey: "p2p:u",
      runId: "r1",
      stepPanels: true,
      pushIntervalMs: 30,
    });
    stream.setStepPanelsSource(() => [step()]);
    await stream.startImmediately();
    t.mock.timers.tick(29_999);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls.some(c => c.url.endsWith("/cards/card-1/elements")), false);
    t.mock.timers.tick(1);
    await new Promise<void>(resolve => setImmediate(resolve));

    const insert = calls.find((c) => c.url.endsWith("/cards/card-1/elements"));
    assert.ok(insert, "tick 应该新增一个步骤面板");
    const body = JSON.parse(String(insert.init?.body));
    assert.equal(body.type, "insert_before");
    assert.equal(body.target_element_id, "content", "插在正文之前：执行过程在上、正文在下");
    await stream.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("收尾卡要把执行过程带上（close 的 steps 不能丢）", async () => {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t", expire: 7200 }));
    }
    if (url.endsWith("/cardkit/v1/cards")) {
      return new Response(JSON.stringify({ code: 0, data: { card_id: "card-1" } }));
    }
    if (url.endsWith("/messages/incoming-1/reply")) {
      return new Response(JSON.stringify({ code: 0, data: { message_id: "out-1" } }));
    }
    if (url.includes("/cardkit/v1/cards/card-1")) {
      return new Response(JSON.stringify({ code: 0 }));
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  try {
    const stream = new CardKitStream("a", "s", "feishu", "incoming-1", async () => {}, {
      conversationKey: "p2p:u",
      runId: "r1",
      progressEnabled: true,
      progressCollapsed: false,
      stepPanels: true,
    });
    await stream.startImmediately();
    const steps = [step({ running: false, ok: true, ms: 42, output: "hi" })];
    await stream.close("最终回复", "done", "耗时 1s", steps);

    const put = calls.filter((c) => c.url.endsWith("/cards/card-1") && c.init?.method === "PUT").at(-1);
    assert.ok(put, "收尾要全量更新卡片");
    const wrapper = JSON.parse(String(put.init?.body));
    const parsed = JSON.parse(wrapper.card.data);
    const panels = parsed.body.elements.filter((e: any) => e.tag === "collapsible_panel");
    assert.equal(panels.length, 1, "终态卡上必须有「执行过程」外层面板");
    assert.match(panels[0].header.title.content, /执行过程（共 1 步）/);
    assert.equal(panels[0].expanded, false, "外层默认收起");
    assert.match(panels[0].elements[0].header.title.content, /bash/);
    assert.match(JSON.stringify(panels[0].elements), /hi/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("步骤超上限时：耗时长 + 体积大的入选，展示仍按时间序，落选的只留一行汇总", async () => {
  const { buildStepPanels } = await import("../src/feishu/card-builder.ts");
  const mk = (name: string, ms: number, output: string) => ({
    toolName: name,
    ok: true,
    aborted: false,
    awaiting: false,
    running: false,
    ms,
    summary: name,
    args: name,
    output,
  });
  // 8 步，最长的是第 6 步（9s），第 4 步体积最大（同名耗时）
  const steps = [
    mk("s1", 100, "a"),
    mk("s2", 200, "b"),
    mk("s3", 300, "c"),
    mk("s4", 5000, "x".repeat(700)),
    mk("s5", 500, "e"),
    mk("s6", 9000, "f"),
    mk("s7", 400, "g"),
    mk("s8", 50, "h"),
  ];
  const panels: any[] = buildStepPanels(steps, 1000);
  const titles = panels
    .filter((p) => p.tag === "collapsible_panel")
    .map((p) => p.header.title.content.match(/\*\*(s\d)\*\*/)![1]);
  assert.equal(titles.length, 6, "最多 6 个面板");
  assert.ok(titles.includes("s6"), "耗时最长的必须在");
  assert.ok(titles.includes("s4"), "耗时第二长、体积最大的必须在");
  // 时间序保持
  const idx = titles.map((t) => Number(t.slice(1)));
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b));
  const tail = panels.at(-1);
  assert.match(tail.content, /另有 2 步未显示/);
  assert.match(tail.content, /合计 150ms/);
});
