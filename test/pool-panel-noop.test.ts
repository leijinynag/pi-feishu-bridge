/**
 * 任务池「点了没反应」防回归用例：
 * 推进卡字段不全（没勾任务 / 版本空 / 版本格式不对）必须回一句提示，
 * 未实现的面板操作也必须刷出说明，不能静默吞掉点击。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { chdir } from "node:process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlePoolCardCallback, poolPushSubmission } from "../src/feishu/pool-panel-callbacks.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";
import { handlePoolPanelAction } from "../src/feishu/pool-panel-actions.ts";

const roots: string[] = [];

/** 造一个只有需求池骨架的临时工作区（各阶段目录都建好，读列表不会因缺目录报错） */
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-pool-noop-"));
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产", "回收站"]) {
    mkdirSync(join(root, "知识库", "需求池", stage), { recursive: true });
  }
  roots.push(root);
  return root;
}

test("TC-POOL-120 推进卡提交识别：没勾任务 / 缺版本 / 垃圾回调三种边界", () => {
  // 勾了任务但没填版本：认作提交（要提示「版本号必填」）
  assert.deepEqual(poolPushSubmission({ ids: ["R-1"], version: "" }), { taskCount: 1, versionRaw: "" });
  // 没勾任务但填了版本：ids 是空数组也算提交（要提示「先勾选任务」）
  assert.deepEqual(poolPushSubmission({ ids: [], version: "1.2.0" }), { taskCount: 0, versionRaw: "1.2.0" });
  // 飞书 form_submit 把字段包在 form 里，两种形态都要认
  assert.deepEqual(poolPushSubmission({ form: { ids: ["R-1", "R-2"], version_pick: "v1.3.6" } }), {
    taskCount: 2,
    versionRaw: "v1.3.6",
  });
  // 一个相关键都没有 = 陌生回调，不能当成「用户操作」去回提示
  assert.equal(poolPushSubmission({ op: "help" }), undefined);
  assert.equal(poolPushSubmission(null), undefined);
  assert.equal(poolPushSubmission("x"), undefined);
});

test("TC-POOL-121 推进卡一张都没勾就点确认：回面板并说清先勾任务", async () => {
  const root = tempRoot();
  const prev = process.cwd();
  chdir(root);
  try {
    const card = (await handlePoolCardCallback({
      action: {
        messageId: "om_x",
        chatId: "oc_x",
        operatorOpenId: "ou_x",
        value: {},
        formValue: { ids: [], version: "1.2.0" },
      } as any,
      transport: { sendText: async () => undefined } as any,
    })) as any;
    assert.ok(card, "必须有卡片返回，不能静默");
    const text = JSON.stringify(card.body);
    assert.ok(text.includes("还没勾选任务"), `要提示先勾任务，实际：${text.slice(0, 200)}`);
    assert.ok(text.includes("确认推进"), "提示里要说清点哪个按钮");
  } finally {
    chdir(prev);
  }
});

test("TC-POOL-122 版本号格式不对：提示按 1.2.0 填，而不是说「必填」", async () => {
  const root = tempRoot();
  const prev = process.cwd();
  chdir(root);
  try {
    const card = (await handlePoolCardCallback({
      action: {
        messageId: "om_x",
        chatId: "oc_x",
        operatorOpenId: "ou_x",
        value: {},
        formValue: { ids: ["R-1"], version: "版本一" },
      } as any,
      transport: { sendText: async () => undefined } as any,
    })) as any;
    const text = JSON.stringify(card?.body ?? {});
    assert.ok(text.includes("格式不对"), `要提示格式不对，实际：${text.slice(0, 200)}`);
    assert.ok(!text.includes("版本号必填"), "已经填了版本号，不能说必填");
  } finally {
    chdir(prev);
  }
});

test("TC-POOL-123 未实现的面板操作：刷出说明，不能返回 undefined", async () => {
  const root = tempRoot();
  const card = (await handlePoolPanelAction({
    action: { messageId: "om_x", chatId: "oc_x", operatorOpenId: "ou_x", value: {} } as any,
    panelAction: { op: "not-implemented-yet" } as any,
    cwd: root,
  })) as any;
  assert.ok(card, "未实现的操作也要回一张卡");
  const text = JSON.stringify(card.body);
  assert.ok(text.includes("暂时没有可执行的内容"), `要说明没执行，实际：${text.slice(0, 200)}`);
});

type ChatCall = { url: string; method: string };

/** 记下建群请求的假 transport（建群是 POST /open-apis/im/v1/chats） */
function makeGroupTransport(calls: ChatCall[]): FeishuTransport {
  return {
    requestApi: async (input: any) => {
      calls.push({ url: String(input.url), method: String(input.method) });
      return { code: 0, msg: "success", data: { chat_id: "oc_new_group" } };
    },
    uploadImageResource: async () => "img_key",
    sendText: async () => ({ ok: true }),
    replyText: async () => ({ ok: true }),
    createCard: async () => true,
  } as unknown as FeishuTransport;
}

