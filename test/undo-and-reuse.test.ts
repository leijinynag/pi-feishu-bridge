/**
 * 撤销收尾与「复用旧群」的用例（不联网：transport 是假的）。
 * 覆盖 2026-12-01 复盘出的两个真问题：
 * 1. 撤销后重新推进会再建一个群 → 复用原群，保留群名、补人、重发公告；
 * 2. 撤销后群头像停在旧阶段、群里没人知道 → 撤销时把头像改回「分析中」并在群里 @所有人 说明。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUndoNoticeText, undoTaskWithNotice } from "../src/feishu/undo-notice.ts";
import { readNeedRuntimeState } from "../src/feishu/need-runtime-state.ts";
import { provisionGroupsFor } from "../src/feishu/message-handler.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

type Call = { url: string; method: string; data?: unknown };

/** 假 transport：记调用、不发请求；群头像 PUT 后记住，GET 时回读（新逻辑要求设置后校验） */
function makeTransport(calls: Call[]): FeishuTransport {
  const avatars = new Map<string, string>();
  return {
    requestApi: async (input: Call) => {
      calls.push({ url: input.url, method: input.method, data: input.data });
      const chat = /\/open-apis\/im\/v1\/chats\/([^/]+)$/.exec(input.url);
      if (chat && input.method === "PUT") {
        const key = (input.data as { avatar?: string } | undefined)?.avatar;
        if (key) avatars.set(chat[1], key);
        return { code: 0, msg: "success" };
      }
      if (chat && input.method === "GET") {
        return { code: 0, msg: "success", data: { chat_id: chat[1], avatar: avatars.get(chat[1]) ?? "" } };
      }
      return { code: 0, msg: "success", data: { chat_id: "oc_brand_new" } };
    },
    uploadImageResource: async () => "v3_test_image_key",
    sendText: async () => ({ ok: true }),
    replyText: async () => ({ ok: true }),
    createCard: async () => true,
  } as unknown as FeishuTransport;
}

