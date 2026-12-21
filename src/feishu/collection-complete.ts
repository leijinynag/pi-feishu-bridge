/**
 * 任务集发版关闭（2026-12-09 起关闭对象是任务集，不再是「版本」这个独立对象）。
 *
 * 口径（2026-12-11 用户定，替换 12-09 版「先归档再关」）：
 * - 有成员停在规划中 / 分析中 / 开发中 → 阻塞，列出清单；
 * - 有成员停在测试中 / 待发布 → **本次就地归档到「已发生产」**再关闭（发版＝发生产环境，
 *   不允许要求用户先手工归档一趟）；
 * - 归档后仍不在「已发生产」→ 不关闭，返回原因（不留半关闭状态）；
 * - 全部已发生产 → 冻结集（`closeCollection`）→ 发关闭播报。
 *
 * 归档动作**不自己移目录**：唯一事实是生产发版的补账入口
 * `scripts/deploy/prod_release_notify.py book --need-id X --promote`
 * （锁内写发版事件 + 改 manifest + git 提交，重跑幂等）。桥接只做编排，见 `archiveCollectionMembers`。
 */
import { loadConfig } from "./config.ts";
import { poolRootOf } from "./requirement-pool.ts";
import { debugLog } from "./debug.ts";
import { sendGroupAnnouncement } from "./group-provision.ts";
import { buildCollectionClosedAnnouncement } from "./release-review.ts";
import {
  collectionBlockers,
  collectionPendingArchive,
  collectionTasks,
  invalidateVersionTasks,
  type ReleaseTask,
} from "./release-tasks.ts";
import { TEMPORARY_COLLECTION_NAME, closeCollection, findCollection, isTemporaryCollectionName } from "./collections.ts";
import { resolveChat } from "./announce-chat.ts";
import { archiveCollectionMembers, type ArchiveRunCmd } from "./collection-archive.ts";
import type { FeishuTransport } from "./transport.ts";

export type { ArchiveMembersResult, ArchiveRunCmd } from "./collection-archive.ts";

export type CompleteCollectionResult = {
  ok: boolean;
  /** 集本来就是关闭状态（幂等成功，只补发播报） */
  already?: boolean;
  /** 还在规划中 / 分析中 / 开发中：阻止关闭 */
  blockers?: ReleaseTask[];
  /** 测试中 / 待发布：本次自动归档的成员（失败时是没归档成的那些） */
  pendingArchive?: ReleaseTask[];
  /** 本次真正归档成功的需求 ID */
  archived?: string[];
  total?: number;
  error?: string;
  announceError?: string;
};

/**
 * 关闭一个任务集：先把测试中 / 待发布 的成员归档到「已发生产」，再冻结集并播报。
 *
 * 归档由 `archiveCollectionMembers` 执行（调生产发版的 `book --promote`）；
 * 归档失败或归档后仍有人不在「已发生产」→ 不关闭，返回原因与清单，让用户看到卡在哪一条。
 */
export async function completeCollection(input: {
  transport: FeishuTransport;
  poolRoot: string;
  collection: string;
  operatorOpenId?: string;
  operatorName?: string;
  force?: boolean;
  forceReason?: string;
  announceChatId?: string;
  now?: Date;
  /** 单测注入：替掉真实 python 子进程 */
  archiveRunCmd?: ArchiveRunCmd;
}): Promise<CompleteCollectionResult> {
  const name = input.collection.trim();
  const now = input.now ?? new Date();
  if (!name) return { ok: false, error: "缺少任务集名" };
  if (isTemporaryCollectionName(name)) {
    return {
      ok: false,
      error: `临时任务池只有一个「${TEMPORARY_COLLECTION_NAME}」，专供 hotfix 发版，不能用普通「完成版本」关闭；请在 hotfix 发版流程完成后由脚本收尾。`,
    };
  }

  const record = findCollection(input.poolRoot, name);
  if (!record) {
    return { ok: false, error: `没有登记过任务集「${name}」；先在任务面板里建一个集。` };
  }
  if (record.state === "已关闭") return announceCollectionClosed(input, name);

  let detail = collectionTasks(input.poolRoot, name);
  const blockers = collectionBlockers(input.poolRoot, name);
  if (blockers.length > 0) {
    return { ok: false, blockers, pendingArchive: collectionPendingArchive(input.poolRoot, name), total: detail.tasks.length };
  }

  const pendingArchive = collectionPendingArchive(input.poolRoot, name);
  let archived: string[] = [];
  if (pendingArchive.length > 0) {
    const result = await archiveCollectionMembers({
      poolRoot: input.poolRoot,
      needIds: pendingArchive.map((task) => task.id),
      runCmd: input.archiveRunCmd,
    });
    archived = result.archived;
    if (!result.ok) {
      return {
        ok: false,
        pendingArchive,
        archived,
        total: detail.tasks.length,
        error: result.error ?? "归档失败，任务集未关闭",
      };
    }
    // 缓存里还是归档前的阶段，必须失效重读，否则下面复核会用旧数据误判
    invalidateVersionTasks(input.poolRoot);
    const stillPending = collectionPendingArchive(input.poolRoot, name);
    if (stillPending.length > 0) {
      return {
        ok: false,
        pendingArchive: stillPending,
        archived,
        total: detail.tasks.length,
        error: `归档后仍有 ${stillPending.length} 个成员不在「已发生产」，任务集未关闭。`,
      };
    }
    detail = collectionTasks(input.poolRoot, name);
  }

  if (detail.tasks.length === 0 && !input.force) {
    return { ok: false, error: "任务集里没有任务。（确有需要请加 --force 并说明原因）", total: 0 };
  }

  const forceEmpty = detail.tasks.length === 0;
  const closed = closeCollection(input.poolRoot, name, now, {
    closedBy: input.operatorOpenId,
    closedByName: input.operatorName,
    closedReason: forceEmpty ? input.forceReason || "--force 关闭空任务集" : undefined,
  });
  if (!closed.ok) return { ok: false, error: closed.error };
  // 并发两路同时关闭：另一路刚关掉，这一路也要补发播报
  if (closed.already) return announceCollectionClosed(input, name);
  invalidateVersionTasks(input.poolRoot);

  const announceError = await announceCollectionClosedInternal({
    transport: input.transport,
    collection: name,
    tasks: detail.tasks,
    forceNoNeeds: forceEmpty,
    announceChatId: input.announceChatId,
  });
  debugLog("feishu.collection.completed", {
    collection: name,
    total: detail.tasks.length,
    archived: archived.length,
    announced: !announceError,
  });
  return { ok: true, total: detail.tasks.length, archived, announceError };
}

