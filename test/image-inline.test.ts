/**
 * 卡片正文内联本地图片（TC-BRIDGE-INLINE-*）
 *
 * 覆盖四块：
 *   1. inlineLocalImages —— 纯同步改写：ok 换 image_key、pending/failed 降级、http 链接不动
 *   2. ensureInlineUploads —— 同一路径只传一次、超本轮上限的图不内联
 *   3. createImageUploader —— multipart 字段、失败降级、网络类错误重试
 *   4. flushLocalImages 的 skipPaths —— 已内联的图不再单发一遍
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createImageUploader,
  ensureInlineUploads,
  inlineLocalImages,
  type InlineImageUpload,
} from "../src/feishu/image-inline.ts";
import { MAX_LOCAL_IMAGES_PER_TURN, flushLocalImages } from "../src/feishu/image-send.ts";

/** 等一轮微任务 + 定时任务，让 fire-and-forget 的上传落地 */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "bridge-inline-"));
  const png = join(dir, "a.png");
  writeFileSync(png, "png-bytes");
  return { dir, png };
}

/** 假上传器：按调用序发 key，记录被传过哪些路径 */
function fakeUploader(keyPrefix = "k") {
  const calls: string[] = [];
  const upload: InlineImageUpload = async (filePath) => {
    calls.push(filePath);
    return `${keyPrefix}-${calls.length}`;
  };
  return { upload, calls };
}

test("TC-BRIDGE-INLINE-01 缓存 ok 时换成 ![alt](image_key)", async () => {
  const { dir, png } = makeWorkspace();
  const { upload } = fakeUploader();
  ensureInlineUploads(`看图：\n![示例](${png})`, dir, upload);
  await settle();

  const out = inlineLocalImages(`看图：\n![示例](${png})`, dir);
  assert.equal(out.text, "看图：\n![示例](k-1)");
  assert.deepEqual(out.inlined, [png]);
});

test("TC-BRIDGE-INLINE-02 alt 为空时 hover_text 回退文件名", async () => {
  const { dir, png } = makeWorkspace();
  const { upload } = fakeUploader();
  ensureInlineUploads(`![](${png})`, dir, upload);
  await settle();

  const out = inlineLocalImages(`![](${png})`, dir);
  assert.equal(out.text, "![a.png](k-1)");
});

test("TC-BRIDGE-INLINE-03 http(s) / data: 链接原样保留，不内联也不降级", () => {
  const text = [
    "![](https://example.com/a.png)",
    "![d](data:image/png;base64,AAAA)",
  ].join("\n");
  const out = inlineLocalImages(text, process.cwd());
  assert.equal(out.text, text);
  assert.deepEqual(out.inlined, []);
});

test("TC-BRIDGE-INLINE-04 上传 pending 时保持「（图片见下）」降级", () => {
  const { dir, png } = makeWorkspace();
  // 永不 resolve 的上传器：模拟「图还在传，这一帧就得推正文」
  ensureInlineUploads(`![示例](${png})`, dir, () => new Promise(() => {}));

  const out = inlineLocalImages(`![示例](${png})`, dir);
  assert.equal(out.text, "（图片见下：示例）");
  assert.deepEqual(out.inlined, []);
});

test("TC-BRIDGE-INLINE-05 上传失败时降级且不带 alt 文案", async () => {
  const { dir, png } = makeWorkspace();
  ensureInlineUploads(`![](${png})`, dir, async () => undefined);
  await settle();

  const out = inlineLocalImages(`![](${png})`, dir);
  assert.equal(out.text, "（图片见下）");
  assert.deepEqual(out.inlined, []);
});

test("TC-BRIDGE-INLINE-06 图片被重写（mtime/size 变）触发重传", async () => {
  const { dir, png } = makeWorkspace();
  const { upload, calls } = fakeUploader();

  ensureInlineUploads(`![](${png})`, dir, upload);
  await settle();
  assert.equal(inlineLocalImages(`![](${png})`, dir).text, "![a.png](k-1)");

  // 同名图覆盖成新内容：必须换新 image_key，否则卡片一直显示上一版
  writeFileSync(png, "new-png-bytes-longer");
  ensureInlineUploads(`![](${png})`, dir, upload);
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(inlineLocalImages(`![](${png})`, dir).text, "![a.png](k-2)");
});

