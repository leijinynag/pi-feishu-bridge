/** 用离线 Pi 会话核对标题落盘与恢复，飞书及通讯录请求全部由替身接管。 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { FeishuTransport } from "../src/feishu/transport.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "feishu-auto-name-")));
const agent = join(home, "agent");
process.env.HOME = process.env.USERPROFILE = home;
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_CODING_AGENT_SESSION_DIR = join(home, "sessions");
process.env.PI_OFFLINE = "1";
process.env.FEISHU_DATA_DIR = join(home, "feishu");
process.env.FEISHU_APP_ID = "cli_fixture";
process.env.FEISHU_APP_SECRET = "fixture";
process.env.FEISHU_DOMAIN = "feishu";
test.after(() => rmSync(home, { recursive: true, force: true }));

const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { PiConversationRuntime } = await import("../src/adapters/pi/PiConversationRuntime.ts");
const { FeishuMessageHandler } = await import("../src/feishu/message-handler.ts");
const { resolveFeishuSessionName } = await import("../src/feishu/session-name.ts");
const { resetUserNameCache } = await import("../src/feishu/user-name.ts");
const { writeJson, STATE_PATH } = await import("../src/feishu/config.ts");
writeJson(join(agent, "models.json"), { providers: { fixture: {
  api: "openai-completions", baseUrl: "https://example.invalid/v1", apiKey: "fixture",
  models: [{ id: "offline", input: ["text"] }],
} } });
writeJson(join(agent, "settings.json"), { defaultProvider: "fixture", defaultModel: "offline" });

const group = "group:oc_team";
const noop = async () => {};
const start = Date.parse("2026-12-19T15:59:58.987Z");
class Runtime extends PiConversationRuntime {
  open(key: string) { return this.getSession(key); }
}

function fixture(t: TestContext) {
  resetUserNameCache();
  writeJson(STATE_PATH, { sessions: {} });
  const cwd = mkdtempSync(join(home, "ws-"));
  const requests: unknown[] = [];
  const contacts: string[] = [];
  const names = new Map<string, string | Promise<string>>([["ou_owner", "张三"], ["ou_sender", "李四"]]);
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/auth/v3/tenant_access_token/internal")) {
      return Response.json({ code: 0, tenant_access_token: "fixture", expire: 7200 });
    }
    const id = new URL(url).pathname.split("/").pop()!;
    contacts.push(id);
    return Response.json({ code: 0, data: { user: { name: await names.get(id) } } });
  });
  const api = {
    getBotOpenId: () => "ou_bot",
    async requestApi(args: unknown): Promise<unknown> {
      requests.push(args);
      return { code: 0, data: { name: "研发群", owner_id: "ou_owner" } };
    },
  };
  function createRuntime() {
    const runtime = new Runtime(cwd);
    new FeishuMessageHandler(runtime, () => api as unknown as FeishuTransport);
    t.after(() => runtime.resetMemory());
    return runtime;
  }
  return { api, names, requests, contacts, cwd, createRuntime };
}

// 兼容只在出现首条助手消息时才写 JSONL 的 Pi 版本。
function persist(manager: InstanceType<typeof SessionManager>) {
  manager.appendMessage({ role: "user", content: "[飞书提出人] name=李四\n讨论排期", timestamp: Date.now() });
  manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "收到" }], timestamp: Date.now(),
    api: "openai-completions", model: "offline", provider: "fixture", stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
}

test("新群会话只命名一次，/new 按新会话的北京时间跨日，Pi 与飞书历史标题一致", async t => {
  const { createRuntime, contacts, requests } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const runtime = createRuntime();
  const [first, concurrent] = await Promise.all([runtime.open(group), runtime.open(group)]);
  assert.equal(first, concurrent);
  const original = "张三｜研发群｜2026-12-19 23:59:58";
  assert.equal(first.sessionName, original);
  assert.deepEqual(requests, [{ method: "GET", url: "/open-apis/im/v1/chats/oc_team", params: { user_id_type: "open_id" } }]);
  assert.deepEqual(contacts, ["ou_owner"]);
  persist(first.sessionManager);
  const history = first.sessionFile!;
  const saved = SessionManager.open(history);
  assert.equal(saved.getSessionName(), original);
  assert.equal(saved.getEntries().filter(entry => entry.type === "session_info").length, 1);
  const item = (await runtime.listResumeSessions(group, "current", 0)).items[0];
  assert.equal(item.title, original);
  assert.equal(item.subtitle, "讨论排期");
  t.mock.timers.tick(1000);
  assert.equal((await runtime.open(group)).sessionName, original);
  await runtime.newConversation(group, noop, { resetModel: true });
  assert.equal(requests.length, 1, "/new 本身不抢先命名");
  t.mock.timers.tick(2000);
  const next = await runtime.open(group);
  assert.notEqual(next.sessionId, first.sessionId);
  assert.equal(next.sessionName, "张三｜研发群｜2026-12-20 00:00:01");
  assert.equal(requests.length, 2);
  assert.equal(SessionManager.open(history).getSessionName(), original);
});

test("私聊取对方姓名，/rename 后重载保留手动标题，/resume 不补写无名历史", async t => {
  const { createRuntime, contacts, requests, cwd } = fixture(t);
  const key = "p2p:ou_sender";
  const runtime = createRuntime();
  const dm = await runtime.open(key);
  assert.match(dm.sessionName!, /^李四｜私聊｜\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  persist(dm.sessionManager);
  await runtime.renameConversation(key, "我的手动标题", noop);
  runtime.resetMemory();
  resetUserNameCache();
  const reloaded = createRuntime();
  assert.equal((await reloaded.open(key)).sessionName, "我的手动标题");
  const old = SessionManager.create(cwd);
  // 与 Pi 实际创建的会话一致，否则 SDK 恢复旧档时会独立补记思考级别。
  old.appendThinkingLevelChange("off");
  persist(old);
  const path = old.getSessionFile()!;
  const before = readFileSync(path, "utf8");
  await reloaded.resumeConversation(key, path, noop);
  const restored = await reloaded.open(key);
  assert.equal(restored.sessionId, old.getSessionId());
  assert.equal(restored.sessionName, undefined);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.deepEqual(contacts, ["ou_sender"]);
  assert.deepEqual(requests, []);
});

test("话题按所在群命名，机器人群主和姓名不可见时只用群名，后台会话不查名", async t => {
  const { api, createRuntime, contacts, requests } = fixture(t);
  const runtime = createRuntime();
  for (const [index, owner] of [undefined, "ou_bot", "ou_invisible"].entries()) {
    api.requestApi = async args => {
      requests.push(args);
      return { code: 0, data: { name: " 需求\n讨论群 ", owner_id: owner } };
    };
    const topic = await runtime.open(`${group}:thread:om_${index}`);
    assert.match(topic.sessionName!, /^需求 讨论群｜\d{4}-/);
  }
  assert.equal((await runtime.open("schedule:daily")).sessionName, undefined);
  assert.equal((await runtime.open("release-review:v1")).sessionName, undefined);
  assert.deepEqual(contacts, ["ou_invisible"]);
  assert.equal(requests.length, 3);
  for (const args of requests) assert.equal((args as { url: string }).url, "/open-apis/im/v1/chats/oc_team");
});

test("群资料拒绝访问、请求异常或私聊姓名缺失时，标题不暴露 ID 或首条消息", async t => {
  const { createRuntime, api, contacts } = fixture(t);
  const runtime = createRuntime();
  api.requestApi = async () => ({ code: 99991672, data: { owner_id: "ou_owner", name: "不可用" } });
  assert.match((await runtime.open(group)).sessionName!, /^群聊｜\d{4}-/);
  api.requestApi = async () => { throw new Error("连接失败"); };
  assert.match((await runtime.open("group:oc_other")).sessionName!, /^群聊｜\d{4}-/);
  assert.match((await runtime.open("p2p:ou_hidden")).sessionName!, /^私聊｜\d{4}-/);
  assert.deepEqual(contacts, ["ou_hidden"]);
});

test("查群和查群主合计最多等两秒；保留已获得的群名，群资料迟到也不再查人", async t => {
  const { api, contacts, names } = fixture(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const timestamp = new Date(start).toISOString();
  const resolveName = () => resolveFeishuSessionName(group, timestamp, api as unknown as FeishuTransport);
  const owner = Promise.withResolvers<string>();
  names.set("ou_owner", owner.promise);
  const chat = Promise.withResolvers<unknown>();
  api.requestApi = () => chat.promise;
  const first = resolveName();
  t.mock.timers.tick(1500);
  chat.resolve({ code: 0, data: { name: "慢群", owner_id: "ou_owner" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(contacts, ["ou_owner"]);
  t.mock.timers.tick(500);
  assert.equal(await first, "慢群｜2026-12-19 23:59:58");
  owner.resolve("迟到的名字");
  const late = Promise.withResolvers<unknown>();
  api.requestApi = () => late.promise;
  const second = resolveName();
  t.mock.timers.tick(2000);
  assert.equal(await second, "群聊｜2026-12-19 23:59:58");
  late.resolve({ code: 0, data: { name: "迟到的群", owner_id: "ou_sender" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(contacts, ["ou_owner"]);
});

test("Pi 写入名称失败不妨碍会话创建和后续手动改名", async t => {
  const { createRuntime } = fixture(t);
  const runtime = createRuntime();
  const write = t.mock.method(SessionManager.prototype, "appendSessionInfo", () => {
    throw new Error("标题写入失败");
  }, { times: 1 });
  const session = await runtime.open(group);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(session.sessionName, undefined);
  await runtime.renameConversation(group, "手动补名", noop);
  assert.equal(session.sessionName, "手动补名");
});
