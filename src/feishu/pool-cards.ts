/**
 * 任务池的两类交互卡片：
 * - 「推进到版本」卡（多选任务 + 版本号）：斜杠命令没法勾选，勾选必须靠卡片控件；
 * - 「草稿入池」卡（选任务集）：聊到一半的东西不该直接落库，得用户点头。
 *
 * 两张卡都已是 JSON 2.0（2026-12-03）：它们会被「面板就地换出」或从面板跳转过来，
 * 2.0 源卡返回 v1 会报 200830/200671，所以升到同一代结构。
 */
import type { PoolTask } from "./requirement-pool.ts";
import { PLANNING_STAGE_DIR } from "./requirement-pool.ts";
import { buttonRow, panelButton } from "./pool-panel-ui.ts";
import { MAX_CARD_COLLECTIONS, NO_COLLECTION } from "./pool-panel-types.ts";

/** 卡片里最多能列多少个选项（再多用户也点不过来，且卡片有体量上限） */
export const MAX_CARD_TASKS = 40;

/** 任务池面板卡（/pool）已拆到独立文件；这里 re-export 保持既有调用点不变 */
export { MAX_CARD_COLLECTIONS, NO_COLLECTION, buildPoolPanelCard, parsePoolPanelActionValue } from "./pool-panel-card.ts";
export type { PoolPanelAction, PoolPanelStats } from "./pool-panel-card.ts";

/** 推进卡片里可选的已登记版本个数上限（再多下拉就点不动，且卡片有体量上限） */
export const MAX_CARD_VERSIONS = 20;

/** 版本号格式：允许 1.2.0 / v1.2 / 2026.11 这类，最长 20 字 */
const VERSION_PATTERN = /^[A-Za-z0-9._-]{1,20}$/;

export type PoolPushAction = { ids: string[]; version: string };

/**
 * 卡片提交回调的 value 解析；非法返回 undefined（回调侧要能静默忽略陌生人构造的垃圾）。
 *
 * 版本号有两条来源：下拉预选/选中的已有版本（version_pick）与手填的新版本号（version）。
 * 手填的优先 —— 用户肯手打说明就是要用它，不能被下拉的默认值盖掉。
 */
export function parsePoolPushActionValue(value: unknown): PoolPushAction | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  // form_submit 会把表单字段包在 value 里，也见过直接平铺的情况，两种都认
  const fields = (raw.form && typeof raw.form === "object" ? raw.form : raw) as Record<string, unknown>;
  const ids = Array.isArray(fields.ids) ? fields.ids.filter((v): v is string => typeof v === "string") : [];
  const typed = typeof fields.version === "string" ? fields.version.trim() : "";
  const picked = typeof fields.version_pick === "string" ? fields.version_pick.trim() : "";
  const version = typed || picked;
  if (ids.length === 0 || !VERSION_PATTERN.test(version)) return undefined;
  return { ids: [...new Set(ids)], version };
}

/** 校验用户手输的版本号（`/pool-push R-a 1.2.0` 也走这里） */
export function normalizeVersion(raw: string): string | undefined {
  const v = raw.trim();
  return VERSION_PATTERN.test(v) ? v : undefined;
}

/**
 * 生成推进卡片。
 * tasks 为空时不出卡片（上层改回文本提示），避免发一张点不动的空表。
 *
 * openVersions：已登记且「进行中」的版本名，调用方按登记时间从新到旧传进来（用 versions.ts 的 openVersionNames）；
 * 传了就在表单里多一个下拉并预选第一个，让用户点一下就能推进，不用每次手打版本号。
 *
 * preselectedIds：要默认勾上的任务（任务清单每行的「推进到版本」快捷按钮用）。
 * 被预选的任务会排到选项最前面 —— 否则任务超过 MAX_CARD_TASKS 时，
 * 它的选项被截掉，就会出现「点了按钮弹出卡片却没勾上」的鬼打墙。
 */
