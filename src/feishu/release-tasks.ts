/**
 * 版本任务清单：把「这个版本有哪些需求」从各阶段目录现算出来（发版审查 / 版本完结的唯一数据源）。
 *
 * 口径（见 知识库/需求池/开发中/R-20261202-发版审查与版本完结/02-设计-4.md §2.1）：
 * - 归属两条：manifest 的 `version`（归一去掉 `v` 后相等），或 `collection` 命中**任意已登记任务集**
 *   （2026-12-10 起不再限定版本号形态 —— 发版审查与完成版本要支持预置的「临时任务集」）；
 * - 存量的 `待发布/` 6 条与 `已发生产/` 500+ 条都没有 `version`，所以未归属只统计「未上线四阶段」，
 *   已发生产不计入 —— 否则计数永远不为 0，提示全成噪音；
 * - `已发生产` 只在 `STAGE_ORDER` 里出现，**不进** `REQUIREMENT_STATUS_DIRS`
 *   （那份清单的语义是「已推进任务」，`/pool-undo` 的序号按它算，多一个阶段就会串号）。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isTemporaryCollectionName, readCollections } from "./collections.ts";
import { debugLog } from "./debug.ts";
import { PLANNING_STAGE_DIR } from "./pool-types.ts";
import { REQUIREMENT_STATUS_DIRS } from "./requirement-list.ts";

/** 未上线四阶段（`REQUIREMENT_STATUS_DIRS` 的别名，语义上强调「还没发」） */
export const ACTIVE_STAGE_DIRS = REQUIREMENT_STATUS_DIRS;

/** 已发生产阶段目录名（只在读版本清单时扫描，不进 `REQUIREMENT_STATUS_DIRS`） */
export const RELEASED_STAGE_DIR = "已发生产";

/** 全部阶段，**顺序即先后**（面板按这个顺序展示分布） */
export const STAGE_ORDER = [PLANNING_STAGE_DIR, ...ACTIVE_STAGE_DIRS, RELEASED_STAGE_DIR] as const;

export type StageName = (typeof STAGE_ORDER)[number];

/** 版本号形态：允许 `1.3.6` / `v1.3.6`；`v1.3`、`2026.11` 一类不算版本号 */
/** 版本号形态的正则唯一事实在 collection-version.ts（零依赖，纯函数与卡片共用同一口径） */
export { VERSION_NAME_PATTERN } from "./collection-version.ts";

/**
 * 版本名归一：去空白、去前导 `v`。
 * `ensureVersion` 不归一（`1.3.6` 与 `v1.3.6` 会被登记成两个版本），所以比对前两边都要走这里。
 */
export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^[vV]/, "");
}

/** 一条带阶段的任务（比 `PoolTask` 多 `stage`，供版本相关逻辑使用） */
export type ReleaseTask = {
  id: string;
  name: string;
  stage: StageName;
  /** manifest.version，空串表示未写 */
  version: string;
  /** manifest.collection，空串表示未归集 */
  collection: string;
  createdAt: string;
  dir: string;
};

function readManifest(dir: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
  } catch (err) {
    debugLog("feishu.release.skip", { dir, error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name);
  } catch {
    // 阶段目录不存在是常态（该阶段还没有需求）
    return [];
  }
}

/** 扫全部六个阶段的 manifest（读不到的单条跳过并留痕，不影响其余） */
export function readReleaseTasks(poolRoot: string): ReleaseTask[] {
  const out: ReleaseTask[] = [];
  for (const stage of STAGE_ORDER) {
    const stageDir = join(poolRoot, stage);
    for (const entry of listDir(stageDir)) {
      const dir = join(stageDir, entry);
      const data = readManifest(dir);
      if (!data) continue;
      out.push({
        id: typeof data.id === "string" && data.id ? data.id : entry,
        name: typeof data.name === "string" && data.name ? data.name : entry,
        stage,
        version: typeof data.version === "string" ? data.version.trim() : "",
        collection: typeof data.collection === "string" ? data.collection : "",
        createdAt: typeof data.created_at === "string" ? data.created_at : "",
        dir,
      });
    }
  }
  return out;
}

