/** 用独立会话和真实版本号构造飞书已发出的草稿卡，不连接飞书。 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { poolDraftPath, readPoolDraft, writePoolDraft } from "../src/feishu/pool-draft.ts";
import { bindDraftCard } from "../src/feishu/pool-draft-route.ts";

export function draftFixture(
  cwd: string, op: "draft-add" | "draft-set", draft: { desc: string; doc?: string; title?: string },
) {
  const sessionId = randomUUID();
  const messageId = `om_${randomUUID()}`;
  const chatId = "oc_chat";
  const operatorOpenId = "ou_operator";
  const conversations = {
    getSessionId: async () => sessionId,
    getStatus: () => ({ cwd, hasActiveRun: false, activeStopped: false }),
  };
  assert.ok(writePoolDraft(cwd, draft, sessionId).ok);
  const { draftId } = readPoolDraft(cwd, sessionId)!;
  bindDraftCard(conversations, messageId, { chatId, key: `group:${chatId}`, cwd, sessionId, op, draftId });
  return {
    conversations, file: poolDraftPath(cwd, sessionId)!, sessionId,
    action: { messageId, chatId, operatorOpenId, value: { op, draftId } },
  };
}
