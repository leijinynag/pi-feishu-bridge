/**
 * 参数表单卡片：命令缺参数时不再只回「用法：…」，而是发一张带下拉/输入框的卡片。
 *
 * 卡片本身不做事：提交后把选项组装成等价的斜杠命令文本，再丢回 `parsePoolCommand` +
 * `runPoolCommand` 走同一条执行路径 —— 这样「卡片」与「打字」永远只有一份业务逻辑。
 *
 * 飞书卡片的能力边界（踩过）：下拉选项太多用户点不过来，卡片体量也有限，故任务最多列 40 条、
 * 任务集/版本最多列 20 条，超出部分提示改用序号或命令手输。
 */
import type { PoolTask } from "./requirement-pool.ts";
import { UNASSIGNED_COLLECTION } from "./pool-types.ts";
import { isTemporaryCollectionName } from "./collections.ts";

/** 一张参数卡片对应哪条命令 */
export type ArgFormKind =
  | "pool-move"
  | "task-move"
  | "collection-move"
  | "collection-rename"
  | "collection-delete"
  | "collection-merge"
  | "collection-new"
  | "pool-undo"
  | "version-new"
  | "version-close"
  | "version-complete"
  | "pool-edit";

export const ARG_FORM_KINDS: ArgFormKind[] = [
  "pool-move",
  "task-move",
  "collection-move",
  "collection-rename",
  "collection-delete",
  "collection-merge",
  "collection-new",
  "pool-undo",
  "version-new",
  "version-close",
  "version-complete",
  "pool-edit",
];

export function isArgFormKind(value: string): value is ArgFormKind {
  return (ARG_FORM_KINDS as string[]).includes(value);
}

/** 卡片里最多列多少个选项 */
export const MAX_FORM_TASKS = 40;
export const MAX_FORM_ITEMS = 20;

export type ArgFormCollection = { name: string };
export type ArgFormVersion = { name: string; state: string };
export type ArgFormPromoted = { id: string; name: string; stage: string; collection: string };

export type ArgFormData = {
  planning: PoolTask[];
  promoted: ArgFormPromoted[];
  /** 全部任务集（含已关闭）：改名 / 删除 / 合并源集 / 完成版本要能选到冻结的集 */
  collections: ArgFormCollection[];
  /** 只含活跃集：收任务的「目标集」下拉用它；未给时退回 collections（兼容老构造点与测试） */
  activeCollections?: ArgFormCollection[];
  versions: ArgFormVersion[];
};

/** 收任务的目标集只能是活跃集：已关闭的集是冻结态，提交端也会拒 */
function targetCollections(data: ArgFormData): ArgFormCollection[] {
  return data.activeCollections ?? data.collections;
}

/** 每张卡的标题与说明；`hint` 会渲染成正文字，写清「不填会怎样」 */
const FORM_META: Record<ArgFormKind, { title: string; hint: string }> = {
  "pool-move": { title: "任务换池", hint: "选一个规划中的任务，再选目标池。" },
  "task-move": {
    title: "任务归集",
    hint: "选任务（任何阶段都可），再选任务集；归集只改归属，不动阶段也不搬目录，选了集会自动建需求群。",
  },
  "collection-move": { title: "任务集换池", hint: "选任务集与目标池，该集下的任务会一起换池（任务集本身不属于池）。" },
  "collection-rename": { title: "任务集改名", hint: "选任务集，填新名字（≤30 字）。" },
  "collection-delete": { title: "删除任务集", hint: "选任务集与删除方式；强删只把任务退回未归集，不删任务。" },
  "collection-new": {
    title: "新建任务集",
    hint: "填集名（≤30 字）。任务集是独立分组，不属于任何池。临时任务池只有一个「临时任务集」，不能新建临时类任务集（如临时任务集（12.21）/临时池），直接选「临时任务集」即可。",
  },
  "collection-merge": {
    title: "并入另一个任务集",
    hint: "选源任务集与目标任务集：源集下全部任务（含已上线）改到目标名下，源集记录删除；阶段、目录、需求群都不变。目标集已关闭会拦下。",
  },
  "pool-undo": { title: "撤销推进", hint: "选一个已推进的任务，退回「规划中」并清空版本信息。" },
  "version-new": { title: "新建版本", hint: "填版本号（如 1.4.0），之后可往这个版本推进任务。" },
  "version-close": { title: "关闭任务集（旧口）", hint: "兼容旧文本命令；面板请用「发版并关闭任务集」。" },
  "version-complete": {
    title: "发版并关闭任务集",
    hint: "选任务集：集内需求全部已发生产才会关闭并播报到运营群；还剩规划中/分析中/开发中会列出来拦住，测试中/待发布会提示先归档。",
  },
  "pool-edit": {
    title: "补充需求说明",
    hint: "选一条任务，填要补充的内容；会追加到 01-需求.md 末尾的「补充说明」小节。",
  },
};