function chatCreates(calls: ChatCall[]): ChatCall[] {
  return calls.filter((call) => call.url.endsWith("/open-apis/im/v1/chats") && call.method === "POST");
}

/** 读需求池里唯一那条规划中任务的 manifest */
function readOnlyManifest(root: string): Record<string, unknown> {
  const dir = join(root, "知识库", "需求池", "规划中");
  const ids = readdirSync(dir);
  assert.equal(ids.length, 1, `规划中应该只有一条任务，实际：${ids.join(",")}`);
  return JSON.parse(readFileSync(join(dir, ids[0], "manifest.json"), "utf8")) as Record<string, unknown>;
}

test("TC-POOL-178 面板新建任务选了普通任务集：建任务即归集并建群（选任何集都建群）", async () => {
  const root = tempRoot();
  const prev = process.cwd();
  chdir(root);
  try {
    const calls: ChatCall[] = [];
    const card = (await handlePoolCardCallback({
      action: {
        messageId: "om_x",
        chatId: "oc_x",
        operatorOpenId: "ou_x",
        value: { op: "new" },
        formValue: { desc: "普通集建群验证", pool: "临时池", collection: "线上问题" },
      } as any,
      transport: makeGroupTransport(calls),
    })) as any;
    assert.ok(card, "建任务后必须刷回面板");
    const manifest = readOnlyManifest(root);
    assert.equal(manifest.collection, "线上问题", "任务要归到选中的集");
    assert.equal(manifest.stage, "规划中", "归集不改阶段");
    assert.equal(chatCreates(calls).length, 1, "选了集就要建群（不限版本号形态）");
    assert.equal(manifest.group_chat_id, "oc_new_group");
  } finally {
    chdir(prev);
  }
});

test("TC-POOL-179 面板新建任务不选集：直接拒绝并提示，不建任务不建群", async () => {
  // 2026-12-14 黄智样要求「新建任务去掉选池子，直接选任务集」：任务集改成必选，
  // 不选集不能再建出一条无人管的任务，必须刷出提示让用户回去选
  const root = tempRoot();
  const prev = process.cwd();
  chdir(root);
  try {
    const calls: ChatCall[] = [];
    const card = (await handlePoolCardCallback({
      action: {
        messageId: "om_x",
        chatId: "oc_x",
        operatorOpenId: "ou_x",
        value: { op: "new" },
        formValue: { desc: "不选集不建群", collection: "" },
      } as any,
      transport: makeGroupTransport(calls),
    })) as any;
    assert.ok(card, "必须返回卡片，不能静默");
    const text = JSON.stringify(card.body);
    assert.ok(text.includes("必须先选任务集"), text.slice(0, 300));
    // 规划中一条任务都没建出来
    assert.equal(readdirSync(join(root, "知识库", "需求池", "规划中")).length, 0, "没选集不该建任务");
    assert.equal(chatCreates(calls).length, 0, "没选集不该建群");
  } finally {
    chdir(prev);
  }
});

test("TC-BRIDGE-CMDCARD-09 「← 返回任务池」按卡片自带 cwd 回面板，不看 daemon 的 process.cwd()", async () => {
  // 2026-12-11：二级卡（版本清单 / 发版审查 / 发版确认）的返回按钮都带 cwd；
  // 若实现回落到 process.cwd()，卡片换了工作区就会回到错的面板
  const rootA = tempRoot();
  const baseB = mkdtempSync(join(tmpdir(), "pi-pool-back-"));
  roots.push(baseB);
  const rootB = join(baseB, "ws");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产", "回收站"]) {
    mkdirSync(join(rootB, "知识库", "需求池", stage), { recursive: true });
  }
  seedPlanningNeed(rootA, "R-APWRONG", "错工作区的需求");
  seedPlanningNeed(rootB, "R-BPBACK", "正确工作区的需求");
  const prev = process.cwd();
  chdir(rootA);
  try {
    const card = (await handlePoolCardCallback({
      action: {
        messageId: "om_x",
        chatId: "oc_x",
        operatorOpenId: "ou_x",
        value: { op: "back-to-pool", cwd: rootB },
      } as any,
      transport: { sendText: async () => undefined } as any,
    })) as any;
    assert.ok(card, "返回任务池必须刷出面板卡");
    const text = JSON.stringify(card.body);
    assert.ok(text.includes("R-BPBACK"), "面板必须渲染卡片 cwd 那个工作区");
    assert.ok(!text.includes("R-APWRONG"), "不能回落到 daemon 的 process.cwd()（回潮即红）");
  } finally {
    chdir(prev);
  }
});

/** 往规划中塞一条任务，用来区分「面板读的是哪个工作区」 */
function seedPlanningNeed(root: string, id: string, name: string): void {
  const dir = join(root, "知识库", "需求池", "规划中", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ id, name, pool: "临时池", created_at: "2026-12-11T00:00:00.000Z" }),
    "utf8",
  );
}

test.after(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
