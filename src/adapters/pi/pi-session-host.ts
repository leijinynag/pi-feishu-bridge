/** 每个飞书会话独立加载 Pi、管理模型及订阅；会话替换时一起释放。 */
import { existsSync, statSync } from "node:fs";
import * as PiSdk from "@earendil-works/pi-coding-agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { FeishuBridgeRuntime } from "../../feishu/bridge-runtime.ts";
import { CHILD_SESSION_ENV, ensureRoot, loadConfig, readJson, STATE_PATH, writeJson } from "../../feishu/config.ts";
import { debugLog } from "../../feishu/debug.ts";
import { ExternalCardController, type ExternalCardOpener } from "../../feishu/external-card.ts";
import { FEISHU_SYSTEM_PROMPT_APPEND } from "./feishu-system-prompt.ts";
import type { FeishuState } from "../../feishu/types.ts";
import type { FeishuUiNotifyPayload } from "../../feishu/ui-notify.ts";
import { ensureWorkspaceExists, resolveWorkspacePathOrFallback } from "../../feishu/workspace.ts";
import { createFeishuUiContext } from "./feishu-ui-context.ts";
import { hasSubagentWork, type SubagentStatusView } from "../../feishu/subagent-status.ts";
import { SubagentStatusCardController } from "../../feishu/subagent-status-card.ts";
import { SubagentStatusMonitor } from "./subagent-status-bridge.ts";
import { externalOutput, invalidateTurns } from "./turn-output.ts";
import { watchSessionBus } from "./pi-mcp-status.ts";
import type { ConversationTimeouts, NewSessionNameResolver, RuntimeModel } from "../../feishu/runtime.ts";
import { PiSessionTools, type ActiveRun } from "./pi-session-tools.ts";
import {
  createModelRuntimeAdapter,
  extractAssistantTextDelta,
  extractLastAssistantText,
  handlePiMessageEnd,
  toRuntimeModel,
  type ModelRuntimeAdapter,
} from "./pi-session-sdk.ts";

/**
 * 话题会话 key 的父级（群主会话）key：`group:<chat>:thread:<id>` → `group:<chat>`。
 * 非话题 key（群主会话 / p2p）返回 undefined。
 */
export function parentConversationKey(key: string): string | undefined {
  const idx = key.indexOf(":thread:");
  return idx > 0 ? key.slice(0, idx) : undefined;
}

export abstract class PiSessionHost extends PiSessionTools {
  abstract pushUiNotify(payload: FeishuUiNotifyPayload | string): void;
  protected readonly sessions = new Map<string, Promise<AgentSession>>();
  private readonly sessionFileStats = new Map<string, { mtimeMs: number; size: number }>();
  protected readonly queues = new Map<string, Promise<void>>();
  private modelRuntimePromise: Promise<ModelRuntimeAdapter> | undefined;
  private newSessionNameResolver?: NewSessionNameResolver;
  protected state: FeishuState;
  protected readonly cwd: string;
  protected readonly bridge?: FeishuBridgeRuntime;
  protected readonly timeouts: ConversationTimeouts;
  /**
   * 外部唤醒轮的兜底卡能力，由适配器注入（需要飞书连接与路由）。
   * 异步子 agent 完成 / 后台任务回传会唤醒会话再跑一轮，那一轮没有 prompt 调用方，
   * 没有这个能力时它的输出会被静默丢弃，用户收不到任何通知。
   */
  private externalCardOpener?: ExternalCardOpener;
  /** 外部唤醒轮的轮次追踪与卡片驱动（纯逻辑，可单测；开卡动作走上面注入的能力） */
  protected readonly externalCards = new ExternalCardController(() => this.externalCardOpener, { log: debugLog });
  /** 会话级 pi-subagents 状态监视器与独立人数卡控制器 */
  protected readonly subagentMonitors = new Map<string, SubagentStatusMonitor>();
  protected readonly subagentCards = new Map<string, SubagentStatusCardController>();
  private readonly sessionBuses = new Map<string, ReturnType<typeof watchSessionBus>>();
  private subagentCardOps?: {
    openCard: (key: string, card: object) => Promise<string | undefined>;
    updateCard: (messageId: string, card: object) => Promise<void>;
  };

  setNewSessionNameResolver(resolver: NewSessionNameResolver) {
    this.newSessionNameResolver = resolver;
  }

