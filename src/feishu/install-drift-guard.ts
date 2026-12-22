/**
 * 安装漂移的**动作侧**：探测 → 告知 → 走 `/restart` 的票据机制换新代码。
 *
 * 判定在 `install-watch.ts`（纯函数），这里只负责「什么时候动、动之前说什么、动不了怎么办」。
 * 拆成独立模块是为了能测：daemon 里那 60 行以前埋在 `start()` 里，完全没法回归。
 *
 * 设计约束（均为维护者复查 #21 的要求）：
 * - 有会话正在生成回复时**不抢跑**：重启会打断它的「回复中」卡片（`/restart` 也拒绝这种情况）；
 * - 每个进程只主动触发一次，重启失败要复位，否则一次失败就再也不重试；
 * - 回复走 `replyText`（`sendText` 在话题群里会另开话题）；
 * - 消息的认领/落库仍由 message-handler 负责，本模块只返回要回复的文字。
 */
import type { InstallDrift } from "./install-watch.ts";

export type InstallDriftGuardDeps = {
  /** 探测当前漂移状态（调用方负责缓存） */
  probe: () => InstallDrift;
  /** 是否运行在桥接 daemon 里（TUI 里绝不能重启整个进程） */
  isDaemon: () => boolean;
  /** 是否有**任何**会话正在生成回复 */
  hasAnyActiveRun: () => boolean;
  /** 触发重启（宿主用 requestRestart 实现） */
  restart: (input: { messageId: string; chatId: string; hasActiveRun: boolean }) => Promise<{ ok: boolean; error?: string }>;
  /** 延迟执行「杀掉自己」，测试注入桩 */
  scheduleShutdown?: (fn: () => void, delayMs: number) => void;
  /** 真正的收尾动作：杀 launcher + 发 SIGTERM 给自己 */
  shutdown: () => void;
  debug?: (event: string, payload?: Record<string, unknown>) => void;
};

export const INSTALL_DRIFT_SHUTDOWN_DELAY_MS = 1200;

/**
 * 生成 `beforePrompt` 门。返回 undefined = 不管这件事（继续走模型）；
 * `""` = 已处理且无需另回正文（重启卡片已发）；其他字符串 = 已处理，请回这段文字。
 */
export function createInstallDriftGuard(deps: InstallDriftGuardDeps) {
  const schedule = deps.scheduleShutdown ?? ((fn, ms) => void setTimeout(fn, ms));
  let handled = false;
  let unresolvedLogged = false;

  return async function guardInstallDrift(msg: { messageId: string; chatId: string }): Promise<string | undefined> {
    if (handled) return undefined;
    if (!deps.isDaemon()) return undefined;
    const drift = deps.probe();
    // 解析不到正在运行的 release 时只说一次，否则每条消息都记一行
    if (drift.reason === "no_running_release" && !unresolvedLogged) {
      unresolvedLogged = true;
      deps.debug?.("feishu.install_drift.unresolved", { reason: drift.reason });
    }
    if (!drift.drifted) return undefined;

    const from = drift.runningVersion ?? "unknown";
    const to = drift.installedVersion ?? "unknown";
    const busy = deps.hasAnyActiveRun();
    deps.debug?.("feishu.install_drift.detected", {
      from,
      to,
      busy,
      runningRelease: drift.runningRelease,
      installedRelease: drift.installedRelease,
    });
    if (busy) {
      return `检测到 Pi 已升级（${from} → ${to}），当前桥接进程仍跑在旧代码上。等正在生成的回复结束后再发一条消息，桥接会自动重启。`;
    }

    handled = true;
    try {
      const result = await deps.restart({ messageId: msg.messageId, chatId: msg.chatId, hasActiveRun: deps.hasAnyActiveRun() });
      if (!result.ok) {
        handled = false;
        deps.debug?.("feishu.install_drift.restart_failed", { error: result.error });
        return `检测到 Pi 已升级（${from} → ${to}），自动重启没成功：${result.error || "未知原因"}。可以稍后发 /restart 手动重启。`;
      }
    } catch (error) {
      handled = false;
      deps.debug?.("feishu.install_drift.restart_error", {
        error: error instanceof Error ? error.message : String(error),
      });
      return `检测到 Pi 已升级（${from} → ${to}），自动重启报错，可以稍后发 /restart 手动重启。`;
    }

    // 与 `/restart` 相同：留 1.2s 让消息与票据落库，再走信号路径（installExitFlush 收尾「回复中」卡片）
    schedule(() => deps.shutdown(), INSTALL_DRIFT_SHUTDOWN_DELAY_MS);
    return "";
  };
}
