/**
 * 「🤖 后台子任务」状态卡控制器（纯状态机，不直接碰飞书 SDK）。
 *
 * 生命周期（单写者）：
 * - 父轮结束后仍有活跃子任务 → `afterTurn(view)` 开卡，之后随监视器更新原地刷新；
 * - 用户发来新消息进入新一轮 → `beforeTurn()` 把状态卡翻成「已转入当前回复」并冻结，
 *   避免与当前回复卡（顶部横幅）同时刷新；
 * - 新一轮结束仍有子任务 → `afterTurn` 解冻恢复更新；
 * - 活跃子任务清空 → 翻成「已结束」并停更，注销 live-cards；
 * - daemon 退出 → 实现 LiveCardSink，由退出收尾翻成「桥接已重启，状态未知」。
 */
import { randomUUID } from "node:crypto";
import { debugLog } from "./debug.ts";
import { registerLiveCard, unregisterLiveCard, type LiveCardSink } from "./live-cards.ts";
import {
  renderSubagentStatusCard,
  type SubagentStatusView,
} from "./subagent-status.ts";

const EMPTY_VIEW: SubagentStatusView = { active: [], activeCount: 0, totalRuns: 0, hasFailure: false };
const DEFAULT_THROTTLE_MS = 2_000;

export type SubagentStatusCardOps = {
  openCard: (card: object) => Promise<string | undefined>;
  updateCard: (messageId: string, card: object) => Promise<void>;
  isEnabled?: () => boolean;
  log?: (event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  throttleMs?: number;
};

type CardState = "idle" | "live" | "frozen" | "closed";

export class SubagentStatusCardController implements LiveCardSink {
  readonly runId = randomUUID();
  private readonly ops: SubagentStatusCardOps;
  private readonly now: () => number;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly throttleMs: number;
  private state: CardState = "idle";
  private view: SubagentStatusView = EMPTY_VIEW;
  private messageId: string | undefined;
  private lastRendered = "";
  private lastPushAt = 0;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;
  private opening = false;

  constructor(ops: SubagentStatusCardOps) {
    this.ops = ops;
    this.now = ops.now ?? (() => Date.now());
    this.log = ops.log ?? debugLog;
    this.throttleMs = ops.throttleMs ?? DEFAULT_THROTTLE_MS;
  }

  get cardMessageId(): string | undefined {
    return this.messageId;
  }

  get phase(): CardState {
    return this.state;
  }

  /** 等待已排队的异步卡片操作（供单测与收尾使用） */
  flush(): Promise<void> {
    return this.queue;
  }

  private enabled(): boolean {
    try {
      return this.ops.isEnabled ? this.ops.isEnabled() : true;
    } catch {
      return true;
    }
  }

  /** 监视器推送最新视图（只在卡片处于 live 时刷新） */
  setView(view: SubagentStatusView): void {
    if (this.disposed) return;
    this.view = view;
    if (this.state === "live") {
      if (view.activeCount === 0) this.enqueue(() => this.finalize(view));
      else this.enqueue(() => this.pushIfNeeded(false));
    }
  }

  /** 用户发来新消息 / 新一轮开始前调用：冻结状态卡，避免多张卡同时写同一个子任务 */
  beforeTurn(): void {
    if (this.disposed || this.state !== "live" || !this.messageId) return;
    this.state = "frozen";
    this.enqueue(() => this.pushFrozen());
  }

  /** 一轮结束后调用：还有活跃子任务就开卡/恢复更新，否则收尾 */
  afterTurn(view: SubagentStatusView): void {
    if (this.disposed) return;
    this.view = view;
    if (!this.enabled()) {
      if (this.messageId && this.state !== "closed") this.enqueue(() => this.finalize(view));
      return;
    }
    if (view.activeCount > 0) {
      if (this.state === "idle" || this.state === "closed") {
        this.enqueue(() => this.openLive(view));
        return;
      }
      if (this.state === "frozen") {
        this.state = "live";
        this.enqueue(() => this.pushIfNeeded(true));
      }
      return;
    }
    if (this.state === "live" || this.state === "frozen") this.enqueue(() => this.finalize(view));
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((error) => {
      this.log("feishu.subagent.card_task_error", {
        key: this.runId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async openLive(view: SubagentStatusView): Promise<void> {
    if (this.disposed || this.opening || this.messageId) return;
    this.opening = true;
    try {
      const card = renderSubagentStatusCard(view, { phase: "active", now: this.now() });
      const messageId = await this.ops.openCard(card);
      if (this.disposed) return;
      if (!messageId) {
        this.log("feishu.subagent.card_open_failed", { key: this.runId });
        this.state = "idle";
        return;
      }
      this.messageId = messageId;
      this.state = "live";
      this.lastRendered = JSON.stringify(card);
      this.lastPushAt = this.now();
      registerLiveCard(this);
      this.log("feishu.subagent.card_opened", {
        key: this.runId,
        messageId,
        active: view.activeCount,
      });
    } catch (error) {
      this.state = "idle";
      this.log("feishu.subagent.card_open_error", {
        key: this.runId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.opening = false;
    }
  }

  private async pushIfNeeded(force: boolean): Promise<void> {
    if (this.disposed || this.state !== "live" || !this.messageId) return;
    if (!this.enabled()) return;
    const now = this.now();
    if (!force && now - this.lastPushAt < this.throttleMs) return;
    const card = renderSubagentStatusCard(this.view, { phase: "active", now });
    const rendered = JSON.stringify(card);
    if (!force && rendered === this.lastRendered) return;
    const messageId = this.messageId;
    try {
      await this.ops.updateCard(messageId, card);
      if (this.disposed) return;
      this.lastRendered = rendered;
      this.lastPushAt = now;
      this.log("feishu.subagent.card_updated", {
        key: this.runId,
        messageId,
        active: this.view.activeCount,
      });
    } catch (error) {
      this.log("feishu.subagent.card_update_error", {
        key: this.runId,
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async pushFrozen(): Promise<void> {
    if (this.disposed || !this.messageId) return;
    const card = renderSubagentStatusCard(this.view, { phase: "frozen", now: this.now() });
    const messageId = this.messageId;
    try {
      await this.ops.updateCard(messageId, card);
      this.lastRendered = JSON.stringify(card);
      this.lastPushAt = this.now();
      this.log("feishu.subagent.card_frozen", { key: this.runId, messageId });
    } catch (error) {
      this.log("feishu.subagent.card_freeze_error", {
        key: this.runId,
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async finalize(view: SubagentStatusView): Promise<void> {
    if (this.disposed) return;
    const messageId = this.messageId;
    unregisterLiveCard(this);
    if (messageId) {
      const card = renderSubagentStatusCard(view, { phase: "done", now: this.now() });
      try {
        await this.ops.updateCard(messageId, card);
        this.log("feishu.subagent.card_finished", {
          key: this.runId,
          messageId,
          hasFailure: view.hasFailure,
        });
      } catch (error) {
        this.log("feishu.subagent.card_finish_error", {
          key: this.runId,
          messageId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.messageId = undefined;
    this.state = "closed";
    this.lastRendered = "";
  }

  /** LiveCardSink：进程退出时由 live-cards.finishLiveCards 调用，把卡片翻成明确终态 */
  async finish(_status: "done" | "failed" | "stopped", note?: string): Promise<void> {
    const messageId = this.messageId;
    unregisterLiveCard(this);
    this.messageId = undefined;
    this.state = "closed";
    if (!messageId) return;
    const card = {
      config: { wide_screen_mode: true, update_multi: true },
      header: { template: "grey", title: { tag: "plain_text", content: "🤖 后台子任务（桥接已重启）" } },
      elements: [
        {
          tag: "div",
          text: { tag: "lark_md", content: note || "桥接已重启，后台子任务状态未知，请重新打开会话查看。" },
        },
      ],
    };
    try {
      await this.ops.updateCard(messageId, card);
    } catch (error) {
      this.log("feishu.subagent.card_exit_update_error", {
        key: this.runId,
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    unregisterLiveCard(this);
    this.messageId = undefined;
    this.state = "closed";
  }
}
