/**
 * 需求群的运行态标记（播报 / 头像 / 提前 @ / 建群错误）保存在工作区 `.pi/feishu`
 * 本地状态文件里，不再写仓库的 `manifest.json`。
 *
 * 为什么不写 manifest：桥接的阶段同步与 `feishu_stage_notify` 会直接改这些值；
 * manifest 属于版本库文件，后台自动写入会让只读的 `main` 工作区出现未提交修改，
 * 污染交付登记与主线流程。状态文件落在已忽略的 `.pi/feishu/` 下，按需求 ID 记录。
 *
 * 落盘位置（2026-12-23 用户要求「以 main 分支为准」）：同一个需求可能同时存在于
 * 特性分支 worktree、pool worktree（`feishu-pool-wip`）和主工作区，物理路径不同但
 * 是同一份需求。因此状态文件统一落**主工作区**（`git worktree list` 的第一条），
 * 从任何一个 worktree 推进阶段都读/写同一份标记，不会重复播报或重复 @。
 * 非 git 目录（单测、普通目录）仍落就近工作区，行为与以前一致。
 *
 * 读取时如果没有本地记录，仍回退读旧 manifest 字段，保证升级后不重复播报/打头像。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { debugLog } from "./debug.ts";

export type NeedRuntimeState = {
  announced_stage?: string;
  avatar_stage?: string;
  noticed_stages?: string[];
  group_error?: string;
};

type StateStore = { needs: Record<string, NeedRuntimeState> };

const STATE_FILE = "need-runtime-state.json";

function rootFromPath(path: string): string {
  const norm = resolve(path);
  const markers = [`${sep}知识库${sep}需求池${sep}`, `${sep}需求池${sep}`];
  for (const marker of markers) {
    const idx = norm.lastIndexOf(marker);
    if (idx > 0) return norm.slice(0, idx);
  }
  if (norm.endsWith(`${sep}知识库${sep}需求池`)) return norm.slice(0, -`${sep}知识库${sep}需求池`.length);
  if (norm.endsWith(`${sep}需求池`)) return norm.slice(0, -`${sep}需求池`.length);
  return resolve(norm, "../..");
}

/** 需求目录（或需求池根目录）所属工作区根。 */
export function workspaceRootOfNeedDir(needDir: string): string {
  return rootFromPath(needDir);
}

/** 就近工作区根 → 主工作区根的缓存（每读取一次状态都跑 git 太贵） */
const mainRootCache = new Map<string, string>();

/** 单测用：清掉主工作区缓存 */
export function resetMainRootCacheForTests(): void {
  mainRootCache.clear();
}

function realPathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * 由就近工作区根反查主工作区根（`git worktree list` 的第一条）。
 *
 * 非 git 目录（单测、普通文件夹）或 git 不可用时原样返回，调用方仍拿就近路径。
 * 这就是「以 main 为准」的落点：特性分支 worktree 与 pool worktree 都指向同一个主工作区。
 */
