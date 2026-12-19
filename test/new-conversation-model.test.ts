/** 只创建离线 Pi 会话，不发模型请求；飞书状态、模型目录、历史和工作区全部隔离。 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { FeishuMessage, FeishuState, ModelSelection } from "../src/feishu/types.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

const home = mkdtempSync(join(tmpdir(), "feishu-new-model-"));
const agent = join(home, "agent");
process.env.HOME = process.env.USERPROFILE = home;
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_CODING_AGENT_SESSION_DIR = join(home, "sessions");
process.env.FEISHU_DATA_DIR = join(home, "feishu");
process.env.PI_OFFLINE = "1";
test.after(() => rmSync(home, { recursive: true, force: true }));

const { PiConversationRuntime } = await import("../src/adapters/pi/PiConversationRuntime.ts");
const { handleFeishuCommand } = await import("../src/feishu/message-commands.ts");
const { STATE_PATH, writeJson } = await import("../src/feishu/config.ts");
const ds = { provider: "fixture-ds", id: "flash" };
const gpt = { provider: "fixture-gpt", id: "astra" };
const group = "group:oc_test";
const topic = `${group}:thread:om_test`;
const dm = "p2p:ou_test";
const noop = async () => {};

writeJson(join(agent, "models.json"), {
  providers: Object.fromEntries([ds, gpt].map(({ provider, id }) => [provider, {
    api: "openai-completions", baseUrl: "https://example.invalid/v1", apiKey: "fixture",
    models: [{ id, reasoning: true, input: provider === gpt.provider ? ["text", "image"] : ["text"] }],
  }])),
});
writeJson(join(agent, "settings.json"), { defaultProvider: ds.provider, defaultModel: ds.id });

function setDefault(ws: string, model: ModelSelection) {
  writeJson(join(ws, ".pi", "settings.json"), {
    defaultProvider: model.provider, defaultModel: model.id, defaultThinkingLevel: "high",
  });
}

function workspace(model?: ModelSelection) {
  const ws = mkdtempSync(join(home, "ws-"));
  if (model) setDefault(ws, model);
  return ws;
}

function saved(): FeishuState {
  return JSON.parse(readFileSync(STATE_PATH, "utf8"));
}

class Runtime extends PiConversationRuntime {
  async inspectSession(key: string) {
    const session = await this.getSession(key);
    return { id: session.model?.id, provider: session.model?.provider, thinkingLevel: session.thinkingLevel };
  }
}

async function sendNew(conversations: Runtime, key: string) {
  const replies: string[] = [];
  const transport = {
    async replyText(_id: string, text: string) { replies.push(text); },
  } as FeishuTransport;
  const msg = { messageId: "om_new", chatType: key.startsWith("p2p:") ? "p2p" : "group" } as FeishuMessage;
  const handled = await handleFeishuCommand({ conversations, getTransport: () => transport, hooks: {} }, msg, key, "/new");
  assert.equal(handled, true);
  assert.equal(replies.length, 1);
  return replies[0];
}

test.beforeEach(() => writeJson(STATE_PATH, { sessions: {} }));

for (const key of [group, dm]) {
  test(`${key} /new 只清自己的覆盖和旧上下文，保留历史、工作区和其他会话`, async (t) => {
    const ws = workspace(gpt);
    const history = join(ws, "old.jsonl");
    writeFileSync(history, "旧会话历史\n");
    const old = { ...ds, thinkingLevel: "low" };
    writeJson(STATE_PATH, {
      sessions: { [key]: history, other: "other.jsonl" },
      models: { [key]: old, other: old }, workspaces: { [key]: ws },
    });
    const runtime = new Runtime(workspace(ds));
    t.after(() => runtime.resetMemory());
    assert.equal((await runtime.getSelectedModel(key))?.id, ds.id);
    const reply = await sendNew(runtime, key);
    assert.deepEqual(saved(), { sessions: { other: "other.jsonl" }, models: { other: old }, workspaces: { [key]: ws } });
    assert.equal(readFileSync(history, "utf8"), "旧会话历史\n");
    assert.equal(runtime.getWorkspace(key), ws);
    assert.equal((await runtime.getSelectedModel(key))?.supportsImage, true);
    assert.deepEqual(await runtime.inspectSession(key), { ...gpt, thinkingLevel: "high" });
    assert.match(reply, /工作区默认/);
  });
}

test("普通话题继承群；主动 /new 跳过群模型，重载后依然生效，仍可手动重选", async (t) => {
  const ws = workspace(gpt);
  writeJson(STATE_PATH, { sessions: {}, models: { [group]: ds } });
  const runtime = new Runtime(ws);
  t.after(() => runtime.resetMemory());
  assert.equal((await runtime.inspectSession(topic)).id, ds.id);
  await sendNew(runtime, topic);
  assert.equal((await runtime.getSelectedModel(topic))?.id, gpt.id);
  const reloaded = new Runtime(ws);
  t.after(() => reloaded.resetMemory());
  assert.deepEqual(await reloaded.inspectSession(topic), { ...gpt, thinkingLevel: "high" });
  assert.equal((await reloaded.getSelectedModel(group))?.id, ds.id);
  assert.equal((await reloaded.getSelectedModel(`${group}:thread:om_other`))?.id, ds.id);
  await reloaded.selectModel(topic, ds.provider, ds.id, noop);
  assert.equal((await reloaded.getSelectedModel(topic))?.id, ds.id);
  await sendNew(reloaded, topic);
  assert.equal((await reloaded.inspectSession(topic)).id, gpt.id);
});

test("桥接运行期间修改默认模型：/new 的预览和新会话都读取最新值，不固定具体模型", async (t) => {
  const ws = workspace(ds);
  const runtime = new Runtime(ws);
  t.after(() => runtime.resetMemory());
  assert.equal((await runtime.inspectSession(group)).id, ds.id);
  setDefault(ws, gpt);
  assert.equal((await runtime.getSelectedModel(group))?.id, ds.id, "没有 /new 不动已开的会话");
  await sendNew(runtime, group);
  assert.equal((await runtime.getSelectedModel(group))?.id, gpt.id);
  assert.equal((await runtime.inspectSession(group)).id, gpt.id);
  rmSync(join(ws, ".pi", "settings.json"));
  await sendNew(runtime, group);
  assert.equal((await runtime.getSelectedModel(group))?.id, ds.id, "无项目设置时用全局设置");
  assert.equal((await runtime.inspectSession(group)).id, ds.id);
});

test("后台任务只重置上下文，保留原模型与思考档位", async () => {
  const key = "schedule:fixture";
  const selection = { ...ds, thinkingLevel: "low" };
  writeJson(STATE_PATH, { sessions: { [key]: "previous.jsonl" }, models: { [key]: selection } });
  const runtime = new Runtime(workspace(gpt));
  await runtime.newConversation(key, noop);
  assert.deepEqual(saved().sessions, {});
  assert.deepEqual(saved().models?.[key], selection);
  assert.equal((await runtime.getSelectedModel(key))?.id, ds.id);
});

test("/new 写盘失败不报成功、不丢内存绑定，修复后可重试", async () => {
  writeJson(STATE_PATH, { sessions: {}, models: { [group]: ds } });
  const runtime = new Runtime(workspace(gpt));
  rmSync(STATE_PATH);
  mkdirSync(STATE_PATH);
  try {
    assert.match(await sendNew(runtime, group), /Pi error/);
    assert.equal((await runtime.getSelectedModel(group))?.id, ds.id);
  } finally {
    rmSync(STATE_PATH, { recursive: true });
  }
  await sendNew(runtime, group);
  assert.equal((await runtime.getSelectedModel(group))?.id, gpt.id);
});
