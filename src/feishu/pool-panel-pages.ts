/**
 * 任务池面板各页的按钮与表单（2026-12-03 用户要求：任务池相关的斜杠命令只保留 /pool，
 * 其他命令都集成进面板）。
 *
 * 一个页只放一类操作，参数表单作为子视图出现（同一张卡里一次只渲染一个表单）：
 * 飞书的 `formValue` 是把整卡所有 form 的字段按 name 合并回传的，多个表单共用 v1/v2 会串味，
 * 所以「点按钮 → 只显示这一个表单 → 提交」是唯一不会踩坑的布局。
 */
import { buildArgFormElements, type ArgFormData } from "./arg-forms.ts";
import { buildTaskForm } from "./pool-task-forms.ts";
import { buttonRow, panelButton } from "./pool-panel-ui.ts";
import {
  MAX_CARD_COLLECTIONS,
  MAX_FORM_MEMBERS,
  POOL_PANEL_PAGES,
  pageOfForm,
  type PanelMember,
  type PoolPanelFormKind,
  type PoolPanelPage,
  type PoolPanelStats,
} from "./pool-panel-types.ts";

/** 要渲染的表单：参数表单需要现读的选项数据，内建表单（建任务/阶段@人）不需要 */
export type PanelFormRender = {
  kind: PoolPanelFormKind;
  data?: ArgFormData;
  /** 详情页带过来的预选任务：表单打开时把这条任务选上 */
  presetTaskId?: string;
};

/** 任务页：清单、建任务、改说明、归集、草稿入池、同步（2026-12-09 起不再有池与推进按钮） */
function tasksRows(): Array<Record<string, unknown>> {
  return [
    buttonRow([
      panelButton("看全部任务", { op: "list", page: "tasks" }),
      panelButton("＋新建任务", { op: "form", kind: "new-task" }, "primary"),
      panelButton("改任务说明", { op: "form", kind: "pool-edit" }),
    ]),
    buttonRow([
      panelButton("移入任务集", { op: "form", kind: "task-move" }),
      panelButton("移出任务集", { op: "form", kind: "task-leave" }),
      panelButton("任务改名", { op: "form", kind: "task-rename" }),
    ]),
    buttonRow([
      panelButton("删除任务", { op: "form", kind: "task-delete" }),
      panelButton("最近删除", { op: "trash-list" }),
      panelButton("草稿入池", { op: "draft-open" }),
      panelButton("同步需求池", { op: "pool-sync" }),
    ]),
  ];
}

/**
 * 发版页：按任务集发版。
 *
 * 2026-12-09 口径：发版只认任务集，不再有「版本」这层对象 —— 选集 → 自动归档上线 →
 * 集内全部已发生产才算发完并关闭集；还剩规划中/分析中/开发中会阻塞并列清单。
 */
function releaseRows(options: { cwd?: string }): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [
    buttonRow([panelButton("发版并关闭任务集", { op: "form", kind: "version-complete" }, "primary")]),
  ];
  // 集清单卡片要工作区根才能在回调里定位需求池；没有 cwd 就不出这个按钮
  if (options.cwd) {
    rows.push(buttonRow([panelButton("任务集清单与发版审查", { op: "versions", cwd: options.cwd })]));
  }
  return rows;
}

/** 任务集页：任务集是独立分组（不属于池），所以建集不再选池 */
function collectionsRows(): Array<Record<string, unknown>> {
  return [
    buttonRow([
      panelButton("看任务集", { op: "collections" }),
      panelButton("＋新建任务集", { op: "form", kind: "collection-new" }, "primary"),
    ]),
    buttonRow([
      panelButton("集改名", { op: "form", kind: "collection-rename" }),
      // 同一版本两种写法（v1.3.6 / 1.3.6）只能靠合并收口：已上线任务没有任何入口能改归属
      panelButton("并入其它集", { op: "form", kind: "collection-merge" }),
      panelButton("删除任务集", { op: "form", kind: "collection-delete" }),
    ]),
  ];
}

