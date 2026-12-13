/**
 * /rename 的运行时测试（PR #3 评审要求补齐）：
 * session-rename.test.ts 只覆盖命令解析与卡片展示，这里用真实 PiConversationRuntime
 * （临时 HOME，参照 ask-card-no-reuse.test.ts / pi-runtime-sync.test.ts 的做法）覆盖
 * renameConversation 的三个守卫（空标题 / 正在生成 / 无活跃会话）与 setSessionName 正路。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiConversationRuntime } from "../src/adapters/pi/PiConversationRuntime.ts";

/** 起一个临时 HOME 里的真实 runtime，收口时还原 HOME 并清理 */
async function withRuntime(fn: (runtime: PiConversationRuntime, homeDir: string) => Promise<void>) {
  const homeDir = mkdtempSync(join(tmpdir(), "feishu-rename-"));
  const previousHome = process.env.HOME;
  process.env.HOME = homeDir;
  try {
    const runtime = new PiConversationRuntime(join(homeDir, "ws"));
    await fn(runtime, homeDir);
  } finally {
    process.env.HOME = previousHome;
    rmSync(homeDir, { recursive: true, force: true });
  }
}

function collectReplies() {
  const replies: string[] = [];
  return { replies, onReply: async (text: string) => { replies.push(text); } };
}

test("renameConversation: 空标题回用法提示，不触碰会话", async () => {
  await withRuntime(async (runtime) => {
    const key = "p2p:ou_test";
    const { replies, onReply } = collectReplies();
    await runtime.renameConversation(key, undefined, onReply);
    await runtime.renameConversation(key, "   ", onReply);
    assert.equal(replies.length, 2);
    for (const reply of replies) assert.match(reply, /用法：\/rename/);
    assert.equal((runtime as any).sessions.has(key), false, "空标题不得创建会话");
  });
});

test("renameConversation: 正在生成时拒绝重命名", async () => {
  await withRuntime(async (runtime) => {
    const key = "p2p:ou_test";
    (runtime as any).activeRuns.set(key, { stopped: false });
    const { replies, onReply } = collectReplies();
    await runtime.renameConversation(key, "新名字", onReply);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /进行中的处理/);
    assert.match(replies[0], /\/stop/);
  });
});

test("renameConversation: 无活跃会话（无缓存且无会话文件）时拒绝", async () => {
  await withRuntime(async (runtime, homeDir) => {
    const key = "p2p:ou_test";
    const { replies, onReply } = collectReplies();

    // 情形一：state 里根本没有这个 key 的会话记录
    await runtime.renameConversation(key, "新名字", onReply);
    assert.match(replies[0], /还没有活跃的会话记录/);

    // 情形二：state 记了路径但文件已不存在
    (runtime as any).state.sessions[key] = join(homeDir, "gone.jsonl");
    await runtime.renameConversation(key, "新名字", onReply);
    assert.match(replies[1], /还没有活跃的会话记录/);
    assert.equal((runtime as any).sessions.has(key), false, "守卫拒绝后不得创建会话");
  });
});

test("renameConversation: 有会话时调用 setSessionName 并回确认", async () => {
  await withRuntime(async (runtime, homeDir) => {
    const key = "p2p:ou_test";
    const sessionFile = join(homeDir, "session_001.jsonl");
    writeFileSync(sessionFile, JSON.stringify({ role: "user", content: "hello" }) + "\n", "utf8");
    assert.ok(existsSync(sessionFile));

    // 注入已缓存会话（ensureSessionFresh 直接命中缓存，不走 createSession）：
    // setSessionName 用探针记录实参，验证标题归一化后原样落到 Pi 原生 API。
    const named: string[] = [];
    const fakeSession = {
      sessionId: "s1",
      sessionFile,
      setSessionName: (title: string) => { named.push(title); },
      dispose: () => {},
    };
    (runtime as any).state.sessions[key] = sessionFile;
    (runtime as any).sessions.set(key, Promise.resolve(fakeSession));

    const { replies, onReply } = collectReplies();
    await runtime.renameConversation(key, "  修复   登录超时  ", onReply);

    assert.deepEqual(named, ["修复 登录超时"], "标题应归一化空白后调用 setSessionName");
    assert.deepEqual(replies, ["已将当前会话重命名为：修复 登录超时"]);
    // 重命名写盘后应刷新文件 stat（供热重载比对），且队列已登记本轮
    assert.ok((runtime as any).sessionFileStats.get(key), "应记录会话文件 stat");
    assert.ok((runtime as any).queues.has(key), "重命名应进入会话串行队列");
  });
});

test("renameConversation: setSessionName 抛错时回 Pi error 而不是裸抛", async () => {
  await withRuntime(async (runtime, homeDir) => {
    const key = "p2p:ou_test";
    const sessionFile = join(homeDir, "session_002.jsonl");
    writeFileSync(sessionFile, JSON.stringify({ role: "user", content: "hello" }) + "\n", "utf8");
    const fakeSession = {
      sessionId: "s2",
      sessionFile,
      setSessionName: () => { throw new Error("boom"); },
      dispose: () => {},
    };
    (runtime as any).state.sessions[key] = sessionFile;
    (runtime as any).sessions.set(key, Promise.resolve(fakeSession));

    const { replies, onReply } = collectReplies();
    await runtime.renameConversation(key, "新名字", onReply);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /^Pi error: boom$/);
  });
});
