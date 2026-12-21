/**
 * 非版本号任务集随集建群（`ensureCollectionGroup`）的用例（TC-POOL-161/162/163/164）。
 *
 * 口径来源（2026-12-06 用户）：「修改任务集的流程，加任务集时，任务集不是版本号，
 * 假如没有群也要建群」。三种入口都要覆盖：面板归集（plain）、版本集移出（leave）、草稿入池。
 *
 * 与既有 collection-provision.test.ts 一样：真实临时目录 + 假 transport，
 * transport 只记录请求，其余全是真代码 —— 这样「建了几次群、群名是什么、字段写没写」都能断言。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCollectionAssignment } from "../src/feishu/collection-provision.ts";
import { readNeedRuntimeState } from "../src/feishu/need-runtime-state.ts";
import { handleDraftAddCard } from "../src/feishu/pool-intent-actions.ts";
import { draftFixture } from "./pool-draft-fixture.ts";
import { buildCollectionGroupName } from "../src/feishu/group-provision.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

type Call = { url: string; method: string; data?: unknown };

function makeTransport(calls: Call[]): FeishuTransport {
  // 群头像：PUT 后记住，GET 时回读——桥接新逻辑要求「设置后回读校验」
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
      return { code: 0, msg: "success", data: { chat_id: "oc_collection_group" } };
    },
    uploadImageResource: async () => "img_key",
    sendText: async () => ({ ok: true }),
    replyText: async () => ({ ok: true }),
    createCard: async () => true,
  } as unknown as FeishuTransport;
}

const roots: string[] = [];

function makeWorkspace(): { root: string; pool: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-collection-group-"));
  roots.push(root);
  const pool = join(root, "知识库", "需求池");
  mkdirSync(pool, { recursive: true });
  writeFileSync(join(pool, "版本.json"), "[]\n", "utf8");
  writeFileSync(join(pool, "任务集.json"), `${JSON.stringify({ collections: [] }, null, 2)}\n`, "utf8");
  return { root, pool };
}

function addTask(pool: string, stage: string, manifest: Record<string, unknown>): string {
  const dir = join(pool, stage, String(manifest.id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(join(dir, "01-需求.md"), "# 需求\n\n背景与要做的事\n", "utf8");
  return dir;
}

function readManifest(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
}

function chatCreates(calls: Call[]): Call[] {
  return calls.filter((call) => call.url === "/open-apis/im/v1/chats" && call.method === "POST");
}

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("TC-POOL-161 规划中任务入非版本集：需求名在前、集名在后，建群一次并写回群号", async () => {
  const { root, pool } = makeWorkspace();
  const dir = addTask(pool, "规划中", {
    id: "R-20261206-g1",
    name: "丙",
    stage: "规划中",
    collection: "",
    version: "",
  });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261206-g1",
    collection: "线上问题",
    operatorOpenId: "ou_operator",
    includeEveryone: false,
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const creates = chatCreates(calls);
  assert.equal(creates.length, 1, `普通集也要建群且只建一次：${JSON.stringify(calls)}`);
  assert.equal((creates[0].data as { name?: string }).name, "丙-R-20261206-g1-线上问题");
  const manifest = readManifest(dir);
  assert.equal(manifest.collection, "线上问题");
  assert.equal(manifest.group_chat_id, "oc_collection_group");
  // 规划中也有专属头像（2026-12-21）：建群即挂上并只写本地状态，不写 manifest
  assert.equal(manifest.avatar_stage, undefined);
  assert.equal(readNeedRuntimeState(dir).avatar_stage, "规划中");
  assert.ok(calls.some((c) => c.method === "PUT" && /\/im\/v1\/chats\/oc_collection_group$/.test(c.url)), "应该 PUT 群头像");
  assert.ok(result.lines.some((line) => line.includes("已建群「丙-R-20261206-g1-线上问题」")), result.lines.join("|"));
});

test("TC-POOL-162 已有群再入非版本集：不重复建群、不写新群号", async () => {
  const { root, pool } = makeWorkspace();
  const dir = addTask(pool, "开发中", {
    id: "R-20261206-g2",
    name: "丁",
    stage: "开发中",
    collection: "",
    version: "",
    group_chat_id: "oc_old_group",
  });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261206-g2",
    collection: "线上问题",
    operatorOpenId: "ou_operator",
    includeEveryone: false,
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  assert.equal(chatCreates(calls).length, 0, `已有群不该再建：${JSON.stringify(calls)}`);
  assert.equal(readManifest(dir).group_chat_id, "oc_old_group");
  assert.ok(!calls.some((c) => c.method === "PUT" && (c.data as { name?: string })?.name), "已有群不改名");
  assert.ok(!result.lines.some((line) => line.includes("已建群")), result.lines.join("|"));
});

test("TC-POOL-163 从版本集移出到普通集且原本无群：补建群、版本号已清空", async () => {
  const { root, pool } = makeWorkspace();
  const dir = addTask(pool, "分析中", {
    id: "R-20261206-g3",
    name: "戊",
    stage: "分析中",
    collection: "v1.3.7",
    version: "v1.3.7",
  });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261206-g3",
    collection: "线上问题",
    operatorOpenId: "ou_operator",
    includeEveryone: false,
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const manifest = readManifest(dir);
  assert.equal(manifest.collection, "线上问题");
  assert.equal(manifest.version, "");
  assert.equal(manifest.group_chat_id, "oc_collection_group");
  const creates = chatCreates(calls);
  assert.equal(creates.length, 1, `移出后无群要补建：${JSON.stringify(calls)}`);
  assert.equal((creates[0].data as { name?: string }).name, "戊-R-20261206-g3-线上问题");
  // 已推进任务要立刻挂当前阶段头像，不能等 5 分钟同步；只写本地状态，不写 manifest
  assert.equal(manifest.avatar_stage, undefined);
  assert.equal(readNeedRuntimeState(dir).avatar_stage, "分析中");
});

test("TC-POOL-164 草稿入池到非版本集：建群、群名带集名、不带 v 前缀", async () => {
  const { root, pool } = makeWorkspace();
  mkdirSync(join(pool, "规划中"), { recursive: true });
  const draft = draftFixture(root, "draft-add", { title: "草稿任务", desc: "草稿任务的一句说明" });
  const calls: Call[] = [];
  const transport = makeTransport(calls);
  const sent: string[] = [];
  (transport as unknown as { sendText: (chat: string, text: string) => Promise<{ ok: boolean }> }).sendText = async (_chat, text) => {
    sent.push(text);
    return { ok: true };
  };
  await handleDraftAddCard({
    action: { ...draft.action, formValue: { pool: "临时池", collection: "线上问题" } },
    transport,
    conversations: draft.conversations,
  });
  const creates = chatCreates(calls);
  assert.equal(creates.length, 1, `草稿入普通集也要建群：${JSON.stringify(calls)}`);
  const groupName = (creates[0].data as { name?: string }).name ?? "";
  // 需求 ID 带建单当天日期，不能写死具体日期（跨天后这条会假红）
  assert.match(groupName, /^草稿任务的一句说明-R-\d{8}-线上问题$/);
  assert.ok(sent.some((text) => text.includes(`已建群「${groupName}」`)));
});

test("任务集建群：同日同名保留序号，普通集原样后置，长集名不挤掉需求名与编号", () => {
  const need = { id: "R-20261206-水果机-优化-2", name: "水果机-优化" };
  assert.equal(buildCollectionGroupName(" 线上问题 ", need), "水果机-优化-R-20261206-2-线上问题");
  assert.equal(buildCollectionGroupName("1.3.6", need), "水果机-优化-R-20261206-2-1.3.6");
  const long = buildCollectionGroupName("很长的任务集名字".repeat(8), { id: "R-20261206-x", name: "名" });
  assert.equal(long.length, 60);
  assert.ok(long.startsWith("名-R-20261206-x-很长"));
});
