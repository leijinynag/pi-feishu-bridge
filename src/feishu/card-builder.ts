/** 单卡 UI 纯函数：构建飞书 interactive / CardKit 卡片 JSON（无 IO） */
/**
 * 卡片状态。
 * - running：正在流式回复
 * - paused：已定格、等用户在选择题卡片上作答（feishu_ask 等待期间）
 * - answered：用户已作答，这张卡已「翻页」，后续内容在新的一张卡上
 * - done/failed/stopped/inactive：终态
 */
export type ReplyCardStatus = "running" | "paused" | "answered" | "done" | "failed" | "stopped" | "inactive";

/** 只能作为终态写入的状态（paused 是中间态，不能被 finish 成 paused） */
export type ReplyCardFinalStatus = "done" | "failed" | "stopped";

export const STOP_ACTION = "pi_feishu_stop_task";
/** 停止按钮的固定元件 ID：运行中追加的步骤面板要插在它前面 */
export const STOP_BUTTON_ELEMENT_ID = "stop";
const MAX_NOTE_CHARS = 96;
const WAITING_TEXT = "正在回复…";
const PAUSED_TEXT = "（已暂停，等你在选择题卡片上作答）";

import { byteLength, formatDuration, type ProgressStepDetail } from "./progress-note.ts";

/** 收尾卡「执行详情」最多展开几个面板：卡片 JSON 有 30KB 上限，别把自己撑爆 */
const MAX_STEP_PANELS = 6;
/** 代码块围栏：直接写在模板字符串里会和反引号冲突 */
const FENCE = "```";
/** 单步入参 / 出参在面板里的字符上限（比 ProgressEntry 里的更紧，留余量给其它元件） */
const PANEL_ARGS_CHARS = 500;
const PANEL_OUTPUT_CHARS = 600;

/**
 * 单步执行详情折叠面板（CardKit 2.0）。
 *
 * 为什么要折叠：一道命令的完整入参 + 出参经常几百字，全铺开会把正文挤没；
 * 折叠后经验上「一眼看到的仍是清单」，想深究再点开，对应 DSH / Orca 那种 tool-call 卡片。
 */
