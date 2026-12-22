import test from "node:test";
import assert from "node:assert/strict";
import {
  composeTurnAnswer,
  extractLastAssistantFailure,
  failureNoticeForTurn,
  formatErrorNotice,
} from "../src/adapters/pi/PiConversationRuntime.ts";

const session = (messages: unknown[]) => ({ messages }) as any;

const errored = (errorMessage?: unknown) => ({
  role: "assistant",
  stopReason: "error",
  content: [],
  ...(errorMessage === undefined ? {} : { errorMessage }),
});

const answered = (text: string) => ({
  role: "assistant",
  stopReason: "stop",
  content: [{ type: "text", text }],
});

test("returns undefined when the last assistant turn finished normally", () => {
  assert.equal(
    extractLastAssistantFailure(session([{ role: "user", content: "hi" }, answered("done")])),
    undefined,
  );
});

test("returns the errorMessage when the last assistant turn errored out", () => {
  const notice = extractLastAssistantFailure(
    session([
      { role: "user", content: "hi" },
      errored(
        "Cannot find module '/home/u/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/openai-responses-AVMLOXIQ.js'",
      ),
    ]),
  )!;
  assert.match(notice, /Cannot find module/);
  assert.match(notice, /openai-responses-AVMLOXIQ\.js/);
  // 绝对路径降级成文件名，目录结构不进群聊
  assert.doesNotMatch(notice, /\/home\/u/);
  assert.doesNotMatch(notice, /install\/releases/);
});

test("falls back to a generic notice when the error carries no message", () => {
  assert.equal(extractLastAssistantFailure(session([errored()])), "模型调用失败（未返回错误详情）");
});

test("treats a whitespace-only or non-string errorMessage as missing", () => {
  assert.equal(extractLastAssistantFailure(session([errored("   \n\t ")])), "模型调用失败（未返回错误详情）");
  assert.equal(extractLastAssistantFailure(session([errored({ nested: "boom" })])), "模型调用失败（未返回错误详情）");
});

test("caps very long error messages so they stay readable in a Feishu card", () => {
  const notice = extractLastAssistantFailure(session([errored("x".repeat(2000))]))!;
  assert.equal(notice.length, 500 + "…（已截断）".length);
  assert.match(notice, /已截断/);
});

test("truncation never splits a surrogate pair", () => {
  // UTF-16 切片会在索引 500 处把 😀 劈成孤立代理项；按码点切则完整保留
  const notice = extractLastAssistantFailure(session([errored("a".repeat(499) + "😀" + "b".repeat(10))]))!;
  assert.equal(notice, `${"a".repeat(499)}😀…（已截断）`);
  assert.equal(notice.isWellFormed(), true);
});

test("ignores tool results and keeps looking for the last assistant message", () => {
  assert.equal(
    extractLastAssistantFailure(session([errored("boom"), { role: "toolResult", content: "ignored" }])),
    "boom",
  );
});

test("keeps only the first lines of a multi-line error", () => {
  const notice = formatErrorNotice("Error: upstream 500\n  at handler (x)\n  at third (y)");
  assert.equal(notice.includes("\n"), false);
  assert.match(notice, /upstream 500/);
  assert.doesNotMatch(notice, /at third/);
});

test("redacts api keys and JWTs (single-line error, so the assertion cannot be vacuous)", () => {
  const notice = formatErrorNotice("401 Unauthorized: invalid api key sk-proj-abcdefgh12345678");
  assert.doesNotMatch(notice, /sk-proj-abcdefgh12345678/);
  assert.match(notice, /sk-\*\*\*/);

  const jwt = formatErrorNotice("Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload");
  assert.doesNotMatch(jwt, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/);
  assert.doesNotMatch(jwt, /payload/);
  assert.match(jwt, /\*\*\*/);
});

test("redacts query-string credentials, including a bare key=", () => {
  const notice = formatErrorNotice("fetch failed for https://api.example.com/v1?key=supersecretvalue&token=anothersecret");
  assert.doesNotMatch(notice, /supersecretvalue/);
  assert.doesNotMatch(notice, /anothersecret/);
  assert.match(notice, /key=\*\*\*/);
});

test("redacts other token shapes (slack / github / aws)", () => {
  assert.doesNotMatch(formatErrorNotice("slack said xoxb-1234567890-abcdefgh"), /xoxb-1234567890/);
  assert.doesNotMatch(formatErrorNotice("push failed: ghp_abcdefghij0123456789"), /ghp_abcdefghij0123456789/);
  assert.doesNotMatch(formatErrorNotice("aws said AKIAIOSFODNN7EXAMPLZ"), /AKIAIOSFODNN7EXAMPLZ/);
});

