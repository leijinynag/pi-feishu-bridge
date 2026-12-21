/**
 * 任务集：任务的分组、群与发版批次载体（2026-12-09 口径，替换 2026-12-03 的独立分组版）。
 *
 * 设计口径（docs/任务池与任务集统一-设计.md）：
 * - 只有「任务池」与「任务集」两个概念，版本并入任务集；
 * - 任务集**不属于任何池**，一个任务同一时刻只属于一个任务集（manifest 的 `collection` 单值）；
 * - 全系统只有一个临时任务池「临时任务集」，不允许再建第二个临时类任务集；它专供 hotfix 发版，
 *   不走普通版本发版面板，hotfix 完成后由发版脚本关闭，下次归集临时池会自动重开；普通版本任务集仍可新建；
 * - 集有两种状态：活跃 / 已关闭。关闭是发版流程的唯一结果，关闭后不再收新成员；
 * - 任务集本身不建目录：清单存在 `知识库/需求池/任务集.json`，任务靠 manifest 的 `collection` 字段归属。
 *   这样「空任务集」也能存在（只靠 manifest 聚合做不到这一点）。
 *
 * 存量兼容：旧清单里每个集带 `pool` 字段、没有 `state`。读取时忽略 `pool`、`state` 缺失按「活跃」，
 * 下一次写入自然只保留新字段；旧的 `manifest.collection` 值照常可用。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { debugLog } from "./debug.ts";
import { PLANNING_STAGE_DIR } from "./pool-types.ts";

/** 任务集清单文件名（放在需求池根目录） */
export const COLLECTION_STORE = "任务集.json";

/** 唯一临时任务池：默认存在，不用手动新建；专供 hotfix 发版 */
export const TEMPORARY_COLLECTION_NAME = "临时任务集";

/**
 * 是否是「临时类任务集」（包括规范名与历史日期名）。
 * 全系统只允许规范名「临时任务集」存在；其他临时类名字一律拒绝创建/改名/并入。
 */
export function isTemporaryCollectionName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (trimmed === TEMPORARY_COLLECTION_NAME) return true;
  return /^临时任务(集|池)/.test(trimmed) || /临时池$/.test(trimmed);
}

/** 任务集状态：活跃 = 还能进人；已关闭 = 发版完成后的冻结态 */
export type CollectionState = "活跃" | "已关闭";

/** 一个任务集：名字 + 建立时间 + 状态，不再有「所属池」 */
export type CollectionRecord = {
  name: string;
  created_at: string;
  state: CollectionState;
  /** 关闭时间（ISO）；只有已关闭才有 */
  closed_at?: string;
  /** 关闭人 open_id（发版关闭要求可追溯） */
  closed_by?: string;
  /** 关闭人姓名（open_id 认不出是谁） */
  closed_by_name?: string;
  /** 关闭原因，例如「v1.3.7 发版完成」 */
  closed_reason?: string;
  /** 重开时间（ISO）：自动关集之后又要收人时的留痕；重开会清掉上面四个 closed_* 字段 */
  reopened_at?: string;
  /** 重开人 open_id */
  reopened_by?: string;
  /** 重开人姓名 */
  reopened_by_name?: string;
};

/** 重开任务集时附带的追溯信息 */
export type CollectionReopenInfo = {
  reopenedBy?: string;
  reopenedByName?: string;
};

/** 关闭任务集时附带的追溯信息 */
export type CollectionCloseInfo = {
  closedBy?: string;
  closedByName?: string;
  closedReason?: string;
};

export function collectionsFile(poolRoot: string): string {
  return join(poolRoot, COLLECTION_STORE);
}

/**
 * 读任务集清单；文件不存在或坏 JSON 都按空数组处理（首次使用很正常）。
 * 旧数据的 `pool` 字段直接丢弃 —— 任务集已与池解耦，保留它只会让后续判断重新带上池归属。
 */
