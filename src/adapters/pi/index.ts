import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CHILD_SESSION_ENV, loadConfig, PI_SOURCE, setRuntimeSource } from "../../feishu/config.ts";
import { debugLog } from "../../feishu/debug.ts";
import { FeishuBridgeRuntime } from "../../feishu/bridge-runtime.ts";
import { FeishuBridgeStore } from "../../feishu/bridge-store.ts";
import { FeishuDelivery } from "../../feishu/delivery.ts";
import { acquireGatewayLock, readGatewayOwner, type GatewayLockHandle } from "../../feishu/gateway-lock.ts";
import { isForeignWorkspace, readOwnerWorkspace, writeOwnerWorkspace } from "../../feishu/instance.ts";
import { instanceNameFromDir, listInstances, readInstanceConfig } from "../../feishu/instances.ts";
import { migrateCollections } from "../../feishu/collection-migrate.ts";
import { poolRootOf } from "../../feishu/requirement-pool.ts";
import { BotUnavailableError, FeishuTransport } from "../../feishu/transport.ts";
import { resolveInProcessStatus } from "../../feishu/ws-status.ts";
import { withBackoffRetry } from "../../feishu/retry.ts";
import type { FeishuConfig, FeishuStatus } from "../../feishu/types.ts";
import { createCardActionHandler } from "../../feishu/card-actions.ts";
import { finishLiveCards, installExitFlush } from "../../feishu/live-cards.ts";
import { electExtensionLeader } from "../../feishu/process-guard.ts";
import { PiConversationRuntime, handlePiMessageEnd } from "./PiConversationRuntime.ts";
import { ackRestartIfPending } from "../../feishu/restart.ts";
import { hideFeishuConfigTools, registerFeishuConfigTools } from "./pi-config-tools.ts";
import { createPiDaemon, terminateLauncherParent } from "./pi-daemon.ts";
import { registerFeishuCommand } from "./pi-feishu-command.ts";
import { createFeishuServices } from "./pi-feishu-services.ts";

export { reapDetachedDaemonProcesses } from "./pi-daemon.ts";

/**
 * Pi Runtime 适配器的扩展入口（薄 PI bootstrap）：
 * 只保留 Pi 相关的启动/命令/daemon/工具注册逻辑，
 * 其余飞书逻辑全部在 src/feishu 公共层。
 *
 * @param options.extensionPath 当前扩展入口文件路径（daemon 用 -e 重新加载它）。
 */
