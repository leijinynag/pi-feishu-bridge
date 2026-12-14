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
import { clearPoolDraft, readPoolDraft } from "./pool-draft.ts";
import { activeCollections, readCollections } from "./collections.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuCardAction } from "./types.ts";

type CardInput = {
  action: FeishuCardAction;
  transport?: FeishuTransport;
  /** 工作区根（单测注入用）；缺省按卡片 value.cwd → process.cwd() 的顺序取 */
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

/** 草稿入池卡片（/pool-add）：读草稿 → 建任务 → 删草稿 → 选了集就归集建群 */
export async function handleDraftAddCard({ action, transport, cwd }: CardInput): Promise<void> {
  if (!transport) {
    debugLog("feishu.pool.draft_add_skipped", { reason: "no_transport" });
    return;
  }
  const draftAction = parseDraftIntakeValue(action.value, action.formValue);
  if (!draftAction) return;
  // 卡片可能来自别的工作区；草稿就写在那边的 .pi/feishu 下，不能一律用 daemon 的 cwd
  const draftCwd = cwd || (action.value as { cwd?: string } | undefined)?.cwd || process.cwd();
  const draftRoot = poolRootOf(draftCwd);
  if (!draftRoot) {
    await transport.sendText(action.chatId, "当前工作区下没有 知识库/需求池，无法入池。");
    return;
  }
  const draft = readPoolDraft(draftCwd);
  if (!draft) {
    await transport.sendText(action.chatId, "还没有需求草稿。先在会话里把需求聊成形，我存好草稿后再发 /pool-add。");
    return;
  }
  // 任务集必选（2026-12-14）：没选集就不落库 —— 草稿保留，用户选好后重新点一次即可
  if (!draftAction.collection) {
    await transport.sendText(
      action.chatId,
      "入池前请先选一个任务集：任务集是建群与发版的归属，不能再留空。草稿已保留，重新点一次卡片选好集再提交。",
    );
    return;
  }
  // 入池不再让用户选池（池已退役）：沿用草稿里的池，缺省临时池
  const draftPool = draft.pool === "版本池" ? "版本池" : "临时池";
  const created = createPlannedTask(draftRoot, {
    desc: draft.desc,
    doc: draft.doc,
    pool: draftPool,
    // 集名先不写：归集交给下面的 applyCollectionAssignment（保证建群与归属两步都在）
    collection: "",
    requester: action.operatorOpenId,
    requesterName: await resolveUserName(action.operatorOpenId ?? "", loadConfig()),
    now: new Date(),
  });
  if (!created.ok || !created.id) {
    await transport.sendText(action.chatId, `入池失败：${created.error ?? "未知原因"}`);
    return;
  }
  // 落库成功立刻删草稿，避免下次 /pool-add 重复入池
  clearPoolDraft(draftCwd);
  const lines = [`已按草稿建任务：${created.id}（任务集：${draftAction.collection}）`];
  // 任务集必选，到这里一定有集：写归属 + 建群（已有群则复用），阶段仍是规划中
  const assigned = await applyCollectionAssignment({
    transport,
    cwd: draftCwd,
    taskRef: created.id,
    collection: draftAction.collection,
    operatorOpenId: action.operatorOpenId,
  });
  lines.push(...assigned.lines);
  await transport.sendText(action.chatId, lines.join("\n"));
  debugLog("feishu.pool.draft_added", { pool: draftPool, collection: draftAction.collection });
}

/**
 * `/set`：把「草稿加入任务集」卡发出去（读草稿 → 找现成集 → 组卡）。
 *
 * 发卡逻辑放这里而不是 message-handler：那个文件已经 490+ 行（硬上限 500），
 * 而且这张卡的字段组装与同文件的提交回调搭在一起，改预填时只改一处。
 */
export async function sendCollectionIntakeCard(input: {
  transport: FeishuTransport;
  chatId: string;
  messageId: string;
  cwd: string;
  /** 命令里带的集名（/set v1.3.6），优先于草稿里的集 */
  collectionHint?: string;
  /** 群聊里点的卡片不拉全体成员（与提交回调同口径） */
  chatType?: string;
  /** 话题上下文：为 true 时卡片回复原消息，落进话题详情而不是群主消息流 */
  topic?: boolean;
}): Promise<void> {
  const root = poolRootOf(input.cwd);
  if (!root) {
    await input.transport.replyText(input.messageId, "当前工作区下没有 知识库/需求池，无法建任务。");
    return;
  }
  const draft = readPoolDraft(input.cwd);
  if (!draft) {
    // 没草稿时不要弹空表单：用户会以为机器人丢了内容，先告诉他怎么存草稿
    await input.transport.replyText(
      input.messageId,
      "还没有需求草稿。先在会话里把需求聊成形，我存好草稿后再发 /set。",
    );
    return;
  }
  // /set 卡的目标集只列活跃集：已关闭的集冻结了收人，选进去会被 applyCollectionAssignment 拒掉
  const collections = activeCollections(root).map((item) => ({ name: item.name }));
  const card = buildCollectionIntakeCard(draft, {
    collections,
    ...(input.collectionHint ? { collectionHint: input.collectionHint } : {}),
    cwd: input.cwd,
    session: input.chatType === "group" ? "group" : "p2p",
  });
  // 话题群：回复原消息，飞书会把卡片归进该话题；私聊 / 普通群继续平铺（避免回复簇互相刷掉）
  if (input.topic) {
    await input.transport.replyCard(input.messageId, card);
    return;
  }
  await input.transport.createCard(input.chatId, card);
}

/**
 * `/set` 卡片：读草稿 → 建任务 → 删草稿 → 归集建群。
 *
 * 与草稿入池卡分开写的理由：这张卡的业务口径就是「一定归集」（集缺了不落库），
 * 合进 handleDraftAddCard 会把「归不归集」变成一个参数，两条分支反而更难读。
 */
export async function handleCollectionSetCard({ action, transport, cwd }: CardInput): Promise<void> {
  if (!transport) {
    debugLog("feishu.pool.collection_set_skipped", { reason: "no_transport" });
    return;
  }
  const payload = parseCollectionIntakeValue(action.value, action.formValue);
  if (!payload) return;
  if (!payload.desc) {
    await transport.sendText(action.chatId, "任务名不能为空：在卡片里填一句说明再点「确认加入任务集」。");
    return;
  }
  if (!payload.collection) {
    await transport.sendText(action.chatId, "请先选或填一个任务集（集名不存在会自动新建），否则不知道该归到哪。");
    return;
  }
  const cardValue = action.value as { cwd?: string; session?: string } | undefined;
  const draftCwd = cwd || cardValue?.cwd || process.cwd();
  const draftRoot = poolRootOf(draftCwd);
  if (!draftRoot) {
    await transport.sendText(action.chatId, "当前工作区下没有 知识库/需求池，无法建任务。");
    return;
  }
  const draft = readPoolDraft(draftCwd);
  // 草稿可能已被删/过期：任务名和正文还能用卡片里的，但正文只能缺失，得告诉用户
  const pool = draft?.pool === "版本池" ? "版本池" : "临时池";
  const created = createPlannedTask(draftRoot, {
    desc: payload.desc,
    doc: draft?.doc,
    pool,
    // 先建未归集，归集交给下面的 applyCollectionAssignment（保证建群与归属两步都在）
    requester: action.operatorOpenId,
    requesterName: await resolveUserName(action.operatorOpenId ?? "", loadConfig()),
    now: new Date(),
  });
  if (!created.ok || !created.id) {
    await transport.sendText(action.chatId, `建任务失败：${created.error ?? "未知原因"}`);
    return;
  }
  // 落库成功立刻删草稿，避免下次 /set 把同一份草稿重复建任务
  if (draft) clearPoolDraft(draftCwd);
  const assigned = await applyCollectionAssignment({
    transport,
    cwd: draftCwd,
    taskRef: created.id,
    collection: payload.collection,
    operatorOpenId: action.operatorOpenId,
    // 2026-12-11 黄智样：「/set 建群要拉所有人并且设置一个管理员，和其他建群动作一样」
    // 旧口径是群里点的卡片不拉全体（session=group 时 includeEveryone=false），导致群里只有操作人一个；
    // 现在一律拉应用可见范围的全体成员，与版本集建群同口径。
  });
  const lines = [`已把草稿加入任务集「${payload.collection}」：${created.id}`];
  if (!draft) lines.push("（草稿已过期或被删，正文未带上，只有卡片里的一句话说明）");
  lines.push(...assigned.lines);
  await transport.sendText(action.chatId, lines.join("\n"));
  debugLog("feishu.pool.collection_set", { id: created.id, collection: payload.collection });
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
