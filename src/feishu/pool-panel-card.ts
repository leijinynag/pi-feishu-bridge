/**
 * 任务池面板卡片（/pool）：分页（任务 / 版本 / 任务集 / 设置）+ 就地刷新的结果区 + 表单子视图。
 *
 * 历史：2026-12-03 第一轮把按钮从「另发消息」改成「就地刷新本卡」，并升到 JSON 2.0；
 * 第二轮按用户要求把原先 20 条任务池斜杠命令全部收进这张卡，于是有了「页」的概念。
 *
 * 2.0 的两条硬约束（写错整卡发不出去，1.0 是静默忽略）：
 * - 2.0 不再支持 `action` 容器，一行按钮用 `column_set` + 加权列铺满；
 * - 2.0 的 `form` 只能挂在根节点（body.elements），不能塞进折叠面板。
 *
 * 布局顺序：统计 → 提示条 → 本页按钮（或表单子视图）→ 结果区 → 返回按钮。
 * 默认页是「任务」：面板一打开就展开任务组的二级操作，不用先点一层（2026-12-03 用户要求）。
 */
import { backRow, formElements, pagePanels, type PanelFormRender } from "./pool-panel-pages.ts";
import { noticeElement, viewPanel } from "./pool-panel-ui.ts";
import {
  MAX_CARD_COLLECTIONS,
  NO_COLLECTION,
  pageOfForm,
  type PanelMember,
  type PoolPanelAction,
  type PoolPanelFormKind,
  type PoolPanelNotice,
  type PoolPanelPage,
  type PoolPanelStats,
  type PoolPanelView,
  type PoolPanelViewItem,
} from "./pool-panel-types.ts";
import { isArgFormKind } from "./arg-forms.ts";

// 兼容旧引用点（pool-cards.ts 与若干测试从这里取符号）
export { MAX_CARD_COLLECTIONS, NO_COLLECTION };
export type {
  PoolPanelAction,
  PoolPanelFormKind,
  PoolPanelNotice,
  PoolPanelPage,
  PoolPanelStats,
  PoolPanelView,
  PoolPanelViewItem,
};

export type { PanelFormRender };

/** 页名校验：卡片回调里的值来自客户端，必须过白名单，不能直接当索引用 */
export function isPoolPanelPage(value: unknown): value is PoolPanelPage {
  return value === "tasks" || value === "versions" || value === "collections" || value === "settings";
}

/** 表单名校验：参数表单 + 两个内建表单 */
export function isPoolPanelFormKind(value: unknown): value is PoolPanelFormKind {
  if (typeof value !== "string") return false;
  if (value === "new-task" || value === "stage-owners" || value === "stage-owners-clear") return true;
  if (value === "task-rename" || value === "task-leave" || value === "task-delete") return true;
  return isArgFormKind(value);
}

/**
 * 任务池面板卡片：把「记命令名」换成「点按钮」，点完就地刷新这张卡。
 *
 * @param options.page   当前页；缺省「任务」页（面板一打开就是它）
 * @param options.view   结果区（看池 / 看任务集 / 命令说明），有就在按钮下方展开
 * @param options.notice 一次性结果提示（建任务、执行命令的成败）
 * @param options.form   表单子视图；给了就只渲染这个表单（一卡一表单，避免 formValue 字段串味）
 * @param options.members 人员选择器的候选项（阶段 @ 人表单用；为空时飞书自动列会话成员）
 */
