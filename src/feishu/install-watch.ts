/**
 * 安装漂移检测：长期运行的 daemon 可能仍在执行「已被替换掉」的 Pi 代码。
 *
 * 2026-12-12 事故：桥接 daemon 于两天前启动（那时 pi 1.8.0），之后 `pi update` 把
 * `install/releases/1.8.0` 整个删掉。进程本身还活着，但 pi 的 bundle chunk 是**按需懒加载**的，
 * 第一次需要 `openai-responses-*.js` 时才去 import 那个早已不存在的文件：
 *
 *   ERR_MODULE_NOT_FOUND .../install/releases/1.8.0/.../chunks/openai-responses-AVMLOXIQ.js
 *
 * 结果是这一轮 assistant 消息 stopReason=error、content 为空，飞书侧只看到 "No response."。
 * 这类故障只在「某个此前没被加载过的代码路径」被走到时才触发，可以潜伏好几天。
 *
 * 判定口径：**比版本号，不比路径字符串**。
 * - 正在运行的版本从进程自身反推（`process.argv[1]` → realpath → `install/releases/<ver>`），
 *   不能用 `import.meta.resolve`：pi 用 jiti 以 `data:` URL 求值扩展，那里解析会抛
 *   ERR_UNSUPPORTED_RESOLVE_REQUEST；原生 import 又会因为桥接只把 pi 声明成 peerDependency 而抛
 *   ERR_MODULE_NOT_FOUND。两者都只会静默走进 catch，让检测永远返回「无漂移」。
 * - 磁盘上的版本读 `<agentDir>/install/current-version`（`PI_CODING_AGENT_DIR`，不是 PI_AGENT_DIR）。
 * - 只有当两边版本**都已知**、指向**同一个 agent 目录**、且目标 release **确实已落盘**时才算漂移；
 *   否则宁可不重启（`pi update` 进行中、npm 安装的 pi、自定义 agent dir）。
 *
 * 本模块只做**判定**，不负责重启：重启走既有的 `requestRestart`（票据 + worker + 回执）。
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RELEASES_SEGMENT = "/install/releases/";
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
/** 版本段只允许版本号样式，避免把 `install/releases/../x` 这类路径当 release */
const VERSION_SEGMENT = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;

/** 无法判定时的原因，只进日志（也只在日志里说一次），不展示给用户 */
export type DriftUnknownReason =
  | "no_running_release"
  | "no_current_version"
  | "different_agent_dir"
  | "installed_release_missing";

export type InstallDrift = {
  /** 正在运行的 release 目录（从进程自身反推） */
  runningRelease?: string;
  runningVersion?: string;
  /** 磁盘上 current-version 指向的 release 目录（重启后会运行的版本） */
  installedRelease?: string;
  installedVersion?: string;
  /** 两边版本都已知且不同，且目标 release 已落盘时为 true；无法判定一律 false */
  drifted: boolean;
  reason?: DriftUnknownReason;
};

export type ReleasePath = {
  /** `.../install/releases/<version>` 之前的部分，即 agent 目录 */
  agentDir: string;
  /** release 目录 */
  releaseDir: string;
  version: string;
};

function toPosixPath(path: string): string {
  return path.replace(/\\/g, "/");
}

/** realpath 尽力而为：目标已被删（正是事故场景）时退回原路径，不抛错 */
function realpathOrSelf(path: string): string {
  try {
    return toPosixPath(realpathSync(path));
  } catch {
    return toPosixPath(path);
  }
}

/**
 * 解析 `.../install/releases/<version>` 形态的路径。
 * 取**最后**一个 `install/releases` 段（与 versionOfRelease 口径一致），
 * 且版本段必须是版本号样式。
 */
export function parseReleasePath(path: string | undefined): ReleasePath | undefined {
  if (!path) return undefined;
  const normalized = toPosixPath(path);
  const idx = normalized.lastIndexOf(RELEASES_SEGMENT);
  if (idx <= 0) return undefined;
  const version = normalized.slice(idx + RELEASES_SEGMENT.length).split("/")[0];
  if (!version || !VERSION_SEGMENT.test(version) || version === "." || version === "..") return undefined;
  const agentDir = normalized.slice(0, idx);
  return { agentDir, releaseDir: `${agentDir}${RELEASES_SEGMENT}${version}`, version };
}

