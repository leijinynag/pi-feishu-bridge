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
/** 停止按钮的固定元件 ID。 */
export const STOP_BUTTON_ELEMENT_ID = "stop";
const MAX_NOTE_CHARS = 96;
const WAITING_TEXT = "正在回复…";
const PAUSED_TEXT = "（已暂停，等你在选择题卡片上作答）";

import { byteLength, renderSlowCalls, slowCallReport, type ProgressStepDetail } from "./progress-note.ts";
import { clipMultiline, codeBlock, formatDuration, formatProgressLine } from "./progress-format.ts";
import type { ThinkingSummary } from "./live-viewport.ts";

/** 流式建卡、首次按需插入、普通更新和停止回调使用相同的组件 ID 和结构。 */
export function buildProgressPanel(title?: string, body?: string, expanded = false) {
  if (!body?.trim()) return undefined;
  return {
    tag: "collapsible_panel", element_id: "progress_panel", expanded,
    header: {
      title: { tag: "plain_text", content: title || "慢调用" },
      icon_position: "right", icon_expanded_angle: -180,
    },
    elements: [{ tag: "markdown", content: body, element_id: "progress" }],
  };
}

/** 终态用两级折叠：外层是数量，内层按从慢到快的顺序列出耗时、状态和命令。 */
function collapsed(title: string, elements: object[]) {
  return {
    tag: "collapsible_panel",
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

function buildStepPanel(step: ProgressStepDetail, scale = 1) {
  const elements: object[] = [];
  const args = clipMultiline(step.args, Math.floor(500 * scale));
  const output = clipMultiline(step.output ?? "", Math.floor(600 * scale));
  if (args) elements.push({ tag: "markdown", content: `**入参**\n${codeBlock(args)}` });
  if (output) elements.push({ tag: "markdown", content: `**出参**\n${codeBlock(output)}` });
  if (!elements.length) elements.push({ tag: "markdown", content: "（没有记录到入参 / 出参）" });
  return collapsed(formatProgressLine(step, step.summary || step.args), elements);
}

function buildThinkingPanel(thinking: ThinkingSummary, scale = 1) {
  return collapsed(`**💭 思考过程 · ${formatDuration(thinking.ms)}**`, [{
    tag: "markdown",
    content: clipMultiline(thinking.text, Math.max(120, Math.floor(1200 * scale))) || "（无内容）",
  }]);
}

function buildExecutionSummary(
  all: ProgressStepDetail[],
  status: ReplyCardStatus,
  body: string,
  thinking?: ThinkingSummary,
) {
  const { title, steps } = slowCallReport(all);
  if (!title && !thinking) return undefined;
  const summary = title
    ? `${status === "done" ? "✅ " : ""}${title}${thinking ? ` · 思考 ${formatDuration(thinking.ms)}` : ""}`
    : `💭 思考过程 · ${formatDuration(thinking!.ms)}`;
  if (!steps.length) {
    return thinking
      ? buildThinkingSummaryPanel(status, body, thinking, title)
      : { tag: "markdown", content: `<font color='grey'>${summary}</font>` };
  }
  // 飞书按卡片 JSON 的 UTF-8 字节数限制到 30KB。预留标题、指标和边框，不为长输出丢掉排名。
  const budget = 28_000 - byteLength(JSON.stringify(body));
  for (const scale of [1, 0.5, 0.25, 0.125]) {
    const elements: object[] = [];
    if (thinking) elements.push(buildThinkingPanel(thinking, scale));
    elements.push(...steps.map(step => buildStepPanel(step, scale)));
    const panel = collapsed(`**${summary}**`, elements);
    if (byteLength(JSON.stringify(panel)) <= budget) return panel;
  }
  // 长正文时退回紧凑详情，不重复正文；仍放不下时只保留统计。
  return buildProgressPanel(summary, renderSlowCalls(steps, budget))
    ?? { tag: "markdown", content: summary };
}

function buildThinkingSummaryPanel(
  status: ReplyCardStatus,
  body: string,
  thinking: ThinkingSummary,
  title?: string,
) {
  const summary = title
    ? `${status === "done" ? "✅ " : ""}${title} · 思考 ${formatDuration(thinking.ms)}`
    : `💭 思考过程 · ${formatDuration(thinking.ms)}`;
  const budget = 28_000 - byteLength(JSON.stringify(body));
  for (const scale of [1, 0.5, 0.25]) {
    const panel = collapsed(`**${summary}**`, [{
      tag: "markdown",
      content: clipMultiline(thinking.text, Math.max(120, Math.floor(1200 * scale))) || "（无内容）",
    }]);
    if (byteLength(JSON.stringify(panel)) <= budget) return panel;
  }
  return { tag: "markdown", content: `<font color='grey'>${summary}</font>` };
}

/** CardKit JSON 2.0 停止按钮（直接放在 elements 里，不用 1.0 的 action 模块） */
export function buildStopButton(key: string, runId?: string) {
  return {
    tag: "button",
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
  /** 有慢调用才插入；运行预览、暂停及停止回调都走同一折叠面板。 */
  progress?: string;
  progressTitle?: string;
  /** 运行中的过程视窗默认展开；普通快照仍默认收起。 */
  progressExpanded?: boolean;
  /**
   * 子 agent 横幅（element_id: subagents），放在进度区之前、正文之后的首行。
   * - `undefined` = 不插入该元件（没开流式/没预留）
   * - `""` = 插入空元件（此刻没人跑，但后面要 PUT 上去，元件必须先存在）
   */
  subagents?: string;
  /** 覆盖默认标题；续段用「回复（接上条）」交代上下文 */
  title?: string;
  /** 收尾卡需全部步数，只有入榜的慢调用才建详情面板。 */
  steps?: ProgressStepDetail[];
  /** 收尾卡的思考摘要（无思考事件时不传）。 */
  thinking?: ThinkingSummary;
  streaming?: boolean;
  printFrequencyMs?: number;
  printStep?: number;
}) {
  const running = input.status === "running";
  // 暂停等选择时必须保留停止按钮：否则用户只能干等（选择题不自动超时），无法中止这一轮
  const showStop = running || input.status === "paused";
  const body = (input.body || "").trim();
  const note = input.note ? normalizeNote(input.note) : undefined;
  // 只要有结构化步骤，就以它们为准。全部很快时也不能退回上一次流式预览。
  const progressElement = input.steps !== undefined
    ? buildExecutionSummary(input.steps, input.status, body, input.thinking)
    : input.thinking
      ? buildThinkingSummaryPanel(input.status, body, input.thinking)
      : buildProgressPanel(input.progressTitle, input.progress, input.progressExpanded === true);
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
    if (progressElement) elements.push(progressElement);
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

  // 普通 interactive 卡不支持折叠，使用与运行预览相同的紧凑文本，不再展示最快的几步凑数。
  if (!showStop && input.steps?.length) {
    const report = slowCallReport(input.steps);
    const prefix = input.status === "done" ? "✅ " : "";
    const detail = renderSlowCalls(report.steps, 28_000 - byteLength(JSON.stringify(body)));
    const text = [prefix + report.title, detail].filter(Boolean).join("\n");
    elements.push({ tag: "div", text: { tag: "lark_md", content: text } });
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
