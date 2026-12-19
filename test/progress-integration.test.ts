/**
 * 过程清单的接入层单测：卡片推送通道 + 中断兜底。
 *
 * 与 progress-note.test.ts 的分工：
 * - progress-note.test.ts：清单状态机与渲染（纯函数）
 * - 本文件：清单怎么落到卡片元件上、以及用户按停止后清单会不会留残影
 */
import test from "node:test";
import assert from "node:assert/strict";
import { CardKitStream } from "../src/feishu/cardkit-stream.ts";
import { ReplyCard } from "../src/feishu/reply-card.ts";

type FetchCall = { url: string; init?: RequestInit };

/**
 * 最小飞书 API stub：只认桥接会调的几条路径。
 * finalCardFails = true 时让「全量更新卡片」返回 200860（卡片体积超限）。
 */
function stubFetch(calls: FetchCall[], opts?: { finalCardFails?: boolean }) {
  return async (input: unknown, init?: RequestInit) => {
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
    if (url.endsWith("/card-1/settings")) {
      return new Response(JSON.stringify({ code: 0 }));
    }
    // 整卡全量更新（收尾改标题）—— 超限就报 200860
    if (url.endsWith("/cardkit/v1/cards/card-1") && init?.method === "PUT") {
      return opts?.finalCardFails
        ? new Response(JSON.stringify({ code: 200860, msg: "card size exceed" }))
        : new Response(JSON.stringify({ code: 0 }));
    }
    if (url.includes("/cardkit/v1/cards/card-1")) {
      return new Response(JSON.stringify({ code: 0 }));
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
}

/** 取「发给用户的消息」正文（排除建卡那条 CardKit 引用） */
function fallbackCardBodies(calls: FetchCall[]): string[] {
  return calls
    .filter((c) => c.url.includes("/messages/") && c.init?.method === "POST")
    .map((c) => String(c.init?.body ?? ""))
    .filter((b) => b.includes("慢调用") || b.includes("正文见上一条"));
}

function elementIds(card: any): string[] {
  return (card?.body?.elements ?? [])
    .filter((e: any) => e.tag !== "button")
    .map((e: any) => e.element_id)
    .filter(Boolean);
}

test("续段已有慢调用时建卡带一个折叠面板，且排在正文之前", async () => {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = stubFetch(calls) as typeof fetch;
  try {
    const stream = new CardKitStream("app", "secret", "feishu", "incoming-1", async () => {}, {
      conversationKey: "p2p:u",
      runId: "r1",
    });
    stream.setProgressSource(() => ({ title: "已执行 1 步 · 1 条慢调用", body: "🟡 1.20s · ✅ bash" }));
    await stream.startImmediately();

    const createPayload = JSON.parse(String(calls[1].init?.body));
    const created = JSON.parse(createPayload.data);
    assert.deepEqual(elementIds(created), ["progress_panel", "content"]);
    // 默认收起，且内层仍是 progress（推送内容的 PUT 路径靠它）
    assert.equal(created.body.elements[0].expanded, false);
    assert.equal(created.body.elements[0].elements[0].element_id, "progress");
    await (stream as any).tick();
    assert.equal(calls.filter(c => c.url.includes("/elements")).length, 0, "续段快照已随首帧确认");
    await stream.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("没有慢调用则不建空面板，不为清单发送请求", async () => {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = stubFetch(calls) as typeof fetch;
  try {
    const stream = new CardKitStream("app", "secret", "feishu", "incoming-1", async () => {}, {
      conversationKey: "p2p:u",
      runId: "r1",
    });
    await stream.startImmediately();
    const createPayload = JSON.parse(String(calls[1].init?.body));
    assert.deepEqual(elementIds(JSON.parse(createPayload.data)), ["content"]);
    await (stream as any).tick();
    assert.equal(calls.filter(c => c.url.includes("/elements")).length, 0);
    await stream.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("清单单独走 elements/progress/content，且 sequence 与正文共享递增", async () => {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = stubFetch(calls) as typeof fetch;
  try {
    const stream = new CardKitStream("app", "secret", "feishu", "incoming-1", async () => {}, {
      conversationKey: "p2p:u",
      runId: "r1",
    });
    await stream.startImmediately();
    const snap = { title: "已执行 1 步 · 1 条慢调用", body: "🟡 1.20s · ✅ bash  npm test" };
    stream.setProgressSource(() => snap);
    const tick = () => (stream as any).tick();
    await tick();
    const changes = () => calls.filter(c => c.url.includes("/elements"));
    assert.equal(changes().length, 1);
    const add = changes()[0];
    assert.ok(add.url.endsWith("/card-1/elements"));
    assert.equal(add.init?.method, "POST");
    const added = JSON.parse(String(add.init?.body));
    assert.equal(added.type, "insert_before");
    assert.equal(added.target_element_id, "content");
    const [panel] = JSON.parse(added.elements);
    assert.equal(panel.header.title.content, snap.title);
    assert.equal(panel.elements[0].content, snap.body);
    assert.equal(panel.expanded, false);
    await tick();
    assert.equal(changes().length, 1, "已随插入写入，不再重复 PUT/PATCH");
    snap.body += "\\n🟡 1.10s · ✅ edit  a.ts";
    snap.title = "已执行 2 步 · 2 条慢调用";
    await tick();
    const [, put, patch] = changes();
    assert.equal(put.init?.method, "PUT");
    assert.ok(put.url.endsWith("/elements/progress/content"));
    assert.equal(JSON.parse(String(put.init?.body)).content, snap.body);
    assert.equal(patch.init?.method, "PATCH");
    assert.ok(patch.url.endsWith("/elements/progress_panel"));
    const patchBody = JSON.parse(String(patch.init?.body));
    assert.equal(JSON.parse(patchBody.partial_element).header.title.content, snap.title);
    // 运行中估算可能超过一秒，但 Pi 实测都很短；此时不能留一块空面板。
    snap.body = "";
    await tick();
    await tick();
    assert.equal(changes().length, 4);
    assert.equal(changes()[3].init?.method, "DELETE");
    assert.ok(changes()[3].url.endsWith("/elements/progress_panel"));
    snap.body = "🟡 1.10s · ✅ git";
    await tick();
    assert.equal(changes()[4].init?.method, "POST");
    const seqs = changes().map(c => JSON.parse(String(c.init?.body)).sequence);
    assert.ok(seqs.every((seq, i) => Number.isInteger(seq) && (!i || seq > seqs[i - 1])));
    await stream.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** 最小 transport：静态卡路径用不到真实网络 */
const stubTransport = {
  replyCard: async () => "m1",
  updateCard: async () => {},
};

test("用户按停止后清单不留 ⏳（abort 不发 tool_execution_end 的兜底）", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  const card = new ReplyCard("p2p:u1", "m0", stubTransport as any, {
    enabled: false,
  });
  card.updateFromEvent({
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "read",
    args: { path: "src/a.ts" },
  });
  card.updateFromEvent({ type: "tool_execution_end", toolCallId: "t1", durationMs: 1200, isError: false });
  // 这个工具永远收不到 end：session.abort() 不保证发出该事件
  card.updateFromEvent({
    type: "tool_execution_start",
    toolCallId: "t2",
    toolName: "bash",
    args: { command: "sleep 300" },
  });
  t.mock.timers.tick(1300);
  assert.match(card.progressText, /⏳ \*\*bash\*\*/);

  await card.finish("stopped");

  assert.match(card.progressText, /⛔ 已中断 \*\*bash\*\*/);
  assert.match(card.progressText, /已中断/);
  assert.doesNotMatch(card.progressText, /⏳/);
  assert.match(card.progressText, /✅ \*\*read\*\*/);
});

test("收尾后清单冻结，轮末残留事件不再改动执行记录", async () => {
  const card = new ReplyCard("p2p:u2", "m0", stubTransport as any, {
    enabled: false,
  });
  await card.finish("done");
  const frozen = card.progressText;
  card.updateFromEvent({
    type: "tool_execution_start",
    toolCallId: "late",
    toolName: "bash",
    args: { command: "echo late" },
  });
  card.updateFromEvent({ type: "tool_execution_end", toolCallId: "late", durationMs: 5000 });
  assert.equal(card.progressText, frozen);
});

test("不足一秒的已完成工具不渲染清单", async () => {
  const card = new ReplyCard("p2p:u3", "m0", stubTransport as any, {
    enabled: false,
  });
  card.updateFromEvent({
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "bash",
    args: { command: "npm test" },
  });
  card.updateFromEvent({ type: "tool_execution_end", toolCallId: "t1", durationMs: 999 });
  assert.equal(card.progressText, "");
});

test("收尾整卡超限（200860）时新发一条只带清单的卡，不丢执行记录", async () => {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = stubFetch(calls, { finalCardFails: true }) as typeof fetch;
  try {
    const stream = new CardKitStream("app", "secret", "feishu", "incoming-1", async () => {}, {
      conversationKey: "p2p:u",
      runId: "r1",
    });
    await stream.startImmediately();
    stream.setProgressSource(() => ({ title: "已执行 20 步 · 2 条慢调用", body: "✅ bash  npm test · 1.2s" }));
    stream.ensureFinal("很长的正文");
    await stream.close("很长的正文", "done");

    const bodies = fallbackCardBodies(calls);
    assert.equal(bodies.length, 1, "应当新发一条清单卡");
    assert.match(bodies[0], /已执行 20 步 · 2 条慢调用/);
    assert.match(bodies[0], /npm test/);
    assert.match(bodies[0], /正文见上一条/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("收尾成功时不发兜底卡（回归保护）", async () => {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = stubFetch(calls) as typeof fetch;
  try {
    const stream = new CardKitStream("app", "secret", "feishu", "incoming-1", async () => {}, {
      conversationKey: "p2p:u",
      runId: "r1",
    });
    await stream.startImmediately();
    stream.setProgressSource(() => ({ title: "已执行 20 步 · 2 条慢调用", body: "✅ bash  npm test · 1.2s" }));
    await stream.close("正文", "done");
    assert.deepEqual(fallbackCardBodies(calls), []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("超限但没有清单时不发兜底卡（不多刷消息）", async () => {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = stubFetch(calls, { finalCardFails: true }) as typeof fetch;
  try {
    const stream = new CardKitStream("app", "secret", "feishu", "incoming-1", async () => {}, {
      conversationKey: "p2p:u",
      runId: "r1",
    });
    await stream.startImmediately();
    stream.setProgressSource(() => ({ title: "已执行 20 步 · 2 条慢调用", body: "" }));
    await stream.close("正文", "done");
    assert.deepEqual(fallbackCardBodies(calls), []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
