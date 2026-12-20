/**
 * TC-POOL-57~60：`/set` 没有需求草稿时的自动补草稿链路（2026-12-11 黄智样提出）。
 *
 * 原来 `/set` 必须先有草稿，否则只回一句「先在会话里把需求聊成形」，
 * 用户还得自己让 pi 存一次草稿再重发命令。现在改成一条命令走完：
 *   桥接识别 `/set` 无草稿 → 把消息改写成给 pi 的指令 → 跑完后检查草稿 → 弹入集卡。
 *
 * 覆盖三件事：
 * 1. 什么时候算「需要自动补草稿」（有草稿/别的命令/没有需求池都不能接管）；
 * 2. 交给 pi 的指令必须指明调 kb_pool_draft、带上集名，并且禁止瞎编；
 * 3. 跑完后草稿在 → 发卡；草稿不在 → 明确回一句缺什么，不许静默。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildIntakeDraftInstruction,
  detectSetWithoutDraft,
  sendIntakeCardAfterDraft,
} from "../src/feishu/pool-intake-auto.ts";
import { poolDraftPath, writePoolDraft } from "../src/feishu/pool-draft.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

const roots: string[] = [];

/** 造一个含 `知识库/需求池` 的工作区（不加 withPool 造一个没有需求池的目录） */
function makeWorkspace(withPool = true): string {
  const root = mkdtempSync(join(tmpdir(), "pi-intake-auto-"));
  roots.push(root);
  if (!withPool) return root;
  const pool = join(root, "知识库", "需求池");
  mkdirSync(join(pool, "规划中"), { recursive: true });
  writeFileSync(join(pool, "任务集.json"), "[]\n", "utf8");
  return root;
}

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** 记录三类出口：发卡、chatId 文本、messageId 回复 */
function makeTransport() {
  const calls: { kind: "card" | "text" | "reply"; payload: string }[] = [];
  const transport = {
    requestApi: async () => ({ code: 0, msg: "success", data: {} }),
    uploadImageResource: async () => "img_key",
    sendText: async (_chatId: string, text: string) => {
      calls.push({ kind: "text", payload: text });
      return { ok: true };
    },
    replyText: async (_messageId: string, text: string) => {
      calls.push({ kind: "reply", payload: text });
      return { ok: true };
    },
    createCard: async (_chatId: string, card: { body?: unknown }) => {
      calls.push({ kind: "card", payload: JSON.stringify(card) });
      return "om_auto";
    },
  } as unknown as FeishuTransport;
  return { transport, calls };
}

test("TC-POOL-57 /set 无草稿时接管：带集名透传，有草稿或别的命令不接管", () => {
  const cwd = makeWorkspace();
  const pending = detectSetWithoutDraft("/set v1.3.6", cwd);
  assert.ok(pending, "无草稿的 /set 必须被接管");
  assert.equal(pending.collection, "v1.3.6");
  assert.equal(pending.cwd, cwd);

  // 不带集名也要接管（集名由卡片里选）
  const plain = detectSetWithoutDraft("/set", cwd);
  assert.ok(plain);
  assert.equal(plain.collection, undefined);

  // 有草稿 → 走老路径，卡片直接预填草稿内容
  writePoolDraft(cwd, { desc: "已有草稿需求", doc: "## 背景" }, "pi-auto");
  assert.equal(detectSetWithoutDraft("/set", cwd, "pi-auto"), undefined);

  // 别的命令、普通聊天都不接管
  assert.equal(detectSetWithoutDraft("/pool", cwd), undefined);
  assert.equal(detectSetWithoutDraft("/pool-add", cwd), undefined);
  // 解析器把 /set 后的字当作集名。只有当前会话已有草稿才直接走预填卡。
  assert.equal(detectSetWithoutDraft("/set 这个集里都有啥任务", cwd, "pi-auto"), undefined);
  assert.ok(detectSetWithoutDraft("/set 这个集里都有啥任务", cwd, "pi-other"));
  assert.equal(detectSetWithoutDraft("帮我看下 /set 怎么用", cwd), undefined);
});

