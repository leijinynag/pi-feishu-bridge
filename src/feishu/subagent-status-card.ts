/**
 * 一个会话只有一个写者。一批从第一次派发开始，到前台调用、后台 run 和工作流都结束为止。
 * 批次边界和峰值在收事件时确定，不等飞书返回消息 ID；网络操作按顺序消费各自的批次。
 */
import { randomUUID } from "node:crypto";
import { CARD_UPDATE_INTERVAL_MS } from "./card-update-policy.ts";
import { debugLog } from "./debug.ts";
import { registerLiveCard, unregisterLiveCard, type LiveCardSink } from "./live-cards.ts";
import {
  countRunning, describeSubagentStatus, hasSubagentWork, renderSubagentStatusCard,
  type SubagentStatusView, type SubagentSummary,
} from "./subagent-status.ts";

export type SubagentStatusCardOps = {
  openCard: (card: object) => Promise<string | undefined>;
  updateCard: (messageId: string, card: object) => Promise<void>;
  isEnabled?: () => boolean;
  log?: (event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  throttleMs?: number;
};

type Batch = {
  view: SubagentStatusView;
  peak: number;
  lowerBound: boolean;
  failed: boolean;
  trackingGap: boolean;
  messageId?: string;
  lastRendered?: string;
  nextPushAt: number;
  timer?: ReturnType<typeof setTimeout>;
  queued: boolean;
  retries: number;
};

export class SubagentStatusCardController implements LiveCardSink {
  readonly runId = randomUUID();
  private readonly ops: SubagentStatusCardOps;
  private readonly now: () => number;
  private readonly log: NonNullable<SubagentStatusCardOps["log"]>;
  private readonly throttleMs: number;
  private batch?: Batch;
  private queue = Promise.resolve();
  private disposed = false;
  private closed = false;

  constructor(ops: SubagentStatusCardOps) {
    this.ops = ops;
    this.now = ops.now ?? Date.now;
    this.log = ops.log ?? debugLog;
    this.throttleMs = ops.throttleMs ?? CARD_UPDATE_INTERVAL_MS;
  }

  get cardMessageId() { return this.batch?.messageId; }
  get phase() { return this.batch?.messageId ? "live" : this.closed ? "closed" : "idle"; }

  /** 等待已经入队的网络动作，不推进节流时钟。 */
  flush(): Promise<void> { return this.queue; }

  /** 新一轮只继承仍在执行的批次，不回放上一轮的结束状态。 */
  get activeSummary(): SubagentSummary | undefined {
    if (this.batch) return describeSubagentStatus(this.batch.view, { phase: "active" });
  }

  /** 主卡同步拿到与独立卡相同的批次快照，不等开卡回包，也不受网络节流影响。 */
  setView(view: SubagentStatusView): SubagentSummary | undefined {
    if (this.disposed) return;
    let batch = this.batch;
    if (!batch && !hasSubagentWork(view)) return;
    if (this.ops.isEnabled?.() === false) {
      return batch ? this.close(batch, "interrupted") : undefined;
    }
    if (!batch) {
      batch = {
        view, peak: 0, lowerBound: false, failed: false, trackingGap: false,
        nextPushAt: 0, queued: false, retries: 0,
      };
      this.batch = batch;
      this.closed = false;
      // 开卡请求也需要纳入退出收尾，不能等飞书回包才登记。
      registerLiveCard(this);
    }
    // 一路失联之后，其余分支的正常结束不能证明整批都完成。仍显示已知人数和峰值下限。
    batch.trackingGap ||= Boolean(view.unavailable);
    batch.view = batch.trackingGap ? { ...view, truncated: true } : view;
    batch.peak = Math.max(batch.peak, countRunning(view));
    batch.lowerBound ||= batch.trackingGap || Boolean(view.truncated && hasSubagentWork(view));
    batch.failed ||= view.hasFailure;
    if (!hasSubagentWork(view)) {
      return this.close(batch, batch.trackingGap ? "interrupted" : "done");
    }
    this.schedule(batch);
    return this.activeSummary;
  }

  /** 主回复与人数卡独立，轮次切换不冻结；结束时仅校准最后一帧。 */
  afterTurn(view: SubagentStatusView): void { this.setView(view); }

  private enqueue(task: () => Promise<void>) {
    this.queue = this.queue.then(task).catch(error => {
      this.log("feishu.subagent.card_task_error", { key: this.runId, error: String(error) });
    });
  }

  private later(batch: Batch, delay: number) {
    if (batch.timer || batch !== this.batch) return;
    batch.timer = setTimeout(() => {
      batch.timer = undefined;
      if (batch === this.batch) this.schedule(batch);
    }, delay);
    batch.timer.unref?.();
  }

  private schedule(batch: Batch) {
    if (batch.queued) return;
    const delay = batch.nextPushAt - this.now();
    if (delay > 0) {
      this.later(batch, delay);
      return;
    }
    batch.queued = true;
    const first = batch.view;
    this.enqueue(async () => {
      batch.queued = false;
      if (batch.messageId && batch !== this.batch) return;
      // 极短任务可能已经进入终态：仍以首帧开卡，排在后面的 close 负责原地收尾。
      const view = batch === this.batch ? batch.view : first;
      const card = renderSubagentStatusCard(view, { phase: "active" });
      const rendered = JSON.stringify(card);
      if (rendered === batch.lastRendered) return;
      const remaining = batch.nextPushAt - this.now();
      if (remaining > 0) return this.later(batch, remaining);
      const opening = !batch.messageId;
      try {
        if (batch.messageId) await this.ops.updateCard(batch.messageId, card);
        else {
          batch.messageId = await this.ops.openCard(card);
          if (!batch.messageId) throw new Error("飞书未返回消息 ID");
        }
        batch.lastRendered = rendered;
        batch.retries = 0;
        // 派发首卡也算一帧；窗口内只攒最新人数，峰值仍逐事件统计，终态不走这里。
        batch.nextPushAt = this.now() + this.throttleMs;
        this.log(opening ? "feishu.subagent.card_opened" : "feishu.subagent.card_updated", {
          key: this.runId, messageId: batch.messageId, running: countRunning(view), queued: view.activeCount - countRunning(view),
        });
      } catch (error) {
        this.log(opening ? "feishu.subagent.card_open_error" : "feishu.subagent.card_update_error", {
          key: this.runId, messageId: batch.messageId, error: String(error),
        });
        // 不阻断模型。没有后续事件时也补一次；持续失败时只允许新状态触发限速重试。
        batch.nextPushAt = this.now() + this.throttleMs;
        if (batch.retries++ === 0) this.later(batch, Math.max(1000, this.throttleMs));
      }
    });
  }

  private close(batch: Batch, phase: "done" | "interrupted" | "restart") {
    this.batch = undefined;
    this.closed = true;
    if (batch.timer) clearTimeout(batch.timer);
    const view = { ...batch.view, hasFailure: batch.failed };
    const options = { phase, peak: batch.peak, lowerBound: batch.lowerBound };
    this.enqueue(async () => {
      try {
        if (!batch.messageId) return;
        const card = renderSubagentStatusCard(view, options);
        // 终态更新是幂等的；重试仍写同一消息，不另发通知。
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            await this.ops.updateCard(batch.messageId, card);
            this.log("feishu.subagent.card_finished", { key: this.runId, messageId: batch.messageId, phase, peak: batch.peak });
            break;
          } catch (error) {
            this.log("feishu.subagent.card_finish_error", { key: this.runId, messageId: batch.messageId, attempt, error: String(error) });
          }
        }
      } finally {
        if (!this.batch) unregisterLiveCard(this);
      }
    });
    return describeSubagentStatus(view, options);
  }

  /** 重启或会话替换不等于任务已完成。仍需等在途开卡拿到 ID。 */
  finish(_status: "done" | "failed" | "stopped", _note?: string): Promise<void> {
    this.stop("restart");
    return this.flush();
  }

  dispose(): void { this.stop("interrupted"); }

  private stop(phase: "interrupted" | "restart") {
    this.disposed = true;
    if (this.batch) this.close(this.batch, phase);
  }
}