  /** 由适配器注入「外部唤醒轮」的开卡能力：异步子 agent 跑完后把结果推成一张流式卡片 */
  setExternalCardOpener(opener: ExternalCardOpener) {
    this.externalCardOpener = opener;
  }

  /** 由适配器注入独立人数卡的发送/更新能力（飞书连接就绪后调用） */
  setSubagentStatusCardOps(ops: {
    openCard: (key: string, card: object) => Promise<string | undefined>;
    updateCard: (messageId: string, card: object) => Promise<void>;
  }) {
    this.subagentCardOps = ops;
    for (const [key, monitor] of this.subagentMonitors) this.onSubagentView(key, monitor.getView());
  }

  protected independentSubagentCard(): boolean {
    return Boolean(this.subagentCardOps) && loadConfig()?.subagentStatusCard !== "off";
  }

  private onSubagentView(key: string, view: SubagentStatusView) {
    if (!hasSubagentWork(view) && !this.subagentCards.has(key)) return;
    const summary = this.ensureSubagentCard(key)?.setView(view);
    if (summary) this.activeRuns.get(key)?.activity?.setAgents(summary);
  }

  /** 派发和等待只通知状态栏，不把任务详情交给原卡的工具清单。 */
  private forwardSessionEvent(key: string, monitor: SubagentStatusMonitor, event: any, status?: ActiveRun["status"]) {
    if (this.subagentMonitors.get(key) !== monitor) return;
    if (event.type === "agent_settled" || event.type?.startsWith("tool_execution_")) {
      monitor.handleSessionEvent(event);
      const activity = this.activeRuns.get(key)?.activity;
      const hidden = ["subagent", "subagent_workflow", "subagent_resume", "subagent_wait"].includes(event.toolName)
        && (Boolean(activity) || this.independentSubagentCard());
      activity?.observe(event, hidden);
      if (hidden) return;
    }
    status?.updateFromEvent(event);
  }

  private ensureSubagentCard(key: string): SubagentStatusCardController | undefined {
    if (!this.subagentCardOps) return undefined;
    let controller = this.subagentCards.get(key);
    if (!controller) {
      const ops = this.subagentCardOps;
      controller = new SubagentStatusCardController({
        openCard: (card) => ops.openCard(key, card),
        updateCard: (messageId, card) => ops.updateCard(messageId, card),
        isEnabled: () => this.independentSubagentCard(),
        log: debugLog,
      });
      this.subagentCards.set(key, controller);
    }
    return controller;
  }

  protected afterSubagentTurn(key: string) {
    const monitor = this.subagentMonitors.get(key);
    if (!monitor) return;
    // 中断或旧版 SDK 可能没有 agent_settled；未结束的后台任务仍由快照接管。
    monitor.handleSessionEvent({ type: "agent_settled" });
    this.subagentCards.get(key)?.afterTurn(monitor.getView());
  }

  /** 集中清理某会话的 session / eventBus / monitor / 状态卡控制器 */
  private disposeSubagentSession(key: string) {
    this.subagentMonitors.get(key)?.dispose();
    this.subagentMonitors.delete(key);
    this.subagentCards.get(key)?.dispose();
    this.subagentCards.delete(key);
    const bus = this.sessionBuses.get(key);
    this.sessionBuses.delete(key);
    try {
      bus?.clear?.();
    } catch {}
  }

  protected async disposeSessionAsync(key: string) {
    const cached = this.sessions.get(key);
    if (cached) {
      try {
        (await cached).dispose();
      } catch {}
    }
    this.sessions.delete(key);
    this.disposeSubagentSession(key);
    this.sessionFileStats.delete(key);
  }

  constructor(
    cwd: string,
    bridge?: FeishuBridgeRuntime,
    timeouts: ConversationTimeouts = {},
  ) {
    super();
    this.cwd = cwd;
    this.bridge = bridge;
    this.timeouts = timeouts;
    ensureRoot();
    this.state = readJson<FeishuState>(STATE_PATH, { sessions: {} });
    this.state.sessions ||= {};
    this.state.models ||= {};
    this.state.workspaces ||= {};
  }

  getMcpStatus(key: string) {
    return this.sessionBuses.get(key)?.mcpStatus();
  }