/** 设置页：阶段固定 @ 人（卡片里填姓名，后端解析 open_id）、命令说明 */
function settingsRows(): Array<Record<string, unknown>> {
  return [
    buttonRow([
      panelButton("阶段固定 @ 人", { op: "form", kind: "stage-owners" }),
      panelButton("解绑阶段 @ 人", { op: "form", kind: "stage-owners-clear" }),
      panelButton("命令说明", { op: "help" }),
    ]),
  ];
}

/** 某一页的二级操作区（不含一级菜单、统计、提示条、结果区、表单） */
export function pageRows(page: PoolPanelPage, options: { cwd?: string } = {}): Array<Record<string, unknown>> {
  if (page === "versions") return releaseRows(options);
  if (page === "collections") return collectionsRows();
  if (page === "settings") return settingsRows();
  // 默认页就是任务页：面板一打开（以及旧卡回调里页名不可识别时）都落到这里
  return tasksRows();
}

/**
 * 一级菜单：四个分组折叠面板（每个面板的标题就是「**分组名** · 一句用途」）。
 *
 * 2026-12-03 第三轮（黄智样反馈「切一级菜单要转一会才出来」「其他页面返回首页也要加载」）：
 * 原来一级是页签按钮，每点一次都要走卡片回调——本机实测同一张卡的相邻回调间隔 1.9~2.5 秒，
 * 而 daemon 侧组装整张卡只要 0.08ms、卡片才 2~4KB，这 2 秒全在飞书侧的回调分发与卡片重绘。
 * 换成折叠面板后，展开/收起是飞书客户端的本地行为，不触发回调，切换是即时的；
 * 顺带把「一级分组 ↔ 二级操作」的层级做成面板标题与面板内容，比页签更直观。
 *
 * 约束：2.0 的 form 不能塞进折叠面板（飞书硬约束），所以表单仍是根节点的子视图，一次只渲染一个。
 * 也没有「手风琴互斥」字段：用户可以同时展开多个面板，这是可接受的（内容仍是只读的按钮）。
 */
export function pagePanels(page: PoolPanelPage, options: { cwd?: string } = {}): Array<Record<string, unknown>> {
  return POOL_PANEL_PAGES.map((item) => ({
    tag: "collapsible_panel",
    // element_id 只能字母/数字/下划线、字母开头、≤20 字符：panel_collections 是 17
    element_id: `panel_${item.page}`,
    expanded: item.page === page,
    border: { color: "grey", corner_radius: "6px" },
    header: {
      title: { tag: "markdown", content: `**${item.label}** · ${item.hint}` },
      background_color: "grey",
      icon_expanded_angle: -180,
    },
    elements: pageRows(item.page, options),
  }));
}

/**
 * 建任务表单：字段名 desc / collection，与参数表单的 v1/v2 不冲突。
 *
 * 2026-12-14 黄智样口径：不再让选池，任务集改为必选。
 * 池（临时池 / 版本池）在 2026-12-09「按任务集发版」之后已经退役 —— 面板不显示池、
 * 没有看池入口，选池只剩往 manifest 写一个没人读的字段；而任务集是建群与发版的唯一归属，
 * 空着建出来的任务没人管。没有任何任务集时返回 undefined，由调用方渲染「先去建集」的入口。
 */