const roots: string[] = [];
function makeWorkspace(manifest: Record<string, unknown>, stage = "分析中"): string {
  const root = mkdtempSync(join(tmpdir(), "pi-undo-"));
  roots.push(root);
  const dir = join(root, "知识库", "需求池", stage, String(manifest.id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(join(dir, "01-需求.md"), "# 需求\n\n背景与要做的事\n", "utf8");
  return root;
}
test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const baseManifest = {
  id: "R-20261201-demo",
  name: "演示需求",
  stage: "分析中",
  pool: "临时池",
  version: "1.4.0",
  plan_at: "2026-12-01T06:00:00.000Z",
  group_chat_id: "oc_existing",
  avatar_stage: "开发中",
  announced_stage: "分析中",
  requester: "ou_requester",
  requester_name: "黄智样",
};

test("TC-POOL-85 建新群后把拉群操作人设为群管理员", async () => {
  const root = makeWorkspace({ ...baseManifest, group_chat_id: "" });
  const calls: Call[] = [];
  const lines = await provisionGroupsFor(makeTransport(calls), root, ["R-20261201-demo"], "1.5.0", ["ou_operator"], {
    includeEveryone: false,
  });
  assert.equal(lines.length, 1);
  const created = calls.filter((c) => c.url === "/open-apis/im/v1/chats" && c.method === "POST");
  assert.equal(created.length, 1);
  assert.equal((created[0].data as { name: string }).name, "演示需求-R-20261201-demo-v1.5.0");
  assert.ok(lines[0].includes("已建群「演示需求-R-20261201-demo-v1.5.0」"));
  const manager = calls.find(
    (c) => c.url === "/open-apis/im/v1/chats/oc_brand_new/managers/add_managers" && c.method === "POST",
  );
  assert.ok(manager, "应把操作人设为群管理员");
  assert.deepEqual((manager?.data as { manager_ids?: string[] }).manager_ids, ["ou_operator"]);
});

test("TC-POOL-86 没传操作人时管理员退化为需求提出人", async () => {
  const root = makeWorkspace({ ...baseManifest, group_chat_id: "" });
  const calls: Call[] = [];
  await provisionGroupsFor(makeTransport(calls), root, ["R-20261201-demo"], "1.5.0", [], { includeEveryone: false });
  const manager = calls.find((c) => c.url.endsWith("/managers/add_managers"));
  assert.ok(manager, "提出人应被设为管理员");
  assert.deepEqual((manager?.data as { manager_ids?: string[] }).manager_ids, ["ou_requester"]);
});

test("TC-POOL-87 复用旧群时同样把拉群操作人设为管理员", async () => {
  const root = makeWorkspace({ ...baseManifest, stage: "分析中", avatar_stage: "" });
  const calls: Call[] = [];
  await provisionGroupsFor(makeTransport(calls), root, ["R-20261201-demo"], "1.5.0", ["ou_operator"], {
    includeEveryone: false,
  });
  const manager = calls.find(
    (c) => c.url === "/open-apis/im/v1/chats/oc_existing/managers/add_managers" && c.method === "POST",
  );
  assert.ok(manager, "复用群也应把操作人设为管理员");
  assert.deepEqual((manager?.data as { manager_ids?: string[] }).manager_ids, ["ou_operator"]);
});

test("TC-POOL-80 撤销后群头像回到分析中、群里 @所有人 说明，manifest 清空版本", async () => {
  const root = makeWorkspace({ ...baseManifest });
  const calls: Call[] = [];
  const text = await undoTaskWithNotice(makeTransport(calls), root, "1");

  assert.match(text, /已把「演示需求」（R-20261201-demo）从分析中退回规划中/);
  assert.match(text, /群头像已改回「分析中」/);
  assert.match(text, /已在群里 @所有人 说明/);

  const dir = join(root, "知识库", "需求池", "规划中", "R-20261201-demo");
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
  assert.equal(manifest.stage, "规划中");
  assert.equal(manifest.version, undefined);
  assert.equal(manifest.plan_at, undefined);
  assert.equal(manifest.avatar_stage, undefined, "运行态标记不再写回仓库 manifest");
  assert.equal(readNeedRuntimeState(dir).avatar_stage, "分析中");
  assert.equal(readNeedRuntimeState(dir).announced_stage, undefined);
  // 群保留：撤销不解散群
  assert.equal(manifest.group_chat_id, "oc_existing");

  const avatarCall = calls.find((c) => c.url.endsWith("/im/v1/chats/oc_existing") && c.method === "PUT");
  assert.ok(avatarCall, "应该 PUT 群头像");
  const messageCall = calls.find((c) => c.url.includes("/im/v1/messages") && c.method === "POST");
  assert.ok(messageCall, "应该在群里发通知");
  assert.match(JSON.stringify(messageCall?.data), /退回「规划中」/);
});

test("TC-POOL-81 没有群的任务撤销后不折腾群接口", async () => {
  const root = makeWorkspace({ ...baseManifest, group_chat_id: "" });
  const calls: Call[] = [];
  const text = await undoTaskWithNotice(makeTransport(calls), root, "R-20261201-demo");
  assert.match(text, /这条任务还没有群/);
  assert.equal(calls.filter((c) => c.url.includes("/im/v1/chats/")).length, 0);
});

test("TC-POOL-82 已在规划中的任务撤销报错，不动群", async () => {
  const root = makeWorkspace({ ...baseManifest, stage: "规划中", group_chat_id: "oc_existing" }, "规划中");
  const calls: Call[] = [];
  // 已在规划中的任务用 ID 指定（序号只对「已推进」清单生效）
  const text = await undoTaskWithNotice(makeTransport(calls), root, "R-20261201-demo");
  assert.match(text, /本来就在规划中/);
  assert.equal(calls.length, 0);
});

test("TC-POOL-83 撤销通知文案包含需求名、阶段与保留群说明", () => {
  const text = buildUndoNoticeText({ id: "R-1", name: "演示需求", fromStage: "开发中" });
  assert.match(text, /<at user_id="all">/);
  assert.match(text, /演示需求（R-1）已退回「规划中」/);
  assert.match(text, /撤销前阶段：开发中/);
  assert.match(text, /群保留/);
});

test("TC-POOL-84 已有群的任务重新推进：复用原群补人，不改群名、不建第二个群", async () => {
  const root = makeWorkspace({ ...baseManifest, stage: "分析中", avatar_stage: "" });
  const calls: Call[] = [];
  const lines = await provisionGroupsFor(makeTransport(calls), root, ["R-20261201-demo"], "1.5.0", [], {
    includeEveryone: false,
  });

  assert.equal(lines.length, 1);
  assert.match(lines[0], /已复用原群/);
  assert.equal(calls.filter((c) => c.url === "/open-apis/im/v1/chats").length, 0, "不应再建群");
  assert.ok(!calls.some((c) => c.method === "PUT" && (c.data as { name?: string })?.name), "复用不应改群名");
  assert.ok(!lines[0].includes("已复用原群「"), "不应把推算的新群名当作原群名回显");
  const added = calls.find((c) => c.url.endsWith("/im/v1/chats/oc_existing/members") && c.method === "POST");
  assert.ok(added, "应给原群补人");

  const dir = join(root, "知识库", "需求池", "分析中", "R-20261201-demo");
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
  const runtime = readNeedRuntimeState(dir);
  assert.equal(runtime.avatar_stage, "分析中");
  assert.equal(runtime.announced_stage, "分析中");
  assert.equal(manifest.avatar_stage, "", "复用旧群时运行态标记只落本地状态");
  assert.equal(manifest.group_chat_id, "oc_existing");
});
