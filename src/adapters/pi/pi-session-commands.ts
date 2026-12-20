/** 会话管理命令：复用宿主的会话缓存与每条会话对应的串行队列。 */
import { closeSync, existsSync, openSync, readSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { SessionManager, type AgentSession, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { STATE_PATH, writeJson } from "../../feishu/config.ts";
import type { CompactConversationResult, ContextUsage, ConversationStatus } from "../../feishu/runtime.ts";
import { resolveWorkspacePath } from "../../feishu/workspace.ts";
import { parentConversationKey, PiSessionHost } from "./pi-session-host.ts";
import { debugLog } from "../../feishu/debug.ts";
import type { ResumeScope, ResumeSessionPage } from "../../feishu/cards.ts";
import { normalizeThinkingLevels, type ThinkingStatus } from "../../feishu/thinking.ts";

const RESUME_PAGE_SIZE = 10;

export abstract class PiSessionCommands extends PiSessionHost {
  /** 供 /status 使用 */
  getStatus(key: string): ConversationStatus {
    const active = this.activeRuns.get(key);
    return {
      cwd: this.getWorkspace(key),
      hasActiveRun: Boolean(active),
      activeStopped: Boolean(active?.stopped),
    };
  }

  /** 只读当前绑定，不能为了查看草稿调用 getSession()（会在 /new 后创建空会话）。 */
  async getSessionId(key: string): Promise<string | undefined> {
    try {
      const cached = this.sessions.get(key);
      if (cached) {
        const session = await cached;
        return this.sessions.get(key) === cached ? session.sessionId : undefined;
      }
      const file = this.state.sessions[key];
      if (!file || !existsSync(file)) return;
      // 重启后仅查 JSONL 文件头。不解析后续对话，更不能让 SDK 修复或重写损坏的文件。
      const fd = openSync(file, "r");
      try {
        const buffer = Buffer.alloc(64 * 1024);
        const bytes = readSync(fd, buffer, 0, buffer.length, 0);
        const header = JSON.parse(buffer.toString("utf8", 0, bytes).split("\n", 1)[0]);
        return header?.type === "session" && typeof header.id === "string" ? header.id : undefined;
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      debugLog("feishu.pi.session_header_failed", { key, reason: error instanceof Error ? error.name : "unknown" });
      return;
    }
  }

  async getActualModel(key: string) {
    const model = await this.getSelectedModel(key);
    if (!model) return "默认模型";
    return `${model.provider}/${model.id}`;
  }

  /** 当前 Pi 会话的思考强度和该模型可用的档位。 */
  async getThinkingStatus(key: string): Promise<ThinkingStatus> {
    const session = await this.getSession(key);
    return this.getThinkingStatusForSession(session);
  }

  async getContextStatus(key: string): Promise<ContextUsage | null> {
    try {
      const session = await this.getSession(key);
      const anySession = session as any;
      const tokens = anySession.contextTokens ?? anySession.tokenCount ?? null;
      const contextWindow = anySession.contextWindow ?? anySession.model?.contextWindow ?? null;
      const percent = tokens != null && contextWindow ? (Number(tokens) / Number(contextWindow)) * 100 : null;
      return { tokens: tokens != null ? Number(tokens) : null, contextWindow: contextWindow != null ? Number(contextWindow) : null, percent };
    } catch {
      return null;
    }
  }

  /**
   * /compact：用 Pi 原生的 AgentSession.compact 压缩当前会话（不是桥接自拼摘要）。
   *
   * 口径：
   * - 只压 key 自己的会话（sessions 按会话 key 隔离，私聊 key = p2p:发送者）；
   * - 正在生成时**拒绝**：Pi 的 compact 会先 abort 当前轮且永不续跑，
   *   静默掰掉用户正在等的回复比拒绝更糟；与 /resume、/thinking 的 busy 拒绝同口径，
   *   提示用户先 /stop 再压缩；
   * - 排队串行（previousTurn）：不与同一会话的 prompt 轮并发，避免撞上
   *   Pi 的 "Agent is already processing"；入队后再查一次 busy（排队期间可能开跑）；
   * - 失败绝不裸抛：provider 报错文本原样带回，由命令层渲染成可读回执。
   */
  async compactConversation(key: string, customInstructions?: string): Promise<CompactConversationResult> {
    const busyMessage = "当前正在生成回复，/compact 会中止这一轮且不会自动续跑。请等回复完成，或先发送 /stop 再执行 /compact。";
    if (this.activeRuns.has(key)) {
      return { status: "busy", message: busyMessage };
    }
    // 还没有任何会话内容（既无缓存会话也无会话文件）：无可压缩，不创建空会话
    const sessionFile = this.state.sessions[key];
    if (!this.sessions.has(key) && (!sessionFile || !existsSync(sessionFile))) {
      return { status: "no_session", message: "当前还没有会话内容：先发一条消息建立会话，再使用 /compact。" };
    }
    const previous = this.previousTurn(key);
    const next = previous.then(async (): Promise<CompactConversationResult> => {
      // 排队期间可能又有 prompt 开跑：入队后复查，绝不掰掉在跑轮
      if (this.activeRuns.has(key)) {
        return { status: "busy", message: busyMessage };
      }
      try {
        const session = await this.getSession(key);
        const sessionApi = session as any;
        if (typeof sessionApi.compact !== "function") {
          return { status: "failed", message: "当前 Pi 版本不支持会话压缩（缺少 session.compact）。请升级 Pi 后重试。" };
        }
        const instructions = customInstructions?.trim() || undefined;
        debugLog("feishu.compact.start", { key, hasInstructions: Boolean(instructions) });
        const result = await sessionApi.compact(instructions);
        // 压缩会追写会话文件：更新 stat，避免下一条消息误判外部修改而热重载
        this.recordSessionFileStat(key, session.sessionFile);
        const tokensBefore = Number(result?.tokensBefore ?? 0);
        const estimatedTokensAfter = result?.estimatedTokensAfter != null ? Number(result.estimatedTokensAfter) : null;
        debugLog("feishu.compact.done", { key, tokensBefore, estimatedTokensAfter });
        return {
          status: "compacted",
          tokensBefore,
          estimatedTokensAfter,
          ...(instructions ? { instructions } : {}),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        debugLog("feishu.compact.failed", { key, error: message });
        // Pi 的两种「无可压缩」是预期内结局，单独分类，不当 provider 故障报
        if (/nothing to compact/i.test(message)) {
          return { status: "nothing", message: "会话内容还很少，Pi 认为没有可压缩的历史（Nothing to compact）。" };
        }
        if (/already compacted/i.test(message)) {
          return { status: "nothing", message: "刚刚已经压缩过，暂无新的可压缩历史（Already compacted）。" };
        }
        return { status: "failed", message };
      }
    });
    // 队列只关心「上一轮何时结束」：存 void 包装；next 内部已兜住所有异常，不会 reject
    this.queues.set(key, next.then(() => undefined, () => undefined));
    return next;
  }

  async newConversation(key: string, onReply: (text: string) => Promise<void>, { resetModel = false } = {}) {
    const previous = this.previousTurn(key);
    const next = previous.then(async () => {
      await this.disposeSessionAsync(key);
      // 同步写入同一份快照，成功后再替换内存，避免写盘失败时丢掉原绑定。
      const sessions = { ...this.state.sessions };
      const models = { ...this.state.models };
      delete sessions[key];
      if (resetModel) {
        // 话题缺项会重新继承群模型，显式 /new 只记录跟随工作区，不固定某个模型。
        if (parentConversationKey(key)) models[key] = null;
        else delete models[key];
      }
      const state = { ...this.state, sessions, models };
      writeJson(STATE_PATH, state);
      this.state = state;
      await onReply(resetModel
        ? "已新建会话，旧历史已保留。下一条消息将使用当前工作区默认的模型和思考强度。"
        : "已创建新会话。旧会话历史已保留，下一条消息会从新上下文开始。");
    }).catch(async (error) => {
      const message = error instanceof Error ? error.message : String(error);
      debugLog("feishu.pi.new_conversation_failed", { key, resetModel, error: message });
      await onReply(`Pi error: ${message}`);
    });
    this.queues.set(key, next);
    await next;
  }

  async renameConversation(key: string, titleInput: string | undefined, onReply: (text: string) => Promise<void>) {
    const title = (titleInput || "").replace(/\s+/g, " ").trim();
    if (!title) {
      await onReply("用法：/rename <简短任务名>\n例如：/rename 修复登录鉴权超时");
      return;
    }
    if (this.activeRuns.has(key)) {
      await onReply("当前还有进行中的处理，请稍等回复完成或先发送 /stop，再重命名会话。");
      return;
    }

    const previous = this.previousTurn(key);
    const next = previous.then(async () => {
      const hasCached = this.sessions.has(key);
      const sessionPath = this.state.sessions[key];
      if (!hasCached && (!sessionPath || !existsSync(sessionPath))) {
        await onReply("当前还没有活跃的会话记录，请先发送一条消息开始任务后再使用 /rename。");
        return;
      }
      const session = await this.ensureSessionFresh(key);
      session.setSessionName(title);
      this.recordSessionFileStat(key, session.sessionFile);
      await onReply(`已将当前会话重命名为：${title}`);
    }).catch(async (error) => {
      await onReply(`Pi error: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.queues.set(key, next);
    await next;
  }

  async listResumeSessions(key: string, scope: ResumeScope, page: number): Promise<ResumeSessionPage> {
    const sessions = await this.getResumeSessions(key, scope);
    const normalizedPage = Math.max(0, Math.floor(page));
    const total = sessions.length;
    const totalPages = Math.max(1, Math.ceil(total / RESUME_PAGE_SIZE));
    const clampedPage = Math.min(normalizedPage, totalPages - 1);
    const currentSessionPath = this.normalizeSessionPath(this.state.sessions[key]);
    const start = clampedPage * RESUME_PAGE_SIZE;
    const items = sessions.slice(start, start + RESUME_PAGE_SIZE).map((session) => {
      const sessionPath = this.normalizeSessionPath(session.path) || session.path;
      return {
        path: session.path,
        title: session.name?.trim() || summarizeFirstMessage(session.firstMessage),
        subtitle: session.name?.trim()
          ? summarizeFirstMessage(session.firstMessage)
          : `消息数：${session.messageCount}`,
        modifiedLabel: formatModifiedLabel(session.modified),
        workspaceLabel: scope === "all" ? formatWorkspaceLabel(session.cwd) : undefined,
        isCurrent: Boolean(currentSessionPath && sessionPath && currentSessionPath === sessionPath),
      };
    });

    return {
      key,
      workspacePath: this.getWorkspace(key),
      scope,
      page: clampedPage,
      total,
      totalPages,
      items,
    };
  }

  async resumeConversation(key: string, sessionPathInput: string, onReply: (text: string) => Promise<void>) {
    if (this.activeRuns.has(key)) {
      await onReply("当前还有进行中的处理，请先发送 /stop，再切换历史会话。");
      return;
    }

    const previous = this.previousTurn(key);
    const next = previous.then(async () => {
      const sessionPath = this.normalizeExistingSessionPath(sessionPathInput);
      const sessionInfo = await this.findSessionInfo(sessionPath);
      if (!sessionInfo) {
        await onReply("这条历史会话不存在，可能已经被删除。请重新打开 /resume 选择。");
        return;
      }

      const currentPath = this.normalizeSessionPath(this.state.sessions[key]);
      if (currentPath === sessionPath) {
        this.state.workspaces![key] = sessionInfo.cwd || this.getWorkspace(key);
        writeJson(STATE_PATH, this.state);
        this.recordSessionFileStat(key, sessionPath);
        await onReply(`你已经在这个历史会话里了。\n当前工作区：${this.state.workspaces![key]}`);
        return;
      }

      await this.disposeSessionAsync(key);
      this.state.sessions[key] = sessionPath;
      this.state.workspaces![key] = sessionInfo.cwd || this.cwd;
      writeJson(STATE_PATH, this.state);
      this.recordSessionFileStat(key, sessionPath);
      await onReply([
        `已切换到历史会话：${sessionInfo.name?.trim() || summarizeFirstMessage(sessionInfo.firstMessage)}`,
        `工作区：${this.state.workspaces![key]}`,
        "下一条消息会继续接着这个会话往下聊。",
      ].join("\n"));
    }).catch(async (error) => {
      await onReply(`Pi error: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.queues.set(key, next);
    await next;
  }

  async selectModel(key: string, provider: string, modelId: string, onReply: (text: string) => Promise<void>) {
    const previous = this.previousTurn(key);
    const next = previous.then(async () => {
      const modelRuntime = await this.getModelRuntime();
      const model = modelRuntime.getModel(provider, modelId);
      if (!model || !modelRuntime.hasConfiguredAuth(model)) {
        await onReply(`这个模型当前不可用：${provider}/${modelId}。请发送 /model 重新选择。`);
        return;
      }

      const existing = this.state.models?.[key];
      this.state.models![key] = { provider, id: modelId, thinkingLevel: existing?.thinkingLevel };
      writeJson(STATE_PATH, this.state);

      await this.disposeSessionAsync(key);
      await onReply(`已切换到 ${provider}/${modelId}。发送 /new 可恢复工作区默认模型和思考强度。`);
    }).catch(async (error) => {
      await onReply(`Pi error: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.queues.set(key, next);
    await next;
  }

  async selectThinkingLevel(key: string, level: string, onReply: (text: string) => Promise<void>) {
    if (this.activeRuns.has(key)) {
      await onReply("当前正在生成回复，请等待完成后再调整思考强度。");
      return;
    }
    const previous = this.previousTurn(key);
    const next = previous.then(async () => {
      const session = await this.getSession(key);
      const status = this.getThinkingStatusForSession(session);
      if (!status.available) {
        await onReply("无法从 Pi 读取当前模型可用的 thinking levels，未做任何修改。请稍后重试。");
        return;
      }
      if (!status.availableLevels.includes(level)) {
        await onReply(`Pi 当前模型不支持 thinking level \`${level}\`。请重新发送 /thinking 选择。`);
        return;
      }

      const sessionApi = session as any;
      if (typeof sessionApi.setThinkingLevel !== "function") {
        await onReply("当前 Pi 版本不支持从飞书调整思考强度。请升级 Pi 后重试。");
        return;
      }
      sessionApi.setThinkingLevel(level);
      const existing = this.state.models?.[key];
      if (existing) {
        this.state.models![key] = { ...existing, thinkingLevel: level };
        writeJson(STATE_PATH, this.state);
      }
      const effective = this.getThinkingStatusForSession(session).currentLevel || level;
      await onReply(`Thinking level set to: ${effective}`);
    }).catch(async (error) => {
      await onReply(`Pi error: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.queues.set(key, next);
    await next;
  }

  async switchWorkspace(key: string, workspaceInput: string | undefined, onReply: (text: string) => Promise<void>) {
    if (!workspaceInput) {
      const current = this.getWorkspace(key);
      await onReply([
        `当前工作区：${current}`,
        "用法：/workspace /绝对路径",
        "也支持：/workspace ~/your/project",
      ].join("\n"));
      return;
    }

    const previous = this.previousTurn(key);
    const next = previous.then(async () => {
      const workspace = resolveWorkspacePath(workspaceInput);
      await this.disposeSessionAsync(key);
      delete this.state.sessions[key];
      this.state.workspaces![key] = workspace;
      writeJson(STATE_PATH, this.state);
      await onReply(`已切换到工作区：${workspace}\n下一条消息会在这个目录里创建新的 Pi 会话。`);
    }).catch(async (error) => {
      await onReply(error instanceof Error ? error.message : `Pi error: ${String(error)}`);
    });
    this.queues.set(key, next);
    await next;
  }

  private getThinkingStatusForSession(session: AgentSession): ThinkingStatus {
    const sessionApi = session as any;
    const currentLevel = typeof sessionApi.thinkingLevel === "string" && sessionApi.thinkingLevel.trim()
      ? sessionApi.thinkingLevel
      : undefined;
    if (typeof sessionApi.getAvailableThinkingLevels !== "function") {
      return { currentLevel, availableLevels: [], available: false };
    }
    try {
      return {
        currentLevel,
        availableLevels: normalizeThinkingLevels(sessionApi.getAvailableThinkingLevels()),
        available: true,
      };
    } catch {
      return { currentLevel, availableLevels: [], available: false };
    }
  }

  private async getResumeSessions(key: string, scope: ResumeScope) {
    const base = scope === "all"
      ? await SessionManager.listAll()
      : await SessionManager.list(this.getWorkspace(key));
    return [...base].sort((a, b) => toTimeMs(b.modified) - toTimeMs(a.modified));
  }

  private async findSessionInfo(sessionPath: string): Promise<SessionInfo | undefined> {
    const currentWorkspace = this.getWorkspaceFromSessionFile(sessionPath);
    const localSessions = currentWorkspace ? await SessionManager.list(currentWorkspace) : [];
    const normalizedTarget = this.normalizeSessionPath(sessionPath);
    const fromLocal = localSessions.find((item) => this.normalizeSessionPath(item.path) === normalizedTarget);
    if (fromLocal) return fromLocal;
    const allSessions = await SessionManager.listAll();
    return allSessions.find((item) => this.normalizeSessionPath(item.path) === normalizedTarget);
  }

  private getWorkspaceFromSessionFile(sessionPath: string) {
    try {
      return SessionManager.open(sessionPath).getCwd();
    } catch {
      return undefined;
    }
  }

  private normalizeExistingSessionPath(path: string) {
    if (!path || !existsSync(path)) {
      throw new Error("历史会话不存在，可能已经被删除。");
    }
    return realpathSync(path);
  }

  private normalizeSessionPath(path: string | undefined) {
    if (!path) return undefined;
    try {
      return existsSync(path) ? realpathSync(path) : path;
    } catch {
      return path;
    }
  }
}

export function summarizeFirstMessage(text: string) {
  const stripped = (text || "")
    .replace(/^\[飞书提出人\][^\r\n]*(?:\r?\n)+/, "")
    .replace(/^\[飞书提出人\][^\r\n]*$/, "");
  const normalized = stripped.replace(/\s+/g, " ").trim();
  if (!normalized) return "未命名会话";
  return normalized.length > 36 ? `${normalized.slice(0, 35)}...` : normalized;
}

function formatModifiedLabel(value: Date | string) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "未知";
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

function formatWorkspaceLabel(cwd: string) {
  if (!cwd) return "(unknown)";
  return `${basename(cwd)} · ${cwd}`;
}

function toTimeMs(value: Date | string) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}
