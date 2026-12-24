/**
 * 抢占语义：不管桥接当前在干什么，收到新消息就放弃旧任务、把旧卡片收干净、再处理新消息；
 * 不因为旧轮跑在哪个话题 / 哪种卡片里而失效。
 *
 * 这些用例全部离线跑（假 session），断言的是槽位所有权（turn-output 的代次表）与
 * PiConversationRuntime 的抢占链，不需要 Pi 凭据。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PiConversationRuntime } from "../src/adapters/pi/PiConversationRuntime.ts";
import { externalOutput, openTurn, turns } from "../src/adapters/pi/turn-output.ts";
import { registerAsk, setAskCardMessage } from "../src/feishu/ask.ts";
import { DEBUG_PI_LOG_PATH } from "../src/feishu/config.ts";

/** 等条件成立：抢占链全是异步的，不能靠固定 sleep 断言 */
async function waitFor(check: () => boolean, message: string) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 2000) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`等待超时：${message}`);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** debugLog 写的是 JSON 行文件，按事件名断言（抢占 / 接管 / 重置都必须留痕） */
function debugEvents(): string[] {
  try {
    return readFileSync(DEBUG_PI_LOG_PATH, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return String(JSON.parse(line).event ?? "");
        } catch {
          return "";
        }
      });
  } catch {
    return [];
  }
}

function markLog() {
  return debugEvents().length;
}

function assertLoggedSince(mark: number, event: string) {
  assert.ok(debugEvents().slice(mark).includes(event), `日志里应出现 ${event}`);
}

test("preempt：同 sessionId 新轮直接接管槽位，旧轮的 close 永远 no-op", () => {
  const first = openTurn("s-preempt", "cwd", undefined, { key: "k" });
  const second = openTurn("s-preempt", "cwd", undefined, { key: "k", preempt: true });
  assert.equal(first.output.superseded, true, "旧 output 必须标 superseded");
  assert.notEqual(second.record.generation, first.record.generation);
  assert.equal(turns.get("s-preempt")!.generation, second.record.generation);

  first.close(); // 旧轮的 finally
  assert.equal(turns.get("s-preempt")!.generation, second.record.generation, "旧轮 close 不能删掉新轮的槽");

  second.close();
  const third = openTurn("s-preempt", "cwd");
  second.close(); // 迟到的旧 close：代次已过期
  assert.equal(turns.get("s-preempt")!.generation, third.record.generation, "代次不符的 close 一律 no-op");
  third.close();
  assert.equal(turns.has("s-preempt"), false);
});

test("僵尸槽：没有活轮且占用超过 90 秒 → 直接接管并留日志", () => {
  const holder = openTurn("s-zombie", "cwd", undefined, { key: "old-key" });
  (turns.get("s-zombie") as unknown as { startedAt: number }).startedAt = Date.now() - 120_000;
  const mark = markLog();
  const taken = openTurn("s-zombie", "cwd", undefined, { key: "new-key", hasLiveRun: () => false });
  assert.equal(holder.output.superseded, true);
  assert.equal(turns.get("s-zombie")!.generation, taken.record.generation);
  assertLoggedSince(mark, "feishu.turn.took_over_stale");

  // 还有活轮时同样的时长不算僵尸：仍然抛占用错误（不能让在跑的轮被静默顶掉）
  (turns.get("s-zombie") as unknown as { startedAt: number }).startedAt = Date.now() - 120_000;
  assert.throws(() => openTurn("s-zombie", "cwd", undefined, { hasLiveRun: () => true }), /已被占用/);
  taken.close();
});

test("interrupt：旧轮未结束时同会话新消息直接拿到槽，不抛错、不排队", async () => {
  const runtime = new PiConversationRuntime(process.cwd()) as any;
  runtime.isInterruptDelivery = () => true;
  const releaseA = deferred();
  const releaseB = deferred();
  const aborted: string[] = [];
  let calls = 0;
  let generationOfA = 0;
  let generationOfB = 0;
  const session = {
    sessionId: "s-interrupt",
    messages: [] as object[],
    abort: async () => {
      aborted.push("abort");
    },
    prompt: async () => {
      calls += 1;
      if (calls === 1) {
        generationOfA = turns.get("s-interrupt")!.generation;
        await releaseA.promise;
        return;
      }
      generationOfB = turns.get("s-interrupt")!.generation;
      await releaseB.promise;
    },
  };
  runtime.ensureSessionFresh = async () => session;
  const answers: string[] = [];
  const reply = async (text: string) => {
    answers.push(text);
  };

  let firstSettled = false;
  const first = runtime.prompt("k", "第一条", reply).finally(() => {
    firstSettled = true;
  });
  await waitFor(() => calls === 1, "第一条进入 prompt");
  const second = runtime.prompt("k", "第二条", reply);
  // 不排队：旧轮还挂在 prompt 上，第二条已经开跑并拿到槽
  await waitFor(() => calls === 2, "第二条抢到槽（不能排在旧轮后面）");
  assert.equal(aborted.length, 1, "旧轮必须先被 abort");
  assert.notEqual(generationOfB, generationOfA, "新轮必须是新代次");
  assert.equal(turns.get("s-interrupt")!.generation, generationOfB);

  releaseA.resolve();
  await waitFor(() => firstSettled, "旧轮收尾");
  assert.equal(turns.get("s-interrupt")!.generation, generationOfB, "旧轮 finally 里的 close 不得删新轮的槽");

  releaseB.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(answers.filter((text) => text.includes("Pi error")), []);
  assert.equal(turns.has("s-interrupt"), false, "新轮自己收尾后才腾空");
});