function newTaskForm(stats: PoolPanelStats): Record<string, unknown> | undefined {
  const collectionOptions = (stats.collections ?? []).slice(0, MAX_CARD_COLLECTIONS).map((item) => ({
    text: { tag: "plain_text", content: item.name },
    value: item.name,
  }));
  if (collectionOptions.length === 0) return undefined;
  return {
    tag: "form",
    name: "pool_new_form",
    elements: [
      {
        tag: "input",
        name: "desc",
        placeholder: { tag: "plain_text", content: "新建任务：一句话说明要做什么" },
        max_length: 200,
      },
      {
        tag: "select_static",
        name: "collection",
        placeholder: { tag: "plain_text", content: "任务集（必选）" },
        options: collectionOptions,
        required: true,
      },
      {
        tag: "button",
        name: "pool_new_submit",
        text: { tag: "plain_text", content: "建任务" },
        type: "primary",
        // action_type 是 2.0 仍在沿用「历史属性」，form_action_type 才是 2.0 新写法，两个都写
        action_type: "form_submit",
        form_action_type: "submit",
        behaviors: [{ type: "callback", value: { op: "new", page: "tasks" } }],
      },
    ],
  };
}

/**
 * 阶段固定 @ 人表单：阶段下拉 + 人员选择器。
 *
 * 2026-12-03 用户要求「姓名要下拉」：原来的自由输入框要用户凭记忆拼姓名，还会因为重名失败；
 * 改成飞书 2.0 的 `multi_select_person`（人员选择-多选，值就是 open_id，不用再按姓名反查）。
 * `options` 用应用可见成员名录预填；名录为空时飞书会自动列「会话内成员」兑底。
 * `@所有人` 不是一个人，人员选择器选不出来，所以额外给一个勾选器 `all`。
 */
function stageOwnersForm(members: PanelMember[] = []): Record<string, unknown> {
  const options = members.slice(0, MAX_FORM_MEMBERS).map((member) => ({ value: member.openId }));
  return {
    tag: "form",
    name: "pool_stage_owners_form",
    elements: [
      {
        tag: "select_static",
        name: "v1",
        placeholder: { tag: "plain_text", content: "选阶段" },
        options: [
          { text: { tag: "plain_text", content: "分析中" }, value: "分析中" },
          { text: { tag: "plain_text", content: "开发中" }, value: "开发中" },
          { text: { tag: "plain_text", content: "测试中" }, value: "测试中" },
          { text: { tag: "plain_text", content: "待发布" }, value: "待发布" },
        ],
        required: true,
      },
      {
        tag: "multi_select_person",
        name: "v2",
        placeholder: { tag: "plain_text", content: "选要 @ 的人（可多选）" },
        options,
        // 不设 required：勾了「@所有人」时本来就不需要选人，必填由提交侧二选一校验
        required: false,
      },
      {
        tag: "checker",
        name: "all",
        checked: false,
        text: { tag: "plain_text", content: "或者直接 @所有人（上面不选人时生效）" },
      },
      {
        tag: "button",
        name: "pool_stage_owners_submit",
        text: { tag: "plain_text", content: "绑定" },
        type: "primary",
        action_type: "form_submit",
        form_action_type: "submit",
        behaviors: [{ type: "callback", value: { op: "stage-owners-bind" } }],
      },
    ],
  };
}

const STAGE_OWNERS_HINT =
  "**绑定阶段固定 @ 人**\n绑一次，之后所有任务流转到该阶段都会自动 @ 他们。\n" +
  "· 在人员选择器里选人（可多选）；要 @ 所有人就勾下面的勾选框。\n" +
  "· 选择器里没看到某人，说明他不在应用可见范围；可改用命令：`/stage-owners 开发中 @张三`。";

/** 解绑表单：只选阶段（飞书卡片不能 @ 人，这里只做“把绑定删掉”） */
function stageOwnersClearForm(): Record<string, unknown> {
  return {
    tag: "form",
    name: "pool_stage_owners_clear_form",
    elements: [
      {
        tag: "select_static",
        name: "v1",
        placeholder: { tag: "plain_text", content: "选要解绑的阶段" },
        options: [
          { text: { tag: "plain_text", content: "分析中" }, value: "分析中" },
          { text: { tag: "plain_text", content: "开发中" }, value: "开发中" },
          { text: { tag: "plain_text", content: "测试中" }, value: "测试中" },
          { text: { tag: "plain_text", content: "待发布" }, value: "待发布" },
        ],
        required: true,
      },
      {
        tag: "button",
        name: "pool_stage_owners_clear_submit",
        text: { tag: "plain_text", content: "解绑" },
        type: "danger",
        action_type: "form_submit",
        form_action_type: "submit",
        behaviors: [{ type: "callback", value: { op: "stage-owners-clear" } }],
      },
    ],
  };
}

