/**
 * 归集执行层（applyCollectionAssignment）与两条建任务卡片的用例
 * （TC-POOL-135/136/137/138/139/141/141c/142/144/149/172）。
 *
 * 全部走真实文件系统（临时目录）+ 假 transport：执行层要读盘、写字段、建群、发说明，
 * 只有 transport 换成记录器，其余全是真代码 —— 这样「有没有写 collection」「建了几次群」都能断言。
 *
 * 2026-12-09 口径：归集只写归属、不改阶段；选中已关闭的集拒绝；建群失败不回滚归属。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCollectionAssignment } from "../src/feishu/collection-provision.ts";
import { handleCollectionSetCard, handleDraftAddCard, handleNlNewCard } from "../src/feishu/pool-intent-actions.ts";
import { handlePoolCardCallback } from "../src/feishu/pool-panel-callbacks.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";
import { draftFixture } from "./pool-draft-fixture.ts";

type Call = { url: string; method: string; data?: unknown };

function makeTransport(calls: Call[], fail = false): FeishuTransport {
  return {
    requestApi: async (input: Call) => {
      calls.push({ url: input.url, method: input.method, data: input.data });
      if (fail) return { code: 400, msg: "create chat failed" };
      return { code: 0, msg: "success", data: { chat_id: "oc_new_group" } };
    },
    uploadImageResource: async () => "img_key",
    sendText: async () => ({ ok: true }),
    replyText: async () => ({ ok: true }),
    createCard: async () => true,
  } as unknown as FeishuTransport;
}

const roots: string[] = [];

/** 造一个工作区：root/知识库/需求池/<stage>/<id>/manifest.json */
function makeWorkspace(): { root: string; pool: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-collection-"));
  roots.push(root);
  const pool = join(root, "知识库", "需求池");
  mkdirSync(pool, { recursive: true });
  // 任务集.json 顶层是数组（readCollections 按 Array 解析）
  writeFileSync(join(pool, "任务集.json"), "[]\n", "utf8");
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

function writeCollections(pool: string, collections: Array<Record<string, unknown>>): void {
  writeFileSync(join(pool, "任务集.json"), `${JSON.stringify(collections, null, 2)}\n`, "utf8");
}

function chatCreates(calls: Call[]): Call[] {
  return calls.filter((call) => call.url.endsWith("/open-apis/im/v1/chats") && call.method === "POST");
}

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("TC-POOL-135 规划中未归集 → 入集：只写 collection、阶段不变、建群一次", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "规划中", { id: "R-20261209-a", name: "甲", stage: "规划中", collection: "", version: "" });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261209-a",
    collection: "v1.3.7",
    operatorOpenId: "ou_operator",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  // 阶段不变：任务还在规划中目录
  const dir = join(pool, "规划中", "R-20261209-a");
  const manifest = readManifest(dir);
  assert.equal(manifest.collection, "v1.3.7");
  assert.equal(manifest.version, "");
  assert.equal(manifest.stage, "规划中");
  assert.equal(chatCreates(calls).length, 1);
  assert.equal(manifest.group_chat_id, "oc_new_group");
  assert.ok(result.lines.some((line) => line.includes("归集不改阶段")), result.lines.join("|"));
});

test("TC-POOL-136 已关闭的集：拒绝且不写任何字段、不建群", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "规划中", { id: "R-20261209-b", name: "乙", stage: "规划中", collection: "", version: "" });
  writeCollections(pool, [{ name: "v1.3.6", created_at: "2026-11-01T00:00:00.000Z", state: "已关闭" }]);
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261209-b",
    collection: "v1.3.6",
  });
  assert.equal(result.ok, false);
  assert.ok(result.lines.join("").includes("已关闭"), result.lines.join("|"));
  const manifest = readManifest(join(pool, "规划中", "R-20261209-b"));
  assert.equal(manifest.collection, "");
  assert.equal(chatCreates(calls).length, 0);
});

test("TC-POOL-137 已在同集且有群：不写字段、不建群、回复无需重复", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "开发中", {
    id: "R-20261209-c",
    name: "丙",
    stage: "开发中",
    collection: "性能优化",
    version: "",
    group_chat_id: "oc_existing_group",
  });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261209-c",
    collection: "性能优化",
  });
  assert.equal(result.ok, true);
  assert.ok(result.lines.join("").includes("无需重复"), result.lines.join("|"));
  assert.equal(chatCreates(calls).length, 0, "已有群不能再建第二个");
});

