/** Pi 守护进程启停、实例选择与残留进程回收。入口路径和网关锁的隔离条件必须同时保留。 */
import { mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { DAEMON_LOG_PATH, ensureRoot, mask } from "../../feishu/config.ts";
import { debugLog } from "../../feishu/debug.ts";
import { gatewayLockPath, readAllGatewayOwnerPids, readGatewayOwner, type GatewayOwner } from "../../feishu/gateway-lock.ts";
import { resolveInstanceDir } from "../../feishu/instance.ts";
import type { FeishuTransport } from "../../feishu/transport.ts";
import { daemonCommand, daemonSpec } from "../../feishu/daemon-spec.ts";
import {
  DEFAULT_INSTANCE_NAME,
  instanceDirForName,
  instanceNameFromDir,
  isValidInstanceName,
  listInstances,
  readInstanceConfig,
} from "../../feishu/instances.ts";

export function createPiDaemon(
  extensionEntry: string,
  getTransport: () => FeishuTransport | undefined,
  stop: () => Promise<void>,
  withBuildTag: (text: string) => string,
) {
  function formatOwner(owner: GatewayOwner | undefined) {
    if (!owner) return "none";
    return `pid=${owner.pid}, status=${owner.status}, startedAt=${owner.startedAt}, heartbeatAt=${owner.heartbeatAt}, cwd=${owner.cwd}`;
  }

  function notifyDaemonStartResult(ctx: any, result: Awaited<ReturnType<typeof startDaemon>>) {
    if (result.status === "busy") {
      ctx.ui.notify(withBuildTag(`飞书连接已在后台运行。\n${formatOwner(result.owner)}`), "info");
      return;
    }
    const where = "dir" in result && result.dir ? `\n实例目录: ${result.dir}` : "";
    const log = "logPath" in result && result.logPath ? result.logPath : DAEMON_LOG_PATH;
    ctx.ui.notify(withBuildTag(`飞书连接已启动。\nGateway pid=${result.pid}${where}\nLog: ${log}`), "info");
  }

  // daemon 启动形状来自 feishu/daemon-spec.ts：/restart 的 worker 必须用完全相同的
  // 参数拉起新进程，否则 looksLikeFeishuDaemon() 认不出它（见该文件注释）。
  function daemonSpecForEntry() {
    return daemonSpec(extensionEntry);
  }

  function daemonCommandForEntry() {
    return daemonCommand(daemonSpecForEntry());
  }

  // ---------- 多实例（一个工作区多个机器人） ----------
  //
  // 架构基线不变：一个实例目录 = 一个自建应用 = 一个 daemon（见 feishu/instances.ts 顶部说明）。
  // 这里只把「启动/停止」从只认当前实例目录，扩到能指定任意实例目录。

  /** 当前进程绑定的实例目录（TUI 未设 FEISHU_DATA_DIR 时 = `<工作区>/.pi/feishu`）。 */
  function currentInstanceDir() {
    return resolveInstanceDir();
  }

  /**
   * 实例名 → 实例目录。
   * 未给名字 / `default` → 当前实例目录；名字非法 → `undefined`。
   */
  function dirForInstanceName(name?: string): string | undefined {
    const trimmed = (name || "").trim();
    if (!trimmed || trimmed === DEFAULT_INSTANCE_NAME) return currentInstanceDir();
    if (!isValidInstanceName(trimmed)) return undefined;
    return instanceDirForName(process.cwd(), trimmed);
  }

  function instanceDaemonLogPath(dir: string) {
    return dir === currentInstanceDir() ? DAEMON_LOG_PATH : join(dir, "daemon.log");
  }

  async function startDaemon(takeover = false, dir: string = currentInstanceDir()) {
    return withDaemonSpawnLock(async () => {
      const cfg = readInstanceConfig(dir);
      if (!cfg) {
        throw new Error(
          `实例目录缺少配置：${dir}\n先用 /feishu bots add <名字> 新建一个机器人，或 /feishu setup 配当前实例。`,
        );
      }
      const sameAsCurrent = dir === currentInstanceDir();
      let owner = readGatewayOwner(cfg.appId);
      if (owner && owner.pid !== process.pid && !takeover) {
        return { status: "busy" as const, owner };
      }

      // 本进程自己就是这个实例的持有者（daemon 里跑 /feishu start）时，先停掉自己的连接。
      if (sameAsCurrent && (owner?.pid === process.pid || getTransport()?.isRunning())) {
        await stop();
      } else if (owner && takeover) {
        try { process.kill(owner.pid, "SIGTERM"); } catch {}
        await sleep(800);
      }

      // Re-check while holding the spawn lock. Another TUI may have started it
      // while this process was waiting for the lock.
      owner = readGatewayOwner(cfg.appId);
      if (owner && owner.pid !== process.pid && !takeover) {
        return { status: "busy" as const, owner };
      }

      reapDetachedDaemonProcesses({ keepPids: [process.pid], extensionPath: extensionEntry });
      // 当前实例沿用 ensureRoot()（含旧全局数据搬迁）；其它实例只建目录。
      if (sameAsCurrent) ensureRoot();
      else mkdirSync(dir, { recursive: true });
      const logPath = instanceDaemonLogPath(dir);
      const logFd = openSync(logPath, "a");
      // FEISHU_DATA_DIR 是 daemon 认实例的唯一依据：必须显式传，不能靠继承（TUI 自己可能没设）。
      const childEnv = { ...process.env, PI_FEISHU_DAEMON: "1", FEISHU_DATA_DIR: dir };
      let child: ChildProcess;
      if (process.platform === "win32") {
        // Windows 上 spawn("bash", ...) 可能解析到 WSL 的 bash.exe（而非 Git Bash），
        // 导致 daemon 在 WSL 环境里启动、路径和凭据全部错乱后立即退出。
        // 因此 Windows 直接用 node 拉起 Pi CLI 入口，绕开 bash 管道。
        const npmPrefix = process.env.APPDATA
          ? `${process.env.APPDATA}\\npm`
          : `${process.env.USERPROFILE}\\AppData\\Roaming\\npm`;
        const piCliEntry = process.env.PI_CLI_ENTRY
          || `${npmPrefix}\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js`;
        const { args } = daemonSpecForEntry();
        child = spawn("node", [piCliEntry, ...args], {
          detached: true,
          cwd: process.cwd(),
          env: childEnv,
          stdio: ["pipe", logFd, logFd],
        });
        // 保持 stdin 打开，等价于 Linux 侧 `tail -f /dev/null |` 的作用，
        // 否则 pi --mode rpc 会在 stdin EOF 后退出。
        if (child.stdin) (child.stdin as unknown as Readable).resume();
      } else {
        child = spawn("bash", ["-lc", daemonCommandForEntry()], {
          detached: true,
          cwd: process.cwd(),
          env: childEnv,
          stdio: ["ignore", logFd, logFd],
        });
      }
      child.unref();

      await sleep(1500);
      return {
        status: "started" as const,
        pid: child.pid,
        owner: readGatewayOwner(cfg.appId),
        dir,
        logPath,
      };
    });
  }

  async function stopDaemon(dir: string = currentInstanceDir()) {
    const owner = readGatewayOwner(readInstanceConfig(dir)?.appId);
    if (!owner) {
      reapDetachedDaemonProcesses({ extensionPath: extensionEntry });
      return { status: "none" as const };
    }
    if (owner.pid === process.pid) {
      await stop();
      reapDetachedDaemonProcesses({ keepPids: [process.pid], extensionPath: extensionEntry });
      return { status: "stopped-current" as const };
    }
    try {
      process.kill(owner.pid, "SIGTERM");
      await sleep(800);
      reapDetachedDaemonProcesses({ extensionPath: extensionEntry });
      return { status: "stopped" as const, owner };
    } catch (error) {
      return { status: "error" as const, owner, error };
    }
  }

  async function restartDaemon(dir: string = currentInstanceDir()) {
    const stopped = await stopDaemon(dir);
    if (stopped.status === "error") return { status: "error" as const, stopped };
    const started = await startDaemon(true, dir);
    return { status: "restarted" as const, stopped, started };
  }

  /** `/feishu bots` 的列表视图：名字、appId、连接状态（看网关锁）、目录。 */
  function describeInstances() {
    const current = currentInstanceDir();
    const instances = listInstances(process.cwd());
    if (!instances.length) return "还没有任何飞书实例。用 /feishu setup 配第一个，或 /feishu bots add <名字> 加第二个。";
    const lines = instances.map((instance) => {
      const marker = instance.dir === current ? "*" : " ";
      const name = instanceNameFromDir(process.cwd(), instance.dir) || instance.name;
      if (!instance.configured) return `${marker} ${name}\t未配置\t${instance.dir}`;
      const owner = readGatewayOwner(instance.appId);
      const state = owner
        ? `${owner.status}(pid=${owner.pid}, 心跳 ${owner.heartbeatAt.slice(11, 19)})`
        : "未运行";
      const port = instance.webhookPort ? ` port=${instance.webhookPort}` : "";
      return `${marker} ${name}\t${mask(instance.appId || "")}\t${state}\tautoStart=${instance.autoStart ? "on" : "off"}${port}\t${instance.dir}`;
    });
    return [
      `飞书实例（* = 当前 TUI 绑定的那个）：`,
      "``name	appId	状态	选项	目录``",
      ...lines,
    ].join("\n");
  }

  return {
    formatOwner, notifyDaemonStartResult, currentInstanceDir, dirForInstanceName,
    startDaemon, stopDaemon, restartDaemon, describeInstances,
  };
}

type DaemonProcessInfo = {
  pid: number;
  ppid: number;
  command: string;
};

// 导出仅供测试直接验证多开隔离（见 test/reap-instance.test.ts）。
export function reapDetachedDaemonProcesses(options: { keepPids?: number[]; extensionPath?: string } = {}) {
  if (process.platform === "win32") return;

  // 【必须带入口路径】没有明确的扩展入口就**不扫**（fail-safe）：
  // 2026-10-14 事故 —— 旧实现不传入口时回退到广谱匹配 `feishu/index.ts`，
  // 插件自己的 `npm test`（test/reap-instance.test.ts 在隔离 HOME 里跑 reap，
  // 真实 daemon 不在那把临时锁里）一次把两个工作区的 daemon 全 SIGTERM 掉，
  // 表现为「重启 pi 刚连上就断、只剩一个能用」。
  // 现在扫描只作用于**本实例扩展入口**拉起的 daemon：跨工作区的 daemon 即便无锁也不会被误杀。
  if (!options.extensionPath) {
    debugLog("feishu.reap.skipped_missing_extension_path", {});
    return;
  }

  // 多开（同机多个工作区）：同一条扩展入口可能被多个工作区共用（全局安装），
  // 所以「本实例入口匹配到的」还要再用网关锁判一次「有主」—— 被任何一把锁认领的
  // pid（及其后代）都保留，只回收没人认领的残留空壳（bash + tail）。见 gateway-lock.readAllGatewayOwnerPids。
  const keep = new Set([...(options.keepPids || []), ...readAllGatewayOwnerPids()]);
  const allProcesses = listProcesses();

  const byParent = new Map<number, DaemonProcessInfo[]>();
  for (const proc of allProcesses) {
    const children = byParent.get(proc.ppid) || [];
    children.push(proc);
    byParent.set(proc.ppid, children);
  }

  // 启动链与喂 stdin 的 tail 都不持锁，只锁住 pi 真身不够：
  // 壳（`bash -lc 'tail -f /dev/null | exec pi ...'`，外面还可能再套一层）被回收，
  // tail 就变孤儿，管道写端一关 → pi 的 stdin 直接 EOF → 那个工作区的桥接就掉线。
  // 所以每个被锁认领的 pid 要保**两条线**：
  //   ① 整条祖先链（外层 launcher 也可能命中根判据，得一起保，2026-10-14 二次事故的成因）；
  //   ② 它自己的整棵子树（多层中间壳、工具子进程）。
  // 注意②只对**持锁真身**展开，不能对整条祖先链展开：
  // 祖先里包含本次扫描者自己，对它展开会把「扫描者的兄弟进程」也一起保下来，
  // 无主残留空壳就再也回收不掉了（测试用例 `orphan.wrapper === false` 抓的就是这个）。
  const holders = [...keep];
  const parentOf = new Map(allProcesses.map((proc) => [proc.pid, proc.ppid]));
  for (const pid of holders) {
    let parent = parentOf.get(pid);
    for (let hops = 0; parent && parent > 1 && hops < 32; hops += 1) {
      keep.add(parent);
      parent = parentOf.get(parent);
    }
  }
  for (const pid of holders) collectSubtreePids(pid, byParent, keep);

  const roots = allProcesses.filter((proc) => looksLikeFeishuDaemon(proc.command, options.extensionPath));
  if (!roots.length) return;

  const keptRoots = roots.filter((proc) => keep.has(proc.pid));
  if (keptRoots.length) {
    debugLog("feishu.reap.kept_locked_daemons", {
      pids: keptRoots.map((proc) => proc.pid),
      candidates: roots.length,
    });
  }

  const toKill = new Set<number>();
  for (const proc of roots) {
    // 自己这条不算：本进程命令行里也会出现这些字串，把自己当成根会把**自己名下的子进程**
    // 当残留回收（工具子进程、别的 agent 都会被误杀）。
    if (proc.pid === process.pid) continue;
    if (keep.has(proc.pid)) continue;
    toKill.add(proc.pid);
    collectDescendantPids(proc.pid, byParent, toKill, keep);
  }

  for (const pid of [...toKill].sort((a, b) => b - a)) {
    if (keep.has(pid) || pid === process.pid) continue;
    try { process.kill(pid, "SIGTERM"); } catch {}
  }
}

function collectDescendantPids(pid: number, byParent: Map<number, DaemonProcessInfo[]>, toKill: Set<number>, keep: Set<number>) {
  for (const child of byParent.get(pid) || []) {
    if (keep.has(child.pid)) continue;
    toKill.add(child.pid);
    collectDescendantPids(child.pid, byParent, toKill, keep);
  }
}

/** 把一个 pid 的整棵子树并进 `out`（含多层中间壳）：用于「活着的 daemon 全家都不许动」。 */
function collectSubtreePids(rootPid: number, byParent: Map<number, DaemonProcessInfo[]>, out: Set<number>) {
  const stack = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (stack.length) {
    const pid = stack.pop() as number;
    for (const child of byParent.get(pid) || []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.add(child.pid);
      stack.push(child.pid);
    }
  }
}

function listProcesses() {
  const result = spawnSync("ps", ["-wwaxo", "pid=,ppid=,command="], { encoding: "utf8" });
  if (result.status !== 0) return [] as DaemonProcessInfo[];

  const processes: DaemonProcessInfo[] = [];
  for (const line of result.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const command = match[3] || "";
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    processes.push({ pid, ppid, command });
  }
  return processes;
}

function looksLikeFeishuDaemon(command: string, extensionPath: string) {
  // 启动命令经 quoteShell 处理，每个参数单独加引号（'--mode' 'rpc'），
  // 直接匹配 "--mode rpc" 永远失败 —— 那样残留的 daemon 空壳（bash + tail 喂 stdin）
  // 永远不会被 reap 掉。所以先去引号再匹配。
  //
  // 2026-11-13 起 daemon 不再带 --no-* 开关（与 TUI 等同），判据改为三件套：
  // rpc 模式 + 给 stdin 续命的 `tail -f /dev/null` + `-e` 紧跟本实例入口。
  // 只「引用了启动命令」的脚本 / heredoc 缺那只 tail，仍然认不出来。
  const normalized = command.replace(/'/g, "");
  const hasDaemonShape = normalized.includes("--mode rpc")
    && normalized.includes("tail -f /dev/null");
  if (!hasDaemonShape) return false;
  if (!extensionPath) return false;
  // 入口路径必须**紧跟在 `-e` 后面**（daemon 的启动形状），而不是「命令行里提到过这个路径」：
  // 否则一段只是引用了启动命令的脚本 / heredoc（测试探针、重启脚本）也会被当成 daemon 回收。
  return normalized.includes(`-e ${extensionPath}`);
}

/**
 * 收掉 daemon 的启动壳 `bash -lc 'tail -f /dev/null | exec pi …'`。
 *
 * 只 kill 父 bash 是不够的：`tail -f /dev/null` 是它的**兄弟子进程**，父 bash 一死就被
 * reparent 到 init，永久挂着——每重启一次漏一个（2026-10-23 实测：一次 /restart 后
 * 孤儿 tail 从 7 涨到 8）。所以安全时按进程组整组收。
 *
 * 安全边界：detached spawn 的 launcher 自成一组（pgid == pid），组里只有 bash + tail + 本进程；
 * 命令行里必须同时出现 `tail -f /dev/null` 与 `feishu/index.ts` 才动手，
 * 否则（比如在用户终端里前台跑）宁可什么都不杀。
 */
export function terminateLauncherParent() {
  if (process.platform === "win32") return;
  const parentPid = process.ppid;
  if (!parentPid || parentPid <= 1) return;

  const result = spawnSync("ps", ["-wwaxo", "pid=,pgid=,command="], { encoding: "utf8" });
  if (result.status !== 0) return;

  const line = result.stdout.split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(`${parentPid} `));
  if (!line) return;
  if (!line.includes("tail -f /dev/null") || !line.includes("feishu/index.ts")) return;
  const pgid = Number(line.split(/\s+/)[1]);
  if (Number.isFinite(pgid) && pgid === parentPid) {
    try {
      process.kill(-pgid, "SIGTERM");
      return;
    } catch {}
  }
  try { process.kill(parentPid, "SIGTERM"); } catch {}
}

async function withDaemonSpawnLock<T>(fn: () => Promise<T>): Promise<T> {
  const lockPath = `${gatewayLockPath()}.spawn.lock`;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (tryAcquireSpawnLock(lockPath)) {
      try {
        return await fn();
      } finally {
        try { rmSync(lockPath, { recursive: true, force: true }); } catch {}
      }
    }
    await sleep(25);
  }
  // Last resort: run without the spawn lock. The daemon-side gateway lock still
  // prevents duplicate live Feishu connections.
  return fn();
}

function tryAcquireSpawnLock(lockPath: string) {
  try {
    mkdirSync(lockPath, { recursive: false });
    return true;
  } catch {
    try {
      const age = Date.now() - statSync(lockPath).mtimeMs;
      if (age > 30_000) rmSync(lockPath, { recursive: true, force: true });
    } catch {}
    return false;
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
