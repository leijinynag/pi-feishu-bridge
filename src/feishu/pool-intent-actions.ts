/**
 * 「带意图的建任务」两条卡片的处理：草稿入池（/pool-add）与自然语言建任务（nl-new）。
 *
 * 为什么单独一个文件：这两条都比普通面板按钮多一层「建完还要归集/建群」，
 * 留在 pool-panel-callbacks.ts 里会把那个分发器顶过 500 行硬上限；它们又都需要 transport，
 * 不能下沉到 requirement-pool.ts（那层没有飞书连接）。
 *
 * 2026-12-09 口径：任务集只有一种，选集即归集（建群），不推进阶段；
 * 版本号不再是独立维度，表单里的版本输入只在「没选集」时用来提示用户改选集。
 *
 * 2026-12-10：多一条 `/set`（黄智样要求「草稿直接加入任务集」），与草稿入池卡共用落库+归集两步，
 * 区别只在卡片字段（预填任务名与任务集、不再让选池）。
 */
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import { resolveUserName } from "./user-name.ts";
import { readPoolIntentForm } from "./nl-pool-intent.ts";
import { buildCollectionIntakeCard, parseCollectionIntakeValue, parseDraftIntakeValue } from "./pool-cards.ts";
import { createPlannedTask, poolRootOf } from "./requirement-pool.ts";
import { applyCollectionAssignment } from "./collection-provision.ts";
import { consumePoolDraft, isDraftStale, readPoolDraft } from "./pool-draft.ts";
import { bindDraftCard, currentDraftRoute, STALE_DRAFT, type DraftRuntime } from "./pool-draft-route.ts";
import { activeCollections } from "./collections.ts";
import { existsSync } from "node:fs";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuCardAction } from "./types.ts";

type CardInput = {
  action: FeishuCardAction;
  transport?: FeishuTransport;
  conversations?: DraftRuntime;
  /** 仅自然语言建单使用；草稿绝不从卡片参数取工作区。 */
  cwd?: string;
};

/**
 * 2.0 卡片表单提交按钮 → 回传 op 的第二道防线。
 *
 * 2026-12-11 实测（黄智样点 /set 卡「确认加入任务集」无反应）：schema 2.0 的 form 提交按钮
 * 顶层 `value` 会被飞书整块丢弃，回调只剩 `action.name` 与 form_value，op 认不出来 →
 * 整次提交被静默丢弃。第一道修法是按钮把回传值写进 `behaviors`；这里再按按钮 name 兑底一次，
 * 万一某些客户端仍丢 behaviors，回调也能按 name 认回是哪个表单。
 */
const SUBMIT_BUTTON_OPS: Record<string, string> = {
  draft_submit: "draft-add",
  set_submit: "draft-set",
  // nl 卡是 1.0 卡，顶层 value 不会丢；这条只是保险，不依赖卡片版本
  nl_submit: "nl-new",
};

export function withInferredSubmitOp(action: FeishuCardAction): FeishuCardAction {
  const raw = (action.value ?? {}) as Record<string, unknown>;
  if (typeof raw.op === "string" && raw.op) return action;
  const inferred = SUBMIT_BUTTON_OPS[action.name ?? ""];
  if (!inferred) return action;
  debugLog("feishu.pool.submit_op_inferred", { name: action.name, op: inferred });
  return { ...action, value: { ...raw, op: inferred } };
}

/** `/set` 与面板只在表单字段上不同，验证、领取、建单和建群必须执行同一套逻辑。 */
export async function handleDraftAddCard(input: CardInput): Promise<void> {
  const payload = parseDraftIntakeValue(input.action.value, input.action.formValue);
  if (payload) await submitDraft(input, payload.collection);
}

export async function handleCollectionSetCard(input: CardInput): Promise<void> {
  const payload = parseCollectionIntakeValue(input.action.value, input.action.formValue);
  if (payload) await submitDraft(input, payload.collection, payload.desc);
}