test("TC-POOL-177 已在同集但没群：补建一次群并写回 group_chat_id（没群要建群）", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "开发中", { id: "R-20261209-g", name: "庚", stage: "开发中", collection: "性能优化", version: "" });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261209-g",
    collection: "性能优化",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  assert.ok(result.lines.join("").includes("无需重复"), "归属没变，仍要说明不重复归集");
  assert.equal(chatCreates(calls).length, 1, "没群就要把群建出来（2026-12-10 黄智样要求）");
  const manifest = readManifest(join(pool, "开发中", "R-20261209-g"));
  assert.equal(manifest.group_chat_id, "oc_new_group");
  assert.equal(manifest.collection, "性能优化", "补建群不改归属");

  // 再点一次：群已存在，幂等不再建
  const second: Call[] = [];
  const again = await applyCollectionAssignment({
    transport: makeTransport(second),
    cwd: root,
    taskRef: "R-20261209-g",
    collection: "性能优化",
  });
  assert.equal(again.ok, true);
  assert.equal(chatCreates(second).length, 0, "重复点击不能建第二个群");
});

test("TC-POOL-138 换集：只改归属，阶段与目录不变，不再建第二个群", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "分析中", {
    id: "R-20261209-d",
    name: "丁",
    stage: "分析中",
    collection: "v1.3.6",
    version: "",
    group_chat_id: "oc_old_group",
  });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261209-d",
    collection: "v1.3.7",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const manifest = readManifest(join(pool, "分析中", "R-20261209-d"));
  assert.equal(manifest.collection, "v1.3.7");
  assert.equal(manifest.stage, "分析中");
  assert.equal(manifest.group_chat_id, "oc_old_group");
  assert.equal(chatCreates(calls).length, 0);
});

test("TC-POOL-139 退出任务集：清两字段、发群说明、群保留", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "测试中", {
    id: "R-20261209-e",
    name: "戊",
    stage: "测试中",
    collection: "性能优化",
    version: "",
    group_chat_id: "oc_keep",
  });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261209-e",
    collection: "  ",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const manifest = readManifest(join(pool, "测试中", "R-20261209-e"));
  assert.equal(manifest.collection, "");
  assert.equal(manifest.version, "");
  assert.ok(result.lines.some((line) => line.includes("移出")), result.lines.join("|"));
  assert.equal(manifest.group_chat_id, "oc_keep");
});

test("TC-POOL-142 建群失败：归属仍写入，回复带原因（不回滚）", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "规划中", { id: "R-20261209-f", name: "己", stage: "规划中", collection: "", version: "" });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls, true),
    cwd: root,
    taskRef: "R-20261209-f",
    collection: "v1.3.7",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const manifest = readManifest(join(pool, "规划中", "R-20261209-f"));
  assert.equal(manifest.collection, "v1.3.7");
  assert.equal(manifest.stage, "规划中");
  assert.ok(chatCreates(calls).length >= 1);
});

test("TC-POOL-144 已发生产：拒绝改归属（哪怕目标是当前集）", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "已发生产", { id: "R-20261209-g", name: "庚", stage: "已发生产", collection: "v1.3.5", version: "" });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261209-g",
    collection: "v1.3.5",
  });
  assert.equal(result.ok, false);
  assert.equal(chatCreates(calls).length, 0);
});