export default function createPiFeishuExtension(pi: ExtensionAPI, options?: { extensionPath?: string }) {
  const extensionEntry = options?.extensionPath || fileURLToPath(import.meta.url);
  // 启动重试的退避序列：4 次重试、累计约 15s。刻意压在网关锁 stale 阈值（30s）以内，
  // 这样重试期间不需要额外心跳也不会被别的实例抢走锁。
  const START_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
  // Pi 进程使用 Pi 自己的配置/状态/记录文件（默认即 Pi，显式声明便于维护）
  setRuntimeSource(PI_SOURCE);
  if (process.env[CHILD_SESSION_ENV] === "1") {
    return;
  }
  // pi-subagents 子进程（PI_SUBAGENT_CHILD=1）：从飞书 daemon 会话派发时会继承
  // PI_FEISHU_DAEMON=1，若走下方 daemon 自启分支会抢单例失败后 process.exit(0)，
  // 把整个子会话打死（评审等子任务根本没跑）。子进程不参与桥接：
  // 清掉继承的 daemon flag（防 restart/stop 分支误判、防再传给孙进程）并直接返回。
  if (process.env.PI_SUBAGENT_CHILD === "1") {
    delete process.env.PI_FEISHU_DAEMON;
    return;
  }

  // 作用域隔离：插件在全局 `~/.pi/agent/npm` 与工作区 `.pi/npm` 可以各装一份，两份都留着。
  // Pi 会按两个解析路径各加载一次，本进程只需其中一份初始化：
  // 工作区副本优先（版本不旧于全局时），全局副本在工作区内自动让位；同作用域内先到先得。
  // 否则两份会各 spawn 一个 daemon、互相把对方写的网关锁判成 busy 后 `process.exit(0)`，
  // autoStart 拉起一个死一个（2026-11-21 事故）。让位是静默的，只留 debug 日志。
  const election = electExtensionLeader(extensionEntry);
  if (!election.leader) {
    debugLog("feishu.extension.copy_deferred", {
      entry: extensionEntry,
      scope: election.scope,
      reason: election.reason,
      activeEntry: "activeEntry" in election ? election.activeEntry : undefined,
    });
    return;
  }
  debugLog("feishu.extension.copy_active", { entry: extensionEntry, scope: election.scope, reason: election.reason });

  // 进程被 kill（重启桥接）时，把在册的「回复中」卡片翻成「已停止」并写明原因。
  // 少了这一步，飞书侧会永久停在「正在回复…」（2026-10-14 事故）。
  installExitFlush();

  // 模型可读写白名单配置（热更新 + 落盘）
  registerFeishuConfigTools(pi);

  // 注意：不要在这里调用 hideFeishuConfigTools(pi)。getActiveTools()/setActiveTools()
  // 是会话级 API，在扩展加载期（session_start 之前）调用会抛错，导致后续
  // /feishu 命令注册等逻辑全部不执行。隐藏逻辑统一放在 session_start 里。

  let transport: FeishuTransport | undefined;
  let gatewayLock: GatewayLockHandle | undefined;
  const bridgeStore = new FeishuBridgeStore();
  const delivery = new FeishuDelivery(() => transport);
  const bridge = new FeishuBridgeRuntime(bridgeStore, delivery);
  const initialConfig = loadConfig();
  const conversations = new PiConversationRuntime(process.cwd(), bridge, {
    promptNotifySec: initialConfig?.promptNotifySec,
    promptTimeoutSec: initialConfig?.promptTimeoutSec,
  });
  const { scheduler, scheduleService, approvalService, setupService, searchService, messageHandler } =
    createFeishuServices(pi, extensionEntry, conversations, bridgeStore, () => transport);

  const STATUS_KEY = "feishu-connection";
  const STATUS_REFRESH_MS = 2_000;
  let uiRef: { setStatus?: (key: string, text: string | undefined) => void } | undefined;
  let lastStatusText: string | undefined;
  /** 裸开保护：本目录不是全局配置所属工作区时，记下 owner 的 cwd（用于状态栏与启动提示）。 */
  let foreignWorkspaceOwner: string | undefined;
  let statusRefreshTimer: NodeJS.Timeout | undefined;
  const buildTag = process.env.FEISHU_EXT_DEV === "1" ? " [DEV]" : "";

  function setStatusText(text: string | undefined) {
    if (lastStatusText === text) return;
    lastStatusText = text;
    uiRef?.setStatus?.(STATUS_KEY, text);
  }

  function updateStatus(status: FeishuStatus) {
    const cfg = loadConfig();
    const brand = cfg?.domain === "lark" ? "Lark" : "Feishu";
    setStatusText(statusText(brand, status));
  }

  function currentGatewayOwner() {
    return readGatewayOwner(loadConfig()?.appId);
  }
  
  function withBuildTag(text: string) {
    return `${text}${buildTag}`;
  }

  function statusText(brand: "Feishu" | "Lark", status: FeishuStatus) {
    const labels: Record<FeishuStatus, string> = {
      "not configured": "未配置 / Not configured",
      connecting: "连接中 / Connecting",
      connected: "已连接 / Connected",
      disconnected: "已断开 / Disconnected",
      owned: "连接被占用 / In use by another process",
      "bot unavailable": "机器人不可用 / Bot unavailable",
    };
    return withBuildTag(`${brand}: ${labels[status]}`);
  }

  /** 单实例一行状态：本进程连接优先，其次网关锁（= detached daemon 的心跳）。 */
  function instanceStateBrief(dir: string, cfg: ReturnType<typeof readInstanceConfig>) {
    if (!cfg) return { icon: "○", text: "未配置" };
    if (dir === currentInstanceDir() && transport) {
      // wsState 先于 isRunning：重连中 isRunning 恒 true，先判会谎报「已连接」（M1）
      const state = resolveInProcessStatus(transport.getWsConnectionStatus?.()?.state, transport.isRunning());
      if (state === "connected") return { icon: "●", text: "已连接(进程内)" };
      if (state === "connecting") return { icon: "◐", text: "连接中(进程内)" };
      if (state === "disconnected") return { icon: "○", text: "已断开(进程内)" };
    }
    const owner = readGatewayOwner(cfg.appId);
    if (!owner) return { icon: "○", text: "未运行" };
    if (owner.status === "connected") return { icon: "●", text: `已连接(daemon ${owner.pid})` };
    if (owner.status === "starting") return { icon: "◐", text: `启动中(daemon ${owner.pid})` };
    return { icon: "◌", text: `${owner.status}(daemon ${owner.pid})` };
  }

  /** 多实例时状态栏改成一行概览；只有一个实例时返回 undefined（沿用单实例文案）。 */
  function multiInstanceStatusText() {
    const instances = listInstances(process.cwd()).filter((instance) => instance.configured);
    if (instances.length < 2) return undefined;
    const current = currentInstanceDir();
    const segments = instances.map((instance) => {
      const name = instanceNameFromDir(process.cwd(), instance.dir) || instance.name;
      const { icon, text } = instanceStateBrief(instance.dir, readInstanceConfig(instance.dir));
      return `${icon} ${name}${instance.dir === current ? "*" : ""} ${text}`;
    });
    const prefix = foreignWorkspaceOwner ? `(属 ${foreignWorkspaceOwner}) ` : "";
    return withBuildTag(`${prefix}Feishu: ${segments.join(" | ")}`);
  }

  function refreshStatusFromState() {
    const multi = multiInstanceStatusText();
    if (multi) {
      setStatusText(multi);
      return;
    }
    const cfg = loadConfig();
    const brand = cfg?.domain === "lark" ? "Lark" : "Feishu";
    if (!cfg) {
      setStatusText(statusText(brand, "not configured"));
      return;
    }
    // 裸开保护：不沿用锁 owner 的 connected（那是另一个工作区的连接），
    // 固定显示归属方，避免误判「本工作区已连上机器人」。
    if (foreignWorkspaceOwner) {
      setStatusText(`${brand}: 连接属于其他工作区 / Owned by ${foreignWorkspaceOwner}`);
      return;
    }
    // 进程内连接优先于网关锁：wsState 必须先于 isRunning() 判断——重连/初连中
    // running=true && wsFailed=false，isRunning 恒 true，先判它会短路谎报「已连接」（M1）。
    // 锁心跳可能还写着 connected，用 transport 的真实状态兜底。
    const inProcess = resolveInProcessStatus(
      transport?.getWsConnectionStatus?.()?.state,
      Boolean(transport?.isRunning()),
    );
    if (inProcess) {
      setStatusText(statusText(brand, inProcess));
      return;
    }
    const owner = currentGatewayOwner();
    if (owner?.status === "connected") {
      setStatusText(statusText(brand, "connected"));
    } else if (owner?.status === "starting") {
      setStatusText(statusText(brand, "connecting"));
    } else if (owner) {
      setStatusText(statusText(brand, "disconnected"));
    } else {
      setStatusText(statusText(brand, "disconnected"));
    }
  }

  function startStatusRefresh() {
    if (statusRefreshTimer) return;
    refreshStatusFromState();
    statusRefreshTimer = setInterval(refreshStatusFromState, STATUS_REFRESH_MS);
    statusRefreshTimer.unref?.();
  }

  function stopStatusRefresh() {
    if (!statusRefreshTimer) return;
    clearInterval(statusRefreshTimer);
    statusRefreshTimer = undefined;
  }

  function clearStatus() {
    stopStatusRefresh();
    lastStatusText = undefined;
    uiRef?.setStatus?.(STATUS_KEY, undefined);
  }

  pi.on("message_end", async (event, ctx) => {
    handlePiMessageEnd(bridge, ctx.sessionManager.getSessionId(), undefined, event.message);
  });

  async function start(config?: FeishuConfig, options: { takeover?: boolean } = {}) {
    if (transport?.isRunning()) {
      updateStatus("connected");
      return "already";
    }
    // 终态失败后重建：先 stop 旧 transport——close({force}) 真关 WS 并清 ping/重连定时器，
    // 头像同步定时器也一并清掉，避免旧连接残留与新两份定时器叠加。
    if (transport) {
      await transport.stop();
      transport = undefined;
    }
    const cfg = config || loadConfig();
    if (!cfg) {
      updateStatus("not configured");
      throw new Error(`Missing config. Run /feishu setup first. 配置不存在，请先运行 /feishu setup。`);
    }
    updateStatus("connecting");
    const lockResult = await acquireGatewayLock(process.cwd(), Boolean(options.takeover), cfg.appId);
    if (lockResult.status === "busy") {
      updateStatus("owned");
      return { status: "owned" as const, owner: lockResult.owner };
    }
    // 拿锁成功 = 本目录正式成为这份实例的属主工作区（写进 owner-workspace.json）。
    // 这份记录让「裸开保护」在锁空闲时也能分辨归属：否则本工作区 daemon 一停，
    // 别的目录裸开就会把连接接过去（锁里没有 owner 可对比）。
    writeOwnerWorkspace(process.cwd());
    gatewayLock = lockResult.handle;
    gatewayLock.setOnLost(async () => {
      scheduler.stop();
      approvalService.stop();
      await searchService.stop();
      await transport?.stop();
      transport = undefined;
      gatewayLock = undefined;
      updateStatus(loadConfig() ? "owned" : "not configured");
      if (process.env.PI_FEISHU_DAEMON === "1") {
        terminateLauncherParent();
        process.exit(0);
      }
    });
    transport = new FeishuTransport(
      cfg,
      (msg) => messageHandler.handle(msg),
      // 第 4 参把 bridgeStore 交给卡片回调：发版审查的会话要绑到审查群路由上，否则结论回不到群里
      createCardActionHandler(conversations, () => transport, scheduleService, () => bridgeStore, approvalService, setupService, searchService),
    );
    // 审批实例状态变更事件（approval_instance，v1）→ 审批服务刷新卡片/通知
    transport.setApprovalEventHandler((data) => approvalService.handleInstanceEvent(data));
    const startedTransport = transport;
    try {
      // 启动期一次性初始化最容易撞上瞬时断连（ECONNRESET / socket hang up）：
      // 之前这里一次失败就 release 锁并 throw，daemon 随 process.exit(1) 消失、不重试。
      // 现在按 1s→2s→4s→8s 退避重试（累计约 15s，远小于 30s 的锁 stale 阈值），
      // 凭证类错误（403 / 999xxxxx）不是「可重试」，仍然立即失败退出。
      await withBackoffRetry(() => startedTransport.start(), {
        delaysMs: START_RETRY_DELAYS_MS,
        onRetry: (error, attempt, delayMs) => {
          const msg = error instanceof Error ? error.message : String(error);
          console.error(`[feishu] 启动失败（${msg}），${delayMs}ms 后第 ${attempt} 次重试`);
          updateStatus("connecting");
        },
      });
      gatewayLock.startHeartbeat();
      await gatewayLock.update("connected");
      updateStatus("connected");
      // 任务集口径迁移（2026-12-09）：版本.json → 同名任务集、manifest.version → collection、补默认「临时任务集」。
      // 幂等、只记日志：迁移失败绝不能拖垮飞书连接，用户还能用 /pool-migrate 兜底。
      runPoolMigrationOnStart();
      // 拿到网关锁 = 本进程是这份实例的唯一拥有者，定时任务只能在这里跑（否则多副本会重复触发）。
      scheduler.start();
      // 刚接过网关锁 = 很可能是一次 /restart 的结果：把上一张「重启中」卡片改成终态。
      // 失败不影响连接（回执只是体验），所以不 await 抛错。
      void ackRestartIfPending(startedTransport).catch(() => undefined);
      return "started";
    } catch (error) {
      updateStatus(error instanceof BotUnavailableError ? "bot unavailable" : "disconnected");
      await gatewayLock.release();
      gatewayLock = undefined;
      transport = undefined;
      throw error;
    }
  }

  /** 启动时跑一次任务集迁移；不抛错、不阻塞连接 */
  function runPoolMigrationOnStart(): void {
    try {
      const poolRoot = poolRootOf(process.cwd());
      if (!poolRoot) return;
      const result = migrateCollections(poolRoot, new Date());
      debugLog("feishu.collection.migrated", {
        createdCollections: result.createdCollections,
        closedCollections: result.closedCollections,
        movedTasks: result.movedTasks,
        failed: result.failedTasks.length,
      });
      if (result.failedTasks.length > 0) {
        console.error(`[feishu] 任务集迁移有 ${result.failedTasks.length} 条失败：${result.failedTasks.map((item) => item.id).join("、")}`);
      }
    } catch (error) {
      console.error(`[feishu] 任务集迁移失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function stop() {
    // 先停调度：否则停服瞬间还会往飞书发一条注定发不出去的卡片
    scheduler.stop();
    approvalService.stop();
    await searchService.stop();
    await transport?.stop();
    transport = undefined;
    await gatewayLock?.release();
    gatewayLock = undefined;
    updateStatus(loadConfig() ? "disconnected" : "not configured");
  }

  const daemon = createPiDaemon(extensionEntry, () => transport, stop, withBuildTag);
  const { currentInstanceDir, describeInstances, formatOwner, startDaemon } = daemon;
  registerFeishuCommand(pi, {
    extensionEntry, daemon, conversations, messageHandler, refreshStatusFromState, updateStatus,
    setUi: (ui) => { uiRef = ui; },
    gatewayOwner: () => gatewayLock?.owner || currentGatewayOwner(),
    statusText: () => lastStatusText,
  });

  const bootConfig = loadConfig();

  pi.on("session_start", async (_event, ctx) => {
    uiRef = ctx.ui as any;
    startStatusRefresh();
    if (foreignWorkspaceOwner) {
      ctx.ui.notify(
        `本目录不是该机器人的所属工作区（所属：${foreignWorkspaceOwner}），已跳过自动启动。\n` +
          "要多开：设 FEISHU_DATA_DIR 并用另一个自建应用的 appId/appSecret；确需在本目录临时接管请设 FEISHU_ALLOW_FOREIGN_WORKSPACE=1。",
        "warning",
      );
    }
    // 每个新会话默认隐藏配置工具，保持提示词干净；用户可用 /feishu tools on 打开。
    hideFeishuConfigTools(pi);
    // 多实例时启动就把「有几个机器人、各自 daemon 什么状态」摆出来，省得再去 /feishu status。
    if (multiInstanceStatusText()) ctx.ui.notify(describeInstances(), "info");
  });

  if (bootConfig?.autoStart) {
    // 裸开保护：未做实例隔离且这把锁属于**另一个目录**时，拒绝自动启动 ——
    // 否则会顶掉别的工作区的机器人连接（飞书长连接不广播，消息会随机落到错的工作区）。
    const foreignOwner = currentGatewayOwner();
    const recordedOwner = readOwnerWorkspace();
    if (isForeignWorkspace(foreignOwner?.cwd, process.cwd(), process.env, recordedOwner)) {
      foreignWorkspaceOwner = foreignOwner?.cwd ?? recordedOwner!;
      console.error(
        `[feishu] 本目录不是该机器人的所属工作区，已跳过自动启动：owner cwd=${foreignWorkspaceOwner}，本目录=${process.cwd()}。` +
          " 要多开请设 FEISHU_DATA_DIR 并配另一个自建应用；FEISHU_ALLOW_FOREIGN_WORKSPACE=1 可强制接管。",
      );
    } else if (process.env.PI_FEISHU_DAEMON === "1") {
      start().then((result) => {
        if (typeof result === "object" && result.status === "owned") {
          console.error("[feishu] daemon found existing owner, exiting:", formatOwner(result.owner));
          process.exit(0);
        }
      }).catch((error) => {
        updateStatus(error instanceof BotUnavailableError ? "bot unavailable" : "disconnected");
        console.error("[feishu] daemon autoStart failed:", error instanceof Error ? error.message : error);
        process.exit(1);
      });
    } else {
      startDaemon(false).catch((error) => {
        updateStatus("disconnected");
        console.error("[feishu] daemon spawn failed:", error instanceof Error ? error.message : error);
      });
    }
  }

  pi.on("session_shutdown", async (event) => {
    // 进程退出（SIGTERM → pi rpc shutdown → dispose）时，pi 在 session_shutdown
    // 处理完后立刻 process.exit(143)；信号路径的卡收尾是并发跑的，不等它就会
    // 把「正在回复…」卡掐在中间态（卡片状态没更新就关掉了）。
    // 只有 quit 才是真的退出；new/resume/fork/reload 属于会话切换，不能把卡标成重启中断。
    if (event?.reason === "quit") {
      try {
        await finishLiveCards();
      } catch {}
    }
    await stop();
    clearStatus();
  });
}
