/**
 * 任务池面板的「任务清单」组装：统计、分页、序号、翻页按钮。
 *
 * 2026-12-03 第三轮（黄智样反馈）：「打开任务池面板时除了要打开任务的二级菜单，还要自动查全部任务」。
 * 于是清单不再只是「看全部任务」按钮的产物，首屏与「返回任务池」都要带它；
 * 组装逻辑抽到这里，让清单视图与统计共用同一次读盘，避免一次渲染把目录读两遍。
 *
 * 2026-12-03 第四轮（黄智样反馈）：「通过自然语言让某个需求加入临时池后，面板看全部任务和任务集都看不到」。
 * 根因是清单只读「规划中」——「加入任务池」只改 manifest 的 pool 字段、不搬目录，
 * 需求还留在「分析中」，于是一次推进过就永远不出现在面板里。
 * 现在的口径是**任务池有所有进行中任务**：清单与任务集统计都含 分析中 / 开发中 / 测试中 / 待发布，
 * 行里标出阶段；已发生产是归档历史，不进清单，避免几百条淹没当期任务。
 */
import { formatCollectionList, readCollections } from "./collections.ts";
import {
  PLANNING_STAGE_DIR,
  allStageTasks,
  readPoolTasks,
  type PoolTask,
} from "./requirement-pool.ts";
import {
  taskRowButtons,
  type PoolPanelPage,
  type PoolPanelStats,
  type PoolPanelView,
  type PoolPanelViewItem,
} from "./pool-panel-types.ts";

/**
 * 任务清单每页条数。
 *
 * 2026-12-04 黄智样要求「删除与推进到版本按钮放回行内、与标题同一行」，每行 7 个元素
 * （column_set + 两列 + 文字 + 3 个按钮），当时定为每页 7 条（整卡约 175）。
 * 2026-12-06 再加「移入任务集」按钮（黄智样：所有任务都要能移到另一个任务集），
 * 每行变 8 个元素、7 条时整卡 191，只剩 9 个元素余量（再加一个任务集就顶到 200）。
 * 飞书卡片 2.0 单卡 200 元素硬上限，超了直调接口回 `code 230099 / ErrCode 11310`，
 * 所以每页降到 5 条（整卡约 175，余量 25）。
 * 调大这个值前先用改了按钮的卡片直调飞书接口验一遍，别拿线上 /pool 试。
 */
export const LIST_PAGE_SIZE = 5;

/**
 * 一行任务的文字：序号 + 需求ID + 名称 + 阶段（非规划中才标）/ 池（跨池时）/ 版本 / 任务集。
 *
 * 序号只给规划中任务：`/pool-push 3`、`/task-move 2 X` 认的都是「规划中清单的第 3 条」，
 * 已推进任务不编号，避免把面板序号与命令序号搞成两套含义。
 */
function taskRowText(index: number | undefined, task: PoolTask, _showPool: boolean): string {
  // 2026-12-09 池并入任务集：每行不再显示「· 临时池 / · 版本池」
  const pool = "";
  const stage = task.stage === PLANNING_STAGE_DIR ? "" : ` · ${task.stage}`;
  const version = task.version ? ` · ${task.version}` : "";
  const collection = task.collection ? ` · ${task.collection}` : " · 未归集";
  const no = index === undefined ? "" : `${index}. `;
  return `${no}${task.id} · ${task.name}${stage}${pool}${version}${collection}`;
}

/** 由已读到的任务列表算统计（调用方已有 tasks 时别再读一遍盘） */
export function poolPanelStatsOf(root: string, tasks: PoolTask[]): PoolPanelStats {
  const collections = readCollections(root);
  // 下拉只列活跃集：已关闭的集是发版完成后的冻结态，选进去会被提交端拒掉（2026-12-14 黄智样）。
  // 顶部「任务集 N 个」仍数全部 —— 关掉的集也是集，用户要能看出它存在。
  const active = collections.filter((c) => c.state !== "已关闭");
  return {
    tempCount: tasks.filter((t) => t.pool === "临时池").length,
    versionCount: tasks.filter((t) => t.pool === "版本池").length,
    totalCount: tasks.length,
    collectionCount: collections.length,
    looseCount: tasks.filter((t) => !t.collection).length,
    planningCount: tasks.filter((t) => t.stage === PLANNING_STAGE_DIR).length,
    // 新建任务时下拉选任务集（必选，只列活跃集）
    collections: active.map((c) => ({ name: c.name })),
  };
}