test("collapses Windows drive paths (bare and file:///C:/) to a bare filename", () => {
  const bare = formatErrorNotice("Cannot find module C:/Users/suw/.pi/x/chunk.js");
  assert.doesNotMatch(bare, /C:\/Users\//);
  assert.match(bare, /chunk\.js/);

  const framed = formatErrorNotice("at file:///C:/Users/suw/x/chunk.js:12:9");
  assert.doesNotMatch(framed, /C:\/Users\//);
  assert.match(framed, /chunk\.js:12:9/);
});

test("keeps the host of https URLs while collapsing path segments", () => {
  const notice = formatErrorNotice("fetch failed for https://api.example.com/v1?key=abc123456");
  assert.match(notice, /api\.example\.com/);
  assert.match(notice, /key=\*\*\*/);
  const withPort = formatErrorNotice("wss://relay.example.com:8443/socket closed");
  assert.match(withPort, /relay\.example\.com:8443/);
});

test("collapses file:/// ESM stack paths to a bare filename", () => {
  const notice = formatErrorNotice(
    "at file:///Users/suwenguang/github/pi-feishu-bridge/dist/openai-responses-AVMLOXIQ.js:12:9",
  );
  assert.doesNotMatch(notice, /\/Users\/suwenguang/);
  assert.match(notice, /openai-responses-AVMLOXIQ\.js:12:9/);
});

test("does not report a stale error from a previous turn", () => {
  const messages = [
    { role: "user", content: "first" },
    errored("previous turn blew up"),
    // 本轮只追加了一条 user 消息（例如转发命令 / 提前返回），没有 assistant 消息
    { role: "user", content: "second" },
  ];
  assert.deepEqual(failureNoticeForTurn({ messages, baselineMessageCount: 2 }), {});
});

test("does not report an error when the turn grew by nothing at all", () => {
  const messages = [{ role: "user", content: "first" }, errored("previous turn blew up")];
  assert.deepEqual(failureNoticeForTurn({ messages, baselineMessageCount: 2, grew: false }), {});
});

test("reports the error of this turn's assistant message", () => {
  const messages = [{ role: "user", content: "first" }, errored("old"), { role: "user", content: "x" }, errored("new boom")];
  const { raw, notice } = failureNoticeForTurn({ messages, baselineMessageCount: 2 });
  assert.equal(raw, "new boom");
  assert.equal(notice, "new boom");
});

test("压缩把 messages 截短后仍能报本轮失败（不再回 No response）", () => {
  // 压缩后的会话比 baseline 短：本轮 = 最后一条 user 消息之后的部分
  const messages = [
    { role: "user", content: "[summary of the earlier conversation]" },
    { role: "user", content: "keep going" },
    errored("provider 502"),
  ];
  const { raw } = failureNoticeForTurn({ messages, baselineMessageCount: 12 });
  assert.equal(raw, "provider 502");
});

test("压缩后只加了 user 消息也不报上一轮的错误", () => {
  const messages = [
    { role: "user", content: "[summary]" },
    errored("old boom"),
    { role: "user", content: "next" },
  ];
  assert.deepEqual(failureNoticeForTurn({ messages, baselineMessageCount: 12 }), {});
});

test("composeTurnAnswer prefers the fresh answer and keeps the notice visible", () => {
  assert.equal(composeTurnAnswer({ freshAnswer: "hi", uiNotifyText: "" }), "hi");
  assert.equal(composeTurnAnswer({ freshAnswer: "", uiNotifyText: "notify" }), "notify");
  assert.equal(composeTurnAnswer({ freshAnswer: "", uiNotifyText: "" }), "");
  assert.equal(
    composeTurnAnswer({ freshAnswer: "", uiNotifyText: "", failureNotice: "boom" }),
    "⚠️ 模型调用失败：boom",
  );
  // notify 不再压掉错误提示
  assert.equal(
    composeTurnAnswer({ freshAnswer: "", uiNotifyText: "notify", failureNotice: "boom" }),
    "notify\n\n⚠️ 模型调用失败：boom",
  );
  // 半截文本 + 错误收尾：两样都要给用户
  assert.equal(
    composeTurnAnswer({ freshAnswer: "partial", uiNotifyText: "", failureNotice: "boom" }),
    "partial\n\n⚠️ 模型调用失败：boom",
  );
});

test("collapses Windows long-path prefixes (\\\\?\\C:\\ and \\\\?\\C:/)", () => {
  const back = formatErrorNotice("ENOENT open '\\\\?\\C:\\Users\\a\\b.txt'");
  assert.doesNotMatch(back, /Users/);
  assert.match(back, /b\.txt/);

  const slash = formatErrorNotice("open \\\\?\\C:/Users/suw/x/chunk.js failed");
  assert.doesNotMatch(slash, /Users/);
  assert.match(slash, /chunk\.js/);
});

test("collapses plain Windows paths and UNC paths to a bare filename", () => {
  const plain = formatErrorNotice("Cannot find module C:\\Users\\a\\b.js");
  assert.doesNotMatch(plain, /Users/);
  assert.match(plain, /b\.js/);

  const unc = formatErrorNotice("failed to read \\\\srv\\share\\dir\\file.txt");
  assert.doesNotMatch(unc, /srv|share|dir/);
  assert.match(unc, /file\.txt/);
});

test("handles a URL and a Windows path on the same line independently", () => {
  const notice = formatErrorNotice(
    "GET https://api.example.com/v1?key=sekretco && open C:\\Users\\a\\b.js",
  );
  assert.match(notice, /api\.example\.com/);
  assert.doesNotMatch(notice, /sekretco/);
  assert.doesNotMatch(notice, /Users/);
  assert.match(notice, /b\.js/);
});

test("redacts URL userinfo passwords", () => {
  const notice = formatErrorNotice("GET https://user:hunter2secret@host/a/b failed");
  assert.doesNotMatch(notice, /hunter2secret/);
  assert.match(notice, /\/\/\*\*\*@host/);
});
