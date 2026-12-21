/**
 * 任务池面板（/pool）按钮回调：全部**就地刷新原卡片**，不再另发消息。
 *
 * 从 card-actions.ts 抽出来（那个文件已超 500 行）：
 * 面板分支以前每种操作都 sendText / createCard 另发一条，用户点几下就刷屏，
 * 结果还看不到统计与按钮。现在改成返回一张新面板卡（飞书把回调返回值当作原地更新），
 * 结果用折叠面板挂在按钮下方，表单输入会被重置（飞书固有行为）。
 *
 * 2026-12-03 第二轮：原先 20 条任务池斜杠命令全部收进这里（分页 + 表单子视图），
 * 本文件只处理「纯卡片侧」的动作（切页、开表单、看清单、建任务/建集、开推进卡、开草稿卡）；
 * 需要 transport 的动作（执行/同步/关闭版本/绑 @ 人）在 card-actions.ts 里就地处理并回填本面板。
 */
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import {
  ensureCollection,
  formatCollectionList,
  isCollectionClosed,
  readCollections,
} from "./collections.ts";
import type { ArgFormData } from "./arg-forms.ts";
import {
  allStageTasks,
  createPlannedTask,
  deleteCollection,
  poolRootOf,
  promotedTaskList,
  readPoolTasks,
} from "./requirement-pool.ts";
import { buildDraftIntakeCard, buildPoolPushCard, poolHelpText } from "./pool-cards.ts";
import { isDraftStale, readPoolDraft } from "./pool-draft.ts";
import { currentDraftRoute, STALE_DRAFT, type DraftRuntime } from "./pool-draft-route.ts";
import {
  buildCollectionDeleteConfirmView,
  buildCollectionDetailView,
  buildDeleteConfirmView,
  buildTaskDetailView,
  buildTrashView,
} from "./pool-task-views.ts";
import { deletePoolTask, renamePoolTask, restorePoolTask } from "./pool-task-crud.ts";
import {
  buildPoolPanelCard,
  type PoolPanelAction,
  type PoolPanelFormKind,
  type PoolPanelNotice,
  type PoolPanelPage,
  type PoolPanelStats,
  type PoolPanelView,
  type PoolPanelViewItem,
} from "./pool-panel-card.ts";
import { pageOfForm, type PanelMember } from "./pool-panel-types.ts";
// 清单组装抽到 pool-panel-list.ts（本文件已接近 500 行硬上限）：
// 首屏、「返回任务池」、看全部/看临时池/看版本池与翻页共用同一次读盘
import { buildTaskListView, poolPanelStatsOf, readPoolPanelStats } from "./pool-panel-list.ts";
// 任务集页与重开动作在同层文件里（本文件已接近 500 行上限）：这里 import 后原样再导出，
// 因为外部 4 个文件都从 pool-panel-actions.ts 取它们（历史路径，不动调用方）
import { handleCollectionReopen, renderCollectionsPage } from "./pool-panel-collections.ts";
import { openVersionNames, readVersions } from "./versions.ts";
import { resolveUserName } from "./user-name.ts";
import type { FeishuCardAction } from "./types.ts";

/**
 * 任务清单每页条数：从 pool-panel-list.ts 转发，保留旧的引用点（测试与外部调用）。
 */
export { LIST_PAGE_SIZE } from "./pool-panel-list.ts";

/** 参数表单要的选项数据（与斜杠命令的参数卡片共用同一份结构） */
export function readArgFormData(root: string): ArgFormData {
  const all = readCollections(root);
  return {
    planning: readPoolTasks(root),
    promoted: promotedTaskList(root).map((task) => ({
      id: task.id,
      name: task.name,
      stage: task.dir.split("/").slice(-2)[0] ?? "",
      // 已推进任务一律带上 collection（可能是空串）：归集下拉据此列出「全部已推进任务」，
      // 未归集的也能在这里归集（2026-12-06 黄智样：所有任务都要能移到另一个任务集）。
      collection: task.collection,
    })),
    // collections = 全部集（含已关闭）：改名 / 删除 / 合并源集 / 完成版本都要能选到已关闭的集，
    // 冻结的是「收新成员」，不是「管理入口」本身。
    collections: all.map((item) => ({ name: item.name })),
    // activeCollections = 只留活跃：收任务的「目标集」只能选它们（选已关闭的会被提交端拒掉）
    activeCollections: all.filter((item) => item.state !== "已关闭").map((item) => ({ name: item.name })),
    versions: readVersions(root).map((item) => ({ name: item.name, state: item.state })),
  };
}

