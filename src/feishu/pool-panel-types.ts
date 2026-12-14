/**
 * 任务池面板（/pool）的类型与常量。
 *
 * 单独一层是为了断开循环依赖：卡片组装（pool-panel-card）、页面组装（pool-panel-pages）、
 * 回调处理（pool-panel-actions）三处都要用这些类型，放在任一处都会形成互相 import。
 *
 * 2026-12-03 用户要求「任务池相关的斜杠命令只保留 /pool，其他命令集成到面板」：
 * 面板因此有了「页」的概念（任务 / 版本 / 任务集 / 设置），一页只放一类操作，
 * 参数表单改为子视图（同一张卡里一次只渲染一个表单，飞书 formValue 按字段名合并，
 * 多个表单共用 v1/v2 会串味）。
 */
import type { ArgFormKind } from "./arg-forms.ts";

/** 新建任务时可选的任务集个数上限（与参数卡片保持一致） */
export const MAX_CARD_COLLECTIONS = 20;

/** 任务集下拉里「不归集」的占位值：飞书下拉的空值不可靠，用显式标记 */
export const NO_COLLECTION = "__none__";

/**
 * 人员选择器的候选项（open_id + 显示名）。
 *
 * 只在本层声明而不 import `group-provision.ts` 的 `MemberEntry`：那边反向依赖面板的话会成环，
 * 结构一致即可直接传入（typeScript 结构化类型）。
 */
export type PanelMember = { openId: string; name: string };

/** 人员选择器最多列多少人：卡片体积要留住余量，选不到的人改用 /stage-owners 命令 */
export const MAX_FORM_MEMBERS = 100;

/** 面板要展示的统计（由调用方从需求池现算，卡片本身不读盘） */
export type PoolPanelStats = {
  /** 已废（2026-12-09 池并入任务集）：保留字段只为兼容旧卡片数据，新代码一律用 totalCount */
  tempCount: number;
  versionCount: number;
  /** 任务总数（全阶段）；缺省时卡片回落到 tempCount + versionCount */
  totalCount?: number;
  collectionCount: number;
  /** 还没归集的任务数（引导用户去任务集页归集） */
  looseCount: number;
  /** 还在「规划中」、可以直接推进的条数（其余是已推进任务，清单里只读） */
  planningCount: number;
  /** 现有任务集名称（任务集不属于池）：新建任务时下拉里可选，也可不选 */
  collections?: Array<{ name: string }>;
};

/**
 * 面板的页 = 一级分组，每页装一类操作。
 *
 * 2026-12-03 用户反馈「打开面板要直接进任务页」「一级和二级菜单分界不明显」：
 * 概览页只是入口、没有自己的操作，默认进概览反而多一层点击，所以整页删除；
 * 面板一打开就停在「任务」页（该页的折叠面板默认展开），一级用折叠面板标题、二级用面板内容区分（见 pool-panel-pages.ts 的 pagePanels）。
 */
export type PoolPanelPage = "tasks" | "versions" | "collections" | "settings";

/** 一级分组的顺序、文案与一句用途说明（hint 渲染成二级操作区上方的分组标题） */
export const POOL_PANEL_PAGES: ReadonlyArray<{ page: PoolPanelPage; label: string; hint: string }> = [
  { page: "tasks", label: "任务", hint: "清单、建任务、改说明、归集、同步" },
  { page: "versions", label: "发版", hint: "按任务集发版：自动归档上线、最后关闭任务集" },
  { page: "collections", label: "任务集", hint: "任务集分组本身，不归属任何池" },
  { page: "settings", label: "设置", hint: "阶段固定 @ 人、命令说明" },
];

/**
 * 面板里能渲染的表单：
 * - `new-task`：建任务（描述 + 任务集；2026-12-14 起池不再让选、任务集必选）
 * - `stage-owners`：阶段固定 @ 人（阶段下拉 + 人员选择器；2026-12-03 用户要求「姓名要下拉」）
 * - 其余是参数表单（与斜杠命令一一对应）
 */
