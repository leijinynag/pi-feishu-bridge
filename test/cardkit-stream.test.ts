import test from "node:test";
import assert from "node:assert/strict";
import { CardKitStream } from "../src/feishu/cardkit-stream.ts";

test("CardKit creates a reply-in-progress card before the first text delta", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });

    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "token", expire: 7200 }));
    }
    if (url.endsWith("/cardkit/v1/cards")) {
      return new Response(JSON.stringify({ code: 0, data: { card_id: "card-1" } }));
    }
    if (url.endsWith("/messages/incoming-1/reply")) {
      return new Response(JSON.stringify({ code: 0, data: { message_id: "outgoing-1" } }));
    }
    if (url.endsWith("/card-1/settings")) {
      return new Response(JSON.stringify({ code: 0 }));
    }
    if (url.endsWith("/cardkit/v1/cards/card-1")) {
      return new Response(JSON.stringify({ code: 0 }));
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const stream = new CardKitStream(
      "app-id",
      "app-secret",
      "feishu",
      "incoming-1",
      async () => {},
      { conversationKey: "p2p:user", runId: "run-1" },
    );

    await stream.startImmediately();

    assert.equal(calls.length, 3);
    assert.match(calls[0].url, /tenant_access_token\/internal$/);
    assert.match(calls[1].url, /cardkit\/v1\/cards$/);
    assert.match(calls[2].url, /messages\/incoming-1\/reply$/);

    const createPayload = JSON.parse(String(calls[1].init?.body));
    const waitingCard = JSON.parse(createPayload.data);
    assert.equal(waitingCard.header.title.content, "回复中");
    assert.equal(waitingCard.body.elements[0].content, "正在回复…");

    await stream.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("CardKit 正文里的本地图片上传后就地内联成 image_key", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "bridge-cardkit-inline-"));
  const png = join(dir, "shot.png");
  writeFileSync(png, "png-bytes");

  const originalFetch = globalThis.fetch;
  const puts: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "token", expire: 7200 }));
    }
    if (url.endsWith("/cardkit/v1/cards")) {
      return new Response(JSON.stringify({ code: 0, data: { card_id: "card-2" } }));
    }
    if (url.endsWith("/messages/incoming-2/reply")) {
      return new Response(JSON.stringify({ code: 0, data: { message_id: "outgoing-2" } }));
    }
    if (url.endsWith("/cardkit/v1/cards/card-2/settings")) {
      return new Response(JSON.stringify({ code: 0 }));
    }
    if (url.endsWith("/cardkit/v1/cards/card-2")) {
      if (method === "PUT") puts.push(String(init?.body));
      return new Response(JSON.stringify({ code: 0 }));
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  try {
    const stream = new CardKitStream(
      "app-id",
      "app-secret",
      "feishu",
      "incoming-2",
      async () => {},
      {
        conversationKey: "p2p:user",
        runId: "run-2",
        cwd: dir,
        imageUploader: async () => "img_key_inline",
      },
    );

    await stream.startImmediately();
    stream.append(`截图：\n![设计稿](${png})`);
    // 上传是 fire-and-forget：等下一个 tick 让缓存落成 ok
    await new Promise<void>((resolve) => setImmediate(resolve));
    await stream.close(`截图：\n![设计稿](${png})`);

    assert.deepEqual(stream.inlinedImagePaths, [png]);
    assert.equal(puts.length > 0, true);
    // 正文里出现的是 image_key 形式的图片语法，不是本地路径
    assert.equal(puts.some((body) => body.includes("![设计稿](img_key_inline)")), true);
    assert.equal(puts.some((body) => body.includes(png)), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
