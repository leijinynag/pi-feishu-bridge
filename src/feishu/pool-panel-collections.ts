/**
 * 任务集页（面板「任务集」tab）的清单视图与「重开」动作。
 *
 * 为什么单独一个文件：pool-panel-actions.ts 已接近 500 行硬上限，而任务集页只关心
 * 「任务集台账 + 集内任务统计」，与任务页 / 表单子视图没有耦合，搬出来最省。
 *
 * 重开是自动关集（scripts/deploy/collection_auto_close.py：集内需求全部发生产就关）的
 * 反向入口 —— 没有它，同一个集想再收任务只能手改 任务集.json（2026-12-14 用户拍板补上）。
 */
import {
  TEMPORARY_COLLECTION_NAME,
  formatCollectionList,
  readCollections,
  reopenCollection,
} from "./collections.ts";
import { allStageTasks } from "./requirement-pool.ts";
import { resolveUserName } from "./user-name.ts";
import { loadConfig } from "./config.ts";
import { debugLog } from "./debug.ts";
import type { PoolPanelAction, PoolPanelNotice, PoolPanelViewItem } from "./pool-panel-card.ts";
import { renderPoolPanel } from "./pool-panel-actions.ts";

/**
 * 任务集页的清单视图：集名清单 + 每行按钮（看集内任务 / 重开 / 删除）。
 * 删集、重开成功后都要回到同一页并带结果提示，所以抽成函数，避免多处各拼一遍。
 */
export function renderCollectionsPage(
  root: string,
  cwd: string,
  notice?: PoolPanelNotice,
): Record<string, unknown> {
  // 任务集统计要含已推进任务：否则「加入任务池后已推进」的需求在集里也算成 0 条
  const tasks = allStageTasks(root);
  const records = readCollections(root);
  const items: PoolPanelViewItem[] = [{ kind: "text", content: formatCollectionList(root, tasks) }];
  for (const record of records) {
    const buttons: Array<{ label: string; action: PoolPanelAction }> = [
      { label: `看「${record.name}」`, action: { op: "collection-detail", name: record.name } },
    ];
    // 只有已关闭的集才给「重开」：活跃集点了也没意义，多一个按钮反而让人以为有别的状态
    if (record.state === "已关闭") {
      buttons.push({ label: "重开", action: { op: "collection-reopen", name: record.name } });
    }
    // 唯一临时任务池（hotfix 专用）常驻，不允许删除；其他集可删
    if (record.name !== TEMPORARY_COLLECTION_NAME) {
      buttons.push({ label: "删除", action: { op: "collection-delete-pick", name: record.name } });
    }
    items.push({ kind: "buttons", buttons });
  }
  return renderPoolPanel(root, {
    page: "collections",
    view: { title: `任务集（${records.length} 个）`, content: "", items },
    notice,
    cwd,
  });
}

/**
 * 点「重开」后的处理：把集状态改回活跃，并回到任务集页给出结果提示。
 * 失败（没登记过 / 写盘失败）同样回到同一页，只是提示改成 error —— 不另发消息。
 */
export async function handleCollectionReopen(input: {
  root: string;
  cwd: string;
  name: string;
  operatorOpenId?: string;
}): Promise<Record<string, unknown>> {
  const reopenedByName = input.operatorOpenId
    ? await resolveUserName(input.operatorOpenId, loadConfig())
    : "";
  const result = reopenCollection(input.root, input.name, new Date(), {
    reopenedBy: input.operatorOpenId,
    reopenedByName: reopenedByName || undefined,
  });
  debugLog("feishu.pool.panel_collection_reopen", {
    name: input.name,
    ok: result.ok,
    already: result.already ?? false,
  });
  if (!result.ok) {
    return renderCollectionsPage(input.root, input.cwd, {
      level: "error",
      content: `重开任务集失败：${result.error ?? "未知原因"}`,
    });
  }
  if (result.already) {
    return renderCollectionsPage(input.root, input.cwd, {
      level: "info",
      content: `任务集「${input.name}」本来就是活跃的，不用重开`,
    });
  }
  return renderCollectionsPage(input.root, input.cwd, {
    level: "success",
    content: `已重开任务集「${input.name}」，现在可以往里放任务了`,
  });
}
