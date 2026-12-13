import test from "node:test";
import assert from "node:assert/strict";
import { parseBotCommand, getCommandList } from "../src/feishu/messages.ts";
import { FEISHU_SLASH_COMMANDS } from "../src/feishu/slash-commands.ts";
import { buildResumeCard } from "../src/feishu/cards.ts";
import { summarizeFirstMessage } from "../src/adapters/pi/PiConversationRuntime.ts";

test("parseBotCommand parses /rename with and without title", () => {
  assert.deepEqual(parseBotCommand("/rename 修复登录超时"), { name: "rename", title: "修复登录超时" });
  assert.deepEqual(parseBotCommand("  /rename   多词 任务名  "), { name: "rename", title: "多词 任务名" });
  assert.deepEqual(parseBotCommand("/rename"), { name: "rename", title: undefined });
  assert.deepEqual(parseBotCommand("/rename   "), { name: "rename", title: undefined });
});

test("rename command is registered in slash commands and command list", () => {
  assert.ok(FEISHU_SLASH_COMMANDS.some((item) => item.command === "rename"));
  assert.match(getCommandList(), /\/rename/);
});

test("summarizeFirstMessage strips requester metadata prefix before summarizing", () => {
  const input = "[飞书提出人] open_id=ou_4e92ae3225cccaf0f05c49c0886d6672 chat_type=p2p\n请帮我排查线上接口超时";
  assert.equal(summarizeFirstMessage(input), "请帮我排查线上接口超时");

  const withName = "[飞书提出人] open_id=ou_abc chat_type=group name=张三\r\n这里有一个需要处理的问题";
  assert.equal(summarizeFirstMessage(withName), "这里有一个需要处理的问题");

  const onlyMarker = "[飞书提出人] open_id=ou_abc chat_type=p2p";
  assert.equal(summarizeFirstMessage(onlyMarker), "未命名会话");
});

test("resume card renders current session badge without raw backticks", () => {
  const card = buildResumeCard({
    key: "p2p:user",
    workspacePath: "D:/workspace",
    scope: "current",
    page: 0,
    total: 1,
    totalPages: 1,
    items: [{
      path: "/tmp/session.jsonl",
      title: "修复登录超时",
      subtitle: "请帮我排查线上接口超时",
      modifiedLabel: "2026-12-06 09:40",
      isCurrent: true,
    }],
  }) as any;

  const itemMarkdown = card.elements[2].content;
  assert.match(itemMarkdown, /\*\*修复登录超时\*\* （当前使用中）/);
  assert.doesNotMatch(itemMarkdown, /`当前使用中`/);
});