/** 已关闭任务集的「补发播报」：集状态不动，只再发一次关闭播报 */
async function announceCollectionClosed(
  input: {
    transport: FeishuTransport;
    poolRoot: string;
    collection: string;
    announceChatId?: string;
  },
  collection: string,
): Promise<CompleteCollectionResult> {
  const done = collectionTasks(input.poolRoot, collection);
  const retryError = await announceCollectionClosedInternal({
    transport: input.transport,
    collection,
    tasks: done.tasks,
    forceNoNeeds: done.tasks.length === 0,
    announceChatId: input.announceChatId,
  });
  return { ok: true, already: true, total: done.tasks.length, announceError: retryError };
}

/** 发「任务集已关闭」播报，返回失败原因（成功返回 undefined）；播报失败不抛 */
async function announceCollectionClosedInternal(input: {
  transport: FeishuTransport;
  collection: string;
  tasks: ReleaseTask[];
  forceNoNeeds: boolean;
  announceChatId?: string;
}): Promise<string | undefined> {
  const text = buildCollectionClosedAnnouncement({
    collection: input.collection,
    total: input.tasks.length,
    forceNoNeeds: input.forceNoNeeds,
    needs: input.tasks.map((task) => task.name),
  });
  const cfg = loadConfig();
  const chat = await resolveChat(input.transport, {
    chatId: input.announceChatId ?? cfg?.releaseAnnounceChatId,
  });
  if (!chat.ok || !chat.chatId) {
    debugLog("feishu.collection.announce_skipped", { collection: input.collection, error: chat.error });
    return chat.error;
  }
  const sent = await sendGroupAnnouncement(input.transport, chat.chatId, text);
  if (!sent.ok) {
    debugLog("feishu.collection.announce_failed", { collection: input.collection, error: sent.error });
    return sent.error;
  }
  return undefined;
}

/**
 * 文本命令 / 参数卡片共用：按任务集发版关闭，返回一段可以直接回给用户的文本。
 */
export async function completeCollectionWithNotice(input: {
  transport: FeishuTransport;
  cwd: string;
  collection: string;
  operatorOpenId?: string;
  operatorName?: string;
  force?: boolean;
  forceReason?: string;
  announceChatId?: string;
}): Promise<string> {
  const pool = poolRootOf(input.cwd);
  if (!pool) return "当前工作区下没有 知识库/需求池，无法关闭任务集。";
  const result = await completeCollection({
    transport: input.transport,
    poolRoot: pool,
    collection: input.collection,
    operatorOpenId: input.operatorOpenId,
    operatorName: input.operatorName,
    force: input.force,
    forceReason: input.forceReason,
    announceChatId: input.announceChatId,
  });
  return formatCompleteCollectionReply(result, input.collection);
}

/** 把任务集关闭结果排成一条给用户看的文本 */
export function formatCompleteCollectionReply(result: CompleteCollectionResult, collection: string): string {
  const head = `任务集「${collection}」`;
  // 预置「临时任务集」不建群（见 Skill feishu-collab §2.7），找不到播报群是设计如此，不是失败
  const noGroupByDesign = collection.trim() === TEMPORARY_COLLECTION_NAME;
  if (result.already) {
    if (result.announceError) {
      if (noGroupByDesign) return `${head} 已经是关闭状态（临时任务集不建群，无播报需要）。`;
      return `${head} 已经是关闭状态；这次补发播报仍然失败：${result.announceError}\n把机器人拉进群后再点一次关闭。`;
    }
    return `${head} 已经是关闭状态，已补发一次播报。`;
  }
  if (result.ok) {
    const archivedNote = result.archived?.length
      ? `\n已自动归档 ${result.archived.length} 个成员到「已发生产」：${result.archived.join("、")}。`
      : "";
    const tail = result.announceError
      ? noGroupByDesign
        ? "\n临时任务集不建群，已直接关闭（无播报）。"
        : `\n⚠️ 播报没发出去：${result.announceError}\n任务集已关闭，可稍后重试播报。`
      : "\n已在【运营&项目沟通群】@所有人 播报。";
    return `${head} 已关闭（${result.total ?? 0} 个需求全部上线）${archivedNote}${tail}`;
  }
  if (result.blockers?.length || result.pendingArchive?.length) {
    const lines = [`${head} 还不能关闭：`];
    for (const task of result.blockers ?? []) {
      lines.push(`• ${task.name}（${task.id}）· 当前 ${task.stage}`);
    }
    for (const task of result.pendingArchive ?? []) {
      lines.push(`• ${task.name}（${task.id}）· ${task.stage}，未归档到「已发生产」`);
    }
    lines.push(
      result.pendingArchive?.length
        ? result.error ?? "归档没成功，任务集未关闭。"
        : "等集内任务全部发生产后再关闭。",
    );
    return lines.join("\n");
  }
  return `${head} 未关闭：${result.error ?? "未知原因"}`;
}