/**
 * 参与发版的任务集名（原样返回，成员校验要用原始集名；任务集已不属于池，不再按池筛选）。
 *
 * 2026-12-10 黄智样：发版审查与完成版本都要支持「临时任务集」，所以**不再按版本号形态过滤** ——
 * 过滤掉的话临时任务集里的需求永远算不进版本口径（`total` 恒为 0、完成按钮永远是灰的）。
 */
export function versionCollectionNames(poolRoot: string): string[] {
  // 临时任务集专供 hotfix 发版，不进普通版本发版面板/完成版本；普通版本任务集仍照常列出
  return readCollections(poolRoot)
    .filter((c) => !isTemporaryCollectionName(c.name))
    .map((c) => c.name);
}

/** 登记在册的临时任务池名字集合（用于从普通发版口径里排除，避免被算成「未归属」） */
function temporaryCollectionNames(poolRoot: string): Set<string> {
  return new Set(
    readCollections(poolRoot)
      .filter((c) => isTemporaryCollectionName(c.name))
      .map((c) => c.name),
  );
}

export type VersionTasksResult = {
  version: string;
  /** 归属该版本的需求（六个阶段全含，含已发生产） */
  tasks: ReleaseTask[];
  /** 未归属的需求：只含未上线四阶段，按阶段分组 */
  unassigned: ReleaseTask[];
  /** 未归属按阶段的条数（面板顶部常显用） */
  unassignedCounts: Partial<Record<StageName, number>>;
  /** 靠任务集归属命中的原始集名（便于排查「为什么这条算进版本了」） */
  viaCollection: string[];
};

/**
 * 算某个版本的需求明细。
 *
 * `tasks` 里带 `stage`，调用方自己按阶段筛（待发布 / 已发生产 / 中间阶段）。
 */
export function versionTasks(poolRoot: string, version: string): VersionTasksResult {
  const target = normalizeVersion(version);
  const tempNames = temporaryCollectionNames(poolRoot);
  const collections = new Map(versionCollectionNames(poolRoot).map((name) => [name, normalizeVersion(name)]));
  const all = readReleaseTasks(poolRoot);
  const tasks: ReleaseTask[] = [];
  const unassigned: ReleaseTask[] = [];
  const viaCollection = new Set<string>();

  for (const task of all) {
    // 临时任务集成员走 hotfix，不属于普通版本发版口径；也不能算「未归属」污染面板提示
    if (task.collection && (tempNames.has(task.collection) || isTemporaryCollectionName(task.collection))) {
      if (normalizeVersion(task.collection) === target) {
        tasks.push(task);
        viaCollection.add(task.collection);
      }
      continue;
    }
    // 已发生产不再看未归属：存量 500+ 条没有 version，计进去就永远归不了零
    const isActive = (ACTIVE_STAGE_DIRS as readonly string[]).includes(task.stage);
    if (task.version) {
      if (normalizeVersion(task.version) === target) tasks.push(task);
      else if (isActive) unassigned.push(task);
      continue;
    }
    const byCollection = task.collection ? collections.get(task.collection) : undefined;
    if (byCollection !== undefined && byCollection === target) {
      tasks.push(task);
      viaCollection.add(task.collection);
      continue;
    }
    if (isActive) unassigned.push(task);
  }

  const unassignedCounts: Partial<Record<StageName, number>> = {};
  for (const task of unassigned) {
    unassignedCounts[task.stage] = (unassignedCounts[task.stage] ?? 0) + 1;
  }
  return { version: version.trim(), tasks, unassigned, unassignedCounts, viaCollection: [...viaCollection] };
}

/**
 * 全池「没归属任何版本」的需求（未上线四阶段）：面板顶部那行用。
 * 与 `versionTasks().unassigned` 不同 —— 后者是「不属于这个版本」（含别的版本的），
 * 拿它按版本累加会把同一条需求重复计数。
 */