test("TC-BRIDGE-INLINE-07 同一路径只上传一次", async () => {
  const { dir, png } = makeWorkspace();
  const { upload, calls } = fakeUploader();
  const text = `![a](${png})\n![b](${png})`;

  // 流式 append 会反复看到同一段正文，每次都不该重传
  ensureInlineUploads(text, dir, upload);
  ensureInlineUploads(text, dir, upload);
  await settle();
  ensureInlineUploads(text, dir, upload);
  await settle();

  assert.equal(calls.length, 1);
  const out = inlineLocalImages(text, dir);
  assert.equal(out.text, `![a](k-1)\n![b](k-1)`);
});

test("TC-BRIDGE-INLINE-08 超出本轮上限的图不内联，继续降级", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-inline-many-"));
  const paths: string[] = [];
  for (let i = 0; i < MAX_LOCAL_IMAGES_PER_TURN + 1; i += 1) {
    const p = join(dir, `img-${i}.png`);
    writeFileSync(p, `bytes-${i}`);
    paths.push(p);
  }
  const text = paths.map((p, i) => `![p${i}](${p})`).join("\n");
  const { upload, calls } = fakeUploader();

  ensureInlineUploads(text, dir, upload);
  await settle();

  assert.equal(calls.length, MAX_LOCAL_IMAGES_PER_TURN);
  const out = inlineLocalImages(text, dir);
  assert.equal(out.inlined.length, MAX_LOCAL_IMAGES_PER_TURN);
  assert.equal(out.text.includes(`![p${MAX_LOCAL_IMAGES_PER_TURN}](${paths[MAX_LOCAL_IMAGES_PER_TURN]})`), false);
  assert.equal(out.text.includes("（图片见下：p" + MAX_LOCAL_IMAGES_PER_TURN + "）"), true);
});

test("TC-BRIDGE-INLINE-09 flushLocalImages 跳过已内联的图", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-inline-flush-"));
  const first = join(dir, "inlined.png");
  const second = join(dir, "standalone.png");
  writeFileSync(first, "a");
  writeFileSync(second, "b");
  const sent: string[] = [];
  const body = `![x](${first})\n![y](${second})`;

  const count = await flushLocalImages({
    body,
    status: "done",
    target: { replyToMessageId: "om_src" },
    transport: {
      replyLocalImage: async (_id, filePath) => {
        sent.push(filePath);
        return "om_img";
      },
    },
    skipPaths: [first],
  });

  assert.equal(count, 1);
  assert.deepEqual(sent, [second]);
});

test("TC-BRIDGE-INLINE-10 上传器走 multipart image_type=message 并带 token", async () => {
  const { png } = makeWorkspace();
  const originalFetch = globalThis.fetch;
  const seen: { url: string; auth?: string; type?: string | null; blob?: unknown }[] = [];
  globalThis.fetch = async (input, init) => {
    const form = init?.body as FormData;
    seen.push({
      url: String(input),
      auth: (init?.headers as Record<string, string>)?.Authorization,
      type: form?.get("image_type") as string | null,
      blob: form?.get("image"),
    });
    return new Response(JSON.stringify({ code: 0, data: { image_key: "img_v2_inline" } }));
  };

  try {
    const upload = createImageUploader({
      baseUrl: () => "https://open.feishu.cn",
      getToken: async () => "t-token",
    });
    assert.equal(await upload(png), "img_v2_inline");
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://open.feishu.cn/open-apis/im/v1/images");
  assert.equal(seen[0].auth, "Bearer t-token");
  assert.equal(seen[0].type, "message");
  assert.equal(seen[0].blob instanceof Blob, true);
});

test("TC-BRIDGE-INLINE-11 上传器：网络类错误重试，业务拒绝直接降级", async () => {
  const { png } = makeWorkspace();
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls += 1;
    if (networkCalls === 1) throw new Error("fetch failed");
    return new Response(JSON.stringify({ code: 0, data: { image_key: "k-retry" } }));
  };
  const upload = createImageUploader({
    baseUrl: () => "https://open.feishu.cn",
    getToken: async () => "t",
  });
  try {
    assert.equal(await upload(png), "k-retry");
    assert.equal(networkCalls, 2);

    // 99991672 no permission：重试也没用，直接 undefined 不抛
    let rejectedCalls = 0;
    globalThis.fetch = async () => {
      rejectedCalls += 1;
      return new Response(JSON.stringify({ code: 99991672, msg: "no permission" }));
    };
    assert.equal(await upload(png), undefined);
    assert.equal(rejectedCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