/** 组装一张面板卡；所有按钮的返回值都走这里 */
export function renderPoolPanel(
  root: string,
  options: {
    view?: PoolPanelView;
    notice?: PoolPanelNotice;
    page?: PoolPanelPage;
    /** 表单子视图：给了就只渲染这个表单 */
    formKind?: PoolPanelFormKind;
    /** 表单预选的任务（详情页 / 集内明细点进来的） */
    presetTaskId?: string;
    cwd?: string;
    /** 已经读过的统计（清单视图用，避免一次渲染把《规划中》目录读两遍） */
    stats?: PoolPanelStats;
    /** 人员选择器候选项（阶段 @ 人表单用，由调用方先查名录再传进来） */
    members?: PanelMember[];
  } = {},
): Record<string, unknown> {
  const formKind = options.formKind;
  return buildPoolPanelCard(options.stats ?? readPoolPanelStats(root), {
    // 「版本清单」按钮要带工作区根：卡片回调里也能用它定位需求池
    cwd: options.cwd ?? root,
    page: formKind ? pageOfForm(formKind) : options.page,
    view: options.view,
    notice: options.notice,
    members: options.members,
    form: formKind
      ? { kind: formKind, data: readArgFormData(root), ...(options.presetTaskId ? { presetTaskId: options.presetTaskId } : {}) }
      : undefined,
  });
}

/**
 * 任务页卡片：统计 + 四个折叠面板 + 「全部任务」清单。
 *
 * 用户要求（2026-12-03）「打开任务池面板时除了要打开任务的二级菜单，还要自动查全部任务」，
 * 所以首屏（/pool）、「返回任务池」与表单「← 返回」都走这里。统计与清单共用同一次读盘。
 */
export function renderTaskListPanel(
  root: string,
  options: {
    cwd?: string;
    notice?: PoolPanelNotice;
    pool?: "临时池" | "版本池";
    offset?: number;
    page?: PoolPanelPage;
  } = {},
): Record<string, unknown> {
  const all = allStageTasks(root);
  const { view, page } = buildTaskListView(root, all, options);
  return renderPoolPanel(root, {
    page,
    view,
    notice: options.notice,
    cwd: options.cwd,
    stats: poolPanelStatsOf(root, all),
  });
}

/**
 * 任务集页清单视图（含「重开」按钮）与重开动作已抽到 pool-panel-collections.ts：
 * 本文件已接近 500 行硬上限，而任务集页只关心台账与集内任务统计。
 * 这里保留再导出，对外调用方（card-actions / message-commands / pool-panel-callbacks）不用改。
 */
export { renderCollectionsPage, handleCollectionReopen };