/** 现算面板统计（卡片本身不读盘）：写死用全阶段清单，和其他页的统计口径保持一致 */
export function readPoolPanelStats(root: string): PoolPanelStats {
  return poolPanelStatsOf(root, allStageTasks(root));
}

/**
 * 任务清单视图：「看全部任务 / 看临时池 / 看版本池」、翻页与首屏共用。
 *
 * @param all 进行中的全量任务（规划中 + 已推进；调用方已读过，这里只做筛选与分页）
 * @param options.pool 不给 = 两个池一起看（跨池）
 * @param options.offset 起点，越界会被夹回最后一页；只认非负整数
 */
export function buildTaskListView(
  root: string,
  all: PoolTask[],
  options: { pool?: "临时池" | "版本池"; offset?: number; page?: PoolPanelPage } = {},
): { view: PoolPanelView; page: PoolPanelPage } {
  const tasks = options.pool ? all.filter((t) => t.pool === options.pool) : all;
  // 序号只在「规划中」范围内编号：命令的序号口径不变，已推进任务不占号
  const planning = all.filter((t) => t.stage === PLANNING_STAGE_DIR);
  const totalPages = Math.max(1, Math.ceil(tasks.length / LIST_PAGE_SIZE));
  const offset = Math.min(Math.max(0, options.offset ?? 0), (totalPages - 1) * LIST_PAGE_SIZE);
  const pageTasks = tasks.slice(offset, offset + LIST_PAGE_SIZE);
  const items: PoolPanelViewItem[] = [];
  if (pageTasks.length === 0) {
    items.push({
      kind: "text",
      content: options.pool
        ? `${options.pool} · 暂无任务。\n${formatCollectionList(root, all)}`
        : "还没有任务。点「＋新建任务」建一条。",
    });
  } else {
    for (const task of pageTasks) {
      const planningIndex = planning.indexOf(task);
      items.push({
        kind: "task",
        id: task.id,
        text: taskRowText(planningIndex >= 0 ? planningIndex + 1 : undefined, task, !options.pool),
        buttons: taskRowButtons(task.id, task.stage),
      });
    }
  }
  if (totalPages > 1) {
    const page = Math.floor(offset / LIST_PAGE_SIZE) + 1;
    items.push({ kind: "text", content: `第 ${page}/${totalPages} 页 · 共 ${tasks.length} 条（每页 ${LIST_PAGE_SIZE} 条）` });
    const jump = (nextOffset: number): Record<string, unknown> => ({
      op: "list",
      ...(options.pool ? { pool: options.pool } : {}),
      page: options.page ?? "tasks",
      offset: nextOffset,
    });
    const buttons: Array<{ label: string; action: Record<string, unknown> }> = [];
    if (offset > 0) buttons.push({ label: "← 上一页", action: jump(Math.max(0, offset - LIST_PAGE_SIZE)) });
    if (offset + LIST_PAGE_SIZE < tasks.length)
      buttons.push({ label: "下一页 →", action: jump(offset + LIST_PAGE_SIZE) });
    if (buttons.length > 0) items.push({ kind: "buttons", buttons });
  }
  const title = options.pool ? `${options.pool}清单（${tasks.length} 条）` : `全部任务（${tasks.length} 条）`;
  return { view: { title, content: "", items }, page: options.page ?? "tasks" };
}

/** 规划中任务清单（保留旧导出语义：命令的序号只认这一份） */
export function planningTaskRows(root: string): PoolTask[] {
  return readPoolTasks(root);
}