function mainRootOf(workspaceRoot: string): string {
  const cached = mainRootCache.get(workspaceRoot);
  if (cached) return cached;
  let resolved = workspaceRoot;
  // worktree 的 .git 是文件、普通仓库是目录，两者都可交给 git 自己认
  if (existsSync(join(workspaceRoot, ".git"))) {
    try {
      const out = execFileSync("git", ["-C", workspaceRoot, "worktree", "list", "--porcelain"], {
        timeout: 5000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const first = out
        .split(/\r?\n/)
        .find((line) => line.startsWith("worktree "));
      if (first) resolved = realPathOrResolve(first.slice("worktree ".length).trim());
    } catch (error) {
      // 不阻断：退回就近工作区，只是跨 worktree 共享失效
      debugLog("feishu.need_state.main_root_failed", {
        workspaceRoot,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  mainRootCache.set(workspaceRoot, resolved);
  return resolved;
}

/** 运行态状态文件路径（统一落主工作区的已忽略 `.pi/feishu/`）。 */
export function needRuntimeStatePath(needDir: string): string {
  return join(mainRootOf(workspaceRootOfNeedDir(needDir)), ".pi", "feishu", STATE_FILE);
}

function readManifestJson(needDir: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(join(needDir, "manifest.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function needIdOf(needDir: string): string {
  const id = readManifestJson(needDir).id;
  if (typeof id === "string" && id) return id;
  return basename(resolve(needDir)) || "unknown";
}

function legacyState(needDir: string): NeedRuntimeState {
  const data = readManifestJson(needDir);
  const out: NeedRuntimeState = {};
  if (typeof data.announced_stage === "string" && data.announced_stage) out.announced_stage = data.announced_stage;
  if (typeof data.avatar_stage === "string" && data.avatar_stage) out.avatar_stage = data.avatar_stage;
  if (Array.isArray(data.noticed_stages)) {
    out.noticed_stages = data.noticed_stages.filter((item): item is string => typeof item === "string");
  }
  if (typeof data.group_error === "string" && data.group_error) out.group_error = data.group_error;
  return out;
}

function readStore(file: string): StateStore {
  if (!existsSync(file)) return { needs: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const needs = parsed.needs;
    if (!needs || typeof needs !== "object" || Array.isArray(needs)) return { needs: {} };
    return { needs: { ...(needs as Record<string, NeedRuntimeState>) } };
  } catch {
    return { needs: {} };
  }
}

function writeStore(file: string, store: StateStore): boolean {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, `${JSON.stringify(store, null, 2)}\n`);
    return true;
  } catch (err) {
    debugLog("feishu.need_state.write_failed", {
      file,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export function readNeedRuntimeState(needDir: string): NeedRuntimeState {
  const file = needRuntimeStatePath(needDir);
  const store = readStore(file);
  const id = needIdOf(needDir);
  if (Object.prototype.hasOwnProperty.call(store.needs, id)) return { ...store.needs[id] };
  return legacyState(needDir);
}

function patchState(needDir: string, patch: NeedRuntimeState): boolean {
  const file = needRuntimeStatePath(needDir);
  const store = readStore(file);
  const id = needIdOf(needDir);
  const current = Object.prototype.hasOwnProperty.call(store.needs, id)
    ? { ...store.needs[id] }
    : legacyState(needDir);
  const next: NeedRuntimeState = { ...current, ...patch };
  for (const key of Object.keys(patch) as Array<keyof NeedRuntimeState>) {
    if (patch[key] === undefined) delete next[key];
  }
  store.needs[id] = next;
  return writeStore(file, store);
}

export function replaceNeedRuntimeState(needDir: string, state: NeedRuntimeState): boolean {
  const file = needRuntimeStatePath(needDir);
  const store = readStore(file);
  store.needs[needIdOf(needDir)] = { ...state };
  return writeStore(file, store);
}

export function clearNeedStageFlags(needDir: string): boolean {
  const state = readNeedRuntimeState(needDir);
  const next: NeedRuntimeState = {};
  if (state.group_error) next.group_error = state.group_error;
  return replaceNeedRuntimeState(needDir, next);
}

export function setNeedAnnouncedStage(needDir: string, stage: string): void {
  if (!patchState(needDir, { announced_stage: stage })) {
    debugLog("feishu.group.announced_stage_write_failed", { needDir });
  }
}

export function setNeedAvatarStage(needDir: string, stage: string): void {
  if (!patchState(needDir, { avatar_stage: stage })) {
    debugLog("feishu.group.avatar_stage_write_failed", { needDir });
  }
}

export function setNeedGroupError(needDir: string, error: string): void {
  if (!patchState(needDir, { group_error: error.slice(0, 200) })) {
    debugLog("feishu.pool.group_error_write_failed", { needDir });
  }
}

export function readNoticedStagesState(needDir: string): string[] {
  const list = readNeedRuntimeState(needDir).noticed_stages;
  return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
}

export function markStageNoticedState(needDir: string, stage: string): boolean {
  const list = readNoticedStagesState(needDir);
  if (!list.includes(stage)) list.push(stage);
  const ok = patchState(needDir, { noticed_stages: list });
  if (!ok) debugLog("feishu.stage_notice.mark_failed", { needDir, stage });
  return ok;
}
