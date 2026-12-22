/** 工具参数与命令的格式化。保持原始换行用于展开，标题另取短摘要。 */
export type ProgressStepDetail = {
  toolName: string;
  ok: boolean;
  aborted: boolean;
  running: boolean;
  ms: number;
  summary: string;
  args: string;
  output?: string;
  /** 运行中的工具实时输出尾部；结束后清掉，只保留最终 output。 */
  liveOutput?: string;
};

export const DEFAULT_COMMAND_CHARS = 200;
/** 选择题摘要上限：本来就短，40 字足够分辨是哪道题 */
const STRUCTURED_ARG_CHARS = 40;
/** 委派摘要上限：要比选择题宽，才放得下「动作 · agent · 任务 · 后台」四段 */
const DISPATCH_ARG_CHARS = 60;
/** 命令行工具的上限：手机上 200 字命令会占满整屏，后半段多是参数噪音 */
const COMMAND_TOOL_CHARS = 60;
/** 参数是一整篇结构化 JSON 的工具：自己拼摘要，绝不打印原始 JSON。
 *  `ask_user_question` 是兼容层：桥接提示词优先 feishu_ask，但装了走 ctx.ui.select/input 的
 *  问卷扩展时它仍可能被调用并正常出卡片，所以摘要逻辑要一并覆盖。 */
const STRUCTURED_ARG_TOOLS = new Set(["feishu_ask", "ask_user_question"]);
/** 委派类工具：最有用的信息是「谁去干 + 干什么」 */
const DISPATCH_ARG_TOOLS = new Set(["subagent"]);
/** 委派任务摘要保留多少字（第一行，够看出干啥就够） */
const DISPATCH_TASK_CHARS = 24;
/** 命令类工具：detail 按更短上限截断 */
const COMMAND_TOOL_NAMES = new Set(["bash", "shell", "run_command", "exec_command", "terminal"]);

/**
 * 单个工具在清单里的 detail 上限。
 * 结构化工具与命令行工具各有更小的上限，其余沿用配置值（commandChars）。
 * 用 Math.min 是为了不放大用户显式配置的小值。
 */
export function toolDetailLimit(
  toolName: string,
  commandChars: number = DEFAULT_COMMAND_CHARS,
): number {
  if (STRUCTURED_ARG_TOOLS.has(toolName)) return Math.min(STRUCTURED_ARG_CHARS, commandChars);
  if (DISPATCH_ARG_TOOLS.has(toolName)) return Math.min(DISPATCH_ARG_CHARS, commandChars);
  if (COMMAND_TOOL_NAMES.has(toolName)) return Math.min(COMMAND_TOOL_CHARS, commandChars);
  return commandChars;
}

/** args 里优先当作「命令」展示的字段（命中即用，避免打印一大坨 JSON） */
const PREFERRED_ARG_KEYS = [
  "command",
  "path",
  "file_path",
  "pattern",
  "query",
  "url",
  "prompt",
];

const MAX_ARGS_FULL = 800;
export const MAX_OUTPUT_FULL = 1200;
const MAX_LIVE_OUTPUT_CHARS = 1200;

