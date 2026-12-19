/**
 * 飞书会话级的 pi-subagents 状态监视器。
 *
 * 数据通道：
 * 1. 主通道：FeishuUiContext.setWidget("subagent-async", ["PI_SUBAGENT_ASYNC_JSON:..."]) 推送的
 *    RPC 模式 widget 快照（官方 Host inspection protocol）。每个飞书会话有独立 eventBus/loader，
 *    所以不同会话的状态天然隔离。
 * 2. 兜底：同一 eventBus 上的 pi-subagents in-process RPC（`subagents:rpc:v1:*`），在 ready 时播种、
 *    快照断流超时后按一次 status（带超时与在途合并）。
 * 3. 事件 `subagent:jobs-changed` 等只作为「该重读了」的提示，不作为状态增量。
 *
 * 所有回调带 disposed 守卫；异常只 debugLog，不向调用方抛。
 */
import { randomUUID } from "node:crypto";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import { debugLog } from "../../feishu/debug.ts";
import {
  parseSubagentSnapshot,
  parseSubagentWidgetContent,
  snapshotFromFleet,
  summarizeSubagentSnapshot,
  type SubagentSnapshot,
  type SubagentStatusView,
} from "../../feishu/subagent-status.ts";

const RPC_READY_EVENT = "subagents:rpc:v1:ready";
const RPC_REQUEST_EVENT = "subagents:rpc:v1:request";
const RPC_REPLY_PREFIX = "subagents:rpc:v1:reply:";
const BRIDGE_EVENTS = [
  "subagent:jobs-changed",
  "subagent:async-started",
  "subagent:async-complete",
  "subagent:child-status",
  "subagent:process-terminal",
] as const;

const REFRESH_DEBOUNCE_MS = 250;
const RPC_TIMEOUT_MS = 1_000;
const RPC_MIN_INTERVAL_MS = 1_000;
const STALE_AFTER_MS = 10_000;
const STALE_CHECK_MS = 5_000;

export type SubagentStatusMonitorOptions = {
  key: string;
  bus?: EventBus;
  onView?: (view: SubagentStatusView, snapshot: SubagentSnapshot | undefined, source: string) => void;
  now?: () => number;
  log?: (event: string, data?: Record<string, unknown>) => void;
};

const EMPTY_VIEW: SubagentStatusView = { active: [], activeCount: 0, totalRuns: 0, hasFailure: false };

export class SubagentStatusMonitor {
  readonly key: string;
  private readonly bus?: EventBus;
  private readonly onView?: SubagentStatusMonitorOptions["onView"];
  private readonly now: () => number;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly disposers: Array<() => void> = [];
  private disposed = false;
  private snapshot: SubagentSnapshot | undefined;
  private view: SubagentStatusView = EMPTY_VIEW;
  private lastViewSignature = "";
  private lastWidgetAt = 0;
  private lastSnapshotAt = 0;
  private lastRpcAt = 0;
  private rpcInFlight = false;
  private ready = false;
  private capabilities: Record<string, unknown> = {};
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private staleTimer?: ReturnType<typeof setInterval>;

  constructor(options: SubagentStatusMonitorOptions) {
    this.key = options.key;
    this.bus = options.bus;
    this.onView = options.onView;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? debugLog;
    if (this.bus) this.bindBus();
  }

  getView(): SubagentStatusView {
    return this.view;
  }

  getSnapshot(): SubagentSnapshot | undefined {
    return this.snapshot;
  }

  /** 这个会话是否具备 pi-subagents RPC（ready 已到）；仅用于测试与诊断 */
  isReady(): boolean {
    return this.ready;
  }

  private bindBus() {
    const bus = this.bus;
    if (!bus) return;
    this.listen(RPC_READY_EVENT, (payload) => this.handleReady(payload));
    for (const event of BRIDGE_EVENTS) {
      this.listen(event, () => this.scheduleRefresh());
    }
  }