function plainOption(text: string, value: string) {
  return { text: { tag: "plain_text", content: text }, value };
}

function inputElement(name: string, label: string, placeholder: string, required: boolean) {
  return {
    tag: "input",
    name,
    label: { tag: "plain_text", content: label },
    placeholder: { tag: "plain_text", content: placeholder },
    max_length: 200,
    required,
  };
}

/** 预选：只有能对上某个候选时才写 initial_option（对不上就留空，不让用户看到错选项） */
function withPreset(
  select: Record<string, unknown>,
  options: Array<{ value: string }>,
  preset?: string,
): Record<string, unknown> {
  const wanted = (preset ?? "").trim();
  if (!wanted) return select;
  const hit = options.find((item) => item.value === wanted);
  return hit ? { ...select, initial_option: hit.value } : select;
}

/**
 * 任务下拉选项：值统一用**需求ID**。
 *
 * 2026-12-10 黄智样报「全部任务列表点移入任务集没有默认选中该任务」：原先规划中任务用序号（1/2/3）当值，
 * 而已推进任务用需求ID，行内按钮带过来的预选值一律是需求ID → 规划中的任务永远命中不了，预选失效。
 * 序号还会随清单变化错位（表单开着时别的会话推进/删任务，提交后就作用到别的任务上）；
 * 需求ID 不变，表单渲染多久都不会指错。序号寻址只留给 `/task-move 3 …` 这类手输文本命令（提交侧仍认）。
 */
function taskOptions(tasks: PoolTask[], promoted: ArgFormPromoted[]) {
  // 显示仍带序号，方便和面板清单对上号；值用需求ID
  const options = tasks.slice(0, MAX_FORM_TASKS).map((task, index) =>
    plainOption(`${index + 1}. ${task.id} · ${task.name}`, task.id),
  );
  for (const item of promoted.slice(0, MAX_FORM_TASKS)) {
    options.push(plainOption(`${item.id} · ${item.name}（${item.stage}）`, item.id));
  }
  return options;
}

/** 任务当前所在任务集（预选「选任务集」下拉用；未归集或找不到返回空串，即不预选） */
function collectionOfTask(data: ArgFormData, taskId?: string): string {
  const wanted = (taskId ?? "").trim();
  if (!wanted) return "";
  const hit =
    data.planning.find((task) => task.id === wanted) ?? data.promoted.find((item) => item.id === wanted);
  return (hit?.collection ?? "").trim();
}

/**
 * 一张参数表单的组成部分（不含卡片外壳）。
 * 任务池面板要把它塞进自己的 2.0 卡里就地渲染，斜杠命令则包成独立卡片，故拆成两层。
 */
export type ArgFormElements = {
  /** 表单标题（卡片 header 或面板里的小标题） */
  title: string;
  /** 说明文字（含「选项过多」提示），调用方渲染成 markdown */
  hint: string;
  /** 表单内容：字段 + 提交按钮（飞书要求提交按钮必须在 form 容器内） */
  elements: Array<Record<string, unknown>>;
};

/**
 * 只生成表单内容（字段 + 提交按钮），供卡片与任务池面板共用。
 *
 * `panel: true` 时提交按钮的值多带一个标记：卡片回调据此把结果**回填到面板里**，
 * 而不是另发一条文本消息（用户要求：所有任务池操作都在面板里完成）。
 */
