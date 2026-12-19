import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiConversationRuntime } from "../src/adapters/pi/PiConversationRuntime.ts";
import { readJson, STATE_PI_PATH, writeJson } from "../src/feishu/config.ts";

test("pi runtime: ensures session file stats are tracked and hot-reloaded on external modifications", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "feishu-pi-test-"));
  const previousHome = process.env.HOME;
  process.env.HOME = homeDir;
  try {
    const wsDir = join(homeDir, "ws");
    const runtime = new PiConversationRuntime(wsDir);
    const key = "p2p:ou_test";

    // 初始状态下无 session
    assert.equal(runtime.getStatus(key).hasActiveRun, false);

    // 模拟存在一个 session 文件
    const sessionFile = join(homeDir, "session_001.jsonl");
    writeFileSync(sessionFile, JSON.stringify({ role: "user", content: "hello" }) + "\n", "utf8");

    // 保存到 state
    const state = readJson(STATE_PI_PATH, { sessions: {} });
    state.sessions[key] = sessionFile;
    writeJson(STATE_PI_PATH, state);
    (runtime as any).state.sessions[key] = sessionFile;

    // 验证 recordSessionFileStat 和 ensureSessionFresh 的行为
    const anyRuntime = runtime as any;
    anyRuntime.recordSessionFileStat(key, sessionFile);
    const recorded = anyRuntime.sessionFileStats.get(key);
    assert.ok(recorded, "should record initial file stat");
    assert.ok(recorded.mtimeMs > 0);
    assert.ok(recorded.size > 0);

    // 模拟外部写入（电脑终端追加了新内容）
    writeFileSync(sessionFile, JSON.stringify({ role: "user", content: "hello" }) + "\n" + JSON.stringify({ role: "assistant", content: "hi from terminal" }) + "\n", "utf8");
    // 更新 mtime
    const now = new Date(Date.now() + 2000);
    utimesSync(sessionFile, now, now);

    // 模拟 cachedPromise
    let oldDisposed = false;
    const oldSessionMock = {
      sessionId: "s1",
      sessionFile,
      dispose: () => { oldDisposed = true; },
      messages: [],
    };
    anyRuntime.sessions.set(key, Promise.resolve(oldSessionMock));

    // 模拟 createSession 返回新 session
    let createdNew = false;
    const newSessionMock = {
      sessionId: "s2",
      sessionFile,
      dispose: () => {},
      messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi from terminal" }],
    };
    anyRuntime.createSession = async (_k: string) => {
      createdNew = true;
      anyRuntime.recordSessionFileStat(key, sessionFile);
      return newSessionMock;
    };

    // 触发 ensureSessionFresh
    const freshSession = await anyRuntime.ensureSessionFresh(key);
    assert.equal(oldDisposed, true, "old session should be disposed");
    assert.equal(createdNew, true, "new session should be created via re-open");
    assert.equal(freshSession.sessionId, "s2");

    // 再次调用时，若无外部修改，不应重复重载
    createdNew = false;
    const sameSession = await anyRuntime.ensureSessionFresh(key);
    assert.equal(createdNew, false, "should not reload again if file unchanged");
    assert.equal(sameSession.sessionId, "s2");
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("停止按钮的回调和定格卡共用一份慢调用详情：只保留中断的长命令，全部快时不留空面板", async t => {
  const { createCardActionHandler } = await import("../src/feishu/card-actions.ts");
  const { ReplyCard, STOP_ACTION } = await import("../src/feishu/reply-card.ts");
  const key = "p2p:stop";
  const runtime = new PiConversationRuntime(process.env.FEISHU_DATA_DIR!);
  const handle = createCardActionHandler(runtime, () => undefined);
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  for (const slow of [true, false]) {
    let aborted = false;
    const status = new ReplyCard(key, "msg", {
      replyCard: async () => "m1", updateCard: async () => {},
    }, { enabled: false });
    await status.start();
    (runtime as any).activeRuns.set(key, { status, runId: status.runId, session: { abort: async () => { aborted = true; } } });
    const begin = (id: string) => status.updateFromEvent({
      type: "tool_execution_start", toolName: "bash", toolCallId: id, args: { command: id },
    });
    begin("first-command");
    t.mock.timers.tick(slow ? 13000 : 200);
    begin("second-command");
    const result: any = await handle({ value: { action: STOP_ACTION, key, runId: status.runId }, messageId: "m1" } as any);
    assert.equal(aborted, true);
    assert.equal(result.header.title.content, "已停止");
    const data = JSON.stringify(result);
    assert.match(data, /已执行 2 步/);
    assert.doesNotMatch(data, /second-command|⏳/);
    if (slow) {
      assert.match(data, /1 条慢调用.*🔴.*13\.00s.*⛔.*first-command.*入参/);
    } else {
      assert.doesNotMatch(data, /first-command|慢调用|collapsible_panel/);
    }
  }
});