  private listen(event: string, handler: (payload: unknown) => void) {
    if (!this.bus) return;
    try {
      const off = this.bus.on(event, handler);
      if (typeof off === "function") this.disposers.push(off);
    } catch (error) {
      this.log("feishu.subagent.listen_error", {
        key: this.key,
        event,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleReady(payload: unknown) {
    if (this.disposed) return;
    const data = payload as { capabilities?: Record<string, unknown> } | undefined;
    this.ready = true;
    this.capabilities = data?.capabilities ?? {};
    this.log("feishu.subagent.ready", {
      key: this.key,
      hasStatus: Boolean(this.capabilities.status),
      fleetStatus: Boolean(this.capabilities.fleetStatus),
      asyncStatusSnapshot: Boolean(this.capabilities.asyncStatusSnapshot),
      statusProjection: this.capabilities.statusProjection,
    });
    this.requestStatus("ready");
  }

  /** FeishuUiContext.setWidget 转发进来：只认 `subagent-async` 与字符串数组载荷 */
  handleWidget(key: string, content: unknown): void {
    if (this.disposed) return;
    const parsed = parseSubagentWidgetContent(key, content);
    if (parsed === undefined) return;
    if (parsed === "empty") {
      this.lastWidgetAt = this.now();
      this.applySnapshot({ kind: "pi-subagents.async-status-snapshot", version: 1, runs: [] }, "widget-empty");
      return;
    }
    this.lastWidgetAt = this.now();
    this.applySnapshot(parsed, "widget");
  }

  private scheduleRefresh() {
    if (this.disposed || this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      this.requestStatus("event");
    }, REFRESH_DEBOUNCE_MS);
    this.refreshTimer.unref?.();
  }

  private requestStatus(reason: string) {
    if (this.disposed || !this.bus || !this.ready || !this.capabilities.status || this.rpcInFlight) return;
    const now = this.now();
    if (reason !== "ready" && now - this.lastRpcAt < RPC_MIN_INTERVAL_MS) return;
    this.rpcInFlight = true;
    this.lastRpcAt = now;
    const requestedAt = now;
    const requestId = `feishu-subagents-${randomUUID()}`;
    const replyEvent = `${RPC_REPLY_PREFIX}${requestId}`;
    let settled = false;
    let offReply: void | (() => void);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (reply: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        if (typeof offReply === "function") offReply();
      } catch {}
      this.rpcInFlight = false;
      if (this.disposed) return;
      if (!reply || typeof reply !== "object") {
        this.log("feishu.subagent.rpc_timeout", { key: this.key, reason });
        return;
      }
      const envelope = reply as { success?: boolean; data?: unknown; error?: { code?: string; message?: string } };
      if (!envelope.success) {
        this.log("feishu.subagent.rpc_error", {
          key: this.key,
          reason,
          code: envelope.error?.code,
          message: envelope.error?.message,
        });
        return;
      }
      this.applyStatusData(envelope.data, requestedAt, reason);
    };
    try {
      offReply = this.bus.on(replyEvent, (reply) => finish(reply));
      timer = setTimeout(() => finish(undefined), RPC_TIMEOUT_MS);
      timer.unref?.();
      this.bus.emit(RPC_REQUEST_EVENT, {
        version: 1,
        requestId,
        method: "status",
        params: {},
        source: { extension: "pi-feishu-bridge" },
      });
    } catch (error) {
      finish(undefined);
      this.log("feishu.subagent.rpc_emit_error", {
        key: this.key,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private applyStatusData(data: unknown, requestedAt: number, reason: string) {
    if (this.disposed || !data || typeof data !== "object") return;
    // widget 推送比这次 RPC 更新：不要用旧 RPC 覆盖新快照
    if (this.snapshot && this.lastWidgetAt > requestedAt) return;
    const payload = data as { asyncSnapshot?: unknown; fleet?: unknown };
    const snapshot = parseSubagentSnapshot(payload.asyncSnapshot);
    if (snapshot) {
      this.lastSnapshotAt = this.now();
      this.applySnapshot(snapshot, `rpc-snapshot:${reason}`);
      return;
    }
    const fallback = snapshotFromFleet(payload.fleet);
    if (fallback && this.view.activeCount === 0) {
      this.lastSnapshotAt = this.now();
      this.applySnapshot(fallback, `rpc-fleet:${reason}`);
    }
  }

  private applySnapshot(snapshot: SubagentSnapshot, source: string) {
    if (this.disposed) return;
    this.snapshot = snapshot;
    this.lastSnapshotAt = this.now();
    const view = summarizeSubagentSnapshot(snapshot);
    this.view = view;
    const signature = JSON.stringify(view.active.map((entry) => [entry.id, entry.state, entry.activity ?? ""]));
    if (signature !== this.lastViewSignature) {
      this.lastViewSignature = signature;
      this.log("feishu.subagent.view_changed", {
        key: this.key,
        source,
        active: view.activeCount,
        entries: view.active.slice(0, 5).map((entry) => `${entry.agent}:${entry.state}:${entry.activity ?? ""}`),
      });
    }
    this.syncStaleTimer();
    try {
      this.onView?.(view, snapshot, source);
    } catch (error) {
      this.log("feishu.subagent.on_view_error", {
        key: this.key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 快照断流兜底：只有存在活跃子任务时才开 5s 检查，且 10s 没有新快照才补一次 RPC status */
  private syncStaleTimer() {
    if (this.view.activeCount > 0) {
      if (this.staleTimer) return;
      this.staleTimer = setInterval(() => {
        if (this.disposed) return;
        const now = this.now();
        const lastSeen = Math.max(this.lastWidgetAt, this.lastSnapshotAt);
        if (now - lastSeen >= STALE_AFTER_MS) this.requestStatus("stale");
      }, STALE_CHECK_MS);
      this.staleTimer.unref?.();
      return;
    }
    if (this.staleTimer) {
      clearInterval(this.staleTimer);
      this.staleTimer = undefined;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    if (this.staleTimer) clearInterval(this.staleTimer);
    this.staleTimer = undefined;
    for (const off of this.disposers.splice(0)) {
      try {
        off();
      } catch {}
    }
  }
}
