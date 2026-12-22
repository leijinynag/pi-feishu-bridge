/**
 * 运行中定高过程视窗：
 * 飞书 CardKit 2.0 不支持 CSS max-height / 滚动容器，所有可见元素都会直接撑高卡片。
 * 这里用「单个折叠面板 + 尾部滑动窗口」近似终端固定高度视窗：
 * - 展示思考流、最近慢调用、当前工具实时输出，以及调用工具前归档的助手旁白；
 * - 任一段超出预算都从头部截断，只保留最新尾部，卡片高度始终受限。
 * 收尾后由 card-builder 按上游规则折叠为慢调用摘要，并可附带思考摘要。
 */
import {
  formatDuration, inlineCode, maskProgressSecrets, type ProgressStepDetail,
} from "./progress-format.ts";
import { byteLength } from "./progress-note.ts";

export type ThinkingSummary = {
  /** 收尾卡折叠面板里展示的思考摘要（已按上限截断） */
  text: string;
  /** 思考总耗时（毫秒） */
  ms: number;
};

export type LiveViewportOptions = {
  /** 视窗最多展示最近几步工具（默认 4） */
  maxVisibleSteps?: number;
  /** 实时思考流尾部最多保留几行（默认 5） */
  maxThinkingLines?: number;
  /** 实时思考流尾部最多保留字符数（默认 320） */
  maxThinkingChars?: number;
  /** 工具实时输出尾部最多保留几行（默认 6） */
  maxOutputLines?: number;
  /** 工具实时输出尾部最多保留字符数（默认 420） */
  maxOutputChars?: number;
  /** 过程旁白最多保留几行（默认 2） */
  maxNarrationLines?: number;
  /** 过程旁白最多保留字符数（默认 180） */
  maxNarrationChars?: number;
  /** 整个视窗渲染后的硬上限行数（默认 14，等价终端 max-height） */
  maxTotalLines?: number;
  /** 整个视窗渲染后的 UTF-8 字节上限（默认 2200） */
  maxBytes?: number;
  /** 收尾卡思考摘要最大字符数（默认 1200） */
  finalThinkingMaxChars?: number;
  /** 标题与运行耗时量化步长秒数（默认 2） */
  elapsedStepSeconds?: number;
};

const FENCE = "```";
const MAX_THINKING_BUFFER_CHARS = 4000;
const TITLE_DETAIL_CHARS = 28;
const LINE_DETAIL_CHARS = 56;

const DEFAULTS: Required<LiveViewportOptions> = {
  maxVisibleSteps: 4,
  maxThinkingLines: 5,
  maxThinkingChars: 320,
  maxOutputLines: 6,
  maxOutputChars: 420,
  maxNarrationLines: 2,
  maxNarrationChars: 180,
  maxTotalLines: 14,
  maxBytes: 2200,
  finalThinkingMaxChars: 1200,
  elapsedStepSeconds: 2,
};

/**
 * 保留文本尾部（最后 N 行且不超过 maxChars），头部用省略提示。
 * 用于思考流与工具实时日志，模拟终端自动滚到底部。
 */
export function clipTailLines(
  raw: string,
  maxLines: number,
  maxChars: number,
): { text: string; truncated: boolean; droppedLines: number } {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim();
  if (!normalized) return { text: "", truncated: false, droppedLines: 0 };

  const allLines = normalized.split("\n");
  const limitLines = Math.max(1, maxLines);
  const limitChars = Math.max(16, maxChars);

  let droppedLines = 0;
  let kept = allLines;
  if (allLines.length > limitLines) {
    droppedLines = allLines.length - limitLines;
    kept = allLines.slice(-limitLines);
  }

  let joined = kept.join("\n");
  let charTruncated = false;
  if (joined.length > limitChars) {
    joined = joined.slice(joined.length - limitChars).replace(/^\n+/, "");
    charTruncated = true;
  }

  return {
    text: joined,
    truncated: droppedLines > 0 || charTruncated,
    droppedLines,
  };
}

/**
 * 硬约束整个视窗的渲染行数与 UTF-8 字节数（只从头部裁掉旧内容，保住最新尾部）。
 * 若裁剪刚好切断了代码块围栏，自动补齐顶部开启围栏，防止飞书 markdown 渲染错位。
 */