export function buildPoolPanelCard(
  stats: PoolPanelStats,
  /** 带工作区根才出「版本清单」按钮：卡片回调在 daemon 里跑，没有 cwd 就找不到需求池 */
  options: {
    cwd?: string;
    page?: PoolPanelPage;
    view?: PoolPanelView;
    notice?: PoolPanelNotice;
    form?: PanelFormRender;
    members?: PanelMember[];
  } = {},
): Record<string, unknown> {
  const page = options.page ?? "tasks";
  const total = stats.totalCount ?? stats.tempCount + stats.versionCount;
  const summary = [
    `任务 ${total} 条 · 任务集 ${stats.collectionCount} 个`,
    `未归集 ${stats.looseCount} 条 · 规划中 ${stats.planningCount} 条`,
  ].join("\n");

  const elements: Array<Record<string, unknown>> = [{ tag: "markdown", content: summary }];
  if (options.notice) elements.push(noticeElement(options.notice));

  if (options.form) {
    // 表单子视图：只要这一个表单，其他页的按钮先收起来，避免误点别的提交按钮
    elements.push(...formElements(options.form, { cwd: options.cwd, stats, members: options.members }));
    if (options.view) elements.push(viewPanel(options.view));
    elements.push(backRow(options.form.kind));
  } else {
    // 一级菜单是四个折叠面板：切页是客户端本地展开/收起，不再走卡片回调（原来每次点页签等约 2 秒）
    elements.push(...pagePanels(page, { cwd: options.cwd }));
    if (options.view) elements.push(viewPanel(options.view));
  }

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "任务池面板" },
    },
    body: { elements },
  };
}

/**
 * 解析面板卡片的回调：
 * - 普通按钮：`action.value = { op, page?, pool? }`（2.0 里来自 behaviors[].value，回调结构不变）
 * - 表单提交：`action.formValue = { desc, pool }` 或 `{ v1, v2, text }`，按钮自己的 value 也带 op
 *
 * 表单这里额外按字段名兜底分派：官方 2.0 表单示例里提交按钮**不写 behaviors**，
 * 回调的 `action.value` 可能整个是空的，此时 `desc` / `collection_name` 字段名
 * 是唯一能判断「提交的是哪个表单」的依据（兼容升级前已发出的旧面板卡）。
 */
