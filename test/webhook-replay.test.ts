/**
 * B4：卡片回调 webhook 包装层的重放/新鲜度门 + 常量时间令牌比对测试（真 HTTP + 真 SDK，不连飞书）。
 *
 * 背景（PR #9 评审 L2 残留）：SDK 1.77 的 RequestHandle 仍只验签名/令牌、不验时间戳新鲜度，
 * 合法签名报文可被无限重放；包装层原来的 header.token 比对是非常量时间的 !==。
 * 本仓在包装层补：
 *   - schema2.0：header.create_time（官方口径微秒级字符串，SDK parse 后平铺为 data.create_time）；
 *   - 旧版平铺：body 无时间戳字段，取 HTTP 头 x-lark-request-timestamp（秒级，sha1 签名拼接项）；
 *   - 超过窗口（默认 5 分钟，可配 cardActionReplayWindowMs）/ 超前时钟偏差（默认 60s，
 *     可配 cardActionClockSkewMs）一律拒；配了凭据的 schema2.0 缺 create_time fail-closed；
 *   - header.token 比对改 crypto.timingSafeEqual（先守长度差）。
 * 口径保留：只配 encryptKey 的无签名旧版平铺仍是 PR #9 的已知局限（不新增拒绝）；
 * 两项都没配的未校验模式不做新鲜度判定（伪造者本来就能造新时间戳，拦了也无安全收益）。
 *
 * 必红自检：把 card-action-webhook.ts 里 credentialsConfigured 分支的新鲜度门删掉
 * （或把 checkCardActionFreshness 的 stale/future/missing 拒绝改成放行），跑本文件必须变红；
 * 把 timingSafeTokenEquals 换回 `token !== verificationToken`，结构自检用例必须变红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-webhook-replay-"));
process.env.FEISHU_DATA_DIR = dataDir;
const {
  FeishuCardActionWebhook,
  checkCardActionFreshness,
  normalizeTimestampMs,
  timingSafeTokenEquals,
  DEFAULT_CARD_ACTION_REPLAY_WINDOW_MS,
  DEFAULT_CARD_ACTION_CLOCK_SKEW_MS,
} = await import("../src/feishu/card-action-webhook.ts");

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const NOW = Date.now();

const LEGACY_PAYLOAD = {
  open_id: "ou_approver",
  open_message_id: "om_1",
  open_chat_id: "oc_1",
  action: { value: { action: "pi_feishu_appr_pass", code: "IC" } },
};

function schema2Payload(createTime?: string, token = "vt") {
  return {
    schema: "2.0",
    header: {
      event_id: "e1",
      event_type: "card.action.trigger",
      ...(createTime === undefined ? {} : { create_time: createTime }),
      token,
    },
    event: {
      operator: { open_id: "ou_approver" },
      context: { open_message_id: "om_1", open_chat_id: "oc_1" },
      action: { value: { action: "pi_feishu_appr_pass", code: "IC" } },
    },
  };
}

let portSeq = 35000 + Math.floor(Math.random() * 2000);

/**
 * 起 webhook 服务器；端口被占（跨文件并发测试抢到同一个随机端口）就换下一个。
 * 2026-12-25 CI 就因为 `EADDRINUSE 127.0.0.1:35568` 整次发版失败（flake，与代码无关）。
 */
async function startOnFreePort(
  make: (port: number) => FeishuCardActionWebhook,
): Promise<{ webhook: FeishuCardActionWebhook; port: number }> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = portSeq++;
    const webhook = make(port);
    try {
      await webhook.start();
      return { webhook, port };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await webhook.stop().catch(() => undefined);
      if (!/EADDRINUSE/.test(message)) throw error;
    }
  }
  throw new Error("webhook-replay: 连续 20 个端口都被占用，环境异常");
}