export function buildPoolPushCard(
  tasks: PoolTask[],
  openVersions: string[] = [],
  preselectedIds: string[] = [],
): object | undefined {
  if (tasks.length === 0) return undefined;
  const preselected = [...new Set(preselectedIds.map((id) => id.trim()).filter(Boolean))];
  const preselectedSet = new Set(preselected);
  const ordered = [
    ...tasks.filter((t) => preselectedSet.has(t.id)),
    ...tasks.filter((t) => !preselectedSet.has(t.id)),
  ];
  const shown = ordered.slice(0, MAX_CARD_TASKS);
  const options = shown.map((t) => ({
    text: { tag: "plain_text", content: `${t.id} · ${t.name}（${t.pool}）` },
    value: t.id,
  }));
  // 只保留真在选项里的预选值：飞书对不存在的 selected_values 会直接报错整卡发不出去
  const selectedValues = preselected.filter((id) => shown.some((t) => t.id === id));
  const more =
    tasks.length > MAX_CARD_TASKS ? `\n\n仅列出前 ${MAX_CARD_TASKS} 条（共 ${tasks.length} 条），其余请用 /pool-push <需求ID...> <版本号>` : "";
  // 预选了具体任务时把「已勾好哪条」写在说明里：多选控件在折叠状态下不一定能看出已选项
  const preselectedHint =
    selectedValues.length > 0 ? `\n\n已自动勾选：${selectedValues.join("、")}（可继续多选）` : "";
  // 版本下拉：去重后最多 MAX_CARD_VERSIONS 条，第一条是预选项（最近登记的进行中版本）
  const versions = [...new Set(openVersions.map((v) => v.trim()).filter(Boolean))].slice(0, MAX_CARD_VERSIONS);
  const defaultVersion = versions[0];
  const versionPicker =
    versions.length === 0
      ? []
      : [
          {
            tag: "select_static",
            name: "version_pick",
            placeholder: { tag: "plain_text", content: `选已有版本（默认 ${defaultVersion}）` },
            // v1 卡片的预选字段就叫 initial_option；它不生效时 placeholder 也会写明默认值
            initial_option: defaultVersion,
            options: versions.map((name) => ({ text: { tag: "plain_text", content: name }, value: name })),
          },
        ];
  const versionHint = defaultVersion
    ? `已预选最近进行中的版本 ${defaultVersion}；要开新版本就在下面的输入框里填新的版本号（手填优先）。`
    : "填写版本号后提交（推进时会自动登记该版本为进行中）。";
  return {
    // 2026-12-03 与面板卡一起升到 2.0：面板会在原消息里把它换出来（回调返回卡片 = 原地更新），
    // 2.0 卡被 v1 返回值替换会被飞书拒（200830/200671），所以这里必须同版本。
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "推进任务到版本" },
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: `勾选要推进的${PLANNING_STAGE_DIR}任务，选定版本号后提交；推进后状态变为「分析中」并自动建群。${more}${preselectedHint}`,
        },
        { tag: "markdown", content: versionHint },
        {
          tag: "form",
          name: "pool_push_form",
          elements: [
            {
              tag: "multi_select_static",
              name: "ids",
              placeholder: { tag: "plain_text", content: "选择任务" },
              required: true,
              // 多选控件用 selected_values 做默认勾选（它没有 initial_option，那是单选字段的属性）
              ...(selectedValues.length > 0 ? { selected_values: selectedValues } : {}),
              options,
            },
            ...versionPicker,
            {
              tag: "input",
              name: "version",
              // 非必填：选了下拉就够；但两个都空时回调侧会提示「版本号必填」，不会静默推进
              placeholder: {
                tag: "plain_text",
                content: defaultVersion ? `新版本号，例如 1.2.0（留空用 ${defaultVersion}）` : "版本号，例如 1.2.0",
              },
              max_length: 20,
              required: false,
            },
            {
              tag: "button",
              name: "submit",
              text: { tag: "plain_text", content: "确认推进" },
              type: "primary",
              // action_type 是 2.0 仍在沿用的「历史属性」，form_action_type 是 2.0 写法，两个都写
              action_type: "form_submit",
              form_action_type: "submit",
            },
          ],
        },
        // 「返回任务池」放在 form 外面：form 内的按钮会连带提交表单，不能当导航用
        {
          tag: "column_set",
          flex_mode: "flow",
          background_style: "default",
          columns: [
            {
              tag: "column",
              width: "auto",
              weight: 1,
              vertical_align: "center",
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "返回任务池" },
                  type: "default",
                  behaviors: [{ type: "callback", value: { op: "back-to-pool" } }],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

/**
 * 入池卡片提交后的动作：任务集（必选）。
 *
 * 2026-12-14 黄智样口径：入池不再让用户选池 —— 池（临时池 / 版本池）已于 2026-12-09 随
 * 「按任务集发版」退役，没有界面或流程读它；任务集反而必选（建群与发版的唯一归属）。
 * 任务自己的 pool 继续沿用草稿里的值（缺省临时池），只是不再让用户选。
 */
export type DraftIntakeAction = { collection: string };

/**
 * 生成「草稿入池」卡片：把 agent 存下的草稿展示出来，让用户选任务集。
 * 为什么不直接入池：聊到一半的东西不该变成正式任务，得用户点头才落库。
 */
export function buildDraftIntakeCard(
  draft: { draftId: string; title: string; desc: string; doc?: string; pool?: string },
  stale: boolean,
  createdAt: string,
  /** options.collections：现成任务集，有就渲染成下拉（2026-12-03 用户要求「能下拉的都下拉」） */
  options: { collections?: Array<{ name: string }> } = {},
): Record<string, unknown> {
  const body: string[] = [`**草稿：**${draft.title}`, "", `**描述：**${draft.desc}`];
  if (draft.doc) {
    const flat = draft.doc.replace(/\s+/g, " ");
    body.push("", `**正文：**${flat.slice(0, 200)}${flat.length > 200 ? "…" : ""}`);
  } else {
    body.push("", "**正文：**（无，只有一句话描述；可先发 /pool-edit 补）");
  }
  if (stale) {
    body.push("", `> ⚠️ 这份草稿创建于 ${createdAt.slice(0, 10)}，可能已过时，落库前先看一眼。`);
  }
  // 任务集必选（2026-12-14）：有现成集就给下拉；一个都没有才退回输入框（可顺手新建一个）
  const collectionChoices = (options.collections ?? [])
    .slice(0, MAX_CARD_COLLECTIONS)
    .map((item) => ({ text: { tag: "plain_text", content: item.name }, value: item.name }));
  const collectionField =
    collectionChoices.length > 0
      ? {
          tag: "select_static",
          name: "collection",
          placeholder: { tag: "plain_text", content: "任务集（必选）" },
          options: collectionChoices,
          required: true,
        }
      : {
          tag: "input",
          name: "collection",
          placeholder: { tag: "plain_text", content: "任务集（必填，不存在会自动建）" },
          max_length: 30,
          required: true,
        };
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "turquoise",
      title: { tag: "plain_text", content: "把需求草稿加入任务池" },
    },
    body: {
      elements: [
        { tag: "markdown", content: body.join("\n") },
        {
          tag: "form",
          name: "draft_form",
          elements: [
            collectionField,
            {
              tag: "button",
              name: "draft_submit",
              text: { tag: "plain_text", content: "确认入池" },
              type: "primary",
              action_type: "form_submit",
              form_action_type: "submit",
              // 2.0 卡片必须把回传值写进 behaviors：顶层 value 会被飞书整块丢弃，
              // 回调只剩 name，整次提交被静默丢弃（用户看到「点了没反应」，2026-12-11 实测）
              value: { op: "draft-add", draftId: draft.draftId },
              behaviors: [{ type: "callback", value: { op: "draft-add", draftId: draft.draftId } }],
            },
          ],
        },
        // 不想入池时一键回面板，不用再发 /pool
        buttonRow([panelButton("← 返回任务池", { op: "back-to-pool" })]),
      ],
    },
  };
}