export type PoolPanelFormKind =
  | ArgFormKind
  | "new-task"
  | "stage-owners"
  | "stage-owners-clear"
  /** 单任务级 CRUD 表单（2026-12-03 补齐增删改查）：改名 / 移出任务集 / 删除 */
  | "task-rename"
  | "task-leave"
  | "task-delete";

/** 面板上的按钮动作 */
export type PoolPanelAction =
  /** 切页：同一张卡内换一组按钮，不新发消息 */
  | { op: "page"; page: PoolPanelPage }
  /** 打开参数表单（子视图）：同一时刻只渲染一个表单 */
  | { op: "form"; kind: PoolPanelFormKind; /** 详情页带过来的预选任务（值用需求ID） */ presetTaskId?: string }
  /** pool 缺省 = 两个池一起看（跨池筛选）；page 决定执行完停在哪一页 */
  | { op: "list"; pool?: "临时池" | "版本池"; page?: PoolPanelPage; /** 清单分页起点（0 起），缺省第一页 */ offset?: number }
  /** 单个任务推进：清单里每行任务右侧的快捷按钮，点了直接换出已勾好该任务的推进卡 */
  | { op: "push-one"; id: string }
  | { op: "push-card" }
  /** 命令说明：并入设置页，不再单独发一条长消息 */
  | { op: "help" }
  /** 看任务集：池里没任务时也能看见建过哪些集 */
  | { op: "collections" }
  /** 建任务集：名字为空时把空串交给上层报错，不要静默丢弃（任务集不属于池） */
  | { op: "collection-new"; name: string }
  /** 建任务：任务集必选（池已退役，pool 仅作解析时的兼容字段保留） */
  | { op: "new"; pool: "临时池" | "版本池"; desc: string; collection: string }
  /** 打开草稿入池卡（有草稿时把这张卡换成就地选任务集的卡） */
  | { op: "draft-open" }
  /** 单任务详情：清单每行「详情」按钮，就地换出详情视图 */
  | { op: "task-detail"; id: string }
  /** 集内任务明细：任务集页每个集一个入口（跨阶段，含已推进任务）；offset = 分页起点（0 起） */
  | { op: "collection-detail"; name: string; offset?: number }
  /** 删集确认：先摊开集内任务数，再确认（有任务时确认按钮带 force） */
  | { op: "collection-delete-pick"; name: string }
  /** 确认删集：任务退回未归集，不删任务 */
  | { op: "collection-delete-confirm"; name: string; force: boolean }
  /** 重开已关闭的集（自动关集的反向入口）：只把状态改回活跃，不动成员 */
  | { op: "collection-reopen"; name: string }
  /** 改名表单：进表单由用户选任务，不在 op 里带 id（省一次下拉预填的复杂度） */
  | { op: "task-rename-form" }
  /** 移出任务集表单：collection 置空，任务集本身不动；presetTaskId 用来预选当前任务 */
  | { op: "task-leave-form"; presetTaskId?: string }
  /** 删除二次确认：先摊开要删的内容，再给「确认删除」 */
  | { op: "task-delete-pick"; id: string }
  /** 确认删除：整份目录移进回收站 */
  | { op: "task-delete-confirm"; id: string }
  /** 最近删除列表 */
  | { op: "trash-list" }
  /** 从回收站恢复 */
  | { op: "task-restore"; trashId: string }
  /** 三个 CRUD 表单的提交（字段在 formValue 里：task / new_name） */
  | { op: "task-rename-submit"; id: string; name: string }
  | { op: "task-leave-submit"; id: string }
  | { op: "task-delete-submit"; id: string };

/**
 * 结果区里的一块内容：
 * - `text`：一段 markdown（分组标题 / 分页提示 / 空清单提示）
 * - `task`：一行任务，右侧与标题同一行跟按钮（默认只给「详情」）
 * - `buttons`：一排按钮（清单翻页）
 *
 * 为什么不用一大段 markdown：markdown 里塞不了按钮，而清单的诉求正是「每条任务一个按钮」
 * （2026-12-03 用户要求）。
 * 为什么行内按钮只给规划中任务：卡片 2.0 单卡元素上限 200（超了 400 / ErrCode 11310），
 * 带按钮的行一行占 4 + N 个元素（2026-12-06 起规划中行 4 个按钮 = 8 个元素），
 * 所以每页条数由 `LIST_PAGE_SIZE` / `MAX_COLLECTION_ROWS` 压死（5 条/页）。
 */