  /**
   * 会话工作区。存的是绝对路径（`/workspace` 或恢复历史会话时的 cwd）。
   *
   * 目录已经不在了（特性分支 worktree 被清理、需求目录搬家）时以主工作区为准：
   * 清掉失效绑定并回落到 daemon 默认 cwd，否则 `createSession` 会直接抛「工作区不存在」。
   * 用户随时可以再发 `/workspace <新路径>` 指回去。
   */
  getWorkspace(key: string) {
    const stored = this.state.workspaces?.[key];
    const { path, stale } = resolveWorkspacePathOrFallback(stored, this.cwd);
    if (!stale) return path;
    delete this.state.workspaces![key];
    try {
      writeJson(STATE_PATH, this.state);
    } catch {
      // 落盘失败不影响本次回落，下次进来再试
    }
    debugLog("feishu.workspace.stale_fallback", { key, missing: stored, fallback: path });
    return path;
  }

  async getAvailableModels(): Promise<RuntimeModel[]> {
    const modelRuntime = await this.getModelRuntime();
    const available = await modelRuntime.getAvailable();
    return [...available]
      .map(toRuntimeModel)
      .sort((a, b) => {
        const providerCmp = a.provider.localeCompare(b.provider);
        if (providerCmp !== 0) return providerCmp;
        return a.id.localeCompare(b.id);
      });
  }

  async getSelectedModel(key: string): Promise<RuntimeModel | undefined> {
    const native = await this.getSelectedNativeModel(key);
    return native ? toRuntimeModel(native) : undefined;
  }

  /** 解析某个 key 明确生效的模型：覆盖表 → 该 key 已加载会话的实际模型。不回落默认。 */
  private async resolveExplicitModel(key: string) {
    const modelRuntime = await this.getModelRuntime();
    const selected = this.state.models?.[key];
    if (selected) {
      const model = modelRuntime.getModel(selected.provider, selected.id);
      if (model && modelRuntime.hasConfiguredAuth(model)) return model;
    }
    const cached = this.sessions.get(key);
    if (cached) {
      return (await cached).model;
    }
    return undefined;
  }

  /**
   * 话题会话（引用回复产生的 `:thread:` key）继承所在群主会话的模型。
   * 群里用 /model 切过模型后，引用消息新开的话题会话不会再回落到默认模型
   * （2026-12-16 黄智样：BD 群话题回复变成 deepseek）。
   */
  private async resolveInheritedModel(key: string) {
    // 用户在话题里主动 /new 后，预览和实际建会话都跳过群模型。
    if (this.state.models?.[key] === null) return undefined;
    const parentKey = parentConversationKey(key);
    if (!parentKey) return undefined;
    return this.resolveExplicitModel(parentKey);
  }

  /** 内部使用的原生 Pi 模型（不跨出本适配器）。 */
  private async getSelectedNativeModel(key: string) {
    const modelRuntime = await this.getModelRuntime();
    const own = await this.resolveExplicitModel(key);
    if (own) return own;
    // 话题会话没有自己的模型设置时，继承群主会话的模型，再回落设置默认
    const inherited = await this.resolveInheritedModel(key);
    if (inherited) return inherited;
    // 与 createAgentSession 一样，按当前会话绑定的工作区读取最新设置，不缓存启动目录的默认值。
    const settings = SettingsManager.create(this.getWorkspace(key), getAgentDir());
    for (const { scope } of settings.drainErrors()) {
      debugLog("feishu.pi.model_settings_read_failed", { key, scope });
    }
    const provider = settings.getDefaultProvider();
    const modelId = settings.getDefaultModel();
    if (provider && modelId) {
      const defaultModel = modelRuntime.getModel(provider, modelId);
      if (defaultModel && modelRuntime.hasConfiguredAuth(defaultModel)) {
        return defaultModel;
      }
    }
    const available = await this.getAvailableModels();
    const first = available[0];
    return first ? modelRuntime.getModel(first.provider, first.id) : undefined;
  }

  protected getModelRuntime() {
    this.modelRuntimePromise ||= createModelRuntimeAdapter();
    return this.modelRuntimePromise;
  }

