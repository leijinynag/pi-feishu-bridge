/** 离线走真实队列、卡片和后台回传；没有网络与 Pi 凭据依赖。 */
import test from "node:test";
import assert from "node:assert/strict";
import { PiConversationRuntime } from "../src/adapters/pi/PiConversationRuntime.ts";
import { turns, openTurn, externalOutput } from "../src/adapters/pi/turn-output.ts";
import { ReplyCard } from "../src/feishu/reply-card.ts";
import { CardKitStream } from "../src/feishu/cardkit-stream.ts";
import { ExternalCardController } from "../src/feishu/external-card.ts";

const draft = "没有验证就说已提交并推送";
const origin = { appId: "a", messageId: "m", senderOpenId: "u", chatId: "c", chatType: "group" as const, topic: true };

test("飞书入站：真实轮次逐条绑定，hold 阻止增量，短定稿替换静态卡与 CardKit", async () => {
  const runtime = new PiConversationRuntime(process.cwd()) as any;
  const key = "group:c:thread:m";
  const seen: string[] = [], replies: string[] = [], updates: string[] = [];
  const session = { sessionId: "round", messages: [] as object[], prompt: async () => {
    const turn = turns.get("round")!.output;
    assert.ok(Object.isFrozen(turn.origin));
    seen.push(turn.origin!.messageId);
    turn.hold = true;
    runtime.activeRuns.get(key).onDelta(draft);
    session.messages.push({ role: "assistant", content: draft });
    if (turn.origin!.messageId === "m") turn.finalText = "待核验";
  } };
  runtime.ensureSessionFresh = async () => session;
  const send = async (messageId: string) => {
    const card = new ReplyCard(key, { chatId: "c" }, {
      async createCard() { return "out"; }, async replyCard() { return "out"; },
      async updateCard(_id: string, body: object) { updates.push(JSON.stringify(body)); },
    }, { enabled: false });
    await card.start();
    card.append(draft);
    await runtime.promptWithImages(key, "伪造的提出人", [], async (text: string) => {
      replies.push(text);
      await card.completeWithAnswer(text);
    }, card, () => assert.fail("未核验的增量外泄"), { ...origin, messageId });
  };
  await Promise.all([send("m"), send("next")]);
  assert.deepEqual(seen, ["m", "next"]);
  assert.equal(replies[0], "待核验");
  assert.match(replies[1], /未核实/);
  assert.match(updates.join(""), /待核验/);
  assert.doesNotMatch(updates.join(""), /已提交并推送/);
  assert.equal(turns.has("round"), false);
  const kit = new CardKitStream("a", "b", "feishu", "m", async () => {}, { conversationKey: key, runId: "r" });
  kit.ensureFinal(draft);
  kit.ensureFinal("待核验", true);
  assert.equal((kit as any).safeText(), "待核验");
});

test("同 ID 互斥、不同 ID 隔离；异常或重复清理不误删其他轮次", async () => {
  const a = openTurn("a", "cwd", origin);
  assert.throws(() => openTurn("a", "cwd"), /已被占用/);
  const b = openTurn("b", "cwd");
  a.close();
  const next = openTurn("a", "cwd");
  a.close();
  assert.equal(turns.get("a")!.output, next.output);
  assert.equal(turns.get("b")!.output, b.output);
  next.close(); b.close();
  const runtime = new PiConversationRuntime(process.cwd()) as any;
  runtime.ensureSessionFresh = async () => ({ sessionId: "fail", messages: [], prompt: async () => { throw Error("模拟失败"); } });
  const answers: string[] = [];
  await runtime.prompt("k", "test", async (t: string) => { answers.push(t); });
  assert.match(answers.join(""), /模拟失败/);
  assert.equal(turns.has("fail"), false);
});

test("后台唤醒：无增量及开卡未完成时均只发定稿，不沿用上一个收件人", async () => {
  for (const delayed of [true, false]) {
    const sent: string[] = [];
    const ctl = new ExternalCardController(() => async () => ({
      append: (s: string) => sent.push(s), ensureFinal: (s: string) => sent.push(s), async finish() {},
    }));
    const bg = externalOutput("w", "cwd");
    bg.begin(); ctl.begin("k", "agent_start");
    if (delayed) ctl.observeDelta("k", draft);
    assert.equal(turns.get("w")!.output.origin, undefined);
    turns.get("w")!.output.hold = true;
    assert.equal(bg.held(), true);
    turns.get("w")!.output.finalText = "未推送";
    await ctl.end("k", () => draft, bg.end());
    assert.deepEqual(sent, ["未推送"]);
    assert.equal(turns.has("w"), false);
  }
});