test("interrupt：同一 sessionId 下换个会话 key 也能接管旧轮并收掉旧卡片", async () => {
  const runtime = new PiConversationRuntime(process.cwd()) as any;
  runtime.isInterruptDelivery = () => true;
  const releaseA = deferred();
  const releaseB = deferred();
  const stoppedCards: string[] = [];
  let calls = 0;
  let generationOfB = 0;
  const session = {
    sessionId: "s-cross",
    messages: [] as object[],
    aborted: 0,
    abort: async () => {
      session.aborted += 1;
    },
    prompt: async () => {
      calls += 1;
      if (calls === 1) {
        await releaseA.promise;
        return;
      }
      generationOfB = turns.get("s-cross")!.generation;
      await releaseB.promise;
    },
  };
  runtime.ensureSessionFresh = async () => session;
  const statusA = {
    runId: "run-a",
    async stopImmediately(note: string) {
      stoppedCards.push(note);
    },
    async finish() {},
  };

  const first = runtime.promptWithImages("group:c:thread:a", "第一条", [], async () => {}, statusA as any);
  await waitFor(() => calls === 1, "第一条进入 prompt");
  const oldRun = runtime.activeRuns.get("group:c:thread:a");
  assert.equal(runtime.activeRunsBySession.get("s-cross"), oldRun, "旧轮必须按 sessionId 登记");

  const second = runtime.promptWithImages("group:c:thread:b", "第二条", [], async () => {});
  await waitFor(() => oldRun.stopped === true, "旧轮被标 stopped");
  assert.equal(session.aborted, 1, "旧轮必须被 abort");
  assert.deepEqual(stoppedCards, ["已放弃旧任务处理新消息"], "旧卡片必须先收干净");
  await waitFor(() => calls === 2, "新轮拿到槽");
  assert.notEqual(generationOfB, 0);
  assert.equal(turns.get("s-cross")!.generation, generationOfB);

  releaseA.resolve();
  releaseB.resolve();
  await Promise.all([first, second]);
  assert.equal(turns.has("s-cross"), false);
});

test("queue 模式不变：新消息仍排队，不抢占也不 abort", async () => {
  const runtime = new PiConversationRuntime(process.cwd()) as any;
  runtime.isInterruptDelivery = () => false;
  const release = deferred();
  const order: string[] = [];
  let calls = 0;
  const session = {
    sessionId: "s-queue",
    messages: [] as object[],
    aborted: 0,
    abort: async () => {
      session.aborted += 1;
    },
    prompt: async () => {
      calls += 1;
      order.push(`prompt${calls}`);
      if (calls === 1) await release.promise;
    },
  };
  runtime.ensureSessionFresh = async () => session;

  const first = runtime.prompt("kq", "第一条", async () => {
    order.push("done1");
  });
  await waitFor(() => calls === 1, "第一条开跑");
  const second = runtime.prompt("kq", "第二条", async () => {
    order.push("done2");
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls, 1, "queue 模式下第二条必须等第一条跑完");
  assert.equal(session.aborted, 0, "queue 模式不得 abort 旧轮");

  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["prompt1", "done1", "prompt2", "done2"]);
  assert.equal(turns.has("s-queue"), false);
});

