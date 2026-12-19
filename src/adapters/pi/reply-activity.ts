/** 只跟随当前主回复，独立人数卡跨轮的生命周期仍由会话宿主管理。 */
import type { SubagentSummary } from "../../feishu/subagent-status.ts";

const clock = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

type ToolOptions = { async?: boolean; validate?: boolean; nonBlocking?: boolean };
type ActivityEvent = {
  type: string;
  toolCallId?: string;
  toolName?: string;
  args?: ToolOptions & { args?: ToolOptions };
};

/** 仅记工具身份、阻塞方式和真实活动时间，绝不拼接任务、工具入参或子代理输出。 */
export class ReplyActivity {
  private readonly steps = new Set<string>();
  private readonly waits = new Set<string>();
  private lastActivity = Date.now();
  private agents?: SubagentSummary;

  constructor(active?: SubagentSummary) {
    this.agents = active;
  }

  /** 仅由真实增量、工具事件和子代理状态变化驱动；定时刷新本身不算活动。 */
  touch() {
    this.lastActivity = Date.now();
  }

  setAgents(summary: SubagentSummary) {
    this.agents = summary;
    this.touch();
  }

  observe(event: ActivityEvent, hidden: boolean) {
    if (event.type === "agent_settled") {
      this.waits.clear();
      return;
    }
    const id = event.toolCallId;
    if (!id) return;
    this.touch();
    if (event.type === "tool_execution_end") {
      this.waits.delete(id);
      return;
    }
    if (event.type !== "tool_execution_start") return;
    // 与执行过程共用计数口径：不计单独分流的派发、等待，重报不累加。
    if (!hidden) this.steps.add(id);
    const { toolName } = event;
    // 老版本 subagent 多包一层 args；工作流的 args 则是脚本入参，不代表阻塞方式。
    const args = toolName === "subagent" ? event.args?.args ?? event.args : event.args;
    const blocking = toolName === "subagent_wait" && args?.nonBlocking !== true;
    const foreground = (toolName === "subagent" || toolName === "subagent_workflow")
      && args?.async === false && !args.validate;
    if (blocking || foreground) this.waits.add(id);
  }

  render(): string {
    const summary = this.agents;
    const waiting = this.waits.size > 0 && (!summary || summary.phase === "active");
    const main = waiting ? "⏳ 主会话等待子代理返回"
      : summary?.phase === "done" ? "🧠 主会话继续执行" : "🧠 主会话执行中";
    const agents = !summary ? (waiting ? "🤖 子代理状态同步中" : "🤖 子代理未派发")
      : summary.phase === "active" ? summary.title : `${summary.title} · ${summary.body}`;
    const activity = `已执行 ${this.steps.size} 步 · 最近活动 ${clock.format(this.lastActivity)}`;
    return `${main}${summary || waiting ? "\n" : " · "}${agents}\n<font color='grey'>${activity}</font>`;
  }
}