async function submitDraft({ action, transport, conversations }: CardInput, collection: string, desc?: string) {
  const { chatId, operatorOpenId } = action;
  if (!transport || !chatId) {
    debugLog("feishu.pool.draft_skipped", { reason: "missing_transport_or_chat" });
    return;
  }
  const route = await currentDraftRoute(conversations, action, true);
  if (!route?.draftId) {
    await transport.sendText(chatId, STALE_DRAFT);
    return;
  }
  if (desc === "") {
    await transport.sendText(chatId, "任务名不能为空：在卡片里填一句说明再点「确认加入任务集」。");
    return;
  }
  if (!collection) {
    await transport.sendText(chatId, "请先选或填一个任务集（集名不存在会自动新建）。草稿已保留，可以重新提交。");
    return;
  }
  const root = poolRootOf(route.cwd);
  if (!root || !existsSync(root)) {
    await transport.sendText(chatId, "当前工作区下没有 知识库/需求池，无法入池。");
    return;
  }
  const requesterName = await resolveUserName(operatorOpenId, loadConfig());
  // 通讯录查询会让出执行权，此后必须再次核对工作区和会话。领取到落库之间不做异步操作。
  if ((await currentDraftRoute(conversations, action, true)) !== route) {
    await transport.sendText(chatId, STALE_DRAFT);
    return;
  }
  let created: ReturnType<typeof createPlannedTask> | undefined;
  try {
    consumePoolDraft(route.cwd, route.sessionId, route.draftId, (draft) => {
      // 先校验并落下归属。任务集若已关闭，不能先建一个无归属任务再报错。
      created = createPlannedTask(root, {
        desc: desc ?? draft.desc,
        doc: draft.doc,
        pool: draft.pool === "版本池" ? "版本池" : "临时池",
        collection,
        requester: operatorOpenId,
        requesterName,
        now: new Date(),
      });
      return Boolean(created.ok && created.id);
    });
  } catch (error) {
    debugLog("feishu.pool.draft_commit_failed", { messageId: action.messageId, error: String(error) });
    await transport.sendText(chatId, `草稿入池失败：${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (!created?.ok || !created.id) {
    await transport.sendText(chatId, created ? `入池失败：${created.error ?? "未知原因"}。草稿已保留。` : STALE_DRAFT);
    return;
  }
  // 任务已落库即完成草稿消费；建群失败只允许对原任务补群，不得再次创建任务。
  const lines = [desc === undefined ? `已按草稿建任务：${created.id}（任务集：${collection}）`
    : `已把草稿加入任务集「${collection}」：${created.id}`];
  try {
    const assigned = await applyCollectionAssignment({
      transport, cwd: route.cwd, taskRef: created.id, collection, operatorOpenId,
    });
    lines.push(...assigned.lines);
  } catch (error) {
    debugLog("feishu.pool.draft_group_failed", { id: created.id, error: String(error) });
    lines.push("任务已保存，但建群失败。请在 /pool 中将原任务重新归入同一任务集补建群，不要重复建单。");
  }
  debugLog("feishu.pool.draft_added", { id: created.id, collection });
  await transport.sendText(chatId, lines.join("\n"));
}

/** `/set` 只取当前会话，点卡时用飞书实际返回的消息 ID 找回这次确认的版本。 */
export async function sendCollectionIntakeCard(input: {
  transport: FeishuTransport;
  conversations: DraftRuntime;
  key: string;
  sessionId?: string;
  draftId?: string;
  chatId: string;
  messageId: string;
  cwd: string;
  collectionHint?: string;
  chatType?: string;
  topic?: boolean;
}): Promise<void> {
  const { transport, conversations, key, chatId, cwd } = input;
  const root = poolRootOf(cwd);
  if (!root || !existsSync(root)) {
    await transport.replyText(input.messageId, "当前工作区下没有 知识库/需求池，无法建任务。");
    return;
  }
  const sessionId = await conversations.getSessionId?.(key);
  if (!sessionId || (input.sessionId && sessionId !== input.sessionId) || conversations.getStatus(key).cwd !== cwd) {
    await transport.replyText(input.messageId, STALE_DRAFT);
    return;
  }
  const draft = readPoolDraft(cwd, sessionId);
  if (input.draftId && draft?.draftId !== input.draftId) {
    await transport.replyText(input.messageId, STALE_DRAFT);
    return;
  }
  if (!draft) {
    await transport.replyText(input.messageId, "当前会话还没有需求草稿。先把需求聊成形，再发 /set。");
    return;
  }
  const card = buildCollectionIntakeCard(draft, {
    collections: activeCollections(root).map(({ name }) => ({ name })),
    collectionHint: input.collectionHint,
    staleSince: isDraftStale(draft) ? draft.createdAt : undefined,
  });
  const sentId = input.topic ? await transport.replyCard(input.messageId, card) : await transport.createCard(chatId, card);
  if (!sentId) {
    await transport.replyText(input.messageId, "未取得飞书卡片消息编号，草稿已保留，请重新发 /set。");
    return;
  }
  bindDraftCard(conversations, sentId, { key, chatId, cwd, sessionId, draftId: draft.draftId, op: "draft-set" });
  debugLog("feishu.pool.intake.card_sent", { chatId, messageId: sentId });
}

/** 自然语言建任务卡片：建任务 → 选了集就归集建群 */
export async function handleNlNewCard({ action, transport, cwd }: CardInput): Promise<void> {
  if (!transport) {
    debugLog("feishu.pool.nl_new_skipped", { reason: "no_transport" });
    return;
  }
  const nlValue = action.value as { op?: string; session?: string; cwd?: string } | undefined;
  const intent = readPoolIntentForm((action.formValue ?? {}) as Record<string, unknown>);
  if (!intent) {
    await transport.sendText(action.chatId, "任务描述不能为空：在卡片里填一句说明再点「确认建任务」。");
    return;
  }
  // 卡片自带工作区根：会话可能切过工作区，不能再用 daemon 的 process.cwd()
  // 工作区根：卡片自带 cwd 优先，其次是单测/调用方注入的 cwd，最后才是 daemon 的进程目录
  const workCwd = nlValue?.cwd || cwd || process.cwd();
  const root = poolRootOf(workCwd);
  if (!root) {
    await transport.sendText(action.chatId, "当前工作区下没有 知识库/需求池，无法建任务。");
    return;
  }
  const created = createPlannedTask(root, {
    desc: intent.desc,
    pool: intent.pool,
    requester: action.operatorOpenId,
    requesterName: await resolveUserName(action.operatorOpenId ?? "", loadConfig()),
    now: new Date(),
  });
  if (!created.ok || !created.id) {
    await transport.sendText(action.chatId, `建任务失败：${created.error ?? "未知原因"}`);
    return;
  }
  const lines = [`已建任务 ${created.id}（${intent.pool}${intent.collection ? `，任务集：${intent.collection}` : ""}）`];
  if (intent.collection) {
    const assigned = await applyCollectionAssignment({
      transport,
      cwd: workCwd,
      taskRef: created.id,
      collection: intent.collection,
      operatorOpenId: action.operatorOpenId,
      // 与 /set 卡同口径（2026-12-11 黄智样）：无论在哪里点，建群都拉全体可见成员
    });
    lines.push(...assigned.lines);
  } else if (intent.version.trim()) {
    lines.push("版本号已并入任务集：请改成选一个任务集再提交（不选集也可以先建任务，之后再归集）。");
  } else if (intent.wantGroup) {
    lines.push("要拉群得先选一个任务集再提交。");
  }
  await transport.sendText(action.chatId, lines.join("\n"));
  debugLog("feishu.pool.nl_new", {
    id: created.id,
    pool: intent.pool,
    wantGroup: intent.wantGroup,
    session: nlValue?.session,
  });
}
