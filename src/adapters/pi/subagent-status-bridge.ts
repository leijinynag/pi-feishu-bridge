/**
 * 飞书会话级的 pi-subagents 状态监视器。
 *
 * 数据通道：
 * 1. 主通道：FeishuUiContext.setWidget("subagent-async", ["PI_SUBAGENT_ASYNC_JSON:..."]) 推送的
 *    RPC 模式 widget 快照（官方 Host inspection protocol）。每个飞书会话有独立 eventBus/loader，
 *    所以不同会话的状态天然隔离。
 * 2. 兜底：同一 eventBus 上的 pi-subagents in-process RPC（`subagents:rpc:v1:*`），在 ready 时播种、
 *    快照断流超时后按一次 status（带超时与在途合并）。
 * 3. jobs-changed 等只触发合并补读；前台调用由 SDK 事件与 task:subagent:lifecycle 补齐。
 *
 * 所有回调带 disposed 守卫；异常只 debugLog，不向调用方抛。
 */
import { randomUUID } from "node:crypto";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import { debugLog } from "../../feishu/debug.ts";
import { SubagentDispatches } from "./subagent-dispatch.ts";
import {
  countRunning,
  hasSubagentWork,
  liveNode,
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
  private background: SubagentStatusView = EMPTY_VIEW;
  private readonly dispatches = new SubagentDispatches();
  private readonly awaiting = new Map<string, ReturnType<typeof setTimeout>>();
  private widgetRevision = 0;
  private refreshPending = false;
  private cancelRequest?: () => void;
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
    this.listen("task:subagent:lifecycle", payload => {
      if (this.disposed) return;
      const change = this.dispatches.lifecycle(payload);
      if (change) this.publish("foreground", change.failed);
    });
    for (const event of BRIDGE_EVENTS) {
      this.listen(event, payload => {
        if (event === "subagent:async-complete") {
          const data = payload as { runId?: string; id?: string; success?: boolean };
          if (this.resolveHandoff(data?.runId ?? data?.id)) this.publish(event, data.success === false);
        }
        this.scheduleRefresh();
      });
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

  /** 前台工具在 widget 之前就能告知派发。后台工具的 end 仅表示收到回执，不是子代理已结束。 */
  handleSessionEvent(event: Record<string, unknown>): void {
    if (this.disposed) return;
    const change = this.dispatches.handle(event);
    if (!change) return;
    const id = change.asyncId;
    if (id && !this.snapshot?.runs.some(run => run.id === id) && !this.awaiting.has(id)) {
      // 异步回执比首帧先到：暂留这一批，等快照接手。断流时只能报告未知，不能宣称成功。
      const timer = setTimeout(() => {
        if (!this.resolveHandoff(id)) return;
        this.log("feishu.subagent.handoff_timeout", { key: this.key });
        this.publish("handoff-timeout", false, true);
      }, STALE_AFTER_MS);
      timer.unref?.();
      this.awaiting.set(id, timer);
      this.scheduleRefresh();
    }
    this.publish(String(event.type), change.failed);
  }

  private resolveHandoff(id?: string): boolean {
    if (!id || !this.awaiting.has(id)) return false;
    clearTimeout(this.awaiting.get(id));
    return this.awaiting.delete(id);
  }

  private scheduleRefresh() {
    if (this.disposed || this.refreshTimer || !this.ready || !this.capabilities.status) return;
    if (this.rpcInFlight) {
      this.refreshPending = true;
      return;
    }
    const delay = Math.max(REFRESH_DEBOUNCE_MS, this.lastRpcAt + RPC_MIN_INTERVAL_MS - this.now());
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      this.requestStatus("event");
    }, delay);
    this.refreshTimer.unref?.();
  }

  private requestStatus(reason: string) {
    if (this.disposed || !this.bus || !this.ready || !this.capabilities.status || this.rpcInFlight) return;
    const now = this.now();
    if (reason !== "ready" && now - this.lastRpcAt < RPC_MIN_INTERVAL_MS) return;
    this.rpcInFlight = true;
    this.lastRpcAt = now;
    const revision = this.widgetRevision;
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
      this.cancelRequest = undefined;
      this.rpcInFlight = false;
      if (this.disposed) return;
      if (this.refreshPending) {
        this.refreshPending = false;
        this.scheduleRefresh();
      }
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
      if (revision === this.widgetRevision) this.applyStatusData(envelope.data, reason);
    };
    try {
      this.cancelRequest = () => finish(undefined);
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

  private applyStatusData(data: unknown, reason: string) {
    if (this.disposed || !data || typeof data !== "object") return;
    const payload = data as { asyncSnapshot?: unknown; fleet?: unknown };
    const snapshot = parseSubagentSnapshot(payload.asyncSnapshot);
    if (snapshot) {
      this.lastSnapshotAt = this.now();
      this.applySnapshot(snapshot, `rpc-snapshot:${reason}`);
      return;
    }
    const fallback = snapshotFromFleet(payload.fleet);
    if (fallback && (!this.snapshot || !this.capabilities.asyncStatusSnapshot)) {
      this.lastSnapshotAt = this.now();
      this.applySnapshot(fallback, `rpc-fleet:${reason}`);
    }
  }

  private applySnapshot(snapshot: SubagentSnapshot, source: string) {
    if (this.disposed) return;
    // 同一毫秒内的 widget 也必须胜过已经在途的 RPC；不能用墙钟比较先后。
    if (source.startsWith("widget")) this.widgetRevision++;
    const previous = new Set((this.snapshot?.runs ?? []).filter(liveNode).map(run => run.id));
    for (const run of snapshot.runs) {
      if (this.resolveHandoff(run.id)) previous.add(run.id);
    }
    this.snapshot = snapshot;
    this.lastSnapshotAt = this.now();
    const { hasFailure, ...background } = summarizeSubagentSnapshot(snapshot, previous);
    // 失败属于当前批次的一次事件，不能随缓存带进下一次前台调用。
    this.background = { ...background, hasFailure: false };
    this.publish(source, hasFailure);
  }

  private publish(source: string, failed = false, unavailable = false) {
    if (this.disposed) return;
    const view = this.dispatches.merge(this.background);
    view.hasFailure = failed;
    view.unavailable = unavailable;
    if (this.awaiting.size) view.coordinating = true;
    this.view = view;
    this.syncStaleTimer();
    const signature = JSON.stringify([view.active.map(entry => [entry.id, entry.state]),
      view.coordinating, view.requested, view.truncated, failed, unavailable]);
    if (signature === this.lastViewSignature) return;
    this.lastViewSignature = signature;
    const running = countRunning(view);
    this.log("feishu.subagent.view_changed", {
      key: this.key, source, running, queued: view.activeCount - running, coordinating: view.coordinating,
    });
    try {
      this.onView?.(view, this.snapshot, source);
    } catch (error) {
      this.log("feishu.subagent.on_view_error", {
        key: this.key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 快照断流兜底：只有存在活跃子任务时才开 5s 检查，且 10s 没有新快照才补一次 RPC status */
  private syncStaleTimer() {
    if (hasSubagentWork(this.background) || this.awaiting.size) {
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
    this.cancelRequest?.();
    for (const timer of this.awaiting.values()) clearTimeout(timer);
    this.awaiting.clear();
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