test("resetMemory 后立刻开新轮：旧槽已作废，不再 0.0s 报占用", async () => {
  const runtime = new PiConversationRuntime(process.cwd()) as any;
  runtime.isInterruptDelivery = () => false; // 连 queue 模式也必须能开：上一代槽不能继承
  const leftover = openTurn("s-reset", "cwd", undefined, { key: "k-reset" });
  const mark = markLog();
  runtime.resetMemory();
  assert.equal(turns.has("s-reset"), false, "重置必须腾空进程级槽位");
  assert.equal(leftover.output.superseded, true);
  assertLoggedSince(mark, "feishu.turn.invalidated");

  runtime.ensureSessionFresh = async () => ({ sessionId: "s-reset", messages: [], prompt: async () => {} });
  const answers: string[] = [];
  await runtime.prompt("k-reset", "重置后再发一条", async (text: string) => {
    answers.push(text);
  });
  assert.deepEqual(answers.filter((text) => text.includes("Pi error")), []);
  assert.equal(turns.has("s-reset"), false);
  leftover.close(); // 上一代的 close 不能反过来影响任何东西
});

test("resetMemory 把挂着的「等你选择」卡片就地刷成已结束", async () => {
  const runtime = new PiConversationRuntime(process.cwd()) as any;
  const painted: { id: string; card: string }[] = [];
  runtime.setAskCardUpdater(async (messageId: string, card: object) => {
    painted.push({ id: messageId, card: JSON.stringify(card) });
  });
  const record = registerAsk("k-ask", [{ header: "范围", question: "选哪个？", options: [{ label: "A" }, { label: "B" }] }], () => {});
  setAskCardMessage(record.askId, "om_ask");
  runtime.resetMemory();
  await waitFor(() => painted.length === 1, "旧的选择题卡片应被刷成已结束");
  assert.equal(painted[0].id, "om_ask");
  assert.match(painted[0].card, /提问已结束/);
});

test("interrupt：抢占强拆会话后，新轮必须重新取会话而不是复用已废弃引用", async () => {
  const runtime = new PiConversationRuntime(process.cwd()) as any;
  runtime.isInterruptDelivery = () => true;
  const releaseA = deferred();
  let fetches = 0;
  const usedBySecond: string[] = [];
  // 旧会话 abort 必然失败 → 抢占链会强拆这个 key 的会话缓存；本地引用随之作废
  const staleSession = {
    sessionId: "s-dispose",
    messages: [] as object[],
    abort: async () => {
      throw new Error("abort failed");
    },
    prompt: async () => {
      await releaseA.promise;
    },
  };
  const freshSession = {
    sessionId: "s-dispose",
    messages: [] as object[],
    abort: async () => {},
    prompt: async () => {
      usedBySecond.push("fresh");
    },
  };
  // 前两次取会话都给旧的（模拟缓存里还是那一份），第三次才给新的 —— 只有重新取才算修好
  runtime.ensureSessionFresh = async () => {
    fetches += 1;
    return fetches <= 2 ? staleSession : freshSession;
  };
  runtime.disposeSessionAsync = async () => {};

  const first = runtime.prompt("k-dispose", "第一条", async () => {});
  await waitFor(() => fetches === 1, "第一条取到会话");
  const second = runtime.prompt("k-dispose", "第二条", async () => {});
  await waitFor(() => usedBySecond.length === 1, "第二条用重新取到的会话跑起来");
  assert.equal(fetches, 3, "强拆后必须重新 ensureSessionFresh 一次");

  releaseA.resolve();
  await Promise.all([first, second]);
  assert.equal(turns.has("s-dispose"), false);
});

test("后台轮次占着槽不释放时，用户新消息直接接管（mac2 现场：群里 @机器人 秒失败）", () => {
  const mark = markLog();
  // agent_start 起的无主轮：开卡异步，agent_end 迟到或不来 → 槽一直被它占着
  const background = externalOutput("s-background", "cwd");
  background.begin();
  assert.equal(turns.get("s-background")!.output.kind, "background");

  // 用户这条不能在 0.0s 甩「已被占用」，必须直接接管
  const user = openTurn("s-background", "cwd", undefined, { key: "group:oc_x" });
  assert.equal(user.output.kind, "user");
  assert.equal(turns.get("s-background")!.generation, user.record.generation, "用户轮次必须拿到槽");
  assertLoggedSince(mark, "feishu.turn.background_released");

  // 后台轮次迟到的 end() 不能让用户轮的槽消失
  background.end();
  assert.equal(turns.get("s-background")!.generation, user.record.generation);
  user.close();
  assert.equal(turns.has("s-background"), false);
});

test("后台轮次不得抢占用户轮次，也不得抢占另一个后台轮次", () => {
  const user = openTurn("s-bg-guard", "cwd", undefined, { key: "group:oc_y" });
  const background = externalOutput("s-bg-guard", "cwd");
  background.begin(); // 用户轮占着 → 后台轮不开
  assert.equal(turns.get("s-bg-guard")!.output.kind, "user");
  assert.equal(turns.get("s-bg-guard")!.generation, user.record.generation);
  background.end();
  user.close();
});
