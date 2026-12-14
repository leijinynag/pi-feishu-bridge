/**
 * 面板「新建任务」：建任务 + 归集 + 建群。
 *
 * 为什么单独成文（2026-12-14 从 pool-panel-callbacks.ts 抽出）：
 * 这是唯一「必须有 transport 才能做完」的新建路径 —— `handlePoolPanelAction` 拿不到 transport，
 * 而「选了任务集就要有群」的建群动作只能在有 transport 的这一层做；
 * 抽出来之后回调文件回到 500 行硬上限以内（抽之前 502 行）。
 *
 * 口径（2026-12-14 黄智样）：任务集必选。池已退役，池字段只为兼容旧卡片保留，不参与任何流程判断。
 */
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import { resolveUserName } from "./user-name.ts";
import { createPlannedTask } from "./requirement-pool.ts";
import { applyCollectionAssignment } from "./collection-provision.ts";
import type { FeishuTransport } from "./transport.ts";

export type PanelNewTaskOutcome = {
  /** 任务是否建成功（建失败时连归集都不做） */
  ok: boolean;
  /** 建成功时的需求ID */
  id?: string;
  /** 直接给用户看的几行结果（成功与失败都要能说明发生了什么） */
  lines: string[];
};

/**
 * 建一条规划中任务并立刻归集（归集内部会建群/复用群）。
 *
 * 失败分两种，文案必须分得开：
 * - 任务没建出来：什么都不用做，回报原因即可；
 * - 任务建出来了但归集失败：任务已经落盘，必须告诉用户「去任务集页再归集一次」，不能让人以为没建。
 */
export async function createPanelTaskWithCollection(input: {
  transport: FeishuTransport;
  /** 需求池根目录（知识库/需求池） */
  root: string;
  /** 工作区路径，归集时要按它找 知识库/需求池 */
  cwd: string;
  desc: string;
  pool: "临时池" | "版本池";
  collection: string;
  operatorOpenId?: string;
}): Promise<PanelNewTaskOutcome> {
  const created = createPlannedTask(input.root, {
    desc: input.desc,
    pool: input.pool,
    // 先建未归集，归集交给下面统一调用（保证「写归属 + 建群」两步都在）
    collection: "",
    requester: input.operatorOpenId,
    requesterName: await resolveUserName(input.operatorOpenId ?? "", loadConfig()),
    now: new Date(),
  });
  if (!created.ok || !created.id) {
    return { ok: false, lines: [`建任务失败：${created.error ?? "未知原因"}`] };
  }
  let assigned: { ok: boolean; lines: string[] };
  try {
    assigned = await applyCollectionAssignment({
      transport: input.transport,
      cwd: input.cwd,
      taskRef: created.id,
      collection: input.collection,
      operatorOpenId: input.operatorOpenId,
    });
  } catch (error) {
    // 抛错也不能把「任务已建」的事实吞掉：任务已经在需求池里了
    debugLog("feishu.pool.panel_collection_failed", { taskRef: created.id, error: String(error) });
    assigned = {
      ok: false,
      lines: [`任务 ${created.id} 已建，但归集到「${input.collection}」失败：${String(error)}`, "可在任务集页再归集一次。"],
    };
  }
  debugLog("feishu.pool.panel_new_collection", {
    id: created.id,
    collection: input.collection,
    ok: assigned.ok,
  });
  return { ok: assigned.ok, id: created.id, lines: assigned.lines };
}