/**
 * 表单子视图：一次只渲染一个表单。
 * 参数表单数据不足（比如还没有版本可选）时回一句可直接照做的提示，而不是空白卡。
 */
export function formElements(
  form: PanelFormRender,
  options: { cwd?: string; stats: PoolPanelStats; members?: PanelMember[] },
): Array<Record<string, unknown>> {
  if (form.kind === "new-task") {
    const built = newTaskForm(options.stats);
    if (!built) {
      // 没有任务集就没法建任务（任务集必选）：直接给建集入口，不渲染一个只有描述的表单
      return [
        {
          tag: "markdown",
          content: "**新建任务**\n还没有任务集。每条任务都要归属一个任务集，先在「任务集」页建一个再回来建任务。",
        },
        buttonRow([panelButton("＋新建任务集", { op: "form", kind: "collection-new" }, "primary")]),
      ];
    }
    return [
      { tag: "markdown", content: "**新建任务**\n一句话说明要做什么，并选一个任务集（必选）。" },
      built,
    ];
  }
  if (form.kind === "stage-owners") {
    return [{ tag: "markdown", content: STAGE_OWNERS_HINT }, stageOwnersForm(options.members ?? [])];
  }
  if (form.kind === "stage-owners-clear") {
    return [
      { tag: "markdown", content: "**解绑阶段固定 @ 人**\n选一个阶段，确认后这个阶段不再自动 @ 人。" },
      stageOwnersClearForm(),
    ];
  }
  if (form.kind === "task-rename" || form.kind === "task-leave" || form.kind === "task-delete") {
    const planning = form.data?.planning ?? [];
    const built = buildTaskForm(form.kind, planning, {
      panel: true,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(form.presetTaskId ? { presetTaskId: form.presetTaskId } : {}),
      // 已推进任务不在 planning 里：移出集只需已归集的，删任务要全部（含未归集）
      extraTasks: (form.data?.promoted ?? [])
        .filter((item) => (form.kind === "task-leave" ? Boolean(item.collection) : true))
        .map((item) => ({ id: item.id, name: item.name })),
    });
    if (!built) {
      const empty =
        form.kind === "task-leave"
          ? "现在没有已归集的任务（规划中与已推进的都算），不用移出。"
          : form.kind === "task-delete"
            ? "池里没有可删除的任务（规划中与已推进的都算）。"
            : "规划中的池子里没有可操作的任务，先在「任务」页建一个。";
      return [{ tag: "markdown", content: empty }];
    }
    return [
      { tag: "markdown", content: `**${built.title}**\n${built.hint}` },
      { tag: "form", name: "pool_task_form", elements: built.elements },
    ];
  }
  const built = buildArgFormElements(form.kind, form.data ?? { planning: [], promoted: [], collections: [], versions: [] }, {
    panel: true,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(form.presetTaskId ? { presetTaskId: form.presetTaskId } : {}),
  });
  if (!built) {
    return [
      {
        tag: "markdown",
        content: "现在没有可选项（比如还没有任务、任务集或进行中的版本），先建一个再回来。",
      },
    ];
  }
  // 提交按钮在 built.elements 末尾：飞书要求 form 容器里必须有 form_submit 按钮
  return [
    { tag: "markdown", content: `**${built.title}**\n${built.hint}` },
    { tag: "form", name: "pool_arg_form", elements: built.elements },
  ];
}

/** 表单下方的「返回」按钮：回到该表单所属的页 */
export function backRow(kind: PoolPanelFormKind): Record<string, unknown> {
  return buttonRow([panelButton("← 返回", { op: "page", page: pageOfForm(kind) })]);
}