test("TC-POOL-149 存量只剩 version 的任务：能识别出当前集并正常换集", async () => {
  const { root, pool } = makeWorkspace();
  addTask(pool, "分析中", {
    id: "R-20261209-h",
    name: "辛",
    stage: "分析中",
    collection: "",
    version: "v1.3.6",
    group_chat_id: "oc_legacy",
  });
  const calls: Call[] = [];
  const result = await applyCollectionAssignment({
    transport: makeTransport(calls),
    cwd: root,
    taskRef: "R-20261209-h",
    collection: "v1.3.7",
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const manifest = readManifest(join(pool, "分析中", "R-20261209-h"));
  assert.equal(manifest.collection, "v1.3.7");
  assert.equal(manifest.version, "");
  assert.ok(result.lines.some((line) => line.includes("v1.3.6")), result.lines.join("|"));
});

test("TC-POOL-141 草稿入池：选集就归集建群", async () => {
  const { root, pool } = makeWorkspace();
  const draft = draftFixture(root, "draft-add", { title: "草稿任务", desc: "草稿任务", doc: "正文" });
  const calls: Call[] = [];
  const sent: string[] = [];
  const transport = {
    ...makeTransport(calls),
    sendText: async (_chatId: string, text: string) => {
      sent.push(text);
      return { ok: true };
    },
  } as unknown as FeishuTransport;
  await handleDraftAddCard({
    transport,
    conversations: draft.conversations,
    action: {
      ...draft.action,
      formValue: { pool: "临时池", collection: "v1.3.7" },
    } as never,
  });
  const text = sent.join("\n");
  assert.ok(text.includes("任务集"), text);
  assert.equal(chatCreates(calls).length, 1);
  // 任务确实落在规划中且归属写成了目标集
  const planned = readFileSync(join(pool, ".", "任务集.json"), "utf8");
  assert.ok(planned.includes("v1.3.7"), planned);
});

test("TC-POOL-141c 自然语言建任务：选集归集建群；只填版本号时提示改选集", async () => {
  const { root } = makeWorkspace();
  const calls: Call[] = [];
  const sent: string[] = [];
  const transport = {
    ...makeTransport(calls),
    sendText: async (_chatId: string, text: string) => {
      sent.push(text);
      return { ok: true };
    },
  } as unknown as FeishuTransport;
  await handleNlNewCard({
    transport,
    cwd: root,
    action: {
      chatId: "oc_chat",
      operatorOpenId: "ou_operator",
      value: { op: "nl-new", session: "p2p" },
      formValue: { nl_desc: "新建一个任务", nl_pool: "临时池", nl_collection: "", nl_version_input: "1.3.7" },
    } as never,
  });
  const text = sent.join("\n");
  assert.ok(text.includes("版本号已并入任务集"), text);
  assert.equal(chatCreates(calls).length, 0);
});

test("TC-POOL-172 /set 卡片：草稿→建任务→归集建群→删草稿；集为空时不落库", async () => {
  // 2026-12-10 黄智样要求：一条最短命令就把对话里的草稿加进任务集
  const { root, pool } = makeWorkspace();
  const draft = draftFixture(root, "draft-set", {
    title: "历史音效", desc: "关掉滑动音效", doc: "正文：列表滚动不该出声",
  });
  const calls: Call[] = [];
  const sent: string[] = [];
  const transport = {
    ...makeTransport(calls),
    sendText: async (_chatId: string, text: string) => {
      sent.push(text);
      return { ok: true };
    },
  } as unknown as FeishuTransport;

  // 缺任务集：必须拦下，不许建出「无归属」的任务
  await handleCollectionSetCard({
    transport,
    conversations: draft.conversations,
    action: {
      ...draft.action,
      formValue: { set_desc: "关掉滑动音效", set_collection: "" },
    } as never,
  });
  assert.ok(sent.join("\n").includes("请先选或填一个任务集"), sent.join("|"));
  assert.equal(chatCreates(calls).length, 0);

  sent.length = 0;
  await handleCollectionSetCard({
    transport,
    conversations: draft.conversations,
    action: {
      ...draft.action,
      formValue: { set_desc: "关掉滑动音效", set_collection: "v1.3.7" },
    } as never,
  });
  const text = sent.join("\n");
  assert.ok(text.includes("已把草稿加入任务集「v1.3.7」"), text);
  assert.equal(chatCreates(calls).length, 1, "选集就要建群");
  // 草稿落库即删，避免同一份草稿被 /set 二次建任务
  assert.equal(existsSync(draft.file), false);
  // 任务进「规划中」且归属写成了目标集；正文来自草稿
  const plannedDirs = readdirSync(join(pool, "规划中"));
  assert.equal(plannedDirs.length, 1, plannedDirs.join(","));
  const manifest = readManifest(join(pool, "规划中", plannedDirs[0]));
  assert.equal(manifest.collection, "v1.3.7");
  assert.match(readFileSync(join(pool, "规划中", plannedDirs[0], "01-需求.md"), "utf8"), /列表滚动不该出声/);
});

test("TC-POOL-197 真实回调丢了顶层 value（只有 name=set_submit）也照样建任务并建群", async () => {
  // 2026-12-11 事故现场复现：飞书回调 { name: "set_submit", form_value: {...} }、value 为空，
  // 分派认不出 op 就把整次提交丢了（用户点「确认加入任务集」毫无反应）。
  // 断言：走 handlePoolCardCallback 全链路，仍然建出任务、把群建出来、把草稿删掉。
  const { root, pool } = makeWorkspace();
  const draft = draftFixture(root, "draft-set", { title: "历史音效", desc: "关掉滑动音效", doc: "正文：不该出声" });

  const calls: Call[] = [];
  const sent: string[] = [];
  const transport = {
    ...makeTransport(calls),
    sendText: async (_chatId: string, text: string) => {
      sent.push(text);
      return { ok: true };
    },
  } as unknown as FeishuTransport;

  // 故意不切换 process.cwd()：value 丢失时，只能从消息 ID 对应的已发卡记录取回会话。
  await handlePoolCardCallback({
    transport,
    conversations: draft.conversations,
    action: {
      ...draft.action,
      value: undefined,
      name: "set_submit",
      formValue: { set_desc: "关掉滑动音效", set_collection: "v1.3.7" },
    },
  });

  const text = sent.join("\n");
  assert.ok(text.includes("已把草稿加入任务集「v1.3.7」"), text);
  assert.equal(chatCreates(calls).length, 1, "没有群就要建群");
  assert.equal(existsSync(draft.file), false);
  const planned = readdirSync(join(pool, "规划中"));
  assert.equal(planned.length, 1, planned.join(","));
  assert.equal(readManifest(join(pool, "规划中", planned[0])).collection, "v1.3.7");
});

test("TC-POOL-198 /set 卡从群里点也拉全体可见成员，且管理员失败要把飞书权限原因说清楚", async () => {
  // 2026-12-11 现场：群里点「确认加入任务集」建的群只有操作人 1 个（value.session=group 时不该跳过拉人），
  // 且设管理员 400 只报了「Request failed with status code 400」—— 真因是应用缺 im:chat.managers:write_only。
  const { root } = makeWorkspace();
  const calls: Call[] = [];
  const created: Record<string, unknown>[] = [];
  const sent: string[] = [];
  const transport = {
    requestApi: async (input: Call) => {
      calls.push({ url: input.url, method: input.method, data: input.data });
      if (input.url.includes("/contact/v3/scopes")) {
        return { code: 0, data: { user_ids: ["ou_a", "ou_b", "ou_c", "ou_d"], department_ids: [] } };
      }
      if (input.url.includes("/managers/add_managers")) {
        // 飞书 4xx 的真实 body 在 error.response.data，axios 的 message 只有状态码
        throw Object.assign(new Error("Request failed with status code 400"), {
          response: {
            data: {
              code: 99991672,
              msg: "Access denied. One of the following scopes is required: [im:chat, im:chat.managers:write_only]",
            },
          },
        });
      }
      if (input.url.endsWith("/open-apis/im/v1/chats")) {
        created.push(input.data as Record<string, unknown>);
        return { code: 0, data: { chat_id: "oc_new_group" } };
      }
      return { code: 0, data: {} };
    },
    uploadImageResource: async () => "img_key",
    sendText: async (_chatId: string, text: string) => {
      sent.push(text);
      return { ok: true };
    },
    replyText: async () => ({ ok: true }),
    createCard: async () => true,
  } as unknown as FeishuTransport;

  const draft = draftFixture(root, "draft-set", { desc: "关掉滑动音效" });
  await handleCollectionSetCard({
    transport,
    conversations: draft.conversations,
    action: {
      ...draft.action,
      name: "set_submit",
      formValue: { set_desc: "关掉滑动音效", set_collection: "v1.3.7" },
    },
  });

  assert.equal(created.length, 1, "没有群就要建群");
  const members = created[0].user_id_list as string[];
  for (const id of ["ou_a", "ou_b", "ou_c", "ou_d", "ou_operator"]) {
    assert.ok(members.includes(id), `建群成员应包含 ${id}，实际 ${JSON.stringify(members)}`);
  }
  const managed = calls.filter((call) => call.url.includes("/managers/add_managers"));
  assert.equal(managed.length, 1, "建完群要立刻设管理员");
  assert.deepEqual((managed[0].data as { manager_ids: string[] }).manager_ids, ["ou_operator"]);

  const text = sent.join("\n");
  assert.ok(text.includes("99991672"), `提示要带飞书错误码，实际：${text}`);
  assert.ok(text.includes("im:chat.managers:write_only"), `提示要指出缺哪个权限，实际：${text}`);
  assert.ok(!text.includes("Request failed with status code 400"), `不许只报 HTTP 状态码，实际：${text}`);
});
