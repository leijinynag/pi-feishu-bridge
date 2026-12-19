/** Pi 端 /feishu 命令。状态读取与连接操作由当前扩展实例提供。 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  BRIDGE_PI_PATH, CONFIG_PI_PATH, DAEMON_LOG_PATH, DEBUG_PI_LOG_PATH, DEDUPE_PI_PATH,
  ensureRoot, loadConfig, mask, removePath, STATE_PI_PATH, writeJson,
} from "../../feishu/config.ts";
import { gatewayLockPath, readGatewayOwner, type GatewayOwner } from "../../feishu/gateway-lock.ts";
import { instanceConfigPath, instanceDirForName, isValidInstanceName, listInstances, readInstanceConfig } from "../../feishu/instances.ts";
import { setRuntimeConfig } from "../../feishu/runtime-config.ts";
import type { FeishuStatus } from "../../feishu/types.ts";
import type { FeishuMessageHandler } from "../../feishu/message-handler.ts";
import type { PiConversationRuntime } from "./PiConversationRuntime.ts";
import type { createPiDaemon } from "./pi-daemon.ts";
import { FEISHU_CONFIG_TOOLS, hideFeishuConfigTools } from "./pi-config-tools.ts";
import { runSetup, uiConfirm } from "./setup.ts";
import {
  AUTOSTART_LOG_PATH,
  AUTOSTART_PLIST_PATH,
  installLaunchAgent,
  launchAgentLoaded,
  readAutostartRegistry,
  removeAutostartEntry,
  resolveNodeBinary,
  resolvePiBinary,
  uninstallLaunchAgent,
  upsertAutostartEntry,
} from "../../feishu/autostart.ts";

type CommandContext = {
  extensionEntry: string;
  daemon: ReturnType<typeof createPiDaemon>;
  conversations: PiConversationRuntime;
  messageHandler: FeishuMessageHandler;
  setUi(ui: ExtensionContext["ui"]): void;
  gatewayOwner(): GatewayOwner | undefined;
  statusText(): string | undefined;
  refreshStatusFromState(): void;
  updateStatus(status: FeishuStatus): void;
};

export function registerFeishuCommand(pi: ExtensionAPI, host: CommandContext) {
  const { extensionEntry, conversations, messageHandler, refreshStatusFromState, updateStatus } = host;
  const {
    formatOwner, notifyDaemonStartResult, currentInstanceDir, dirForInstanceName,
    startDaemon, stopDaemon, restartDaemon, describeInstances,
  } = host.daemon;
  pi.registerCommand("feishu", {
    description: "Feishu/Lark: setup, start, stop, restart, status, bots, debug, autostart, reset, tools on|off, progress",
    handler: async (args, ctx) => {
      host.setUi(ctx.ui);
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const cmd = (parts[0] || "status").toLowerCase();
      const cmdArg = (parts[1] || "").toLowerCase();
      const cmdArg2 = (parts[2] || "").toLowerCase();
      /** 开机自启的引导脚本（/bin/sh 拉它，它现找 node 再 exec supervisor）。 */
      function autostartLauncherPath(): string {
        return fileURLToPath(new URL("../../../scripts/autostart-launch.sh", import.meta.url));
      }

      /** 系统级开机自启的完整状态：登记了哪些工作区、每个实例的 daemon 活着没、LaunchAgent 加载没。 */
      function describeAutostart(): string {
        const registry = readAutostartRegistry();
        const entries = Object.values(registry.entries);
        const lines = [`开机自启（macOS 登录时，系统级）：${entries.length ? "已开启" : "未开启"}`];
        if (!entries.length) lines.push("  用 /feishu autostart on 把当前工作区登记进来。");
        for (const entry of entries) {
          const instances = listInstances(entry.workspace).filter((instance) => instance.configured);
          const states = instances.map((instance) => {
            const owner = readGatewayOwner(instance.appId);
            const tag = !instance.autoStart ? "，实例已关自启" : "";
            return `${instance.name}（${owner ? "运行中" : "未运行"}${tag}）`;
          });
          const here = entry.workspace === process.cwd() ? " ← 当前" : "";
          lines.push(`  ${entry.workspace}：${states.join("，") || "无已配置实例"}${here}`);
        }
        lines.push(`LaunchAgent：${launchAgentLoaded() ? "已加载" : "未加载"}（${AUTOSTART_PLIST_PATH}）`);
        lines.push(`日志：${AUTOSTART_LOG_PATH}`);
        const cfg = loadConfig();
        lines.push(`Pi 内自动拉起：${cfg?.autoStart === false ? "关闭" : "开启"}（/feishu autostart pi on|off）`);
        return lines.join("\n");
      }

      /** 把当前工作区登记进开机自启并安装 LaunchAgent；失败时给出可手工执行的命令。 */
      function enableAutostart(ctx: any) {
        if (!loadConfig()) {
          ctx.ui.notify("当前工作区还没有飞书配置，先 /feishu setup。", "warning");
          return;
        }
        const piBin = resolvePiBinary();
        if (!piBin) {
          ctx.ui.notify("找不到 pi 可执行文件（PATH 里没有 pi，也没有 ~/.pi/agent/bin/pi）。", "error");
          return;
        }
        const launcherPath = autostartLauncherPath();
        if (!existsSync(launcherPath)) {
          ctx.ui.notify(`自启引导脚本缺失：${launcherPath}（安装包不完整，重装插件后再试）`, "error");
          return;
        }
        const { added } = upsertAutostartEntry({
          workspace: process.cwd(),
          extensionPath: extensionEntry,
          piBin,
          nodeBin: resolveNodeBinary(),
        });
        const installed = installLaunchAgent({ launcherPath, workingDirectory: process.cwd() });
        if (!installed.ok) {
          ctx.ui.notify(
            `已登记 ${process.cwd()}，但 LaunchAgent 安装失败：${installed.error}\n`
              + `可手动执行：launchctl bootstrap gui/$(id -u) "${AUTOSTART_PLIST_PATH}"`,
            "error",
          );
          return;
        }
        const instances = listInstances(process.cwd()).filter((instance) => instance.configured && instance.autoStart);
        ctx.ui.notify(
          [
            `✅ 已开启开机自启（${added ? "新登记" : "更新登记"}）`,
            `工作区：${process.cwd()}`,
            `实例：${instances.map((instance) => instance.name).join("、") || "无"}`,
            `LaunchAgent：${AUTOSTART_PLIST_PATH}（${installed.reloaded ? "已刷新" : "已加载"}）`,
            "下次登录 macOS 自动拉起；当前连接不受影响，关掉用 /feishu autostart off。",
          ].join("\n"),
          "info",
        );
      }

      /** 只移除当前工作区；还有别的登记项时保留 LaunchAgent（不碰其他工作区的自启）。 */
      function disableAutostart(ctx: any) {
        const { registry, removed } = removeAutostartEntry(process.cwd());
        if (!removed) {
          ctx.ui.notify(`当前工作区没有登记开机自启：${process.cwd()}`, "info");
          return;
        }
        const remaining = Object.keys(registry.entries).length;
        let tail: string;
        if (remaining === 0) {
          const result = uninstallLaunchAgent();
          tail = result.ok ? "已卸载 LaunchAgent，下次开机不再自启。" : `LaunchAgent 卸载失败：${result.error}`;
        } else {
          const launcherPath = autostartLauncherPath();
          const refreshed = existsSync(launcherPath)
            ? installLaunchAgent({ launcherPath, workingDirectory: process.cwd() })
            : { ok: false, reloaded: true, error: `引导脚本缺失：${launcherPath}` };
          tail = refreshed.ok ? `其余 ${remaining} 个工作区继续开机自启。` : `刷新 LaunchAgent 失败：${refreshed.error}`;
        }
        ctx.ui.notify(
          [`已取消开机自启：${process.cwd()}`, tail, "当前 daemon 不会因此停止，飞书照常可用。"].join("\n"),
          "info",
        );
      }

      /** 解析 `/feishu bots <action> <名字>` 的目标目录；非法名字直接提示并返回 undefined。 */
      const instanceDirArg = (name: string): string | undefined => {
        const dir = dirForInstanceName(name);
        if (!dir) {
          ctx.ui.notify(
            `实例名不合法：${name || "(空)"}。只允许小写字母/数字/连字符，不能是 default。`,
            "error",
          );
          return undefined;
        }
        return dir;
      };
      try {
        if (cmd === "bots" || cmd === "instances") {
          const action = cmdArg;
          const name = cmdArg2;
          if (!action || action === "list") {
            ctx.ui.notify(describeInstances(), "info");
            return;
          }
          if (action === "add") {
            if (!name || !isValidInstanceName(name)) {
              ctx.ui.notify("用法：/feishu bots add <名字>（小写字母/数字/连字符，不能是 default）", "warning");
              return;
            }
            const dir = instanceDirForName(process.cwd(), name);
            if (readInstanceConfig(dir)) {
              ctx.ui.notify(`${name} 已经配置过了（${dir}）。要重连用 /feishu bots restart ${name}。`, "warning");
              return;
            }
            const configToStart = await runSetup(ctx, { configPath: instanceConfigPath(dir), dir });
            if (configToStart) {
              notifyDaemonStartResult(ctx, await startDaemon(false, dir));
            }
            ctx.ui.notify(describeInstances(), "info");
            return;
          }
          if (!name) {
            ctx.ui.notify(`用法：/feishu bots ${action} <名字>。先 /feishu bots 看有哪些实例。`, "warning");
            return;
          }
          const dir = instanceDirArg(name);
          if (!dir) return;
          if (action === "start") {
            notifyDaemonStartResult(ctx, await startDaemon(false, dir));
            return;
          }
          if (action === "restart") {
            const result = await restartDaemon(dir);
            if (result.status === "error") {
              ctx.ui.notify(`实例 ${name} 重启失败：${String((result.stopped as any)?.error ?? "")}`, "error");
              return;
            }
            notifyDaemonStartResult(ctx, result.started);
            return;
          }
          if (action === "stop") {
            const result = await stopDaemon(dir);
            ctx.ui.notify(result.status === "none" ? `实例 ${name} 未在运行。` : `实例 ${name} 已停止。`, "info");
            return;
          }
          if (action === "rm" || action === "remove") {
            if (dir === currentInstanceDir()) {
              ctx.ui.notify("默认实例不能删除，用 /feishu reset 清配置。", "warning");
              return;
            }
            const ok = await uiConfirm(
              ctx,
              `确认删除实例 ${name}？会停掉它的 daemon 并删除 ${dir}（该机器人的飞书会话映射、去重记录一并没了；pi 会话历史保留）。`,
              false,
            );
            if (!ok) {
              ctx.ui.notify("已取消。", "info");
              return;
            }
            await stopDaemon(dir);
            rmSync(dir, { recursive: true, force: true });
            ctx.ui.notify(`实例 ${name} 已删除。`, "info");
            ctx.ui.notify(describeInstances(), "info");
            return;
          }
          ctx.ui.notify("用法：/feishu bots [add|start|stop|restart|rm] <名字>", "warning");
          return;
        }
        if (cmd === "setup") {
          const configToStart = await runSetup(ctx);
          if (configToStart) {
            writeJson(CONFIG_PI_PATH, configToStart);
            notifyDaemonStartResult(ctx, await startDaemon(false));
          }
          refreshStatusFromState();
          return;
        }
        if (cmd === "start") {
          notifyDaemonStartResult(ctx, await startDaemon(false));
          refreshStatusFromState();
          return;
        }
        if (cmd === "stop") {
          const result = await stopDaemon();
          if (result.status === "error") {
            ctx.ui.notify(`停止飞书连接失败：${result.error instanceof Error ? result.error.message : String(result.error)}\nOwner: ${formatOwner(result.owner)}`, "error");
            refreshStatusFromState();
            return;
          }
          ctx.ui.notify(result.status === "none" ? "飞书连接未在运行。" : "飞书连接已停止。", "info");
          refreshStatusFromState();
          return;
        }
        if (cmd === "restart") {
          const result = await restartDaemon();
          if (result.status === "error") {
            const stopped = result.stopped;
            ctx.ui.notify(`飞书连接重启失败：${stopped.error instanceof Error ? stopped.error.message : String(stopped.error)}\nOwner: ${formatOwner(stopped.owner)}`, "error");
            refreshStatusFromState();
            return;
          }
          ctx.ui.notify(`飞书连接已重启，最新代码和配置已生效。\nOwner: ${formatOwner(result.started.owner)}\nLog: ${DAEMON_LOG_PATH}`, "info");
          refreshStatusFromState();
          return;
        }
        if (cmd === "reset") {
          const ok = await uiConfirm(
            ctx,
            "确认重置飞书扩展？会删除配置和会话映射，但保留所有会话历史。 / Reset Feishu extension? This deletes config and conversation mappings, but keeps all session history.",
            false,
          );
          if (!ok) {
            ctx.ui.notify("Reset cancelled / 已取消重置", "info");
            return;
          }
          await stopDaemon();
          removePath(CONFIG_PI_PATH);
          removePath(STATE_PI_PATH);
          removePath(DEDUPE_PI_PATH);
          removePath(`${DEDUPE_PI_PATH}.lock`);
          removePath(BRIDGE_PI_PATH);
          conversations.resetMemory();
          messageHandler.reset();
          ensureRoot();
          updateStatus("not configured");
          ctx.ui.notify(
            "Feishu extension reset. Session history was kept. Run /feishu setup. / 飞书扩展已重置，会话历史已保留，请运行 /feishu setup。",
            "info",
          );
          refreshStatusFromState();
          return;
        }
        if (cmd === "status") {
          refreshStatusFromState();
          const cfg = loadConfig();
          const owner = host.gatewayOwner();
          ctx.ui.notify(
            [
              describeInstances(),
              "",
              `Status: ${host.statusText() || (loadConfig() ? "Feishu: disconnected" : "Feishu: not configured")}`,
              `Gateway owner: ${formatOwner(owner)}`,
              `Config: ${cfg ? `${cfg.domain}, appId=${mask(cfg.appId)}, groupPolicy=${cfg.groupPolicy}, autoStart=${cfg.autoStart !== false}` : "missing"}`,
              `Path: ${CONFIG_PI_PATH}`,
              `Gateway lock: ${gatewayLockPath()}`,
              `Debug: ${DEBUG_PI_LOG_PATH}`,
              `Gateway log: ${DAEMON_LOG_PATH}`,
            ].join("\n"),
            "info",
          );
          return;
        }
        if (cmd === "debug") {
          if (!existsSync(DEBUG_PI_LOG_PATH)) {
            ctx.ui.notify("还没有飞书调试日志。请先在飞书里发一条消息给机器人。", "info");
            return;
          }
          const lines = readFileSync(DEBUG_PI_LOG_PATH, "utf8").trim().split("\n").slice(-20);
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }
        if (cmd === "autostart") {
          // 旧语义保留：/feishu autostart pi —— 只管「Pi 进程启动时是否拉起 daemon」
          if (cmdArg === "pi") {
            const cfg = loadConfig();
            if (!cfg) {
              ctx.ui.notify("当前工作区还没有飞书配置，先 /feishu setup。", "warning");
              return;
            }
            cfg.autoStart = cfg.autoStart === false;
            writeJson(CONFIG_PI_PATH, cfg);
            ctx.ui.notify(cfg.autoStart ? "Pi 内自动起飞书已开启。" : "Pi 内自动起飞书已关闭。", "info");
            refreshStatusFromState();
            return;
          }
          // 新语义：/feishu autostart on|off|status —— macOS 登录级开机自启（按工作区）
          if (!cmdArg || cmdArg === "status") {
            ctx.ui.notify(describeAutostart(), "info");
            return;
          }
          if (cmdArg === "on") {
            enableAutostart(ctx);
            return;
          }
          if (cmdArg === "off") {
            disableAutostart(ctx);
            return;
          }
          ctx.ui.notify(
            "用法：/feishu autostart [on|off|status] —— 开机自启（macOS 系统级，按工作区）\n"
              + "      /feishu autostart pi [on|off] —— Pi 进程内自动拉起 daemon（仅当前会话）",
            "warning",
          );
          return;
        }
        if (cmd === "tools") {
          const active = pi.getActiveTools();
          const enabled = FEISHU_CONFIG_TOOLS.every((t) => active.includes(t));
          if (cmdArg === "on") {
            if (enabled) {
              ctx.ui.notify("飞书配置工具已启用。", "info");
              return;
            }
            pi.setActiveTools([...active, ...FEISHU_CONFIG_TOOLS]);
            ctx.ui.notify("飞书配置工具已启用（仅当前会话生效）。", "info");
            return;
          }
          if (cmdArg === "off") {
            if (!enabled) {
              ctx.ui.notify("飞书配置工具已隐藏。", "info");
              return;
            }
            hideFeishuConfigTools(pi);
            ctx.ui.notify("飞书配置工具已隐藏。", "info");
            return;
          }
          ctx.ui.notify(
            `飞书配置工具当前：${enabled ? "已启用" : "已隐藏"}。用 /feishu tools on|off 切换。`,
            "info",
          );
          return;
        }
        if (cmd === "progress") {
          const progressCfg = loadConfig();
          if (!cmdArg) {
            ctx.ui.notify(
              `飞书进度展示：${progressCfg?.progressMode ?? "off"}`
              + `（清单上限 ${progressCfg?.progressMaxLines ?? 50} 行，耗时阈值 ${progressCfg?.progressTimeoutSeconds ?? 30}s）\n`
              + "用法：/feishu progress steps | smart | action | timeout | off",
              "info",
            );
            return;
          }
          // 写进 runtime-overrides 白名单：飞书侧 /config progressMode 也能改同一份
          const progressSet = setRuntimeConfig("progressMode", cmdArg);
          if (progressSet.ok === false) {
            ctx.ui.notify(progressSet.error, "error");
            return;
          }
          ctx.ui.notify(
            `飞书进度展示已设为 ${progressSet.value}（全局生效，下一轮回复起）`,
            "info",
          );
          return;
        }
        ctx.ui.notify("可用命令：/feishu setup | start | stop | restart | status | debug | autostart [on|off|status] | reset | tools on|off | progress <mode>", "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });
}