export type PoolPanelViewItem =
  | { kind: "text"; content: string }
  | {
      kind: "task";
      id: string;
      text: string;
      /** 行内按钮；不给就默认一个「详情」 */
      buttons?: Array<{ label: string; action: Record<string, unknown> }>;
    }
  | { kind: "buttons"; buttons: Array<{ label: string; action: Record<string, unknown> }> };

/**
 * 一行任务右侧的按钮。
 *
 * 2026-12-06 黄智样要求「全部任务列表里每条都有移动任务集的能力 + 删除功能」。
 * 2026-12-09 黄智样定「归集与阶段无关，只是把任务放进一个管理中心」：
 * 行内按钮统一为 详情 / 移入任务集（所有阶段）/ 删除（所有阶段，进回收站可恢复）；
 * 「推进到版本」随推进按钮一刀切退役（阶段推进只走对话，不再给按钮）。
 *
 * 为什么行内按钮数要克制：卡片 2.0 单卡元素上限 200（超了 400 / ErrCode 11310），
 * 一行 = column_set + 两列 + 文字 + N 个按钮 = 4 + N 个元素，每页条数由 `LIST_PAGE_SIZE` 压死。
 */
export function taskRowButtons(
  id: string,
  /** 任务所在阶段目录名（`规划中` / `分析中` / `开发中` / `测试中` / `待发布`） */
  stage: string,
): Array<{ label: string; action: Record<string, unknown> }> {
  // 2026-12-09 起行内按钮不再按阶段区分（归集与阶段无关），stage 参数保留给后续「阶段」标签用
  void stage;
  const buttons: Array<{ label: string; action: Record<string, unknown> }> = [
    { label: "详情", action: { op: "task-detail", id } },
  ];
  // 归集不改阶段：任何阶段都可移入/更换任务集（旧实现把测试中、待发布挡在外面，已取消）
  buttons.push({ label: "移入任务集", action: { op: "form", kind: "task-move", presetTaskId: id } });
  // 删除对所有阶段开放：整目录进回收站（可恢复），需求群不随删除解散
  buttons.push({ label: "删除", action: { op: "task-delete-pick", id } });
  return buttons;
}

/**
 * 飞书卡片 2.0 单卡元素数量硬上限。
 * 超限的报错原文：`code 230099 · Failed to create card content, ext=ErrCode: 11310;
 * ErrMsg: element exceeds the limit`（2026-12-04 用真实 /pool 卡片值调接口复现）。
 */
export const MAX_CARD_ELEMENTS = 200;

/**
 * 面板里的一块结果区（点按钮后就地展示，不再单独发一条消息）。
 * 标题与正文都是 markdown 纯文本，由调用方组装（卡片本身不查数据）。
 */
export type PoolPanelView = {
  /** 折叠面板标题，如「临时池（3 条）」 */
  title: string;
  /** 正文（markdown）；给了 items 时正文只用于兜底，正常不展示 */
  content: string;
  /** 结构化内容（任务清单用：一行一个任务 + 快捷按钮）；有就优先于 content */
  items?: PoolPanelViewItem[];
};

/** 面板顶部的一次性结果提示（建任务成功/失败等） */
export type PoolPanelNotice = {
  level: "success" | "error" | "info";
  content: string;
};

export const NOTICE_ICON: Record<PoolPanelNotice["level"], string> = {
  success: "✅",
  error: "⚠️",
  info: "ℹ️",
};

/**
 * 表单属于哪一页（打开表单时停在该页，「返回」按钮也回这一页）。
 * 参数表单按前缀归组：version-* 归版本页、collection-* 归任务集页、其余归任务页。
 */
export function pageOfForm(kind: PoolPanelFormKind): PoolPanelPage {
  if (kind === "new-task") return "tasks";
  if (kind.startsWith("stage-owners")) return "settings";
  if (kind.startsWith("version-")) return "versions";
  if (kind.startsWith("collection-")) return "collections";
  return "tasks";
}