/** 从任一模块/二进制路径反推 `.../install/releases/<version>`；不在 managed 安装里返回 undefined。 */
export function releaseDirFromPath(resolvedPath: string | undefined): string | undefined {
  return parseReleasePath(resolvedPath)?.releaseDir;
}

/** `.../install/releases/1.9.1` → `1.9.1` */
export function versionOfRelease(release: string | undefined): string | undefined {
  return parseReleasePath(release)?.version;
}

/**
 * 默认实现：从进程自身的入口反推正在运行的 release。
 *
 * daemon 是被 `~/.pi/agent/bin/pi ... --mode rpc -e <扩展>` 拉起的：那个 shell 引导脚本最终
 * exec 到 `install/releases/<ver>/node_modules/.bin/pi`（指向 dist/bundle/cli.js 的软链），
 * 所以 `realpathSync(process.argv[1])` 就落在真正被加载的 release 里。
 */
export function resolveRunningReleaseFromArgv(argv: readonly string[] = process.argv): string | undefined {
  const entry = argv[1];
  if (!entry || entry.startsWith("data:") || entry.startsWith("file://")) return undefined;
  return releaseDirFromPath(realpathOrSelf(entry));
}

/** 默认实现：agent 目录，`PI_CODING_AGENT_DIR`（`--agent-dir` 也会设它）优先，其次 `~/.pi/agent`。 */
export function defaultAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  return envDir ? toPosixPath(envDir) : toPosixPath(join(homedir(), ".pi", "agent"));
}

/** 默认实现：读 `<agentDir>/install/current-version`（pi 的 managed 安装指针）。 */
function defaultReadCurrentVersion(agentDir: string): string | undefined {
  try {
    const raw = readFileSync(join(agentDir, "install", "current-version"), "utf8").trim();
    return raw && VERSION_SEGMENT.test(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

export type DetectOptions = {
  /** 注入：返回**正在运行**的 pi 包入口绝对路径 */
  resolvePiPackage?: () => string | undefined;
  /** 注入：返回磁盘上 current-version 的内容 */
  readCurrentVersion?: () => string | undefined;
  /** 注入：pi agent 目录，默认 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent` */
  agentDir?: string;
  /** 注入：路径存在性判定（测试用） */
  exists?: (path: string) => boolean;
};

/** 判定当前进程是否跑在「已不是最新」的 release 上。 */
export function detectInstallDrift(options: DetectOptions = {}): InstallDrift {
  const exists = options.exists ?? existsSync;
  const agentDirRaw = options.agentDir ?? defaultAgentDir();
  const agentDir = realpathOrSelf(agentDirRaw);

  const runningPath = (options.resolvePiPackage ?? resolveRunningReleaseFromArgv)();
  const running = parseReleasePath(runningPath ? realpathOrSelf(runningPath) : undefined);
  const runningRelease = running?.releaseDir;
  const runningVersion = running?.version;

  const version = (options.readCurrentVersion ?? (() => defaultReadCurrentVersion(agentDir)))()?.trim() || undefined;
  const installedRelease = version ? toPosixPath(join(agentDir, "install", "releases", version)) : undefined;

  const result: InstallDrift = { runningRelease, runningVersion, installedRelease, installedVersion: version, drifted: false };

  if (!runningRelease || !runningVersion) return { ...result, reason: "no_running_release" };
  if (!installedRelease || !version) return { ...result, reason: "no_current_version" };

  // 同一个 agent 目录才算同一套 managed 安装：比较 agent 根目录的 realpath，
  // 这样软链目录（/home → /data00）不会被当成两套安装
  const runningAgentDir = running?.agentDir;
  const sameAgentDir = Boolean(runningAgentDir)
    && (realpathOrSelf(runningAgentDir!) === agentDir || toPosixPath(runningAgentDir!) === toPosixPath(agentDirRaw));
  if (!sameAgentDir) return { ...result, reason: "different_agent_dir" };

  // 目标 release 还没落盘（pi update 进行中 / 预置安装）时不能据此重启，否则会重启进半装的版本
  if (!exists(join(installedRelease, "node_modules", PI_PACKAGE))) {
    return { ...result, reason: "installed_release_missing" };
  }

  return { ...result, drifted: runningVersion !== version };
}