export function clampViewportLines(
  lines: string[],
  maxTotalLines: number,
  maxBytes: number,
): string {
  const lineLimit = Math.max(2, maxTotalLines);
  const byteLimit = Math.max(128, maxBytes);
  if (lines.length === 0) return "";

  const rawJoined = lines.join("\n");
  if (lines.length <= lineLimit && byteLength(rawJoined) <= byteLimit) {
    return rawJoined;
  }

  const notice = "<font color='grey'>… 更早过程已滚动省略</font>";
  let startIndex = Math.max(0, lines.length - (lineLimit - 1));

  const buildFrom = (start: number): string => {
    const dropped = lines.slice(0, start);
    const kept = lines.slice(start);
    const droppedFences = dropped.filter((line) => line.trim() === FENCE).length;
    const prefix = droppedFences % 2 === 1 ? [notice, FENCE] : [notice];
    const overflow = prefix.length + kept.length - lineLimit;
    const finalKept = overflow > 0 ? kept.slice(overflow) : kept;
    const reDroppedFences =
      overflow > 0
        ? lines.slice(0, start + overflow).filter((line) => line.trim() === FENCE).length
        : droppedFences;
    if (reDroppedFences % 2 === 1) {
      return [notice, FENCE, ...finalKept].join("\n");
    }
    return [notice, ...finalKept].join("\n");
  };

  let result = buildFrom(startIndex);
  while (byteLength(result) > byteLimit && startIndex < lines.length - 1) {
    startIndex += 1;
    result = buildFrom(startIndex);
  }
  if (byteLength(result) <= byteLimit) return result;

  const tailLine = lines[lines.length - 1];
  const budget = Math.max(16, byteLimit - byteLength(`${notice}\n…`));
  const buf = Buffer.from(tailLine, "utf8");
  let offset = Math.max(0, buf.length - budget);
  // 跳过 UTF-8 多字节续字节（10xxxxxx），避免切出乱码并撑破字节上限。
  while (offset < buf.length && (buf[offset] & 0xc0) === 0x80) offset += 1;
  const sliced = buf.subarray(offset).toString("utf8");
  return `${notice}\n…${sliced}`;
}

function toSingleLine(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  const head = Math.ceil((maxChars - 1) / 2);
  const tail = Math.floor((maxChars - 1) / 2);
  return `${compact.slice(0, head)}…${compact.slice(compact.length - tail)}`;
}

function formatStepCompactLine(
  step: ProgressStepDetail,
  quantizedElapsedMs: number,
): string {
  const icon = step.aborted ? "⛔" : step.running ? "⏳" : step.ok ? "✅" : "❌";
  const detailText = toSingleLine(step.summary || step.args.split("\n")[0] || "", LINE_DETAIL_CHARS);
  const detail = detailText ? ` ${inlineCode(detailText)}` : "";
  const cost = step.aborted
    ? " · 已中断"
    : step.running
      ? quantizedElapsedMs >= 1000
        ? ` · ${formatDuration(quantizedElapsedMs)}`
        : " · 进行中"
      : ` · ${formatDuration(step.ms)}`;
  return `${icon} **${step.toolName}**${detail}${cost}`;
}

export class LiveViewport {
  private readonly opts: Required<LiveViewportOptions>;
  private thinkingActive = false;
  private thinkingStartedAt: number | undefined;
  private thinkingAccumulatedMs = 0;
  private currentThinking = "";
  private thinkingSummary = "";
  private hasThinking = false;
  private preparingToolName: string | undefined;
  private latestNarration: { text: string; stepCount: number } | undefined;
  private lastFoldedNarration = "";

  constructor(options?: LiveViewportOptions) {
    this.opts = { ...DEFAULTS, ...options };
  }

  get foldedNarrationFallback(): string {
    return this.lastFoldedNarration;
  }

  get hasActivity(): boolean {
    return this.hasThinking
      || this.thinkingActive
      || Boolean(this.preparingToolName)
      || Boolean(this.latestNarration);
  }

  onThinkingStart(now: number = Date.now()): void {
    this.preparingToolName = undefined;
    if (!this.thinkingActive) {
      this.thinkingActive = true;
      this.thinkingStartedAt = now;
      this.currentThinking = "";
    }
  }

