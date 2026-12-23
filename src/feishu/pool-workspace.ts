/**
 * 飞书任务池数据独立工作区（pool worktree）。
 *
 * 为什么要有这一层：飞书会话与后台进程默认 cwd 是主工作区，而主工作区必须保持只读，
 * 否则桥接创建任务、建任务集、改组状态时会把 知识库/需求池 改成未提交状态，挡住主线的快进合并。
 * 所以任务池/任务集数据改在仓库旁的独立 git worktree（分支 feishu-pool-wip）上读写，
 * 防抖提交后推临时分支、经 Gitee PR 合回 main，再把主工作区快进到最新。
 *
 * 数据仍在 git 里：面板立即读写 pool worktree；合回 main 后需求会话也能在最新主线看到。
 * 运行态状态（头像缓存、幂等标记）仍然落在各自工作区的 .pi/feishu 下，不进版本库。
 *
 * 2026-12-23 补：每轮同步先 `alignPoolBranchWithMain` 把 pool 分支对齐到 `origin/main`。
 * 旧实现只有 `publishPoolChanges`（有本地池提交时）才顺手 merge origin/main，没人动面板时
 * pool 分支会一直停在创建时的旧主线 —— Pi 侧推进阶段（kb_need_advance 合入 main）不会经过
 * 桥接写池，头像同步/阶段播报就都读不到新需求（反馈：「部署测试服完成后群头像没从开发中变测试中」）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { debugLog } from "./debug.ts";

/** pool worktree 上承载任务池数据的分支（本地工作分支，不直接推送） */
export const POOL_BRANCH = "feishu-pool-wip";
/** 池数据在仓库里的固定相对路径（与 requirement-list 的 REQUIREMENT_POOL_SEGMENTS 一致） */
const POOL_SEGMENTS = ["知识库", "需求池"] as const;
/** 防抖时长：面板连续操作合并成一次提交/合并，避免每一步都开 PR */
const SYNC_DEBOUNCE_MS = 1200;

export type PoolWorkspace = {
  /** 主工作区（仓库根） */
  mainRoot: string;
  /** 专属 pool worktree 根 */
  workspace: string;
  /** pool worktree 里的 知识库/需求池 */
  poolRoot: string;
};

type RunResult = { ok: boolean; out: string };

const workspaceCache = new Map<string, PoolWorkspace>();
const pendingRoots = new Set<string>();
let syncTimer: ReturnType<typeof setTimeout> | undefined;

/** 单测用：清掉缓存和定时器，避免相互影响 */
export function resetPoolWorkspaceForTests(): void {
  workspaceCache.clear();
  pendingRoots.clear();
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = undefined;
}

function runCommand(command: string, args: string[], cwd: string, timeout = 20_000): RunResult {
  try {
    const out = execFileSync(command, args, {
      cwd,
      timeout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, out: out.trim() };
  } catch (error) {
    const e = error as { stdout?: unknown; stderr?: unknown; message?: string };
    const text = (value: unknown) =>
      typeof value === "string" ? value : Buffer.isBuffer(value) ? value.toString("utf8") : "";
    const out = `${text(e.stdout)}${text(e.stderr)}${e.message ?? ""}`.trim();
    return { ok: false, out: out.slice(-600) };
  }
}

function git(cwd: string, args: string[], timeout = 20_000): RunResult {
  return runCommand("git", ["-C", cwd, ...args], cwd, timeout);
}

function realPathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** 当前 cwd 所属仓库的主工作区路径；不是 git 仓库返回 null */
function mainWorktreeOf(cwd: string): string | null {
  const listed = git(cwd, ["worktree", "list", "--porcelain"], 5000);
  if (!listed.ok) return null;
  for (const line of listed.out.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) return realPathOrResolve(line.slice("worktree ".length).trim());
  }
  return null;
}

/** pool worktree 默认放在主工作区同级的 `<仓库名>-feishu-pool`，可用环境变量覆盖 */
export function poolWorkspacePathFor(mainRoot: string): string {
  const fromEnv = process.env.FEISHU_POOL_WORKSPACE?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(dirname(mainRoot), `${basename(mainRoot)}-feishu-pool`);
}