/** 解析入池卡片回调：只认任务集（池已退役，任务改为沿用草稿里的池） */
export function parseDraftIntakeValue(value: unknown, formValue?: unknown): DraftIntakeAction | undefined {
  const raw = (value ?? {}) as Record<string, unknown>;
  if (raw.op !== "draft-add") return undefined;
  const form = formValue && typeof formValue === "object" ? (formValue as Record<string, unknown>) : {};
  // 下拉的「不归集」是旧卡片的占位值，不能当任务集名写进任务（旧卡片仍可能在会话里被点）
  const collection =
    typeof form.collection === "string" && form.collection.trim() !== NO_COLLECTION
      ? form.collection.trim().slice(0, 30)
      : "";
  return { collection };
}

/** `/set` 卡片提交后的动作：任务名 + 任务集（必填，集选错会建错群） */
export type CollectionIntakeAction = { desc: string; collection: string };

/**
 * 生成「草稿加入任务集」卡片（`/set`，2026-12-10 黄智样要求）。
 *
 * 与「草稿入池」卡的区别：这张卡的唯一目的是归集 —— 任务名与任务集都**预填**草稿里的值，
 * 用户最多改一处就能提交；池不再让选（2026-12-09 口径：池与版本并入任务集），沿用草稿里的池。
 */
