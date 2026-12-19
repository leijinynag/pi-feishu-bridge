/** 会话内的派发与前台子代理。只提取身份和状态，不解析脚本、任务、聊天文本或工具输出。 */
import { stepSlot, uniqueSubagents, type SubagentStatusEntry, type SubagentStatusView } from "../../feishu/subagent-status.ts";

type Fields = Record<string, unknown>;
type Call = { requested?: number; rows: SubagentStatusEntry[]; runId?: string };
type Change = { failed?: boolean; asyncId?: string };
const LAUNCH = new Set(["subagent", "subagent_workflow", "subagent_resume"]);
const FAILED = new Set(["failed", "stopped", "aborted", "rejected", "partial"]);

function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function requested(tool: string, raw: unknown): number | undefined {
  const outer = fields(raw);
  const args = tool === "subagent" && outer.args ? fields(outer.args) : outer;
  if (args.validate === true || (args.action && args.action !== "resume")) return undefined;
  if (tool !== "subagent") return 0;
  for (const list of [args.tasks, args.parallel, args.agents]) {
    if (Array.isArray(list) && list.length) return list.length;
  }
  if (args.agent) return 1;
  return args.workflow || args.chain || args.action === "resume" ? 0 : undefined;
}

/** 上游 progress 是完整的当次投影。index 在同一 run 内稳定，数组位置和角色名都不稳定。 */
function applyProgress(call: Call, details: Fields, toolId: string): Change {
  const flow = fields(details.workflowChildren);
  const parent = text(flow.workflowRunId) ?? text(details.runId) ?? toolId;
  call.runId = parent;
  const workflow = Array.isArray(flow.children);
  const source = workflow ? flow.children : Array.isArray(details.progress) && details.progress.length
    ? details.progress : details.results;
  if (!Array.isArray(source)) return {};
  const rows: SubagentStatusEntry[] = [];
  let failed = false;
  for (const raw of source) {
    const row = fields(raw);
    const progress = fields(row.progress);
    let state = text(row.state ?? row.status ?? progress.status);
    // 前台工作流 trace 在真正 launch 之前就写 running，此时只有 childId，没有启动信息。
    if (workflow && state === "running" && !row.runId && !row.agent && !row.activity) state = "pending";
    if (!state) continue;
    if (FAILED.has(state)) failed = true;
    if (!["running", "queued", "pending"].includes(state)) continue;
    const index = row.index ?? progress.index;
    const key = text(row.childId ?? row.workflowKey) ?? (typeof index === "number" ? `step:${index}` : undefined);
    const single = !workflow && details.mode === "single";
    if (!single && !key) continue;
    const slot = single ? undefined : stepSlot(parent, key!);
    rows.push({ id: text(row.runId) ?? slot ?? parent, slot, agent: "subagent", state: state === "pending" ? "queued" : state });
  }
  call.rows = rows;
  call.requested = undefined;
  return { failed };
}

export class SubagentDispatches {
  private readonly calls = new Map<string, Call>();
  private readonly live = new Map<string, SubagentStatusEntry>();

  handle(event: Fields): Change | undefined {
    if (event.type === "agent_settled") return this.settle();
    const tool = text(event.toolName);
    const id = text(event.toolCallId);
    if (!tool || !id || !LAUNCH.has(tool)) return;
    if (event.type === "tool_execution_start") {
      const count = requested(tool, event.args);
      if (count === undefined) return;
      this.calls.set(id, { requested: count, rows: [] });
      return {};
    }
    const call = this.calls.get(id);
    if (!call) return;
    if (event.type === "tool_execution_update") return applyProgress(call, fields(fields(event.partialResult).details), id);
    if (event.type !== "tool_execution_end") return;
    this.calls.delete(id);
    const result = fields(event.result);
    const details = fields(result.details);
    const results = Array.isArray(details.results) ? details.results.map(fields) : [];
    const detached = results.some(row => row.detached === true);
    const failed = Boolean(event.isError || result.isError || details.startFailed || details.stopped || details.timedOut
      || results.some(row => !row.detached && (row.interrupted || row.stopped || row.timedOut || Number(row.exitCode) > 0)));
    const asyncId = text(details.asyncId) ?? (details.background ? text(details.runId) : undefined);
    // 同步调用结束时清掉该 run 的残留；分离到后台时以快照或生命周期终态为准。
    const runId = text(details.runId) ?? call.runId;
    if (runId && !asyncId && !detached) this.live.delete(runId);
    return { failed, asyncId: failed ? undefined : asyncId };
  }

  lifecycle(payload: unknown): Change | undefined {
    const data = fields(payload);
    const id = text(data.id);
    const parent = text(data.parentWorkflowRunId);
    const key = text(data.workflowKey);
    const slot = parent && key ? stepSlot(parent, key) : undefined;
    if (!id || data.mode !== "foreground") return;
    if (data.status === "started") {
      this.live.set(id, { id, slot, agent: "subagent", state: "running" });
      return {};
    }
    if (!["completed", "failed", "aborted"].includes(String(data.status))) return;
    if (!this.live.delete(id)) return;
    for (const call of this.calls.values()) {
      call.rows = call.rows.filter(row => row.id !== id && (!slot || row.slot !== slot));
    }
    return { failed: data.status !== "completed" };
  }

  /** 中断不保证每个 tool 都有 end。保留独立的生命周期记录（分离的子代理可晚于父轮结束）。 */
  settle(): Change | undefined {
    if (!this.calls.size) return;
    this.calls.clear();
    return { failed: true };
  }

  merge(background: SubagentStatusView): SubagentStatusView {
    const calls = [...this.calls.values()];
    const active = uniqueSubagents([
      ...this.live.values(), ...background.active, ...calls.flatMap(call => call.rows),
    ]);
    return {
      ...background, active, activeCount: active.length,
      coordinating: background.coordinating || calls.length > 0,
      requested: calls.reduce((sum, call) => sum + (call.requested ?? 0), 0),
    };
  }
}