  onThinkingDelta(delta: string, now: number = Date.now()): void {
    if (!delta) return;
    if (!this.thinkingActive) this.onThinkingStart(now);
    this.hasThinking = true;
    this.currentThinking += delta;
    if (this.currentThinking.length > MAX_THINKING_BUFFER_CHARS) {
      this.currentThinking = this.currentThinking.slice(-MAX_THINKING_BUFFER_CHARS);
    }
    this.appendThinkingSummary(delta);
  }

  onThinkingEnd(now: number = Date.now()): void {
    if (!this.thinkingActive) return;
    if (this.thinkingStartedAt != null) {
      this.thinkingAccumulatedMs += Math.max(0, now - this.thinkingStartedAt);
    }
    this.thinkingActive = false;
    this.thinkingStartedAt = undefined;
    if (this.thinkingSummary && !this.thinkingSummary.endsWith("\n")) {
      this.appendThinkingSummary("\n");
    }
  }

  onToolCallPreparing(toolName?: string): void {
    this.preparingToolName = toolName?.trim() || "tool";
  }

  clearToolCallPreparing(): void {
    this.preparingToolName = undefined;
  }

  /**
   * 归档「调用工具前」的助手中间旁白（例如 "Let me verify..."）：
   * 进入过程视窗短时展示，最终正文只保留最后答复。
   */
  addNarration(text: string, stepCount: number): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.lastFoldedNarration = trimmed;
    this.latestNarration = { text: trimmed, stepCount };
  }

  /** 收尾时结算仍在计时的思考段 */
  finish(now: number = Date.now()): void {
    this.onThinkingEnd(now);
    this.preparingToolName = undefined;
  }

  /** 收尾卡折叠面板里的思考摘要；无思考内容时返回 undefined */
  finalThinkingSummary(now: number = Date.now()): ThinkingSummary | undefined {
    const text = maskProgressSecrets(this.thinkingSummary).trim();
    if (!this.hasThinking || !text) return undefined;
    const ms = this.totalThinkingMs(now);
    const limit = this.opts.finalThinkingMaxChars;
    const clipped =
      text.length <= limit
        ? text
        : `… 前文已截断（原 ${text.length} 字）\n${text.slice(text.length - limit)}`;
    return { text: clipped, ms };
  }

  /** 面板单行标题（随状态实时变化，按步长量化避免高频 PATCH） */
  renderTitle(
    steps: ProgressStepDetail[],
    now: number = Date.now(),
    totalSteps: number = steps.length,
  ): string {
    const running = findRunningStep(steps);
    if (running) {
      const detail = toSingleLine(running.summary || "", TITLE_DETAIL_CHARS);
      const elapsed = this.quantizeMs(running.ms);
      const cost = elapsed >= 1000 ? ` · ${formatDuration(elapsed)}` : "";
      return `⏳ 执行中：${running.toolName}${detail ? ` ${detail}` : ""} · 第 ${totalSteps} 步${cost}`;
    }
    if (this.preparingToolName) {
      const suffix = totalSteps > 0 ? ` · 已执行 ${totalSteps} 步` : "";
      return `🔧 准备调用 ${this.preparingToolName}…${suffix}`;
    }
    if (this.thinkingActive) {
      const elapsed = this.quantizeMs(this.currentThinkingMs(now));
      const cost = elapsed >= 1000 ? ` · ${formatDuration(elapsed)}` : "";
      const suffix = totalSteps > 0 ? ` · 已执行 ${totalSteps} 步` : "";
      return `💭 思考中…${suffix}${cost}`;
    }
    const thinkTag = this.hasThinking ? " · 含思考" : "";
    if (totalSteps > 0) {
      return `执行过程（已执行 ${totalSteps} 步${thinkTag}）`;
    }
    if (this.hasThinking) {
      return `思考完成（${formatDuration(this.totalThinkingMs(now))}）`;
    }
    return "执行过程（准备中…）";
  }

  /**
   * 渲染定高滚动视窗正文（严格遵守 maxTotalLines 与 maxBytes）。
   * 展示顺序：最近 N 步 → 当前运行步骤实时日志尾部 → 最新过程旁白
   * → 准备调用工具 → 实时思考流尾部。
   */
  renderBody(steps: ProgressStepDetail[], now: number = Date.now()): string {
    const lines: string[] = [];

    if (steps.length > 0) {
      const visibleCount = Math.max(1, this.opts.maxVisibleSteps);
      const omitted = Math.max(0, steps.length - visibleCount);
      if (omitted > 0) {
        lines.push(`<font color='grey'>… 更早 ${omitted} 步已省略（共 ${steps.length} 步）</font>`);
      }
      const visibleSteps = steps.slice(-visibleCount);
      const latestRunning = findRunningStep(visibleSteps);
      for (const step of visibleSteps) {
        const quantizedMs = step.running ? this.quantizeMs(step.ms) : step.ms;
        lines.push(formatStepCompactLine(step, quantizedMs));
        if (step === latestRunning && step.liveOutput) {
          const clipped = clipTailLines(
            maskProgressSecrets(step.liveOutput),
            this.opts.maxOutputLines,
            this.opts.maxOutputChars,
          );
          if (clipped.text) {
            lines.push(FENCE);
            if (clipped.truncated) {
              lines.push(
                clipped.droppedLines > 0
                  ? `… 前 ${clipped.droppedLines} 行已省略`
                  : "… 前文已省略",
              );
            }
            lines.push(...clipped.text.split("\n"));
            lines.push(FENCE);
          }
        }
      }
    }

    if (this.latestNarration) {
      const clipped = clipTailLines(
        maskProgressSecrets(this.latestNarration.text),
        this.opts.maxNarrationLines,
        this.opts.maxNarrationChars,
      );
      if (clipped.text) {
        const narrationLines = clipped.text.split("\n");
        const firstPrefix = clipped.truncated ? "💬 …" : "💬 ";
        lines.push(`> ${firstPrefix}${narrationLines[0]}`);
        for (const rest of narrationLines.slice(1)) {
          lines.push(`> ${rest}`);
        }
      }
    }

    if (this.preparingToolName && !findRunningStep(steps)) {
      lines.push(`🔧 正在生成 **${this.preparingToolName}** 调用参数…`);
    }

    if (this.thinkingActive && this.currentThinking.trim()) {
      const clipped = clipTailLines(
        maskProgressSecrets(this.currentThinking),
        this.opts.maxThinkingLines,
        this.opts.maxThinkingChars,
      );
      if (clipped.text) {
        const thinkingLines = clipped.text.split("\n");
        if (clipped.truncated) {
          lines.push("> 💭 *…前文已省略*");
        }
        for (let idx = 0; idx < thinkingLines.length; idx += 1) {
          const prefix = idx === 0 && !clipped.truncated ? "💭 " : "";
          lines.push(`> ${prefix}${thinkingLines[idx]}`);
        }
      }
    }

    if (!this.thinkingActive && this.hasThinking && lines.length === 0) {
      const clipped = clipTailLines(
        maskProgressSecrets(this.thinkingSummary),
        this.opts.maxThinkingLines,
        this.opts.maxThinkingChars,
      );
      if (clipped.text) {
        const thinkingLines = clipped.text.split("\n");
        if (clipped.truncated) lines.push("> 💭 *…前文已省略*");
        for (let idx = 0; idx < thinkingLines.length; idx += 1) {
          const prefix = idx === 0 && !clipped.truncated ? "💭 " : "";
          lines.push(`> ${prefix}${thinkingLines[idx]}`);
        }
      } else {
        lines.push("💭 思考完成");
      }
    }

    if (lines.length === 0) {
      return "<font color='grey'>⏳ 等待模型思考或调用工具…</font>";
    }

    return clampViewportLines(lines, this.opts.maxTotalLines, this.opts.maxBytes);
  }

  private appendThinkingSummary(chunk: string): void {
    const cap = this.opts.finalThinkingMaxChars * 2;
    this.thinkingSummary += chunk;
    if (this.thinkingSummary.length > cap) {
      this.thinkingSummary = this.thinkingSummary.slice(-cap);
    }
  }

  private currentThinkingMs(now: number): number {
    if (!this.thinkingActive || this.thinkingStartedAt == null) return 0;
    return Math.max(0, now - this.thinkingStartedAt);
  }

  private totalThinkingMs(now: number): number {
    return this.thinkingAccumulatedMs + this.currentThinkingMs(now);
  }

  private quantizeMs(ms: number): number {
    const stepMs = Math.max(1, this.opts.elapsedStepSeconds) * 1000;
    return Math.floor(Math.max(0, ms) / stepMs) * stepMs;
  }
}

function findRunningStep(steps: ProgressStepDetail[]): ProgressStepDetail | undefined {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i].running) return steps[i];
  }
  return undefined;
}