test("TC-POOL-58 没有需求池目录时不接管：留给老路径给明确提示", () => {
  const cwd = makeWorkspace(false);
  assert.equal(detectSetWithoutDraft("/set", cwd), undefined);
});

test("TC-POOL-59 交给 pi 的指令：要求 kb_pool_draft、带集名、禁止瞎编", () => {
  const withCollection = buildIntakeDraftInstruction({ collection: "v1.3.6" });
  assert.match(withCollection, /kb_pool_draft/);
  assert.match(withCollection, /v1\.3\.6/);
  assert.match(withCollection, /不要反过来让用户再发一次/);
  assert.match(withCollection, /不要调用 kb_pool_draft/);

  const without = buildIntakeDraftInstruction({});
  assert.match(without, /kb_pool_draft/);
  assert.ok(!without.includes("collection 填"), "没集名时不该出现填空提示");
});

test("TC-POOL-60 跑完的收尾：草稿在就弹卡，草稿不在就明确回一句", async () => {
  const cwd = makeWorkspace();
  const pending = detectSetWithoutDraft("/set v1.3.6", cwd)!;
  const key = "p2p:ou_test";
  const conversations = {
    getSessionId: async () => "pi-auto",
    getStatus: () => ({ cwd, hasActiveRun: false, activeStopped: false }),
  };

  // 情况 1：这一轮 pi 没存草稿 → 不发卡，must 明确告诉用户
  const noDraft = makeTransport();
  await sendIntakeCardAfterDraft({
    conversations, key, turnSessionId: "pi-auto",
    transport: noDraft.transport,
    chatId: "oc_p2p",
    messageId: "om_1",
    pending,
  });
  assert.equal(noDraft.calls.some((call) => call.kind === "card"), false, "没草稿不该弹空表单");
  const hint = noDraft.calls.find((call) => call.kind === "text");
  assert.ok(hint, "没草稿必须回一句");
  assert.match(hint.payload, /没有生成需求草稿/);

  // 情况 2：草稿已落地 → 弹入集卡，卡片里能读到命令带的集名
  writePoolDraft(cwd, { desc: "水果机体验优化", doc: "## 背景\n原文" }, "pi-auto");
  const withDraft = makeTransport();
  await sendIntakeCardAfterDraft({
    conversations, key, turnSessionId: "pi-auto",
    transport: withDraft.transport,
    chatId: "oc_p2p",
    messageId: "om_2",
    pending,
  });
  const card = withDraft.calls.find((call) => call.kind === "card");
  assert.ok(card, "有草稿必须弹卡");
  assert.match(card.payload, /水果机体验优化/);
  assert.match(card.payload, /v1\.3\.6/);
  // 卡片发出去之后草稿仍在（确认卡没提交前不许删，用户还能改主意）
  assert.ok(existsSync(poolDraftPath(cwd, "pi-auto")!));
});

test("自动整理期间切换会话、工作区或恢复有旧稿的会话，不能把别的草稿弹出来", async () => {
  const cwd = makeWorkspace();
  const key = "group:oc_x:thread:topic";
  const { transport, calls } = makeTransport();
  const started = detectSetWithoutDraft("/set", cwd, "pi-start")!;
  const unbound = detectSetWithoutDraft("/set", cwd)!;
  writePoolDraft(cwd, { desc: "其他会话", createdAt: new Date(Date.now() - 60000).toISOString() }, "pi-other");
  const finish = (pending: typeof started, dir: string) => sendIntakeCardAfterDraft({
    transport, key, pending, turnSessionId: "pi-start", chatId: "oc_x", messageId: "om_test",
    conversations: { getSessionId: async () => "pi-other", getStatus: () => ({ cwd: dir, hasActiveRun: false, activeStopped: false }) },
  });
  await finish(started, cwd);
  await finish(unbound, makeWorkspace());
  await finish(unbound, cwd);
  // 没有旧会话的 /set 只能展示实际执行该轮的 Pi 会话，不能靠写入时间推定归属。
  writePoolDraft(cwd, { desc: "别的会话刚存的稿" }, "pi-other");
  await finish(unbound, cwd);
  assert.equal(calls.length, 4);
  assert.ok(calls.every((call) => call.kind === "text" && call.payload.includes("/set")));
});