export function buildArgFormElements(
  kind: ArgFormKind,
  data: ArgFormData,
  /** 卡片自带工作区根：回调发生在 daemon 进程里，process.cwd() 可能不是用户点卡片的地方 */
  options: { cwd?: string; panel?: boolean; presetTaskId?: string } = {},
): ArgFormElements | undefined {
  const optionsOverride = options;
  const meta = FORM_META[kind];
  const elements: Array<Record<string, unknown>> = [];
  let select: Record<string, unknown> | undefined;

  switch (kind) {
    case "task-move": {
      // 归集表单列出「全部已推进任务」（含未归集）：2026-12-06 黄智样要求「所有任务都能移到另一个任务集」，
      // 未归集的已推进任务此前在归集下拉里根本选不到。换池与改描述只改字段、不涉及版本，仍只列规划中。
      // 测试中/待发布改归属会让版本台账漏项：提交侧 moveTaskToCollection 与 applyCollectionAssignment 都会拒，
      // 行内也不给他们摆这个按钮（同一道门禁），表单本身不摆死路。
      const assignable = data.promoted;
      const options = taskOptions(data.planning, assignable);
      if (options.length === 0) return undefined;
      select = withPreset(
        { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选任务" }, options, required: true },
        options,
        optionsOverride?.presetTaskId,
      );
      break;
    }
    case "pool-edit":
    case "pool-move": {
      const options = taskOptions(data.planning, []);
      if (options.length === 0) return undefined;
      select = {
        tag: "select_static",
        name: "v1",
        placeholder: { tag: "plain_text", content: "选任务" },
        options,
        required: true,
      };
      break;
    }
    case "pool-undo": {
      const options = taskOptions([], data.promoted);
      if (options.length === 0) return undefined;
      select = { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选已推进任务" }, options, required: true };
      break;
    }
    case "collection-move":
    case "collection-rename": {
      const options = data.collections.slice(0, MAX_FORM_ITEMS).map((item) => plainOption(item.name, item.name));
      if (options.length === 0) return undefined;
      select = { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选任务集" }, options, required: true };
      break;
    }
    case "collection-delete": {
      const options = data.collections.slice(0, MAX_FORM_ITEMS).map((item) => plainOption(item.name, item.name));
      if (options.length === 0) return undefined;
      select = { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选任务集" }, options, required: true };
      break;
    }
    case "collection-merge": {
      const options = data.collections.slice(0, MAX_FORM_ITEMS).map((item) => plainOption(item.name, item.name));
      if (options.length === 0) return undefined;
      select = { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选源任务集" }, options, required: true };
      break;
    }
    case "collection-new":
    case "version-new": {
      break;
    }
    case "version-close":
    case "version-complete": {
      // 2026-12-09 起关闭对象是任务集：下拉列当前登记过的集（含已关闭的，点了会走幂等补播报）；
      // 临时任务集专供 hotfix 发版，不进入普通发版关闭下拉
      const options = data.collections
        .filter((item) => !isTemporaryCollectionName(item.name))
        .slice(0, MAX_FORM_ITEMS)
        .map((item) => plainOption(item.name, item.name));
      if (options.length === 0) return undefined;
      select = { tag: "select_static", name: "v1", placeholder: { tag: "plain_text", content: "选任务集" }, options, required: true };
      break;
    }
  }

  if (select) elements.push(select);

  // 第二参数：池 / 任务集 / 删除方式
  if (kind === "pool-move" || kind === "collection-move") {
    elements.push({
      tag: "select_static",
      name: "v2",
      placeholder: { tag: "plain_text", content: "选目标池（默认临时池）" },
      options: [plainOption("临时池", "临时池"), plainOption("版本池", "版本池")],
      required: true,
    });
  }
  if (kind === "task-move") {
    const options = targetCollections(data).slice(0, MAX_FORM_ITEMS).map((item) => plainOption(item.name, item.name));
    if (options.length > 0) {
      // 预选该任务当前所在的集（2026-12-10 黄智样：打开表单要能看见它现在归在哪个集）
      elements.push(
        withPreset(
          { tag: "select_static", name: "v2", placeholder: { tag: "plain_text", content: "选任务集" }, options, required: true },
          options,
          collectionOfTask(data, optionsOverride?.presetTaskId),
        ),
      );
    } else {
      elements.push(inputElement("v2", "任务集名", `没有现成任务集，填一个（含「${UNASSIGNED_COLLECTION}」会被忽略）`, true));
    }
  }
  if (kind === "collection-delete") {
    elements.push({
      tag: "select_static",
      name: "v2",
      placeholder: { tag: "plain_text", content: "选删除方式" },
      options: [plainOption("只删空集（有任务会拦下）", "only-empty"), plainOption("强删：任务退回未归集", "force")],
      required: true,
    });
  }
  if (kind === "collection-merge") {
    const options = targetCollections(data).slice(0, MAX_FORM_ITEMS).map((item) => plainOption(item.name, item.name));
    if (options.length > 0) {
      // 目标集不在这里替用户排除源集（静态下拉不能联动），选重了由 mergeCollection 报「相同」
      elements.push({
        tag: "select_static",
        name: "v2",
        placeholder: { tag: "plain_text", content: "选目标任务集（源集并入它）" },
        options,
        required: true,
      });
    } else {
      elements.push(inputElement("v2", "目标任务集名", "没有现成任务集，填一个（会一并新建）", true));
    }
  }
  if (kind === "collection-rename") {
    elements.push(inputElement("text", "新集名", "填新的任务集名字（≤30 字）", true));
  }
  if (kind === "collection-new") {
    elements.push(inputElement("text", "任务集名", "填集名（≤30 字）", true));
  }
  if (kind === "version-new") {
    elements.push(inputElement("text", "版本号", "如 1.4.0", true));
  }
  if (kind === "pool-edit") {
    elements.push(inputElement("text", "补充内容", "比如：上线范围、验收标准、关联模块…", true));
  }

  const truncated =
    data.planning.length > MAX_FORM_TASKS || data.promoted.length > MAX_FORM_TASKS || data.collections.length > MAX_FORM_ITEMS
      ? `\n\n> 选项过多，只列了前面一部分；其余请直接用命令手输（如 \`/${kind} …\`）。`
      : "";

  // 提交按钮必须直接放在 form 容器内：飞书会校验「form 里至少一个 form_submit 按钮」，
  // 放到 form 外面直接 400（code 230099 / ErrCode 300123：there is no submit button in the form container）
  // 提交按钮的回传值：面板（2.0 卡）必须写在 behaviors 里，顶层 value 会被飞书整块丢弃 ——
  // 2026-12-10 实测：任务池「移入任务集」提交后回调 action.value 为空，
  // readArgFormActionValue 认不出是哪个表单，整次提交被静默丢弃（用户看到「没反应」）。
  // 1.0 独立卡反过来只认 action_type + 顶层 value，behaviors 在 1.0 不生效，所以两套写法要分叉。
  const submitValue = {
    op: "arg-form",
    form: kind,
    ...(options.panel ? { panel: true } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  };
  elements.push({
    tag: "button",
    // panel 模式把表单类型编进 name：万一某些客户端仍丢 behaviors，回调还能按 name 认回是哪个表单
    // （pool-arg-form-submit.ts 的 readArgFormActionValue 是第二道防线）。
    // 1.0 独立卡保持原名，避免两条路径互相误判。
    name: options.panel ? `arg_form_submit_panel_${kind}` : "arg_form_submit",
    text: { tag: "plain_text", content: "执行" },
    type: "primary",
    action_type: "form_submit",
    // 2.0 卡片的表单按钮要写 form_action_type；1.0 老卡多写这个属性不报错
    form_action_type: "submit",
    ...(options.panel
      ? { behaviors: [{ type: "callback", value: submitValue }] }
      : { value: submitValue }),
  });

  return { title: meta.title, hint: `${meta.hint}${truncated}`, elements };
}

/** 生成参数卡片；数据不足时返回 undefined（调用方回退成文本用法提示） */
export function buildArgFormCard(
  kind: ArgFormKind,
  data: ArgFormData,
  /** 卡片自带工作区根：回调发生在 daemon 进程里，process.cwd() 可能不是用户点卡片的地方 */
  options: { cwd?: string; panel?: boolean; presetTaskId?: string } = {},
): Record<string, unknown> | undefined {
  const built = buildArgFormElements(kind, data, options);
  if (!built) return undefined;
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: built.title },
    },
    elements: [
      { tag: "markdown", content: `**${built.title}**\n${built.hint}` },
      {
        tag: "form",
        name: "arg_form",
        elements: built.elements,
      },
    ],
  };
}

/** 把卡片提交值组装成等价斜杠命令文本；非法返回 undefined */
export function buildArgFormCommand(kind: ArgFormKind, formValue: Record<string, unknown> | undefined): string | undefined {
  const pick = (key: string): string => {
    const raw = formValue?.[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === "string" ? value.trim() : "";
  };
  const v1 = pick("v1");
  const v2 = pick("v2");
  const text = pick("text");
  switch (kind) {
    case "pool-move":
      return v1 && v2 ? `/pool-move ${v1} ${v2}` : undefined;
    case "task-move":
      return v1 && v2 ? `/task-move ${v1} ${v2}` : undefined;
    case "collection-move":
      return v1 && v2 ? `/collection-move ${v1} ${v2}` : undefined;
    case "collection-rename":
      return v1 && text ? `/collection-rename ${v1} ${text}` : undefined;
    case "collection-delete":
      if (!v1 || !v2) return undefined;
      return v2 === "force" ? `/collection-delete ${v1} --force` : `/collection-delete ${v1}`;
    case "collection-merge":
      return v1 && v2 ? `/collection-merge ${v1} | ${v2}` : undefined;
    case "collection-new":
      // 任务集已与池解耦（2026-12-03）：/collection-new 把整段参数都当集名，
      // 这里再拼 v2 或默认「临时池」会被存进集名（「临时任务集1222 临时池」），只传集名
      return text ? `/collection-new ${text}` : undefined;
    case "pool-undo":
      return v1 ? `/pool-undo ${v1}` : undefined;
    case "version-new":
      return text ? `/version-new ${text}` : undefined;
    case "version-close":
      return v1 ? `/version-close ${v1}` : undefined;
    case "version-complete":
      return v1 ? `/version-complete ${v1}` : undefined;
    case "pool-edit":
      return v1 && text ? `/pool-edit ${v1} ${text}` : undefined;
  }
}