async function startWebhook(config: Record<string, unknown>) {
  const received: any[] = [];
  const { webhook, port } = await startOnFreePort(
    (candidate) =>
      new FeishuCardActionWebhook(
        {
          appId: "cli_test",
          appSecret: "secret",
          domain: "feishu",
          cardActionWebhookHost: "127.0.0.1",
          cardActionWebhookPort: candidate,
          cardActionWebhookPath: "/webhook/card",
          ...config,
        } as any,
        async (action) => {
          received.push(action);
          return { toast: { type: "success", content: "ok" } };
        },
      ),
  );
  const post = async (payload: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/webhook/card`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(payload),
    });
    return { status: res.status, text: await res.text() };
  };
  return { webhook, received, post };
}

/** 旧版 sha1 签名头；timestampSec 可指定（重放旧报文用） */
function sha1Headers(payload: unknown, token: string, timestampSec = Math.floor(Date.now() / 1000)) {
  const timestamp = String(timestampSec);
  const nonce = "nonce-r1";
  const sig = createHash("sha1").update(timestamp + nonce + token + JSON.stringify(payload)).digest("hex");
  return { "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": nonce, "x-lark-signature": sig };
}

function sha256Headers(payload: unknown, encryptKey: string, timestampSec = Math.floor(Date.now() / 1000)) {
  const timestamp = String(timestampSec);
  const nonce = "nonce-r2";
  const sig = createHash("sha256").update(timestamp + nonce + encryptKey + JSON.stringify(payload)).digest("hex");
  return { "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": nonce, "x-lark-signature": sig };
}

/* ---------------- 纯函数：时间戳归一 ---------------- */

test("normalizeTimestampMs：微秒/毫秒/秒三种数量级都归一到毫秒；非法值 undefined", () => {
  const ms = 1700000000000;
  assert.equal(normalizeTimestampMs(String(ms * 1000)), ms, "官方口径：schema2.0 create_time 是微秒级字符串");
  assert.equal(normalizeTimestampMs(ms * 1000), ms);
  assert.equal(normalizeTimestampMs(String(ms)), ms, "兼容毫秒口径");
  assert.equal(normalizeTimestampMs(String(Math.floor(ms / 1000))), ms, "x-lark-request-timestamp 秒级");
  assert.equal(normalizeTimestampMs(undefined), undefined);
  assert.equal(normalizeTimestampMs(""), undefined);
  assert.equal(normalizeTimestampMs("  "), undefined);
  assert.equal(normalizeTimestampMs("abc"), undefined);
  assert.equal(normalizeTimestampMs(0), undefined);
  assert.equal(normalizeTimestampMs(-5), undefined);
  assert.equal(normalizeTimestampMs("1"), undefined, "过小的数不是合法纪元时间戳");
  assert.equal(normalizeTimestampMs(NaN), undefined);
  assert.equal(normalizeTimestampMs(Infinity), undefined);
});

/* ---------------- 纯函数：新鲜度判定 ---------------- */

test("checkCardActionFreshness：旧报文拒绝、窗口内放行、时钟偏差容忍、缺时间戳按口径 fail-closed", () => {
  const base = { nowMs: NOW, windowMs: DEFAULT_CARD_ACTION_REPLAY_WINDOW_MS, skewMs: DEFAULT_CARD_ACTION_CLOCK_SKEW_MS };
  // 旧版：时间戳在请求头（秒）
  const old = checkCardActionFreshness({ ...base, data: LEGACY_PAYLOAD, headers: { "x-lark-request-timestamp": String(Math.floor((NOW - 10 * 60 * 1000) / 1000)) }, requireTimestamp: false });
  assert.equal(old.ok, false);
  assert.equal(old.ok === false && old.reason, "stale");
  const fresh = checkCardActionFreshness({ ...base, data: LEGACY_PAYLOAD, headers: { "x-lark-request-timestamp": String(Math.floor(NOW / 1000)) }, requireTimestamp: false });
  assert.equal(fresh.ok, true);
  // 恰好窗口边界：age == window 放行，age > window 拒绝（用整秒对齐的 now 避免取整误差）
  const alignedNow = Math.floor(NOW / 1000) * 1000;
  const edge = checkCardActionFreshness({ ...base, nowMs: alignedNow, data: LEGACY_PAYLOAD, headers: { "x-lark-request-timestamp": String((alignedNow - DEFAULT_CARD_ACTION_REPLAY_WINDOW_MS) / 1000) }, requireTimestamp: false });
  assert.equal(edge.ok, true, "age 恰好等于窗口应放行");
  const overEdge = checkCardActionFreshness({ ...base, nowMs: alignedNow, data: LEGACY_PAYLOAD, headers: { "x-lark-request-timestamp": String((alignedNow - DEFAULT_CARD_ACTION_REPLAY_WINDOW_MS) / 1000 - 1) }, requireTimestamp: false });
  assert.equal(overEdge.ok, false, "超出窗口 1s 必须拒绝");
  // 时钟偏差：略超前（30s < 60s 容忍）放行；超前 10 分钟拒绝
  const skewOk = checkCardActionFreshness({ ...base, data: LEGACY_PAYLOAD, headers: { "x-lark-request-timestamp": String(Math.floor((NOW + 30 * 1000) / 1000)) }, requireTimestamp: false });
  assert.equal(skewOk.ok, true, "小幅时钟偏差（未来 30s）必须容忍");
  const future = checkCardActionFreshness({ ...base, data: LEGACY_PAYLOAD, headers: { "x-lark-request-timestamp": String(Math.floor((NOW + 10 * 60 * 1000) / 1000)) }, requireTimestamp: false });
  assert.equal(future.ok, false);
  assert.equal(future.ok === false && future.reason, "future");
  // schema2.0：create_time 微秒；缺时间戳 + requireTimestamp → fail-closed
  const s2ok = checkCardActionFreshness({ ...base, data: schema2Payload(String(NOW * 1000)), requireTimestamp: true });
  assert.equal(s2ok.ok, true);
  const s2old = checkCardActionFreshness({ ...base, data: schema2Payload(String((NOW - 6 * 60 * 1000) * 1000)), requireTimestamp: true });
  assert.equal(s2old.ok, false);
  const s2missing = checkCardActionFreshness({ ...base, data: schema2Payload(undefined), requireTimestamp: true });
  assert.equal(s2missing.ok, false);
  assert.equal(s2missing.ok === false && s2missing.reason, "missing-timestamp");
  // 未要求时间戳（无凭据模式 / 只配 encryptKey 的无签名旧版）：缺失放行
  const noReq = checkCardActionFreshness({ ...base, data: LEGACY_PAYLOAD, headers: {}, requireTimestamp: false });
  assert.equal(noReq.ok, true);
  // 可配窗口：1s 窗口下 5s 前的报文拒绝
  const tight = checkCardActionFreshness({ ...base, windowMs: 1000, data: LEGACY_PAYLOAD, headers: { "x-lark-request-timestamp": String(Math.floor((NOW - 5000) / 1000)) }, requireTimestamp: false });
  assert.equal(tight.ok, false);
});

/* ---------------- 纯函数：常量时间令牌比对 ---------------- */

test("timingSafeTokenEquals：等值 true；同长不等/长度差/空串 false（长度差先行守卫，不抛错）", () => {
  assert.equal(timingSafeTokenEquals("vt-secret", "vt-secret"), true);
  assert.equal(timingSafeTokenEquals("vt-secret", "vt-secreT"), false, "同长度不同值");
  assert.equal(timingSafeTokenEquals("vt", "vt-secret"), false, "长度差必须直接 false（timingSafeEqual 等长才可调）");
  assert.equal(timingSafeTokenEquals("", "vt-secret"), false);
  assert.equal(timingSafeTokenEquals("", ""), true, "两个空串等长等值（调用方保证 expected 非空）");
  assert.equal(timingSafeTokenEquals("多字节-🔑", "多字节-🔑"), true, "按 utf8 字节比较");
  assert.equal(timingSafeTokenEquals("多字节-🔑", "多字节-🔒"), false);
});

test("结构自检：包装层 header.token 门必须走 timingSafeEqual，不得回退 !== 比对", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/feishu/card-action-webhook.ts", import.meta.url)), "utf8");
  assert.ok(src.includes("timingSafeTokenEquals(token, verificationToken)"), "token 门必须调用常量时间比对");
  assert.ok(src.includes("crypto.timingSafeEqual"), "必须使用 node:crypto 的 timingSafeEqual");
  assert.ok(!src.includes("token !== verificationToken"), "不得回退非常量时间比对");
});

/* ---------------- HTTP 集成：旧版平铺（sha1 签名 + 请求头时间戳） ---------------- */

test("B4 重放：verificationToken 下签名合法但时间戳超窗（10 分钟前）→ 拒绝；新鲜 → 放行", async () => {
  const { webhook, received, post } = await startWebhook({ verificationToken: "vt-secret" });
  try {
    const oldTs = Math.floor((Date.now() - 10 * 60 * 1000) / 1000);
    const res = await post(LEGACY_PAYLOAD, sha1Headers(LEGACY_PAYLOAD, "vt-secret", oldTs));
    assert.equal(res.status, 200);
    assert.equal(received.length, 0, "签名合法的重放旧报文必须被新鲜度门拒绝");
    const log = readFileSync(join(dataDir, "debug.pi.log"), "utf8");
    assert.ok(log.includes("feishu.card.webhook.replay_rejected"), "拒绝必须留清晰日志");
    assert.ok(log.includes('"reason":"stale"'), "日志必须点名 stale 原因");
    // 新鲜报文不受影响
    await post(LEGACY_PAYLOAD, sha1Headers(LEGACY_PAYLOAD, "vt-secret"));
    assert.equal(received.length, 1, "新鲜合法回调必须放行");
  } finally {
    await webhook.stop();
  }
});

test("B4 时钟偏差：时间戳略超前（30s）放行；超前 10 分钟拒绝", async () => {
  const { webhook, received, post } = await startWebhook({ verificationToken: "vt-secret" });
  try {
    await post(LEGACY_PAYLOAD, sha1Headers(LEGACY_PAYLOAD, "vt-secret", Math.floor((Date.now() + 30 * 1000) / 1000)));
    assert.equal(received.length, 1, "小幅时钟偏差必须容忍（否则对端时钟略快就全拒）");
    await post(LEGACY_PAYLOAD, sha1Headers(LEGACY_PAYLOAD, "vt-secret", Math.floor((Date.now() + 10 * 60 * 1000) / 1000)));
    assert.equal(received.length, 1, "远超偏差的未来时间戳必须拒绝");
  } finally {
    await webhook.stop();
  }
});

test("B4 可配窗口：cardActionReplayWindowMs=1000 时 5s 前的合法签名报文也拒绝", async () => {
  const { webhook, received, post } = await startWebhook({ verificationToken: "vt-secret", cardActionReplayWindowMs: 1000 });
  try {
    await post(LEGACY_PAYLOAD, sha1Headers(LEGACY_PAYLOAD, "vt-secret", Math.floor((Date.now() - 5000) / 1000)));
    assert.equal(received.length, 0, "窗口必须可配（收紧到 1s 后 5s 前的报文拒绝）");
  } finally {
    await webhook.stop();
  }
});

/* ---------------- HTTP 集成：schema2.0（create_time 微秒） ---------------- */

test("B4 schema2.0 × encryptKey：新鲜 create_time 放行；超窗拒绝；缺 create_time fail-closed", async () => {
  const { webhook, received, post } = await startWebhook({ encryptKey: "ek-secret" });
  try {
    const fresh = schema2Payload(String(Date.now() * 1000));
    await post(fresh, sha256Headers(fresh, "ek-secret"));
    assert.equal(received.length, 1, "新鲜合法 schema2.0 放行");
    const old = schema2Payload(String((Date.now() - 10 * 60 * 1000) * 1000));
    await post(old, sha256Headers(old, "ek-secret"));
    assert.equal(received.length, 1, "签名合法但 create_time 超窗的重放必须拒绝");
    const missing = schema2Payload(undefined);
    await post(missing, sha256Headers(missing, "ek-secret"));
    assert.equal(received.length, 1, "配了凭据的 schema2.0 缺 create_time 必须 fail-closed");
    const log = readFileSync(join(dataDir, "debug.pi.log"), "utf8");
    assert.ok(log.includes('"reason":"missing-timestamp"'), "缺时间戳拒绝必须留日志");
  } finally {
    await webhook.stop();
  }
});

test("B4 schema2.0 × 只配 verificationToken：header.token 正确但 create_time 超窗 → 拒绝", async () => {
  const { webhook, received, post } = await startWebhook({ verificationToken: "vt" });
  try {
    const old = schema2Payload(String((Date.now() - 6 * 60 * 1000) * 1000), "vt");
    await post(old); // token 门通过，新鲜度门必须拦住
    assert.equal(received.length, 0, "token 正确不代表报文新鲜：超窗重放必须拒绝");
    const fresh = schema2Payload(String(Date.now() * 1000), "vt");
    await post(fresh);
    assert.equal(received.length, 1);
  } finally {
    await webhook.stop();
  }
});

test("B4 schema2.0 毫秒口径兼容：create_time 为 13 位毫秒也正确判定", async () => {
  const { webhook, received, post } = await startWebhook({ encryptKey: "ek-secret" });
  try {
    const oldMs = schema2Payload(String(Date.now() - 10 * 60 * 1000));
    await post(oldMs, sha256Headers(oldMs, "ek-secret"));
    assert.equal(received.length, 0, "毫秒口径的超窗 create_time 同样拒绝");
    const freshMs = schema2Payload(String(Date.now()));
    await post(freshMs, sha256Headers(freshMs, "ek-secret"));
    assert.equal(received.length, 1);
  } finally {
    await webhook.stop();
  }
});

/* ---------------- 口径保留：未校验模式 / 只配 encryptKey 的已知局限 ---------------- */

test("B4 口径保留：两项都没配 → 不做新鲜度判定（未校验模式行为不变）", async () => {
  const { webhook, received, post } = await startWebhook({});
  try {
    await post(LEGACY_PAYLOAD, { "x-lark-request-timestamp": String(Math.floor((Date.now() - 60 * 60 * 1000) / 1000)) });
    assert.equal(received.length, 1, "未配凭据时保持旧行为（伪造者本就能造新时间戳，新鲜度无安全收益）");
  } finally {
    await webhook.stop();
  }
});

test("B4 口径保留：只配 encryptKey × 无签名旧版平铺（无时间戳头）→ 仍放行（PR #9 已知局限不新增拒绝）", async () => {
  const { webhook, received, post } = await startWebhook({ encryptKey: "ek-secret" });
  try {
    await post(LEGACY_PAYLOAD);
    assert.equal(received.length, 1, "已知局限路径保持原口径；改拒绝须同步改警告/README/本用例");
  } finally {
    await webhook.stop();
  }
});

test("B4：只配 encryptKey × 带签名的加密旧版回调，时间戳超窗 → 拒绝（签名路径全覆盖新鲜度）", async () => {
  const { webhook, received, post } = await startWebhook({ encryptKey: "ek-secret" });
  try {
    // 加密 payload 的签名头时间戳超窗：SDK 验签通过，包装层新鲜度门拒绝
    const { createCipheriv, randomBytes } = await import("node:crypto");
    const key = createHash("sha256").update("ek-secret").digest();
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-256-cbc", key, iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(LEGACY_PAYLOAD), "utf8"), cipher.final()]);
    const outer = { encrypt: Buffer.concat([iv, enc]).toString("base64") };
    const oldTs = Math.floor((Date.now() - 10 * 60 * 1000) / 1000);
    await post(outer, sha256Headers(outer, "ek-secret", oldTs));
    assert.equal(received.length, 0, "加密旧版回调的合法签名重放同样必须拒绝");
  } finally {
    await webhook.stop();
  }
});