export function buildCollectionIntakeCard(
  draft: { draftId: string; title: string; desc: string; doc?: string; collection?: string },
  ctx: {
    /** 已登记的任务集：有就下拉，省得手打错名又建出重复集 */
    collections?: Array<{ name: string }>;
    /** 命令里带的集名（`/set v1.3.6`），优先级高于草稿里的集 */
    collectionHint?: string;
    /** 超过 24 小时的会话草稿需要再确认内容。 */
    staleSince?: string;
  },
): Record<string, unknown> {
  const title = (draft.title || draft.desc || "").trim();
  const body: string[] = [`**草稿：**${title}`, "", `**描述：**${draft.desc}`];
  if (draft.doc) {
    const flat = draft.doc.replace(/\s+/g, " ");
    body.push("", `**正文：**${flat.slice(0, 200)}${flat.length > 200 ? "…" : ""}`);
  }
  if (ctx.staleSince) body.push("", `> ⚠️ 这份草稿创建于 ${ctx.staleSince.slice(0, 10)}，可能已过时，请确认内容。`);
  body.push("", "选了任务集会直接建群，任务进「规划中」；下面是草稿里已有的值，改完点确认即可。");

  // 预填优先级：命令带的集名 > 草稿里的集名；超过 30 字截断（与建任务同口径）
  const prefill = (ctx.collectionHint || draft.collection || "").trim().slice(0, 30);
  const existing = (ctx.collections ?? []).map((item) => item.name);
  const options: Array<Record<string, unknown>> = [];
  if (prefill && !existing.includes(prefill)) {
    // 预填的集还没登记：也要作为选项出现（下拉的 initial_option 必须是已有选项），标注「新建」
    options.push({ text: { tag: "plain_text", content: `${prefill}（新建任务集）` }, value: prefill });
  }
  for (const name of existing.slice(0, MAX_CARD_COLLECTIONS)) {
    options.push({ text: { tag: "plain_text", content: `${name}（任务集）` }, value: name });
  }
  const initial = prefill || existing[0] || "";
  const collectionField =
    options.length > 0
      ? {
          tag: "select_static",
          name: "set_collection",
          placeholder: { tag: "plain_text", content: "归到哪个任务集（必选）" },
          initial_option: initial,
          options,
        }
      : {
          tag: "input",
          name: "set_collection",
          placeholder: { tag: "plain_text", content: "任务集名（不存在会自动新建）" },
          max_length: 30,
        };

  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "turquoise",
      title: { tag: "plain_text", content: "把草稿加入任务集" },
    },
    body: {
      elements: [
        { tag: "markdown", content: body.join("\n") },
        {
          tag: "form",
          name: "set_form",
          elements: [
            {
              tag: "input",
              name: "set_desc",
              placeholder: { tag: "plain_text", content: "一句话说明要做什么（必填）" },
              max_length: 200,
              default_value: (draft.desc || title).slice(0, 200),
            },
            collectionField,
            {
              tag: "button",
              name: "set_submit",
              text: { tag: "plain_text", content: "确认加入任务集" },
              type: "primary",
              action_type: "form_submit",
              form_action_type: "submit",
              // 与草稿入池卡同一个坑：2.0 卡的回传值必须写在 behaviors 里，否则点击无反应
              value: { op: "draft-set", draftId: draft.draftId },
              behaviors: [{ type: "callback", value: { op: "draft-set", draftId: draft.draftId } }],
            },
          ],
        },
        buttonRow([panelButton("← 返回任务池", { op: "back-to-pool" })]),
      ],
    },
  };
}

/** 解析 `/set` 卡片回调：字段可能平铺也可能包在 form 里，与入池卡同口径 */
export function parseCollectionIntakeValue(
  value: unknown,
  formValue?: unknown,
): CollectionIntakeAction | undefined {
  const raw = (value ?? {}) as Record<string, unknown>;
  if (raw.op !== "draft-set") return undefined;
  const packed = formValue && typeof formValue === "object" ? (formValue as Record<string, unknown>) : {};
  const form = (packed.form && typeof packed.form === "object" ? packed.form : packed) as Record<string, unknown>;
  const desc = typeof form.set_desc === "string" ? form.set_desc.trim().slice(0, 200) : "";
  const collection = typeof form.set_collection === "string" ? form.set_collection.trim().slice(0, 30) : "";
  // 缺字段不在这里拦：handler 要按「缺哪个」回不同提示，返回空串让它自己说
  return { desc, collection };
}

/** 面板「设置 → 命令说明」的正文；斜杠命令只留 /pool，其余全在面板里点 */
export function poolHelpText(): string {
  return [
    "【任务池面板：全部操作都在卡片里点，不用记命令】",
    "任务集是独立分组（不属于任何池），可装任意池的任务，且允许并存多个。",
    "",
    "**任务页** — 看全部任务 / ＋新建任务 / 改任务说明 / 移入任务集 / 移出任务集 / 任务改名 / 删除任务 / 最近删除 / 草稿入池 / 同步需求池",
    "**发版页** — 发版并关闭任务集 / 任务集清单与发版审查",
    "**任务集页** — 看任务集 / ＋新建任务集 / 集改名 / 并入其它集 / 删除任务集",
    "**设置页** — 绑定阶段固定 @ 人 / 解绑阶段 @ 人 / 命令说明",
    "",
    "· 想直接把草稿放进任务集：发 `/set`（弹卡，任务名与任务集都已预填）",
    "· 所有操作点完结果直接显示在面板里，不再另发消息",
    "· 面板一次只显示一个表单，填完点执行；刷新后输入框会清空（飞书卡片限制）",
    "· 建任务必须选任务集（池已退役，不再让选）：选了即归集并自动建群",
  ].join("\n");
}