function isWorktreeRegistered(mainRoot: string, workspace: string): boolean {
  const listed = git(mainRoot, ["worktree", "list", "--porcelain"], 5000);
  if (!listed.ok) return false;
  const target = realPathOrResolve(workspace);
  for (const line of listed.out.split(/\r?\n/)) {
    if (!line.startsWith("worktree ")) continue;
    if (realPathOrResolve(line.slice("worktree ".length).trim()) === target) return true;
  }
  return false;
}

function ensurePoolWorktree(mainRoot: string, workspace: string): boolean {
  if (isWorktreeRegistered(mainRoot, workspace) && existsSync(join(workspace, ".git"))) return true;
  if (existsSync(workspace)) {
    debugLog("feishu.pool.workspace_path_busy", { mainRoot, workspace });
    return false;
  }
  mkdirSync(dirname(workspace), { recursive: true });
  // 建 worktree 前尽量拉一次远端，拿最新 main 作起点；网络失败不算致命，退回本地已有引用
  git(mainRoot, ["fetch", "origin", "--quiet"], 8000);
  const base = git(mainRoot, ["rev-parse", "--verify", "--quiet", "origin/main"], 5000).ok
    ? "origin/main"
    : "HEAD";
  const branchExists = git(
    mainRoot,
    ["show-ref", "--verify", "--quiet", `refs/heads/${POOL_BRANCH}`],
    5000,
  ).ok;
  const added = branchExists
    ? git(mainRoot, ["worktree", "add", workspace, POOL_BRANCH], 30_000)
    : git(mainRoot, ["worktree", "add", "-b", POOL_BRANCH, workspace, base], 30_000);
  if (!added.ok) {
    debugLog("feishu.pool.worktree_add_failed", { mainRoot, workspace, output: added.out });
    return false;
  }
  return true;
}

/**
 * 从 poolRoot 反查主工作区根。pool worktree 的 `知识库/需求池` 不能按往上两层算，
 * 那会落到 pool worktree 自己；用 git 公共目录定位真正的仓库根。
 */