  resetMemory() {
    for (const session of this.sessions.values()) {
      void session.then((s) => s.dispose()).catch(() => undefined);
    }
    const keys = new Set([
      ...this.sessions.keys(),
      ...this.subagentMonitors.keys(),
      ...this.subagentCards.keys(),
      ...this.sessionBuses.keys(),
    ]);
    for (const key of keys) this.disposeSubagentSession(key);
    this.sessions.clear();
    this.sessionFileStats.clear();
    this.queues.clear();
    // 上一代在跑的轮次一律作废：只清 sessions/queues 的话，队列一空新轮立刻开跑，
    // 撞上的就是旧轮还占着的槽（现象：0.0s 就报「已被占用」）。
    this.activeRuns.clear();
    this.activeRunsBySession.clear();
    invalidateTurns("bridge reset");
    // 内存里还挂着的选择题：卡片 ID 只在内存（没有持久化），重置时当场刷成「已结束」；
    // 进程重启后留下的那张「等你选择」卡片无法再定位到消息 ID，故这层覆盖不到重启（见 docs/turn-preemption.md）。
    void this.cancelAllPendingAsks("桥接已重置，这张提问卡片失效");
    this.state = { sessions: {}, models: {}, workspaces: {} };
  }

  protected recordSessionFileStat(key: string, sessionFile?: string) {
    const filePath = sessionFile || this.state.sessions[key];
    if (!filePath) {
      this.sessionFileStats.delete(key);
      return;
    }
    try {
      if (existsSync(filePath)) {
        const stat = statSync(filePath);
        this.sessionFileStats.set(key, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
      }
    } catch {}
  }

  protected async ensureSessionFresh(key: string): Promise<AgentSession> {
    const cachedPromise = this.sessions.get(key);
    if (!cachedPromise) {
      return this.getSession(key);
    }
    const sessionFile = this.state.sessions[key];
    const recorded = this.sessionFileStats.get(key);
    if (sessionFile && existsSync(sessionFile)) {
      try {
        const currentStat = statSync(sessionFile);
        const isModified = recorded
          ? currentStat.mtimeMs > recorded.mtimeMs || currentStat.size !== recorded.size
          : false;
        if (isModified) {
          debugLog("feishu.pi.session_hot_reload", {
            key,
            sessionFile,
            recordedMtime: recorded?.mtimeMs,
            currentMtime: currentStat.mtimeMs,
            recordedSize: recorded?.size,
            currentSize: currentStat.size,
          });
          await this.disposeSessionAsync(key);
          const refreshed = this.createSession(key);
          this.sessions.set(key, refreshed);
          return refreshed;
        }
        if (!recorded) {
          this.sessionFileStats.set(key, {
            mtimeMs: currentStat.mtimeMs,
            size: currentStat.size,
          });
        }
      } catch {}
    }
    return cachedPromise;
  }

  protected getSession(key: string): Promise<AgentSession> {
    const cached = this.sessions.get(key);
    if (cached) return cached;
    const created = this.createSession(key);
    this.sessions.set(key, created);
    return created;
  }

  protected previousTurn(key: string) {
    // Keep a conversation serial for as long as Pi needs. A bridge-side queue
    // timeout can start a second turn while the first is still streaming.
    return this.queues.get(key) || Promise.resolve();
  }

  private async createSession(key: string): Promise<AgentSession> {
    const workspaceCwd = this.getWorkspace(key);
    ensureWorkspaceExists(workspaceCwd);
    const existingFile = this.state.sessions[key];
    const selected = this.state.models?.[key];
    const modelRuntime = await this.getModelRuntime();
    // 话题会话没有自己的模型设置时继承群主会话的模型（与 getSelectedNativeModel 同口径）
    const model = selected
      ? modelRuntime.getModel(selected.provider, selected.id)
      : await this.resolveInheritedModel(key);
    const restoring = existingFile && existsSync(existingFile);
    const sessionManager = restoring
      ? SessionManager.open(existingFile, undefined, workspaceCwd)
      : SessionManager.create(workspaceCwd);
    // 只认新建分支；历史会话即使从未命名，也不补写元数据。
    const newHeader = restoring ? undefined : sessionManager.getHeader();

    // 每个飞书会话独立的 eventBus，供同一 loader 内的子代理和 MCP 共享。
    const eventBus = PiSdk.createEventBus?.();
    this.subagentMonitors.get(key)?.dispose();
    const monitor = new SubagentStatusMonitor({
      key,
      bus: eventBus,
      onView: (view) => this.onSubagentView(key, view),
      log: debugLog,
    });
    this.subagentMonitors.set(key, monitor);
    let session!: AgentSession;
    try {
    const loader = new DefaultResourceLoader({
      cwd: workspaceCwd,
      agentDir: getAgentDir(),
      eventBus,
      systemPromptOverride: (base) =>
        base?.trim()
          ? `${base}\n\n${FEISHU_SYSTEM_PROMPT_APPEND}`
          : FEISHU_SYSTEM_PROMPT_APPEND,
    });

    if (eventBus) this.sessionBuses.set(key, watchSessionBus(eventBus, loader));
    const previousChildEnv = process.env[CHILD_SESSION_ENV];
    process.env[CHILD_SESSION_ENV] = "1";
    try {
      await loader.reload();
    } finally {
      if (previousChildEnv === undefined) delete process.env[CHILD_SESSION_ENV];
      else process.env[CHILD_SESSION_ENV] = previousChildEnv;
    }

    const created = await createAgentSession({
      cwd: workspaceCwd,
      agentDir: getAgentDir(),
      ...modelRuntime.sessionOptions,
      model,
      sessionManager,
      resourceLoader: loader,
      // 选择题卡片工具只在飞书会话里有意义，故按会话注入而不是扩展注册
      customTools: [
        this.buildAskTool(key),
        ...this.buildLearnApprovalTools(key),
        this.buildStageNotifyTool(key),
      ],
    } as any);
    session = created.session;

    // 诊断日志：确认自定义工具确实注入到了这个会话。
    // 用于定位「插话 / resume 之后工具从工具表消失」到底是桥接没注入，还是 pi 侧在中断轮次后不再暴露。
    debugLog("feishu.tools_injected", {
      key,
      sessionId: session.sessionId,
      tools: ["feishu_ask", "feishu_learn_approval_submit", "feishu_learn_approval_status"],
    });

    // 注入飞书 UI 上下文：扩展的 ctx.ui.select/input/confirm 渲染成飞书卡片（而非 noOp）。
    // mode 必须为 "rpc"，提问类扩展（rpiv-ask-user-question）据此走对话框原语而非 TUI。
    await session.bindExtensions({
      uiContext: createFeishuUiContext({
        sessionKey: key,
        askUser: (askKey, questions) => this.askUser(askKey, questions),
        pushUiNotify: (text) => this.pushUiNotify(text),
        onWidget: (widgetKey, content) => monitor.handleWidget(widgetKey, content),
      }),
      mode: "rpc",
    });
    } catch (error) {
      if (this.subagentMonitors.get(key) === monitor) this.disposeSubagentSession(key);
      else monitor.dispose();
      throw error;
    }
    if (newHeader && this.newSessionNameResolver && !session.sessionName) {
      try {
        const name = await this.newSessionNameResolver(key, newHeader.timestamp);
        // 查询期间扩展可能已切换会话或命名，已有名称始终优先。
        if (name && session.sessionId === newHeader.id && !session.sessionName) {
          session.setSessionName(name);
        }
      } catch (error) {
        debugLog("feishu.pi.session_name_failed", {
          sessionId: newHeader.id, error: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    this.bridge?.attachSession(key, session.sessionId);
    // 会话级长期订阅：保证 text_delta 在 prompt 期间一定能收到
    const background = externalOutput(session.sessionId, workspaceCwd);
    session.subscribe((event: any) => {
      const run = this.activeRuns.get(key);
      this.forwardSessionEvent(key, monitor, event, run?.status);
      const delta = extractAssistantTextDelta(event);
      if (delta && run && !run.stopped) {
        run.activity?.touch();
        // 优先 onDelta（与 prompt 绑定）；否则直接 append 到 status 卡
        if (run.onDelta) run.onDelta(delta);
        else if (run.status && typeof (run.status as any).append === "function") {
          (run.status as any).append(delta);
        }
      } else if (delta && !run && !background.held()) {
        this.externalCards.observeDelta(key, delta);
      }
      if (!run) {
        if (event.type === "agent_start") {
          background.begin();
          this.externalCards.begin(key, "agent_start");
        }
        if (event.type === "agent_end" || event.type === "agent_settled") {
          void this.externalCards.end(key, () => extractLastAssistantText(session), background.end());
        }
      }
      if (event.type === "message_end") {
        handlePiMessageEnd(this.bridge, session.sessionId, key, event.message);
      }
    });

    const desiredThinkingLevel = this.state.models?.[key]?.thinkingLevel;
    if (desiredThinkingLevel && typeof (session as any).setThinkingLevel === "function") {
      try {
        (session as any).setThinkingLevel(desiredThinkingLevel);
      } catch {}
    }

    if (session.sessionFile && this.state.sessions[key] !== session.sessionFile) {
      this.state.sessions[key] = session.sessionFile;
      writeJson(STATE_PATH, this.state);
    }
    this.recordSessionFileStat(key, session.sessionFile);
    return session;
  }
}
