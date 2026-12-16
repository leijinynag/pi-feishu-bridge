/**
 * 话题会话（引用回复产生的 `group:<chat>:thread:<id>` key）模型继承测试。
 *
 * 背景（2026-12-16）：BD 群里用 /model 把群主会话切到 gpt-6.3-astra 后，
 * 在群里「引用回复」机器人消息会走一个带 `:thread:` 的新 key，该 key 没模型设置
 * 就回落默认 deepseek-flash —— 表现成「中途被自动切成 deepseek」。
 * 规则：话题 key 无自己的模型设置时继承群主会话（`group:<chat>`）的模型。
 *
 * 不联网：假 model runtime（注入 modelRuntimePromise）+ 临时 FEISHU_DATA_DIR / HOME。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-thread-model-data-"));
const homeDir = mkdtempSync(join(tmpdir(), "feishu-thread-model-home-"));
process.env.FEISHU_DATA_DIR = dataDir;
process.env.HOME = homeDir;

const { PiConversationRuntime, parentConversationKey } = await import("../src/adapters/pi/PiConversationRuntime.ts");

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(homeDir, { recursive: true, force: true });
});

const ASTRA = { provider: "openai-codex", id: "gpt-6.3-astra" };
const DEEPSEEK = { provider: "deepseek", id: "deepseek-flash" };

/** 假 model runtime：getModel / hasConfiguredAuth / getAvailable（getSelectedModel 只用到 these） */
function fakeModelRuntime() {
  const models = [ASTRA, DEEPSEEK];
  return {
    getModel: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
    hasConfiguredAuth: () => true,
    getAvailable: async () => models,
    sessionOptions: {},
  };
}

/** 起一个临时工作区（settings 默认模型 = deepseek-flash）+ 注入了假 model runtime 的 runtime */
function makeRuntime(): PiConversationRuntime {
  const ws = mkdtempSync(join(tmpdir(), "feishu-thread-model-ws-"));
  mkdirSync(join(ws, ".pi"), { recursive: true });
  writeFileSync(join(ws, ".pi", "settings.json"), JSON.stringify({
    defaultProvider: DEEPSEEK.provider,
    defaultModel: DEEPSEEK.id,
  }), "utf8");
  const runtime = new PiConversationRuntime(ws);
  (runtime as any).modelRuntimePromise = Promise.resolve(fakeModelRuntime());
  return runtime;
}

test("parentConversationKey: 话题 key 取群主 key，其余返回 undefined", () => {
  assert.equal(
    parentConversationKey("group:oc_01d102:thread:om_x100b7d1d995e74a8c48d4c78fd7dfb6"),
    "group:oc_01d102",
  );
  assert.equal(parentConversationKey("group:oc_01d102"), undefined);
  assert.equal(parentConversationKey("p2p:ou_4488ecbbd6bed907299bc2bc95168147"), undefined);
  assert.equal(parentConversationKey(":thread:om_1"), undefined);
});

test("话题会话继承群主会话显式模型（群 = astra → 话题也是 astra）", async () => {
  const runtime = makeRuntime();
  const groupKey = "group:oc_01d102";
  const threadKey = "group:oc_01d102:thread:om_x100b7d1d995e74a8c48d4c78fd7dfb6";
  (runtime as any).state.models[groupKey] = { provider: ASTRA.provider, id: ASTRA.id };

  const model = await runtime.getSelectedModel(threadKey);
  assert.equal(model?.provider, ASTRA.provider);
  assert.equal(model?.id, ASTRA.id);

  // 必红自检：去掉继承逻辑后，这里会回落到 settings 默认 deepseek-flash
  assert.notEqual(model?.id, DEEPSEEK.id);
});

test("话题会话自己的 /model 设置优先于群主会话", async () => {
  const runtime = makeRuntime();
  const groupKey = "group:oc_01d102";
  const threadKey = "group:oc_01d102:thread:om_x100b7d1d995e74a8c48d4c78fd7dfb6";
  (runtime as any).state.models[groupKey] = { provider: ASTRA.provider, id: ASTRA.id };
  (runtime as any).state.models[threadKey] = { provider: DEEPSEEK.provider, id: DEEPSEEK.id };

  const model = await runtime.getSelectedModel(threadKey);
  assert.equal(model?.provider, DEEPSEEK.provider);
  assert.equal(model?.id, DEEPSEEK.id);
});

test("群主会话没有覆盖表但已有会话实际模型时，话题会话继承该会话模型", async () => {
  const runtime = makeRuntime();
  const groupKey = "group:oc_01d102";
  const threadKey = "group:oc_01d102:thread:om_x100b7d1d995e74a8c48d4c78fd7dfb6";
  (runtime as any).sessions.set(groupKey, Promise.resolve({ model: ASTRA }));

  const model = await runtime.getSelectedModel(threadKey);
  assert.equal(model?.provider, ASTRA.provider);
  assert.equal(model?.id, ASTRA.id);
});

test("群主会话也没设模型时，话题会话照旧回落 settings 默认", async () => {
  const runtime = makeRuntime();
  const threadKey = "group:oc_01d102:thread:om_x100b7d1d995e74a8c48d4c78fd7dfb6";

  const model = await runtime.getSelectedModel(threadKey);
  assert.equal(model?.provider, DEEPSEEK.provider);
  assert.equal(model?.id, DEEPSEEK.id);
});

test("非话题 key（p2p / 群主会话）不继承、照旧读自己的设置", async () => {
  const runtime = makeRuntime();
  const groupKey = "group:oc_01d102";
  (runtime as any).state.models[groupKey] = { provider: ASTRA.provider, id: ASTRA.id };

  const p2pModel = await runtime.getSelectedModel("p2p:ou_4488ecbbd6bed907299bc2bc95168147");
  assert.equal(p2pModel?.provider, DEEPSEEK.provider);
  assert.equal(p2pModel?.id, DEEPSEEK.id);

  const groupModel = await runtime.getSelectedModel(groupKey);
  assert.equal(groupModel?.provider, ASTRA.provider);
  assert.equal(groupModel?.id, ASTRA.id);
});