export function unassignedTasks(poolRoot: string): ReleaseTask[] {
  const collections = new Set(versionCollectionNames(poolRoot));
  const tempNames = temporaryCollectionNames(poolRoot);
  return readReleaseTasks(poolRoot).filter((task) => {
    if (!(ACTIVE_STAGE_DIRS as readonly string[]).includes(task.stage)) return false;
    if (task.version) return false;
    if (task.collection && collections.has(task.collection)) return false;
    if (task.collection && (tempNames.has(task.collection) || isTemporaryCollectionName(task.collection))) return false;
    return true;
  });
}

/** 未归属需求按阶段的条数（面板顶部常显用，全局口径，不随版本变化） */
export function unassignedSummary(poolRoot: string): {
  total: number;
  counts: Partial<Record<StageName, number>>;
} {
  const counts: Partial<Record<StageName, number>> = {};
  for (const task of unassignedTasks(poolRoot)) {
    counts[task.stage] = (counts[task.stage] ?? 0) + 1;
  }
  const total = Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0);
  return { total, counts };
}

/** 版本内「待发布」的需求（发版审查的对象） */
export function pendingNeeds(result: VersionTasksResult): ReleaseTask[] {
  return result.tasks.filter((t) => t.stage === "待发布");
}

/** 版本内还没发生产的条目（完成阻塞的主体） */
export function notReleased(result: VersionTasksResult): ReleaseTask[] {
  return result.tasks.filter((t) => t.stage !== RELEASED_STAGE_DIR);
}

/**
 * 未归属里「待发布」的条目（**单版本口径**：含属于别的版本的待发布）。
 *
 * 只用于展示单个版本的未归属明细；完成门禁与面板顶部必须用 `danglingPendingTasks` /
 * `unassignedSummary`，否则 A 版本会被 B 版本的待发布需求挡死。
 */
export function unassignedPending(result: VersionTasksResult): ReleaseTask[] {
  return result.unassigned.filter((t) => t.stage === "待发布");
}

/**
 * 全局「悬空待发布」：没有任何版本号的待发布需求，谁来关版本都会被它挡住。
 *
 * 不能用 `versionTasks().unassignedPending` 当完成门禁：那个口径是「不属于这个版本」，
 * 包含**属于别的版本**的待发布条目 —— A 版本会被 B 版本的待发布需求永远挡死。
 */
export function danglingPendingTasks(poolRoot: string): ReleaseTask[] {
  return unassignedTasks(poolRoot).filter((task) => task.stage === "待发布");
}

/** 版本是否已全部上线（任务非空 + 一条未发都没有 + 没有悬空的待发布） */
export function canCompleteVersion(poolRoot: string, version: string): {
  ok: boolean;
  result: VersionTasksResult;
  blockers: ReleaseTask[];
} {
  const result = cachedVersionTasks(poolRoot, version);
  const blockers = [...notReleased(result), ...danglingPendingTasks(poolRoot)];
  return { ok: result.tasks.length > 0 && blockers.length === 0, result, blockers };
}

/** 一条完成阻塞：`unassigned=true` 表示它不归这个版本，只是悬在「待发布」 */
export type CompletionBlocker = { task: ReleaseTask; unassigned: boolean };

/**
 * 完成阻塞清单（面板与回执展示用）：版本内未发生产在前，悬空待发布在后。
 * `canCompleteVersion` 的 `blockers` 是同口径的扁平列表，两处必须一致。
 */
export function completionBlockers(poolRoot: string, version: string): CompletionBlocker[] {
  const result = cachedVersionTasks(poolRoot, version);
  return [
    ...notReleased(result).map((task) => ({ task, unassigned: false })),
    ...danglingPendingTasks(poolRoot).map((task) => ({ task, unassigned: true })),
  ];
}

/** 缓存（5 分钟）：版本清单要反复算，卡片刷新时不必每次重扫全池 */
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { at: number; value: VersionTasksResult }>();