export function buildStepPanel(
  step: ProgressStepDetail,
  now: number = Date.now(),
  elementId?: string,
): object {
  const icon = step.aborted ? "⛔" : step.running ? "⏳" : step.awaiting ? "🛰" : step.ok ? "✅" : "❌";
  const cost = formatDuration(step.running || step.awaiting ? Math.max(0, now - 0) : step.ms);
  const summary = clip(step.summary || step.args.split("\n")[0] || "", 60);
  const title = `${icon} **${step.toolName}**${summary ? `  ${summary}` : ""} · ${step.running || step.awaiting ? "进行中" : formatDuration(step.ms)}`;
  const elements: object[] = [];
  const args = clip(step.args.trim(), PANEL_ARGS_CHARS);
  if (args) elements.push({ tag: "markdown", content: `**入参**\n${FENCE}\n${args}\n${FENCE}` });
  const output = clip((step.output ?? "").trim(), PANEL_OUTPUT_CHARS);
  if (output) elements.push({ tag: "markdown", content: `**出参**\n${FENCE}\n${output}\n${FENCE}` });
  if (elements.length === 0) elements.push({ tag: "markdown", content: "（没有记录到入参 / 出参）" });
  return {
    tag: "collapsible_panel",
    // 运行中就建出来的面板必须带 element_id，结束后要 PUT 同一个元件换成终态
    ...(elementId ? { element_id: elementId } : {}),
    expanded: false,
    header: {
      title: { tag: "markdown", content: title },
      vertical_align: "center",
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    border: { color: "grey", corner_radius: "5px" },
    vertical_spacing: "6px",
    padding: "6px 8px 6px 8px",
    elements,
  };
}

/** 超长截断（带省略标记，不静默丢字） */
function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n… 已截断（原 ${text.length} 字）`;
}

/** 一步在面板里的实际体积（入参 + 出参都按面板上限截断后算，才是真实占位） */
function panelBytes(step: ProgressStepDetail): number {
  return (
    byteLength(clip(step.args.trim(), PANEL_ARGS_CHARS)) +
    byteLength(clip((step.output ?? "").trim(), PANEL_OUTPUT_CHARS))
  );
}

/**
 * 把一步清单导出成折叠面板组。
 *
 * 取舍口径（卡片 30KB 撑不住全部步骤时）：
 * 1) 展示顺序永远是**时间顺序**，不打乱阅读
 * 2) 谁进来：**耗时长**优先（等待久的多半是重点、排查时最想回看的），耗时相同再比**体积大**
 * 3) 落选的只留一行汇总（数量 + 合计耗时），不静默丢
 */
export function buildStepPanels(steps: ProgressStepDetail[], now: number = Date.now()): object[] {
  if (steps.length === 0) return [];
  const kept = steps.length <= MAX_STEP_PANELS
    ? steps
    : [...steps]
        .map((step, index) => ({ step, index, bytes: panelBytes(step) }))
        .sort((a, b) => b.step.ms - a.step.ms || b.bytes - a.bytes)
        .slice(0, MAX_STEP_PANELS)
        // 选完再按原始下标还原时间序
        .sort((a, b) => a.index - b.index)
        .map((item) => item.step);
  const panels = kept.map((step) => buildStepPanel(step, now));
  const dropped = steps.filter((step) => !kept.includes(step));
  if (dropped.length > 0) {
    const droppedMs = dropped.reduce((sum, step) => sum + step.ms, 0);
    panels.push({
      tag: "markdown",
      content: `<font color='grey'>… 另有 ${dropped.length} 步未显示（合计 ${formatDuration(droppedMs)}，卡片体积上限）</font>`,
    });
  }
  return panels;
}

/** CardKit JSON 2.0 停止按钮（直接放在 elements 里，不用 1.0 的 action 模块） */
export function buildStopButton(key: string, runId?: string) {
  return {
    tag: "button",
    // 固定 element_id：运行中新增的步骤面板要 insert_before 这个按钮（正文在面板上方）
    element_id: STOP_BUTTON_ELEMENT_ID,
    type: "danger",
    text: { tag: "plain_text", content: "停止" },
    // 兼容旧 value 回调 + JSON 2.0 behaviors.callback
    value: { action: STOP_ACTION, key, runId },
    behaviors: [
      {
        type: "callback",
        value: { action: STOP_ACTION, key, runId },
      },
    ],
  };
}

/**
 * CardKit schema 2.0 卡片（流式/全量更新共用）。
 * running 必须带停止按钮，避免只有 markdown 无法中止。
 */
export function buildCardKitCardJson(input: {
  status: ReplyCardStatus;
  body?: string;
  key?: string;
  runId?: string;
  note?: string;
  /**
   * 工具执行过程清单（element_id: progress）。
   * - `undefined` = 不插入该元件（progressMode=off，零开销）
   * - `""` = 插入空元件（清单还没内容，但后面要 PUT 上去，元件必须先存在）
   */
  progress?: string;
  /**
   * 折叠面板标题（收起时唯一能看到的一行，通常是「正在执行 bash · npm test」）。
   * 仅在 progressCollapsed 为 true 时生效。
   */
  progressTitle?: string;
  /**
   * 是否把清单收进折叠面板（默认 true）。
   * steps / smart 档清单可能很长，必须收起；action / timeout 档本来就一行，展开更直接。
   */
  progressCollapsed?: boolean;
  /**
   * 子 agent 横幅（element_id: subagents），放在进度区之前、正文之后的首行。
   * - `undefined` = 不插入该元件（没开流式/没预留）
   * - `""` = 插入空元件（此刻没人跑，但后面要 PUT 上去，元件必须先存在）
   */
  subagents?: string;
  /** 覆盖默认标题；续段用「回复（接上条）」交代上下文 */
  title?: string;
  /** 收尾卡的「执行详情」：每步一个折叠面板（只在终态有意义） */
  steps?: ProgressStepDetail[];
  streaming?: boolean;
  printFrequencyMs?: number;
  printStep?: number;
}) {
  const running = input.status === "running";
  // 暂停等选择时必须保留停止按钮：否则用户只能干等（选择题不自动超时），无法中止这一轮
  const showStop = running || input.status === "paused";
  const body = (input.body || "").trim();
  const note = input.note ? normalizeNote(input.note) : undefined;
  // 清单元件必须排在正文之前：CardKit 只支持按 element_id 更新，元件不存在就 PUT 不上去
  const progressMarkdown = input.progress === undefined
    ? undefined
    : { tag: "markdown", content: input.progress.trim() || " ", element_id: "progress" };
  // 清单默认收进折叠面板：50 行清单直接铺开会把对话淹没。
  // 内层 markdown 仍叫 progress，所以推送内容的 PUT 路径不受影响。
  const progressElement = progressMarkdown === undefined
    ? undefined
    : input.progressCollapsed === false
      ? progressMarkdown
      : {
          tag: "collapsible_panel",
          element_id: "progress_panel",
          // 默认收起；用户自己展开过就保持，不强制改回去
          expanded: false,
          header: {
            title: { tag: "plain_text", content: input.progressTitle || "执行过程" },
            icon_position: "right",
            icon_expanded_angle: -180,
          },
          elements: [progressMarkdown],
        };
  const elements: object[] = [];
  // 子 agent 横幅：必须在建卡时就留位，CardKit 只能按 element_id 更新已存在的元件
  const subagentElement = input.subagents === undefined
    ? undefined
    : { tag: "markdown", content: input.subagents.trim() || " ", element_id: "subagents" };

  if (running || input.status === "paused") {
    const parts: string[] = [];
    if (note) parts.push(note);
    parts.push(body || (running ? WAITING_TEXT : PAUSED_TEXT));
    if (subagentElement) elements.push(subagentElement);
    if (progressElement) elements.push(progressElement);
    elements.push({
      tag: "markdown",
      content: parts.join("\n\n"),
      element_id: "content",
    });
    if (showStop && input.key) {
      elements.push(buildStopButton(input.key, input.runId));
    }
  } else if (input.status === "done") {
    if (subagentElement) elements.push(subagentElement);
    // 有执行详情面板时不再叠一份清单：内容重复，还挤占 30KB 体积
    const stepPanels = buildStepPanels(input.steps ?? []);
    if (stepPanels.length > 0) {
      // 外层「执行过程」默认收起：50 步铺开就是一面墙；点开后再逐步看入参 / 出参
      elements.push({
        tag: "collapsible_panel",
        expanded: false,
        header: {
          title: { tag: "markdown", content: `**执行过程（共 ${input.steps!.length} 步）**` },
          vertical_align: "center",
          icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
          icon_position: "right",
          icon_expanded_angle: -180,
        },
        border: { color: "grey", corner_radius: "5px" },
        vertical_spacing: "6px",
        padding: "6px 8px 6px 8px",
        elements: stepPanels,
      });
    } else if (progressElement) {
      elements.push(progressElement);
    }
    elements.push({
      tag: "markdown",
      content: body || " ",
      element_id: "content",
    });
    // 收尾底部指标（耗时 · 上下文 · 模型）：小字灰色，不抢正文
    if (note) elements.push({ tag: "markdown", content: `<font color='grey'>${note}</font>` });
  } else {
    const parts: string[] = [];
    if (note) parts.push(note);
    if (body) parts.push(body);
    if (subagentElement) elements.push(subagentElement);
    if (progressElement) elements.push(progressElement);
    elements.push({
      tag: "markdown",
      content: parts.join("\n\n") || " ",
      element_id: "content",
    });
  }

  const config: Record<string, unknown> = {
    wide_screen_mode: true,
    update_multi: true,
    streaming_mode: Boolean(input.streaming && running),
  };
  if (input.streaming && running) {
    config.streaming_config = {
      print_frequency_ms: { default: input.printFrequencyMs ?? 50 },
      print_step: { default: input.printStep ?? 1 },
    };
  }

  return {
    schema: "2.0",
    config,
    header: {
      template: headerTemplate(input.status),
      title: { tag: "plain_text", content: input.title || titleForStatus(input.status) },
    },
    body: { elements },
  };
}

/**
 * 普通 interactive 消息卡片（非 CardKit 实体）：
 * - running: 标题「回复中」+ 正文 + [停止]
 * - done: 标题「回复」+ 最终正文
 * - stopped/failed: 标题 + 说明
 */
export function buildReplyCard(input: {
  key: string;
  status: ReplyCardStatus;
  note?: string;
  body?: string;
  runId?: string;
  title?: string;
  /** 1.0 卡片没有 collapsible_panel：详情直接摊成代码块，长清单会被截断 */
  steps?: ProgressStepDetail[];
}) {
  const running = input.status === "running";
  const showStop = running || input.status === "paused";
  const body = (input.body || "").trim();
  const note = input.note ? normalizeNote(input.note) : undefined;
  const elements: object[] = [];

  if (running || input.status === "paused") {
    if (note) {
      elements.push({
        tag: "div",
        text: { tag: "lark_md", content: note },
      });
    }
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: body || (running ? WAITING_TEXT : PAUSED_TEXT) },
    });
    // 1.0 interactive 仍可用 action 模块；同时附带 2.0 button 以兼容
    if (showStop) {
      elements.push({
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "停止" },
            type: "danger",
            value: { action: STOP_ACTION, key: input.key, runId: input.runId },
          },
        ],
      });
    }
  } else if (input.status === "done") {
    elements.push({
      tag: "div",
      text: { tag: "lark_md", content: body || " " },
    });
    for (const step of (input.steps ?? []).slice(0, 5)) {
      const args = clip(step.args.trim(), 400);
      if (!args) continue;
      elements.push({
        tag: "div",
        text: {
          tag: "lark_md",
          content: `${step.ok ? "✅" : "❌"} **${step.toolName}** · ${formatDuration(step.ms)}\n${FENCE}\n${args}\n${FENCE}`,
        },
      });
    }
    if (note) {
      elements.push({
        tag: "div",
        text: { tag: "lark_md", content: `<font color='grey'>${note}</font>` },
      });
    }
  } else {
    if (note) {
      elements.push({
        tag: "div",
        text: { tag: "lark_md", content: note },
      });
    }
    if (body) {
      if (elements.length) elements.push({ tag: "hr" });
      elements.push({
        tag: "div",
        text: { tag: "lark_md", content: body },
      });
    }
    if (!elements.length) {
      elements.push({
        tag: "div",
        text: { tag: "lark_md", content: " " },
      });
    }
  }

  return {
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      template: headerTemplate(input.status),
      title: { tag: "plain_text", content: input.title || titleForStatus(input.status) },
    },
    elements,
  };
}

export function parseStopTaskActionValue(value: unknown): { key: string; runId?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as any;
  if (raw.action !== STOP_ACTION || typeof raw.key !== "string") return undefined;
  return {
    key: raw.key,
    runId: typeof raw.runId === "string" ? raw.runId : undefined,
  };
}

function normalizeNote(text: string) {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= MAX_NOTE_CHARS) return compact;
  return `${compact.slice(0, MAX_NOTE_CHARS - 1)}…`;
}

function titleForStatus(status: ReplyCardStatus) {
  if (status === "done") return "回复";
  if (status === "failed") return "出错了";
  if (status === "stopped") return "已停止";
  if (status === "inactive") return "已结束";
  if (status === "paused") return "等你选择";
  if (status === "answered") return "已选择";
  return "回复中";
}

function headerTemplate(status: ReplyCardStatus) {
  if (status === "done") return "green";
  if (status === "failed") return "red";
  if (status === "stopped") return "grey";
  if (status === "inactive") return "grey";
  if (status === "answered") return "grey";
  if (status === "paused") return "orange";
  return "blue";
}

export function defaultFinalNote(status: ReplyCardFinalStatus): string | undefined {
  if (status === "done") return undefined;
  if (status === "failed") return "处理失败";
  return "已停止";
}