export function parsePoolPanelActionValue(
  value: unknown,
  formValue?: unknown,
): PoolPanelAction | undefined {
  const raw = (value ?? {}) as Record<string, unknown>;
  const form = (formValue && typeof formValue === "object" ? formValue : {}) as Record<string, unknown>;
  const rawOp = typeof raw.op === "string" ? raw.op : "";
  const op =
    rawOp ||
    (typeof form.desc === "string"
      ? "new"
      : typeof form.collection_name === "string"
        ? "collection-new"
        : "");
  const poolOf = (input: unknown): "临时池" | "版本池" =>
    input === "版本池" ? "版本池" : "临时池";
  const pageOf = (input: unknown): PoolPanelPage | undefined => (isPoolPanelPage(input) ? input : undefined);

  if (op === "page") return { op: "page", page: pageOf(raw.page) ?? "tasks" };
  if (op === "form") {
    if (!isPoolPanelFormKind(raw.kind)) return undefined;
    // 详情页/集内明细的按钮带 id：表单里预选这条任务，不用用户在几十条里再找
    // （按钮上可能写成 presetTaskId，也兼容旧口径的 id，二者取其一）
    const presetOf = (input: unknown): string => (typeof input === "string" ? input.trim() : "");
    const preset = presetOf(raw.presetTaskId) || presetOf(raw.id);
    return preset ? { op: "form", kind: raw.kind, presetTaskId: preset } : { op: "form", kind: raw.kind };
  }
  if (op === "draft-open") return { op: "draft-open" };

  if (op === "new") {
    const desc = typeof form.desc === "string" ? form.desc.trim() : "";
    // 说明为空不在这里丢弃：交给上层的 createPlannedTask 回一句「任务说明不能为空」，
    // 否则用户点了「建任务」没有任何反馈，只能猜哪里填错了。
    // 任务集可留空：显式「不归集」标记与空值都归成空串
    const rawCollection = typeof form.collection === "string" ? form.collection : "";
    const collection =
      rawCollection && rawCollection !== NO_COLLECTION ? rawCollection.trim().slice(0, 30) : "";
    return { op: "new", pool: poolOf(form.pool), desc: desc.slice(0, 200), collection };
  }
  if (op === "list") {
    // 不带 pool = 看两个池（跨池筛选）；带了就只看那一个
    const page = pageOf(raw.page);
    // 分页起点：客户端传回来的值不可信，只认非负整数
    const offset =
      typeof raw.offset === "number" && Number.isInteger(raw.offset) && raw.offset > 0 ? raw.offset : undefined;
    return raw.pool === undefined
      ? { op: "list", ...(page ? { page } : {}), ...(offset ? { offset } : {}) }
      : { op: "list", pool: poolOf(raw.pool), ...(page ? { page } : {}), ...(offset ? { offset } : {}) };
  }
  if (op === "push-one") {
    // 任务清单每行的快捷按钮：id 为空直接不认，不要换出一张什么都没勾的推进卡
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    return id ? { op: "push-one", id } : undefined;
  }
  if (op === "collections") return { op: "collections" };
  if (op === "collection-new") {
    const name = typeof form.collection_name === "string" ? form.collection_name.trim().slice(0, 30) : "";
    // 名字为空不在这里丢弃：交给 ensureCollection 回一句「任务集名字不能为空」，
    // 否则用户点了按钮什么反应都没有，只能猜哪里错了。
    return { op: "collection-new", name };
  }
  if (op === "push-card") return { op: "push-card" };
  if (op === "help") return { op: "help" };

  // 单任务 CRUD（2026-12-03）：只收带 id/name/trashId 的明确值，空串一律不认，
  // 避免「点了一个空按钮」换出一张空详情或误删。
  const strOf = (input: unknown): string => (typeof input === "string" ? input.trim() : "");
  if (op === "task-detail") {
    const id = strOf(raw.id);
    return id ? { op: "task-detail", id } : undefined;
  }
  if (op === "collection-detail") {
    const name = strOf(raw.name);
    if (!name) return undefined;
    // 分页起点与清单同一套校验：客户端回传的值不可信，只认非负整数
    const offset =
      typeof raw.offset === "number" && Number.isInteger(raw.offset) && raw.offset > 0 ? raw.offset : undefined;
    return offset ? { op: "collection-detail", name, offset } : { op: "collection-detail", name };
  }
  if (op === "collection-delete-pick") {
    const name = strOf(raw.name);
    return name ? { op: "collection-delete-pick", name } : undefined;
  }
  if (op === "collection-delete-confirm") {
    const name = strOf(raw.name);
    if (!name) return undefined;
    // force 只认真布尔：字符串 "true" 不当成强删，避免误删保护被绕过
    return { op: "collection-delete-confirm", name, force: raw.force === true };
  }
  if (op === "collection-reopen") {
    // 重开只认集名：没有额外参数，所以名字为空就不认（换出一张空卡会让人以为点坏了）
    const name = strOf(raw.name);
    return name ? { op: "collection-reopen", name } : undefined;
  }
  if (op === "task-rename-form") return { op: "task-rename-form" };
  if (op === "task-leave-form") {
    const presetOf = (input: unknown): string => (typeof input === "string" ? input.trim() : "");
    const preset = presetOf(raw.presetTaskId) || presetOf(raw.id);
    return preset ? { op: "task-leave-form", presetTaskId: preset } : { op: "task-leave-form" };
  }
  if (op === "task-delete-pick") {
    const id = strOf(raw.id);
    return id ? { op: "task-delete-pick", id } : undefined;
  }
  if (op === "task-delete-confirm") {
    const id = strOf(raw.id);
    return id ? { op: "task-delete-confirm", id } : undefined;
  }
  if (op === "trash-list") return { op: "trash-list" };
  if (op === "task-restore") {
    const trashId = strOf(raw.trashId);
    return trashId ? { op: "task-restore", trashId } : undefined;
  }
  // 三个 CRUD 表单的提交：任务值在 formValue.task，新名字在 formValue.new_name
  if (op === "task-rename-submit") {
    const id = strOf(form.task);
    const name = strOf(form.new_name);
    return id && name ? { op: "task-rename-submit", id, name } : undefined;
  }
  if (op === "task-leave-submit") {
    const id = strOf(form.task);
    return id ? { op: "task-leave-submit", id } : undefined;
  }
  if (op === "task-delete-submit") {
    const id = strOf(form.task);
    return id ? { op: "task-delete-submit", id } : undefined;
  }
  return undefined;
}

/** 表单子视图停在它所属的页（供 card-actions 回填结果时定位） */
export function pageOfPanelForm(kind: PoolPanelFormKind): PoolPanelPage {
  return pageOfForm(kind);
}