/** 面板按钮的统一入口：返回值即替换原卡片的卡片；undefined 表示这次不刷新 */
export async function handlePoolPanelAction(input: {
  /** 原始卡片回调（取操作人 open_id 解析提需求人姓名） */
  action: FeishuCardAction;
  /** 解析后的面板动作 */
  panelAction: PoolPanelAction;
  /** daemon 的工作目录（卡片回调没有会话 key，只能用工作区根） */
  cwd: string;
  /** 通讯录名录（阶段 @ 人表单的人员选择器候选项）：带 transport 的调用方预查后传入 */
  members?: PanelMember[];
  conversations?: DraftRuntime;
}): Promise<Record<string, unknown> | undefined> {
  const { action, panelAction } = input;
  const route = panelAction.op === "draft-open" ? await currentDraftRoute(input.conversations, action) : undefined;
  const root = poolRootOf(route?.cwd ?? input.cwd);
  if (!root) {
    // 连需求池都找不到时没有卡片可刷，只能回一句文本（这种情况本来也不该出现）
    return undefined;
  }

  // 切页（一级菜单已改成折叠面板、客户端本地展开，不走回调）：
  // 现在只有表单下方「← 返回」还在用 op=page。回任务页时同样带「全部任务」清单，和首屏一致
  if (panelAction.op === "page") {
    if (panelAction.page === "tasks") return renderTaskListPanel(root, { cwd: input.cwd });
    return renderPoolPanel(root, { page: panelAction.page, cwd: input.cwd });
  }

  // 打开表单子视图（参数表单 / 建任务 / 阶段 @ 人）
  if (panelAction.op === "form") {
    return renderPoolPanel(root, {
      formKind: panelAction.kind,
      cwd: input.cwd,
      members: input.members,
      ...(panelAction.presetTaskId ? { presetTaskId: panelAction.presetTaskId } : {}),
    });
  }

  // 重绘同一张面板时也需核对会话。一个消息只能确认首次展示的那版，防止旧表单串到新稿。
  if (panelAction.op === "draft-open") {
    if (!route) {
      // 旧面板可能来自别的工作区，不要把 daemon 默认工作区的清单显示给它。
      return { schema: "2.0", body: { elements: [{ tag: "markdown", content: STALE_DRAFT }] } };
    }
    const draft = readPoolDraft(route.cwd, route.sessionId);
    if (!draft || (route.draftId && route.draftId !== draft.draftId)) {
      return renderPoolPanel(root, {
        page: "tasks",
        notice: {
          level: "info",
          content: !draft ? "当前会话还没有草稿，请先聊清需求再发 /set。" : STALE_DRAFT,
        },
        cwd: route.cwd,
      });
    }
    // 草稿卡：任务集能下拉就不让手打（2026-12-03 用户要求「能下拉的都下拉」），
    // 只列活跃集：已关闭的集收不进新任务，列出来只会让用户选了被拒
    const collections = readCollections(root)
      .filter((item) => item.state !== "已关闭")
      .map((item) => ({ name: item.name }));
    route.draftId = draft.draftId;
    route.op = "draft-add";
    return buildDraftIntakeCard(draft, isDraftStale(draft), draft.createdAt, { collections });
  }

  if (panelAction.op === "list") {
    // 不带 pool = 两个池一起看（跨池筛选）；清单组装与首屏共用 buildTaskListView
    // 全阶段读：已推进的任务也要出现在「全部任务」里（2026-12-03 黄智样反馈「加入池后看不到」）
    const all = allStageTasks(root);
    const { view, page } = buildTaskListView(root, all, {
      pool: panelAction.pool,
      offset: panelAction.offset,
      page: panelAction.page,
    });
    return renderPoolPanel(root, { page, view, cwd: input.cwd, stats: poolPanelStatsOf(root, all) });
  }

  if (panelAction.op === "collections") {
    return renderCollectionsPage(root, input.cwd);
  }

  if (panelAction.op === "help") {
    return renderPoolPanel(root, {
      page: "settings",
      view: { title: "命令说明", content: poolHelpText() },
      cwd: input.cwd,
    });
  }

  if (panelAction.op === "collection-new") {
    // 任务集与池解耦（2026-12-03）：建集只给名字，不再有「挂在哪个池」
    const created = ensureCollection(root, panelAction.name, new Date());
    // 同名集已存在时不能一律说「不用重复建」：已关闭的同名集收不进任务（2026-12-14），
    // 提示必须说清是「冻结」而不是「已就绪」，否则用户会以为建好了、直接拿它归集
    const sameNameClosed = created.ok && !created.created && isCollectionClosed(root, panelAction.name);
    const notice: PoolPanelNotice = !created.ok
      ? { level: "error", content: `建任务集失败：${created.error}` }
      : sameNameClosed
        ? {
            level: "error",
            content:
              panelAction.name.trim() === "临时任务集"
                ? "临时任务集（hotfix 专用）已关闭；下次归集/新建任务时会自动重开，不用另建临时集"
                : `任务集「${panelAction.name.trim()}」已关闭，不能再收任务：换个名字建新的，或先在任务集页把它删掉`,
          }
        : {
            level: "success",
            content: created.created
              ? `已建任务集「${panelAction.name.trim()}」（独立分组，可加任意池的任务）。归集点「移入任务集」`
              : `任务集「${panelAction.name.trim()}」已存在，不用重复建`,
          };
    debugLog("feishu.pool.panel_collection_new", { ok: created.ok, created: created.created });
    return renderPoolPanel(root, { page: "collections", notice, cwd: input.cwd });
  }

  if (panelAction.op === "push-one") {
    // 清单里每行的快捷按钮：直接换出已勾好该任务的推进卡，省掉「先找任务再勾」
    const tasks = readPoolTasks(root);
    const target = tasks.find((t) => t.id === panelAction.id);
    if (!target) {
      return renderPoolPanel(root, {
        page: "tasks",
        notice: {
          level: "error",
          content: `任务 ${panelAction.id} 已不在规划中（可能已被推进或撤销），刷新清单后再试。`,
        },
        cwd: input.cwd,
      });
    }
    const card = buildPoolPushCard(tasks, openVersionNames(root), [target.id]);
    if (!card) {
      return renderPoolPanel(root, {
        page: "tasks",
        notice: { level: "info", content: "规划中没有可推进的任务，先点「＋新建任务」建一条。" },
        cwd: input.cwd,
      });
    }
    debugLog("feishu.pool.panel_push_one", { id: target.id });
    return card as Record<string, unknown>;
  }

  if (panelAction.op === "push-card") {
    // 推进卡也是原地换出来：勾任务 + 选版本，卡里带「返回任务池」按钮
    const card = buildPoolPushCard(readPoolTasks(root), openVersionNames(root));
    if (!card) {
      return renderPoolPanel(root, {
        page: "tasks",
        notice: { level: "info", content: "规划中没有可推进的任务，先点「＋新建任务」建一条。" },
        cwd: input.cwd,
      });
    }
    return card as Record<string, unknown>;
  }

  if (panelAction.op === "collection-delete-pick") {
    const built = buildCollectionDeleteConfirmView(root, panelAction.name);
    if (!built.ok || !built.view) {
      return renderCollectionsPage(root, input.cwd, { level: "error", content: built.error ?? "打开删集确认失败" });
    }
    return renderPoolPanel(root, { page: "collections", view: built.view, cwd: input.cwd });
  }

  if (panelAction.op === "collection-delete-confirm") {
    const deleted = deleteCollection(root, panelAction.name, panelAction.force, new Date());
    debugLog("feishu.pool.panel_collection_delete", {
      name: panelAction.name,
      ok: deleted.ok,
      released: deleted.released,
      force: panelAction.force,
    });
    return renderCollectionsPage(
      root,
      input.cwd,
      deleted.ok
        ? {
            level: "success",
            content: deleted.released > 0
              ? `已删除任务集「${panelAction.name}」，${deleted.released} 条任务退回未归集（任务本身没删）`
              : `已删除任务集「${panelAction.name}」（集下没有任务）`,
          }
        : { level: "error", content: `删除任务集失败：${deleted.error ?? "未知原因"}` },
    );
  }

  if (panelAction.op === "collection-reopen") {
    // 自动关集（集内需求全部发生产）的反向入口：人工发版后想再往同一个集收任务时用
    return handleCollectionReopen({
      root,
      cwd: input.cwd,
      name: panelAction.name,
      operatorOpenId: input.action.operatorOpenId,
    });
  }

  // ---------- 单任务 CRUD（2026-12-03 补齐）：详情 / 集内明细 / 改名 / 移出集 / 删除 / 回收站 ----------
  if (panelAction.op === "task-detail") {
    const built = buildTaskDetailView(root, input.cwd, panelAction.id);
    if (!built.ok || !built.view) {
      return renderPoolPanel(root, {
        page: "tasks",
        notice: { level: "error", content: built.error ?? "操作失败" },
        cwd: input.cwd,
      });
    }
    return renderPoolPanel(root, { page: "tasks", view: built.view, cwd: input.cwd });
  }

  if (panelAction.op === "collection-detail") {
    const { view } = buildCollectionDetailView(root, panelAction.name, panelAction.offset ?? 0);
    return renderPoolPanel(root, { page: "collections", view, cwd: input.cwd });
  }

  // 两个「开表单」按钮：只是把面板换成表单子视图，具体执行在提交时
  if (panelAction.op === "task-rename-form") {
    return renderPoolPanel(root, { formKind: "task-rename", cwd: input.cwd });
  }
  if (panelAction.op === "task-leave-form") {
    return renderPoolPanel(root, {
      formKind: "task-leave",
      cwd: input.cwd,
      ...(panelAction.presetTaskId ? { presetTaskId: panelAction.presetTaskId } : {}),
    });
  }

  if (panelAction.op === "task-delete-pick") {
    const built = buildDeleteConfirmView(root, input.cwd, panelAction.id);
    if (!built.ok || !built.view) {
      return renderPoolPanel(root, {
        page: "tasks",
        notice: { level: "error", content: built.error ?? "操作失败" },
        cwd: input.cwd,
      });
    }
    return renderPoolPanel(root, { page: "tasks", view: built.view, cwd: input.cwd });
  }

  if (panelAction.op === "task-rename-submit") {
    const renamed = renamePoolTask(root, panelAction.id, panelAction.name, new Date());
    return renderTaskListPanel(root, {
      cwd: input.cwd,
      notice: renamed.ok
        ? { level: "success", content: `已改名：${renamed.oldName} → ${renamed.newName}` }
        : { level: "error", content: `改名失败：${renamed.error ?? "未知原因"}` },
    });
  }

  if (panelAction.op === "task-leave-submit") {
    // 无 transport 的兜底：不直接改字段，否则会留下「版本号残留、群里没说明」的半套状态。
    // 正常路径由 pool-panel-callbacks 的带 transport 分支走 applyCollectionAssignment。
    debugLog("feishu.pool.task_leave_without_transport", { id: panelAction.id });
    return renderTaskListPanel(root, {
      cwd: input.cwd,
      notice: { level: "error", content: `移出任务集需要发群说明，请在任务详情里点「移出任务集」重试。` },
    });
  }

  // 表单里的「下一步」：只换出确认视图，不删
  if (panelAction.op === "task-delete-submit") {
    const built = buildDeleteConfirmView(root, input.cwd, panelAction.id);
    if (!built.ok || !built.view) {
      return renderTaskListPanel(root, {
        cwd: input.cwd,
        notice: { level: "error", content: built.error ?? "操作失败" },
      });
    }
    return renderPoolPanel(root, { page: "tasks", view: built.view, cwd: input.cwd });
  }

  if (panelAction.op === "task-delete-confirm") {
    const deleted = deletePoolTask({
      poolRoot: root,
      cwd: input.cwd,
      id: panelAction.id,
      operatorName: await resolveUserName(action.operatorOpenId ?? "", loadConfig()),
      now: new Date(),
    });
    return renderTaskListPanel(root, {
      cwd: input.cwd,
      notice: deleted.ok
        ? {
            level: "success",
            content: `已删除 ${panelAction.id}（移进回收站，可在「最近删除」里恢复）`,
          }
        : { level: "error", content: `删除失败：${deleted.error ?? "未知原因"}` },
    });
  }

  if (panelAction.op === "trash-list") {
    const { view } = buildTrashView(input.cwd);
    return renderPoolPanel(root, { page: "tasks", view, cwd: input.cwd });
  }

  if (panelAction.op === "task-restore") {
    const restored = restorePoolTask(input.cwd, panelAction.trashId, new Date());
    return renderTaskListPanel(root, {
      cwd: input.cwd,
      notice: restored.ok
        ? { level: "success", content: `已恢复任务 ${restored.id}，回到规划中池子` }
        : { level: "error", content: `恢复失败：${restored.error ?? "未知原因"}` },
    });
  }

  // op === "new"：直接建一条规划中任务（任务集必选；池已退役，统一写临时池）
  // 注意：这里必须显式判 op，不能当兜底 —— 之前写成兜底，任何未处理的新 op 都会建出一条空任务
  // 用字符串化的 op 比较：卡片可能来自旧版本 daemon，运行时会出现联合类型里没有的取值
  const opName: string = panelAction.op;
  if (opName !== "new") {
    // 前端有按钮、后端没实现（或卡片比 daemon 旧）：回面板说一句，别让用户点了像没反应
    debugLog("feishu.pool.panel_noop", { op: opName });
    return renderPoolPanel(root, {
      cwd: input.cwd,
      notice: {
        level: "info",
        content: "这个操作暂时没有可执行的内容（可能卡片是旧版本），刷新任务池再试一次。",
      },
    });
  }
  if (!panelAction.collection.trim()) {
    // 无 transport 的兜底分支同样拦空集：两个入口口径必须一致，不然后台会建出无人管的任务
    return renderPoolPanel(root, {
      cwd: input.cwd,
      page: "tasks",
      notice: { level: "error", content: "建任务必须先选任务集：先建一个任务集，再回来建任务。" },
    });
  }
  const created = createPlannedTask(root, {
    desc: panelAction.desc,
    pool: panelAction.pool,
    collection: panelAction.collection,
    requester: action.operatorOpenId,
    requesterName: await resolveUserName(action.operatorOpenId, loadConfig()),
    now: new Date(),
  });
  const notice: PoolPanelNotice = created.ok
    ? {
        level: "success",
        content: `已建任务 ${created.id}（任务集：${panelAction.collection}），状态：规划中。`,
      }
    : { level: "error", content: `建任务失败：${created.error}` };
  debugLog("feishu.pool.panel_new", { ok: created.ok, id: created.id, collection: panelAction.collection });
  return renderPoolPanel(root, { page: "tasks", notice, cwd: input.cwd });
}