function cacheKey(poolRoot: string, version: string): string {
  return `${poolRoot}::${normalizeVersion(version)}`;
}

/** 集口径缓存键：**必须用精确集名**。
 * `cacheKey` 走 `normalizeVersion` 会把 `v1.3.6` 与 `1.3.6` 归一共用一条缓存，
 * 两个任务集就会显示同一个数字 —— 2026-12-10 黄智样报「任务集清单还是显示全部任务」的根因之一。 */
function collectionCacheKey(poolRoot: string, collection: string): string {
  return `${poolRoot}::collection::${collection.trim()}`;
}

/** 带缓存的集口径明细；写入归属 / 关闭集后必须调 `invalidateVersionTasks` */
export function cachedCollectionTasks(poolRoot: string, collection: string): CollectionTasksResult {
  const key = collectionCacheKey(poolRoot, collection);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const value = collectionTasks(poolRoot, collection);
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** 带缓存的版本明细；写入归属 / 关闭版本后必须调 `invalidateVersionTasks` */
export function cachedVersionTasks(poolRoot: string, version: string): VersionTasksResult {
  const key = cacheKey(poolRoot, version);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const value = versionTasks(poolRoot, version);
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** 清缓存；不传版本就清这个池的全部。
 * 单版本清理要连集口径那条一起删：`canCompleteVersion` 现在走集缓存，只删版本键会留着脏数字。 */
export function invalidateVersionTasks(poolRoot: string, version?: string): void {
  if (version) {
    cache.delete(cacheKey(poolRoot, version));
    cache.delete(collectionCacheKey(poolRoot, version));
    return;
  }
  for (const key of cache.keys()) {
    if (key.startsWith(`${poolRoot}::`)) cache.delete(key);
  }
}

// ─────────────────────────── 任务集口径（2026-12-09 起） ───────────────────────────

/**
 * 任务集成员清单。
 *
 * 与旧 `versionTasks` 的区别：归属只认 `manifest.collection` 精确相等，
 * 不再看 `manifest.version`、也不再靠「集名像不像版本号」猜。迁移后两者合流，集名是唯一口径。
 */
export type CollectionTasksResult = VersionTasksResult;

export function collectionTasks(poolRoot: string, collection: string): CollectionTasksResult {
  const target = collection.trim();
  const tasks: ReleaseTask[] = [];
  const unassigned: ReleaseTask[] = [];
  for (const task of readReleaseTasks(poolRoot)) {
    const isActive = (ACTIVE_STAGE_DIRS as readonly string[]).includes(task.stage);
    if (task.collection && task.collection === target) {
      tasks.push(task);
      continue;
    }
    if (isActive) unassigned.push(task);
  }
  const unassignedCounts: Partial<Record<StageName, number>> = {};
  for (const task of unassigned) {
    unassignedCounts[task.stage] = (unassignedCounts[task.stage] ?? 0) + 1;
  }
  return { version: target, tasks, unassigned, unassignedCounts, viaCollection: target ? [target] : [] };
}

/**
 * 关闭任务集时真正挡路的阶段：还没开工的三态。
 *
 * 「测试中 / 待发布」不挡路：它们由发版流程归档到「已发生产」（见 `collectionPendingArchive`），
 * 挡不挡用者自己判：有归档待办时先归档再关集。
 */
export const BLOCKING_STAGES = [PLANNING_STAGE_DIR, "分析中", "开发中"] as const;

export function collectionBlockers(poolRoot: string, collection: string): ReleaseTask[] {
  return collectionTasks(poolRoot, collection).tasks.filter((task) =>
    (BLOCKING_STAGES as readonly string[]).includes(task.stage),
  );
}

/** 关闭任务集前要先归档的成员：测试中（→待发布）与待发布（→已发生产） */
export function collectionPendingArchive(poolRoot: string, collection: string): ReleaseTask[] {
  return collectionTasks(poolRoot, collection).tasks.filter(
    (task) => task.stage === "测试中" || task.stage === "待发布",
  );
}