export function readCollections(poolRoot: string): CollectionRecord[] {
  const file = collectionsFile(poolRoot);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const items: CollectionRecord[] = [];
    for (const raw of parsed) {
      const item = (raw ?? {}) as Record<string, unknown>;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      // 名字为空的记录没有意义；重名只保留第一条，避免面板出现两个同名集
      if (!name || seen.has(name)) continue;
      seen.add(name);
      // 白名单重建：新增字段必须在这里映射，否则读回即丢
      const record: CollectionRecord = {
        name,
        created_at: typeof item.created_at === "string" ? item.created_at : "",
        state: item.state === "已关闭" ? "已关闭" : "活跃",
      };
      if (typeof item.closed_at === "string") record.closed_at = item.closed_at;
      if (typeof item.closed_by === "string") record.closed_by = item.closed_by;
      if (typeof item.closed_by_name === "string") record.closed_by_name = item.closed_by_name;
      if (typeof item.closed_reason === "string") record.closed_reason = item.closed_reason;
      // 重开痕迹同样要映射，否则重开后再读写一次，reopened_* 就没了（2026-12-14）
      if (typeof item.reopened_at === "string") record.reopened_at = item.reopened_at;
      if (typeof item.reopened_by === "string") record.reopened_by = item.reopened_by;
      if (typeof item.reopened_by_name === "string") record.reopened_by_name = item.reopened_by_name;
      items.push(record);
    }
    return items;
  } catch (err) {
    debugLog("feishu.collection.read_failed", { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

/** 写任务集清单（调用方保证顺序与去重） */
export function writeCollectionsSafe(poolRoot: string, items: CollectionRecord[]): void {
  const file = collectionsFile(poolRoot);
  const tmp = `${file}.tmp`;
  try {
    // 全新工作区里 知识库/需求池 可能还不存在（第一次执行 /collection-new 就是这种场景），
    // 不补目录会抛 ENOENT，命令直接失败（2026-12-01 实测）
    mkdirSync(poolRoot, { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(items, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不影响主流程 */
    }
    throw err;
  }
}

/**
 * 从清单里移除一条任务集记录（合并用：源集并入目标集后，源集不该再留在清单里）。
 *
 * 找不到就直接成功 —— 合并是幂等的：多会话同时对同一条集做合并时，后一路不该报错；
 * 历史数据里「只在任务上、没进清单」的集也走这条，删不存在的记录不算失败。
 */
export function removeCollectionRecord(poolRoot: string, name: string): { ok: boolean; error?: string } {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "任务集名字不能为空" };
  const all = readCollections(poolRoot);
  const next = all.filter((c) => c.name !== trimmed);
  if (next.length === all.length) return { ok: true };
  try {
    writeCollectionsSafe(poolRoot, next);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  debugLog("feishu.collection.record_removed", { name: trimmed });
  return { ok: true };
}

/** 按名字找任务集（名字全局唯一，不再按池过滤） */
export function findCollection(poolRoot: string, name: string): CollectionRecord | undefined {
  return readCollections(poolRoot).find((c) => c.name === name);
}

/** 建任务集：已存在同名直接返回，不报错 */
export function ensureCollection(
  poolRoot: string,
  name: string,
  now: Date,
): { ok: boolean; created: boolean; error?: string } {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, created: false, error: "任务集名字不能为空" };
  if (trimmed.length > 30) return { ok: false, created: false, error: "任务集名字最长 30 个字符" };
  if (isTemporaryCollectionName(trimmed) && trimmed !== TEMPORARY_COLLECTION_NAME) {
    return {
      ok: false,
      created: false,
      error: `临时任务池只有一个「${TEMPORARY_COLLECTION_NAME}」，不能新建「${trimmed}」；请直接使用「${TEMPORARY_COLLECTION_NAME}」`,
    };
  }
  const all = readCollections(poolRoot);
  if (all.some((c) => c.name === trimmed)) {
    return { ok: true, created: false };
  }
  all.push({ name: trimmed, created_at: now.toISOString(), state: "活跃" });
  try {
    writeCollectionsSafe(poolRoot, all);
  } catch (err) {
    return { ok: false, created: false, error: err instanceof Error ? err.message : String(err) };
  }
  debugLog("feishu.collection.created", { name: trimmed });
  return { ok: true, created: true };
}

/**
 * 任务集清单文案：平铺列出所有集与任务数（不再按池分组 —— 集不属于池）。
 * 任务里出现过但清单里没有的集（历史数据）单独兜一行，避免「看不见但存在」。
 */
export function formatCollectionList(
  poolRoot: string,
  tasks: Array<{ collection: string; pool: string }>,
): string {
  const all = readCollections(poolRoot);
  const countOf = (name: string) => tasks.filter((t) => t.collection === name).length;
  const extra = [
    ...new Set(
      tasks
        .map((t) => t.collection)
        .filter((name) => name && !all.some((c) => c.name === name)),
    ),
  ];
  if (all.length === 0 && extra.length === 0 && tasks.every((t) => !t.collection)) {
    return "还没有任务集。用 /collection-new <名字> 建一个。";
  }
  const lines: string[] = [`任务集 · 共 ${all.length + extra.length} 个`];
  for (const item of all) {
    // 已关闭的集还要收人就是 bug，清单里必须一眼看出来；临时任务集标明 hotfix 专用
    const suffix = item.state === "已关闭" ? "，已关闭" : "";
    const hotfix = item.name === TEMPORARY_COLLECTION_NAME ? "，hotfix 专用" : "";
    lines.push(`· ${item.name}（${countOf(item.name)} 个任务${suffix}${hotfix}）`);
  }
  if (extra.length > 0) {
    lines.push("【未登记的集（历史数据）】");
    for (const name of extra) {
      lines.push(`· ${name}（${countOf(name)} 个任务）`);
    }
  }
  const loose = tasks.filter((t) => !t.collection).length;
  if (loose > 0) {
    lines.push(`未归集：${loose} 个任务（用 /task-move <序号|任务ID> <任务集> 归集）`);
  }
  return lines.join("\n");
}

/** 空的池任务占位，仅用于格式统一 */
export const PLANNING_DIR_NAME = PLANNING_STAGE_DIR;

/**
 * 预置「临时任务集」：默认就存在，用户不用手动新建。
 * 已存在（含重名）什么都不做——不要在每次读取时都写盘。
 */
export function ensureDefaultCollection(poolRoot: string, now: Date): { ok: boolean; error?: string } {
  const all = readCollections(poolRoot);
  if (all.some((c) => c.name === TEMPORARY_COLLECTION_NAME)) return { ok: true };
  return ensureCollection(poolRoot, TEMPORARY_COLLECTION_NAME, now);
}

/** 某集是否已关闭；集不存在按未关闭处理（调用方自己决定要不要拒绝） */
export function isCollectionClosed(poolRoot: string, name: string): boolean {
  return findCollection(poolRoot, name.trim())?.state === "已关闭";
}

/** 全部活跃集（用于下拉与「可归集」判断） */
export function activeCollections(poolRoot: string): CollectionRecord[] {
  // 临时任务集是唯一常驻 hotfix 池：即使刚被 hotfix 脚本关闭，也继续保留在下拉里，
  // 提交时 applyCollectionAssignment / moveTaskToCollection 会自动重开它，避免用户另建新临时集。
  return readCollections(poolRoot).filter(
    (c) => c.state !== "已关闭" || c.name === TEMPORARY_COLLECTION_NAME,
  );
}

/**
 * 关闭任务集（发版流程的最后一步）：写状态 + 关闭人/时间/原因。
 * 幂等：已关闭直接返回 already，不覆盖原关闭信息（重跑发版不会把关闭人改掉）。
 */
export function closeCollection(
  poolRoot: string,
  name: string,
  now: Date,
  info: CollectionCloseInfo = {},
): { ok: boolean; already?: boolean; error?: string } {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "任务集名字不能为空" };
  const all = readCollections(poolRoot);
  const index = all.findIndex((c) => c.name === trimmed);
  if (index < 0) return { ok: false, error: `没有登记过任务集 ${trimmed}` };
  if (all[index].state === "已关闭") return { ok: true, already: true };
  const record: CollectionRecord = { ...all[index], state: "已关闭", closed_at: now.toISOString() };
  if (info.closedBy) record.closed_by = info.closedBy;
  if (info.closedByName) record.closed_by_name = info.closedByName;
  if (info.closedReason) record.closed_reason = info.closedReason;
  all[index] = record;
  try {
    writeCollectionsSafe(poolRoot, all);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  debugLog("feishu.collection.closed", { name: trimmed, reason: info.closedReason ?? "" });
  return { ok: true };
}

/**
 * 重开任务集（2026-12-14）：关集是自动的（集内需求全部发生产就关，见
 * `scripts/deploy/collection_auto_close.py`），所以必须给一个反向入口，否则同一个集想再收
 * 任务只能去手改 JSON。
 *
 * 只把状态改回活跃并清掉关闭信息，不动集名、创建时间与成员归属；幂等：本来就活跃直接返回
 * already，不刷新 reopened_at。
 */
export function reopenCollection(
  poolRoot: string,
  name: string,
  now: Date,
  info: CollectionReopenInfo = {},
): { ok: boolean; already?: boolean; error?: string } {
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "任务集名字不能为空" };
  const all = readCollections(poolRoot);
  const index = all.findIndex((c) => c.name === trimmed);
  if (index < 0) return { ok: false, error: `没有登记过任务集 ${trimmed}` };
  if (all[index].state !== "已关闭") return { ok: true, already: true };
  // 解构丢掉关闭信息：留着 closed_at 会让人以为它还关着（判据只看 state，但台账要自洽）
  const { closed_at: _at, closed_by: _by, closed_by_name: _byName, closed_reason: _reason, ...rest } = all[index];
  const record: CollectionRecord = { ...rest, state: "活跃", reopened_at: now.toISOString() };
  if (info.reopenedBy) record.reopened_by = info.reopenedBy;
  if (info.reopenedByName) record.reopened_by_name = info.reopenedByName;
  all[index] = record;
  try {
    writeCollectionsSafe(poolRoot, all);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  debugLog("feishu.collection.reopened", { name: trimmed });
  return { ok: true };
}
