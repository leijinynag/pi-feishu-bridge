/** 一轮回复的工具记录。只在卡片刷新时取快照，不按调用单独发消息。 */
import {
  clipMultiline, clipMultilineTail, formatProgressBlock, formatProgressLine, formatToolArgsFull,
  maskProgressSecrets, MAX_OUTPUT_FULL, summarizeToolArgs,
  toolDetailLimit, type ProgressStepDetail,
} from "./progress-format.ts";
export {
  clipMultiline, clipMultilineTail, formatDuration, formatProgressBlock, formatProgressLine, formatToolArgsFull,
  inlineCode, summarizeToolArgs, toolDetailLimit, type ProgressStepDetail,
} from "./progress-format.ts";

export const OVERSIZE_PROGRESS_BYTES = 8 * 1024;
const SLOW_MS = 1_000;
const MAX_SLOW_CALLS = 6;
// 等选择、等待外部任务和派发的耗时不代表工具自身性能。Pi 宿主通常已分流派发，这里兜住其他入口。
const WAIT_TOOLS = new Set([
  "feishu_ask", "ask_user_question", "subagent", "subagent_workflow", "subagent_resume",
  "subagent_wait", "subagent_spawn_budget", "contact_supervisor", "bg_wait",
]);

export function isWaitTool(toolName: string): boolean {
  return WAIT_TOOLS.has(toolName);
}

export function isSlowCall(toolName: string, ms: number): boolean {
  return Number.isFinite(ms) && ms >= SLOW_MS && !isWaitTool(toolName);
}

/** 流式、收尾、静态卡共用唯一筛选口径；同耗时保留原始开始顺序，不按输出大小排序。 */
export function slowCallReport(all: readonly ProgressStepDetail[]) {
  const slow = all.filter(s => isSlowCall(s.toolName, s.ms)).sort((a, b) => b.ms - a.ms);
  const steps = slow.slice(0, MAX_SLOW_CALLS);
  const extra = slow.length > steps.length ? `（展示最慢 ${steps.length} 条）` : "";
  const count = slow.length ? ` · ${slow.length} 条慢调用${extra}` : "";
  return { steps, title: all.length ? `已执行 ${all.length} 步${count}` : "" };
}

/** 按排名保留完整代码块；优先缩短超长输出，不能让前几条长命令挤掉后几条标题。 */
export function renderSlowCalls(steps: readonly ProgressStepDetail[], maxBytes = OVERSIZE_PROGRESS_BYTES): string {
  if (!steps.length || maxBytes <= 0) return "";
  const budget = Math.floor(Math.min(maxBytes, OVERSIZE_PROGRESS_BYTES) / steps.length);
  return steps.map(step => {
    for (let limit = 500; limit >= 30; limit = Math.floor(limit / 2)) {
      const block = formatProgressBlock(step, limit);
      // 按卡片 JSON 的字节数算，给换行、引号和控制字符转义留足空间。
      if (byteLength(JSON.stringify(block)) <= budget) return block;
    }
    // 正文接近上限时只留命令摘要，不切断代码围栏。
    const line = formatProgressLine(step);
    return byteLength(JSON.stringify(line)) <= budget ? line : "";
  }).filter(Boolean).join("\n");
}

type Call = {
  toolName: string;
  startedAt: number;
  ms?: number;
  ok?: boolean;
  aborted?: boolean;
  pendingArgs?: unknown;
  args?: string;
  output?: string;
  liveOutput?: string;
};

export class ProgressTracker {
  private readonly calls = new Map<string, Call>();

  get size(): number { return this.calls.size; }

  start(id: string, toolName: string, args: unknown, now = Date.now()): void {
    if (!id || this.calls.has(id)) return;
    this.calls.set(id, {
      toolName: toolName || "tool", startedAt: now, pendingArgs: WAIT_TOOLS.has(toolName) ? undefined : args,
    });
  }

  /** Pi 的单调时钟只计工具实际执行时间。老版本或异常值才按事件起止兜底，0 也是有效值。 */
  end(id: string, ok: boolean, now = Date.now(), durationMs?: number): boolean {
    const call = this.calls.get(id);
    if (!call || call.ms !== undefined) return false;
    call.ms = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
      ? durationMs : Math.max(0, now - call.startedAt);
    call.ok = ok;
    // 快调用只占一个计数位置。慢调用也不持有整篇文件、图片等原始参数。
    const keep = isSlowCall(call.toolName, call.ms);
    if (keep) call.args = formatToolArgsFull(call.pendingArgs, call.toolName);
    call.pendingArgs = undefined;
    call.liveOutput = undefined;
    return keep;
  }

  /** 运行中增量输出：保留最新尾部，并遮住常见凭据；结束仍以 Pi 的最终 result 为准。 */
  updateOutput(id: string, text: string): void {
    const call = this.calls.get(id);
    if (!call || call.ms !== undefined || !text) return;
    const clipped = clipMultilineTail(maskProgressSecrets(text));
    if (!clipped || clipped === call.liveOutput) return;
    call.liveOutput = clipped;
  }

  attachOutput(id: string, text: string): void {
    const call = this.calls.get(id);
    if (!call || !text || !isSlowCall(call.toolName, call.ms ?? 0)) return;
    call.output = clipMultiline(maskProgressSecrets(text), MAX_OUTPUT_FULL) || undefined;
  }

  /** 中断可能没有对应 end，定格耗时并标明中断，不能继续显示运行中。 */
  abortAll(now = Date.now()): number {
    let count = 0;
    for (const [id, call] of this.calls) {
      if (call.ms !== undefined) continue;
      this.end(id, false, now);
      call.aborted = true;
      count++;
    }
    return count;
  }

  /** 保留全部计数，只有慢调用有明细。未结束的调用按当前时刻判断，结束后以实测为准。 */
  stepDetails(now = Date.now()): ProgressStepDetail[] {
    return Array.from(this.calls.values(), call => {
      const ms = call.ms ?? Math.max(0, now - call.startedAt);
      const args = call.ms === undefined && isSlowCall(call.toolName, ms)
        ? formatToolArgsFull(call.pendingArgs, call.toolName) : call.args ?? "";
      return {
        toolName: call.toolName, ms, args, output: call.output,
        liveOutput: call.ms === undefined ? call.liveOutput : undefined,
        summary: summarizeToolArgs(args, toolDetailLimit(call.toolName)),
        ok: call.ok !== false, running: call.ms === undefined, aborted: call.aborted === true,
      };
    });
  }

  preview(now = Date.now()) {
    const { steps, title } = slowCallReport(this.stepDetails(now));
    return { title, body: renderSlowCalls(steps) };
  }
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** 已经降序排列；极端超限时从尾部裁，避免丢掉最慢的调用或切断 UTF-8 字符。 */
export function trimProgressToBytes(text: string, maxBytes: number): string {
  if (!text || maxBytes <= 0) return "";
  if (byteLength(text) <= maxBytes) return text;
  if (maxBytes < 3) return "";
  const bytes = Buffer.from(text);
  let end = maxBytes - 3;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return `${bytes.toString("utf8", 0, end)}…`;
}