/** 群内默认可展开，先遮盖常见凭据再生成标题、裁剪明细。保留命令名、地址和错误原因。 */
export function maskProgressSecrets(text: string): string {
  return text
    .replace(/(\b(?:Basic|Bearer)\s+)[^\s"'`]+/gi, "$1***")
    .replace(/(\b[\w+.-]{1,32}:\/\/)[^\s/@"']+@/g, "$1***@")
    .replace(/(\b(?:[\w-]{0,64}[_-])?(?:token|password|passwd|secret|appSecret|clientSecret|apiKey|api_key|accessToken|refreshToken)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;"'&}]+)/gi, "$1***")
    .replace(/(\s--(?:password|token|api-key|secret)\s+)(?:"[^"\n]*"|'[^'\n]*'|[^\s]+)/gi, "$1***")
    .replace(/\b(?:sk-|ghp_|gho_|ghs_|xox[baprs]-|AIza)[A-Za-z0-9_-]{6,}/g, "***");
}

/** 多行裁剪：保留换行，超长在尾部标出省略量（不静默丢字） */
export function clipMultiline(text: string, maxChars: number): string {
  const clean = text.replace(/\r\n/g, "\n").replace(/(?<![ \t])[ \t]+$/gm, "").trim();
  if (clean.length <= maxChars) return clean;
  const head = clean.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, "");
  return `${head}\n… 已截断（原 ${clean.length} 字）`;
}

/** 运行中实时输出只保留最新尾部，避免长命令日志把卡片元件撑大。 */
export function clipMultilineTail(text: string, maxChars = MAX_LIVE_OUTPUT_CHARS): string {
  const clean = text.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim();
  if (clean.length <= maxChars) return clean;
  const tail = clean.slice(clean.length - maxChars).replace(/^\n+/, "");
  return `… 已省略前 ${clean.length - tail.length} 字\n${tail}`;
}

/**
 * 完整入参（**保留换行**，不压成单行）。
 * 与 summarizeToolArgs 的分工：那个给运行中的一行摘要，这个给收尾详情面板。
 */
export function formatToolArgsFull(args: unknown, toolName: string = ""): string {
  if (args == null) return "";
  if (DISPATCH_ARG_TOOLS.has(toolName)) {
    const dispatch = summarizeDispatch(args, MAX_ARGS_FULL);
    if (dispatch) return dispatch;
  }
  let text = "";
  if (typeof args === "string") {
    text = args;
  } else if (typeof args === "object") {
    const record = args as Record<string, unknown>;
    const hit = PREFERRED_ARG_KEYS.find(
      (key) => typeof record[key] === "string" && (record[key] as string).trim() !== "",
    );
    if (hit) {
      text = String(record[hit]);
    } else {
      try {
        text = JSON.stringify(args, null, 2);
      } catch {
        text = String(args);
      }
    }
  } else {
    text = String(args);
  }
  return clipMultiline(maskProgressSecrets(text), MAX_ARGS_FULL);
}

/**
 * 把工具参数压成一行可读摘要。
 * 优先取常见字段（command / path / ...），否则退回 JSON；统一压成单行并按上限截断。
 * 选择题类工具（feishu_ask / ask_user_question）单独拼「标题 + 题数 / 选项数」，
 * 因为它们的参数只有 questions 数组，退回 JSON 会打出一整屏不可读的 JSON。
 */
export function summarizeToolArgs(
  args: unknown,
  maxChars: number = DEFAULT_COMMAND_CHARS,
  toolName: string = "",
): string {
  let text = "";
  if (args == null) return "";
  if (STRUCTURED_ARG_TOOLS.has(toolName)) {
    const summary = summarizeQuestions(args);
    if (summary) return toSingleLine(summary, maxChars);
  }
  if (DISPATCH_ARG_TOOLS.has(toolName)) {
    const summary = summarizeDispatch(args, maxChars);
    if (summary) return summary;
  }
  if (typeof args === "string") {
    text = args;
  } else if (typeof args === "object") {
    const record = args as Record<string, unknown>;
    const hit = PREFERRED_ARG_KEYS.find(
      (key) => typeof record[key] === "string" && (record[key] as string).trim() !== "",
    );
    if (hit) {
      text = String(record[hit]);
    } else {
      try {
        text = JSON.stringify(args);
      } catch {
        text = String(args);
      }
    }
  } else {
    text = String(args);
  }
  return toSingleLine(text, maxChars);
}

/**
 * 选择题参数摘要：`推送方案（2 题 / 4 项）`。
 * 标题优先取第一题的 header，其次取 question 前 16 字；拼不出结构就返回空串，
 * 让调用方回落到通用逻辑（宁可打 JSON 也不要显示空）。
 */
function summarizeQuestions(args: unknown): string {
  if (typeof args !== "object" || args === null) return "";
  const questions = (args as { questions?: unknown }).questions;
  if (!Array.isArray(questions) || questions.length === 0) return "";
  const first = (questions[0] ?? {}) as Record<string, unknown>;
  const header = typeof first.header === "string" ? first.header.trim() : "";
  const question = typeof first.question === "string" ? toSingleLine(first.question, 16) : "";
  const name = header || question || "选择题";
  const optionCount = Array.isArray(first.options) ? first.options.length : 0;
  const shape = optionCount > 0 ? `${questions.length} 题 / ${optionCount} 项` : `${questions.length} 题`;
  return `${name}（${shape}）`;
}

/**
 * 委派参数摘要：`kb-scout · 摸清认证模块入口 · 后台`。
 * subagent 的唯一入参字段是 `args`，真实调用是 `{args:{agent,task,…}}`，
 * 直接打 JSON 会把任务全文、上下文、输出路径一起贴进卡片（截图里那种一屏乱码）。
 * 只取动作 / agent 名 / 任务首行 / 是否后台；全都拿不到就返回空串，让调用方回落。
 */
function summarizeDispatch(args: unknown, maxChars: number): string {
  if (typeof args !== "object" || args === null) return "";
  const record = args as Record<string, unknown>;
  const inner = liftDispatchArgs(record);
  const options =
    typeof inner.options === "object" && inner.options !== null && !Array.isArray(inner.options)
      ? (inner.options as Record<string, unknown>)
      : {};
  const pick = (key: string): string => {
    const top = typeof inner[key] === "string" ? (inner[key] as string) : "";
    const nested = typeof options[key] === "string" ? (options[key] as string) : "";
    return (top || nested).trim();
  };
  // 管理动作（status / wait / stop）没有 agent，字段名本身就是最有用的信息
  const action = pick("action");
  const names = dispatchAgentNames(inner, options);
  const rawTask = pick("task") || pick("description");
  const task = rawTask ? toSingleLine(rawTask, DISPATCH_TASK_CHARS) : "";
  const async = isTrueFlag(inner.async) || isTrueFlag(options.async);
  const parts: string[] = [];
  if (action) parts.push(action);
  if (names.length === 1) parts.push(names[0]);
  else if (names.length > 1) parts.push(`${names.length} 个 agent：${names.slice(0, 2).join("+")}`);
  if (task) parts.push(task);
  if (async) parts.push("后台");
  if (parts.length === 0) return "";
  return toSingleLine(parts.join(" · "), maxChars);
}

/**
 * pi-subagents 的唯一入参字段是 `args`：真实调用长成 `{args:{agent,task,…}}`，
 * 扁平写法 `{agent,task}` 仍然兼容。内层优先——它才是调用方真正填的那份。
 */
function liftDispatchArgs(record: Record<string, unknown>): Record<string, unknown> {
  const nested = record.args;
  if (typeof nested !== "object" || nested === null || Array.isArray(nested)) return record;
  return { ...record, ...(nested as Record<string, unknown>) };
}

/** 从单/多/链式/并行/工作流五种入参里收集 agent 名（去重保序） */
function dispatchAgentNames(
  inner: Record<string, unknown>,
  options: Record<string, unknown>,
): string[] {
  const names: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === "string") {
      const text = value.trim();
      if (text && !names.includes(text)) names.push(text);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) push(item);
      return;
    }
    if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      if (record.agent !== undefined) push(record.agent);
      else if (record.parallel !== undefined) push(record.parallel);
      else if (record.steps !== undefined) push(record.steps);
    }
  };
  push(inner.agent);
  push(inner.agents);
  push(inner.chain);
  push(inner.parallel);
  push(inner.steps);
  push(options.agent);
  if (inner.workflow !== undefined || options.script !== undefined || options.scriptPath !== undefined) {
    push("workflow");
  }
  return names;
}

/** 布尔标志可能在入参里是字符串 "true"（模型常这么填） */
function isTrueFlag(value: unknown): boolean {
  return value === true || value === "true";
}

/** 压成单行并按上限截断（中部省略，保住命令开头与结尾） */
export function toSingleLine(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  const head = Math.ceil((maxChars - 1) / 2);
  const tail = Math.floor((maxChars - 1) / 2);
  const start = compact.slice(0, head).replace(/[\uD800-\uDBFF]$/, "");
  const end = compact.slice(compact.length - tail).replace(/^[\uDC00-\uDFFF]/, "");
  return `${start}…${end}`;
}

/** 慢调用全程按秒显示，便于用户按耗时指明要优化的命令。 */
export function formatDuration(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(2)}s`;
}

/**
 * 用行内代码包裹一段文本。
 *
 * 不只是好看：命令里的 `*` `_` `[` 等 markdown 特殊字符会直接破坏渲染
 * （`rg -n "*foo*"` 会被吃成斜体），包进代码段才是安全的。
 */
export function inlineCode(text: string): string {
  if (!text) return "";
  if (!text.includes("`")) return `\`${text}\``;
  // 内容自带反引号时改用更长界定符 + 两侧空格（CommonMark 规则），否则代码段会被提前闭合
  return `\`\` ${text} \`\``;
}

/** 运行预览、逐项展开和静态卡共用同样的时间和状态。阈值用原始毫秒，不能先四舍五入。 */
export function formatProgressLine(step: ProgressStepDetail, detail = step.summary): string {
  const icon = step.aborted ? "⛔ 已中断" : step.running ? "⏳" : step.ok ? "✅" : "❌";
  const heat = step.ms > 10_000 ? "🔴" : "🟡";
  const command = detail ? `  ${inlineCode(toSingleLine(detail, 60))}` : "";
  return `${heat} **${formatDuration(step.ms)}** · ${icon} **${step.toolName}**${command}`;
}

/** 保护围栏：命令和工具输出本身也可能包含 Markdown 代码块。 */
export function codeBlock(text: string): string {
  return ["```", text.replace(/```/g, "``\u200b`"), "```"].join("\n");
}

/** 流式预览和兜底卡不支持逐条展开；短命令行内显示，长命令及结果保留换行。 */
export function formatProgressBlock(step: ProgressStepDetail, limit = 500): string {
  const args = step.args.trim() || step.summary;
  const compact = !args.includes("\n") && args.length <= Math.min(60, limit);
  const lines = [formatProgressLine(step, compact ? args : "")];
  if (!compact) lines.push(codeBlock(clipMultiline(args, limit)));
  if (step.output) lines.push(codeBlock(clipMultiline(step.output, limit)));
  return lines.join("\n");
}