export function mainRepoRootForPool(poolRoot: string): string | undefined {
  const target = realPathOrResolve(poolRoot);
  for (const info of workspaceCache.values()) {
    if (realPathOrResolve(info.poolRoot) === target) return info.mainRoot;
  }
  const common = git(poolRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"], 5000);
  if (common.ok && common.out) {
    const root = dirname(resolve(poolRoot, common.out));
    if (existsSync(root)) return realPathOrResolve(root);
  }
  return undefined;
}

/**
 * 找到或创建任务池专属 worktree。返回 null 表示这是一个普通 git 仓（缺需求池/缺远端）
 * 或创建失败，调用方应视作「没有可读写的需求池」，**不要**退回写主工作区。
 */
export function ensurePoolWorkspace(cwd: string): PoolWorkspace | null {
  const configured = process.env.FEISHU_POOL_WORKSPACE?.trim();
  if (configured) {
    const workspace = resolve(configured);
    const poolRoot = join(workspace, ...POOL_SEGMENTS);
    if (!existsSync(poolRoot)) return null;
    return { mainRoot: resolve(cwd), workspace, poolRoot };
  }
  const mainRoot = mainWorktreeOf(cwd);
  if (!mainRoot) return null;
  const cached = workspaceCache.get(mainRoot);
  if (cached && existsSync(cached.poolRoot)) {
    schedulePoolSync(cached.mainRoot);
    return cached;
  }
  if (!existsSync(join(mainRoot, ...POOL_SEGMENTS))) return null;
  if (!git(mainRoot, ["remote", "get-url", "origin"], 5000).ok) return null;

  const workspace = poolWorkspacePathFor(mainRoot);
  if (!ensurePoolWorktree(mainRoot, workspace)) return null;
  const poolRoot = join(workspace, ...POOL_SEGMENTS);
  if (!existsSync(poolRoot)) {
    debugLog("feishu.pool.workspace_missing_pool", { mainRoot, workspace });
    return null;
  }
  const info: PoolWorkspace = { mainRoot, workspace, poolRoot };
  workspaceCache.set(mainRoot, info);
  schedulePoolSync(mainRoot);
  return info;
}

/**
 * 桥接所有读写需求池的入口都走这里：主工作区命中仓库时自动转向 pool worktree，
 * 普通临时目录/单测目录仍返回 `<cwd>/知识库/需求池`。
 */
export function poolRootForCwd(cwd: string): string | undefined {
  const info = ensurePoolWorkspace(cwd);
  if (info) return info.poolRoot;
  // 明确是带需求池的本仓库主工作区却建不出 worktree 时，返回 undefined 让上层报错，而不是写主工作区
  const mainRoot = mainWorktreeOf(cwd);
  if (mainRoot && existsSync(join(mainRoot, ...POOL_SEGMENTS))) return undefined;
  return join(cwd, ...POOL_SEGMENTS);
}

/** 把 pool worktree 上的改动提交到本地分支；无改动返回 false */
export function commitPoolChanges(info: PoolWorkspace): { ok: boolean; committed: boolean; error?: string } {
  const status = git(info.workspace, ["status", "--porcelain", "--", "知识库/需求池"], 15_000);
  if (!status.ok) return { ok: false, committed: false, error: status.out };
  if (!status.out) return { ok: true, committed: false };
  const added = git(info.workspace, ["add", "-A", "--", "知识库/需求池"], 15_000);
  if (!added.ok) return { ok: false, committed: false, error: added.out };
  const committed = git(
    info.workspace,
    ["commit", "-m", "chore(任务池): 飞书面板变更同步"],
    30_000,
  );
  if (!committed.ok) return { ok: false, committed: false, error: committed.out };
  return { ok: true, committed: true };
}

function repoSlugOf(mainRoot: string): string | undefined {
  const remote = git(mainRoot, ["remote", "get-url", "origin"], 5000);
  if (!remote.ok) return undefined;
  const match = remote.out.match(/gitee\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
  if (!match) return undefined;
  return `${match[1]}/${match[2]}`;
}

/**
 * 把 pool worktree 的本地提交推成临时分支，走 Gitee PR（建 PR → 审查 → 触发检查 → 合并），
 * 成功后把主工作区快进到最新 main，并把 pool 分支快进到新的 main。失败只记日志，不丢本地提交。
 */
export function publishPoolChanges(info: PoolWorkspace): { ok: boolean; error?: string } {
  const fetched = git(info.workspace, ["fetch", "origin", "--quiet"], 30_000);
  if (!fetched.ok) return { ok: false, error: `fetch 失败：${fetched.out}` };
  const ahead = git(info.workspace, ["rev-list", "--count", "origin/main..HEAD"], 5000);
  if (!ahead.ok) return { ok: false, error: `统计领先提交失败：${ahead.out}` };
  if (Number(ahead.out || "0") <= 0) return { ok: true };

  const isAncestor = git(info.workspace, ["merge-base", "--is-ancestor", "origin/main", "HEAD"], 5000);
  if (!isAncestor.ok) {
    const rebased = git(info.workspace, ["rebase", "origin/main"], 30_000);
    if (!rebased.ok) {
      git(info.workspace, ["rebase", "--abort"], 10_000);
      return { ok: false, error: `rebase origin/main 冲突：${rebased.out}` };
    }
  }

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const hms = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const tempBranch = `dev/r${ymd}-feishu-pool-${hms}`;
  const pushed = git(info.workspace, ["push", "origin", `HEAD:refs/heads/${tempBranch}`], 30_000);
  if (!pushed.ok) return { ok: false, error: `推送临时分支失败：${pushed.out}` };

  const failedCleanup = (reason: string): { ok: false; error: string } => {
    git(info.mainRoot, ["push", "origin", "--delete", tempBranch], 20_000);
    return { ok: false, error: reason };
  };
  const created = runCommand(
    "gitee",
    [
      "pr",
      "create",
      "-t",
      "chore(任务池): 飞书任务池数据同步",
      "-b",
      "飞书桥接在独立 pool worktree 上的任务池/任务集变更，自动同步回 main。",
      "--base",
      "main",
      "--head",
      tempBranch,
      "--json",
      "--no-tui",
    ],
    info.mainRoot,
    30_000,
  );
  const prNumber = created.out.match(/"number"\s*:\s*(\d+)/)?.[1];
  if (!created.ok || !prNumber) {
    return failedCleanup(`创建 PR 失败：${created.out || "未解析到 PR 编号"}`);
  }
  runCommand("gitee", ["pr", "review", prNumber, "--no-tui"], info.mainRoot, 30_000);
  const slug = repoSlugOf(info.mainRoot);
  if (slug) {
    runCommand(
      "gitee",
      ["api", `/repos/${slug}/pulls/${prNumber}/test`, "-X", "POST", "--no-tui"],
      info.mainRoot,
      30_000,
    );
  }
  const merged = runCommand(
    "gitee",
    ["pr", "merge", prNumber, "--method", "merge", "--delete-branch", "--json", "--no-tui"],
    info.mainRoot,
    30_000,
  );
  if (!merged.ok) return { ok: false, error: `合并 PR #${prNumber} 失败：${merged.out}` };

  git(info.mainRoot, ["fetch", "origin", "--quiet"], 30_000);
  const pulled = git(info.mainRoot, ["pull", "--ff-only"], 30_000);
  if (!pulled.ok) {
    debugLog("feishu.pool.main_pull_failed", { mainRoot: info.mainRoot, output: pulled.out });
  }
  git(info.workspace, ["fetch", "origin", "--quiet"], 30_000);
  const synced = git(info.workspace, ["merge", "--ff-only", "origin/main"], 30_000);
  if (!synced.ok) {
    debugLog("feishu.pool.workspace_ff_failed", { workspace: info.workspace, output: synced.out });
  }
  debugLog("feishu.pool.synced", { branch: tempBranch, pr: prNumber });
  return { ok: true };
}

/**
 * 把 pool 分支对齐到主线 `origin/main`（主线 ref 由主线集成流程 fetch 更新）。
 * 能快进就快进；pool 上已有本地池提交（面板写入）时退回 rebase，冲突则 abort 留给人工，
 * 不丢本地提交（下次再试）。返回动作供日志与单测断言。
 */
export function alignPoolBranchWithMain(info: PoolWorkspace): {
  ok: boolean;
  action?: "ff" | "rebase";
  error?: string;
} {
  const exists = git(info.workspace, ["rev-parse", "--verify", "--quiet", "origin/main"], 5000);
  if (!exists.ok) return { ok: true };
  const contained = git(info.workspace, ["merge-base", "--is-ancestor", "origin/main", "HEAD"], 5000);
  if (contained.ok) return { ok: true };
  const ff = git(info.workspace, ["merge", "--ff-only", "origin/main"], 30_000);
  if (ff.ok) return { ok: true, action: "ff" };
  const rebased = git(info.workspace, ["rebase", "origin/main"], 30_000);
  if (rebased.ok) return { ok: true, action: "rebase" };
  git(info.workspace, ["rebase", "--abort"], 10_000);
  return { ok: false, error: rebased.out };
}

function syncOne(info: PoolWorkspace): void {
  const committed = commitPoolChanges(info);
  if (!committed.ok) {
    debugLog("feishu.pool.commit_failed", { workspace: info.workspace, error: committed.error });
    return;
  }
  // 主线可能早已把需求推进到新阶段（Pi 侧合入 main）；不对齐就永远读的是旧池
  const aligned = alignPoolBranchWithMain(info);
  if (!aligned.ok) {
    debugLog("feishu.pool.align_failed", { workspace: info.workspace, error: aligned.error });
  } else if (aligned.action) {
    debugLog("feishu.pool.aligned", { workspace: info.workspace, action: aligned.action });
  }
  const ahead = git(info.workspace, ["rev-list", "--count", "origin/main..HEAD"], 5000);
  if (!ahead.ok || Number(ahead.out || "0") <= 0) return;
  const published = publishPoolChanges(info);
  if (!published.ok) {
    debugLog("feishu.pool.publish_failed", { workspace: info.workspace, error: published.error });
  }
}

function schedulePoolSync(mainRoot: string): void {
  if (process.env.FEISHU_POOL_AUTOSYNC === "0") return;
  pendingRoots.add(mainRoot);
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = undefined;
    const roots = [...pendingRoots];
    pendingRoots.clear();
    for (const root of roots) {
      const info = workspaceCache.get(root);
      if (!info) continue;
      try {
        syncOne(info);
      } catch (error) {
        debugLog("feishu.pool.sync_crashed", {
          workspace: info.workspace,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }, SYNC_DEBOUNCE_MS);
  syncTimer.unref?.();
}
