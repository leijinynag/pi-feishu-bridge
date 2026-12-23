/**
 * 群头像跟着任务状态走（2026-12-01 用户要求：「建的群状态流转的时候需要修改头像，让我们清晰的知道这个任务在哪个状态」）。
 *
 * 做法：
 * 1. 每个阶段一张固定图片（`assets/group-avatar/*.png`，打包进 npm 包，不依赖工作区文件）；
 * 2. 图片上传一次拿到 `image_key` 后缓存在 `<工作区>/.pi/feishu/group-avatars.json`，之后只做 PUT；
 * 3. 幂等**以飞书侧真实头像为准**（2026-12-08 修）：每轮先 GET 群信息比对头像 image_key，
 *    对不上就重设；本地运行态状态文件的 `avatar_stage` 只是记录，不再单独作判据（不写 manifest）；
 * 4. `PUT` 返回 `code=0` 不代表头像真生效（实测传一个不存在的 image_key 也返回 code 0，
 *    群头像会被飞书回退成默认表情图），所以设置完必须再 GET 校验一次，校验不过不写标记；
 * 5. 由 transport 启动的定时器每 5 分钟扫一遍（`知识库/需求池/{规划中,分析中,开发中,测试中,待发布,已发生产}`）兜底；
 *    同时监听需求池目录（`watchStageChanges`）：阶段真的变了立刻同步，不等下一轮（
 *    2026-12-20 用户反馈「流转到测试中 群聊头像没改」——5 分钟轮询最多迟到 5 分钟）。
 *    已发生产也要换头像（2026-12-21 用户要求：上线后换成「已发布」图）；
 *    规划中建群同样要有头像（2026-12-21 用户反馈「创建群聊后没有自动更新头像」）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { debugLog } from "./debug.ts";
import { poolRootForCwd } from "./pool-workspace.ts";
import { readNeedRuntimeState, setNeedAvatarStage } from "./need-runtime-state.ts";
import type { FeishuTransport } from "./transport.ts";

/** 状态播报与建群用的四个推进阶段（`已发生产` 不发状态播报） */
export const GROUP_STAGES = ["分析中", "开发中", "测试中", "待发布"] as const;
export type GroupStage = (typeof GROUP_STAGES)[number];

/**
 * 群头像要跟随的阶段：`规划中`（建群时任务常停在规划中，2026-12-21 用户要求补规划中头像）
 * + 四个推进阶段 + `已发生产`（上线后换成「已发布」图，2026-12-21 用户要求）。
 * 与 GROUP_STAGES 分开：播报、建群只认四个推进阶段，不能把 600 多条已发生产历史一起播报。
 */
export const AVATAR_STAGES = ["规划中", ...GROUP_STAGES, "已发生产"] as const;
export type AvatarStage = (typeof AVATAR_STAGES)[number];

/** 阶段 → 图片文件名（英文 slug，避免中文文件名在打包/系统间转码出问题） */
const STAGE_ASSET_SLUG: Record<AvatarStage, string> = {
  规划中: "planning",
  分析中: "analysis",
  开发中: "dev",
  测试中: "test",
  待发布: "release",
  已发生产: "released",
};

/** 头像图片的绝对路径（源码与 npm 包内路径一致） */
export function avatarAssetPath(stage: AvatarStage): string {
  const slug = STAGE_ASSET_SLUG[stage];
  return fileURLToPath(new URL(`../../assets/group-avatar/${slug}.png`, import.meta.url));
}

export function isGroupStage(value: unknown): value is GroupStage {
  return typeof value === "string" && (GROUP_STAGES as readonly string[]).includes(value);
}

/** 是否是带头像的阶段（含规划中与已发生产；建群、阶段推进时按它判要不要挂头像） */
export function isAvatarStage(value: unknown): value is AvatarStage {
  return typeof value === "string" && (AVATAR_STAGES as readonly string[]).includes(value);
}

/** image_key 缓存文件：按阶段缓存，避免每次同步都重传图片 */
export function avatarCachePath(cwd: string): string {
  return join(cwd, ".pi", "feishu", "group-avatars.json");
}

type AvatarCache = Partial<Record<AvatarStage, string>>;

function readCache(file: string): AvatarCache {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const out: AvatarCache = {};
    for (const stage of AVATAR_STAGES) {
      const key = parsed[stage];
      if (typeof key === "string" && key) out[stage] = key;
    }
    return out;
  } catch {
    return {};
  }
}

function writeCache(file: string, cache: AvatarCache): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
  } catch (err) {
    debugLog("feishu.group.avatar_cache_write_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 取（必要时上传）某阶段的 image_key；失败返回 undefined，调用方跳过本次 */
async function ensureAvatarKey(
  transport: FeishuTransport,
  stage: AvatarStage,
  cacheFile: string,
  cache: AvatarCache,
): Promise<string | undefined> {
  const cached = cache[stage];
  if (cached) return cached;
  const file = avatarAssetPath(stage);
  if (!existsSync(file)) {
    debugLog("feishu.group.avatar_asset_missing", { stage, file });
    return undefined;
  }
  const key = await transport.uploadImageResource(file, "avatar");
  if (!key) return undefined;
  cache[stage] = key;
  writeCache(cacheFile, cache);
  return key;
}

/** 纯函数：飞书返回的头像值里是否就是我们这张图（image_key 或带它的 CDN URL） */
export function avatarKeyMatches(actual: unknown, imageKey: string): boolean {
  return typeof actual === "string" && imageKey.length > 0 && actual.includes(imageKey);
}

/** 飞书侧真实头像与本阶段图片的关系：一致 / 不一致（可重设）/ 查不到（本轮不动） */
export type AvatarCheck =
  | { state: "match" }
  | { state: "mismatch"; actual?: string }
  | { state: "unknown"; reason: string };

/** GET 群信息，比对真实头像是否已是这张图 */
export async function checkGroupAvatar(
  transport: FeishuTransport,
  chatId: string,
  imageKey: string,
): Promise<AvatarCheck> {
  try {
    const res = await transport.requestApi<{ code?: number; msg?: string; data?: { avatar?: string } }>({
      url: `/open-apis/im/v1/chats/${chatId}`,
      method: "GET",
    });
    const code = res?.code;
    if (typeof code === "number" && code !== 0) {
      return { state: "unknown", reason: `code=${code} ${res?.msg ?? ""}`.trim() };
    }
    const actual = res?.data?.avatar;
    if (avatarKeyMatches(actual, imageKey)) return { state: "match" };
    return { state: "mismatch", actual: typeof actual === "string" ? actual : undefined };
  } catch (err) {
    return { state: "unknown", reason: err instanceof Error ? err.message : String(err) };
  }
}

/** PUT 群头像；飞书的业务错误码（code != 0）不会抛异常，必须自己判断 */
async function putGroupAvatar(
  transport: FeishuTransport,
  chatId: string,
  imageKey: string,
  stage: AvatarStage,
): Promise<boolean> {
  try {
    const res = await transport.requestApi<{ code?: number; msg?: string }>({
      url: `/open-apis/im/v1/chats/${chatId}`,
      method: "PUT",
      data: { avatar: imageKey },
    });
    const code = res?.code;
    if (typeof code === "number" && code !== 0) {
      debugLog("feishu.group.avatar_failed", { chatId, stage, code, msg: res?.msg });
      return false;
    }
    return true;
  } catch (err) {
    debugLog("feishu.group.avatar_failed", {
      chatId,
      stage,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * 改一个群的头像，并**回读校验**确实生效。
 * 飞书接口：`PUT /open-apis/im/v1/chats/:chat_id`（更新群信息），`avatar` 传 image_key。
 * 2026-12-01 实测：`PATCH` 同一路径返回 `404 page not found`——写了 PATCH 的版本从未生效，
 * 群头像一直停在默认图；且失败只落 debugLog，肉眼看不到。
 * 2026-12-08 实测：`PUT` 传一个不存在的 image_key 也返回 `code=0 success`，群头像会变坏/回退默认图，
 * 因此「PUT 没抛异常」不能当成功，必须 GET 回读比对。
 */
export async function applyGroupStageAvatar(
  transport: FeishuTransport,
  chatId: string,
  stage: AvatarStage,
  cacheFile: string,
  cache: AvatarCache = readCache(cacheFile),
): Promise<boolean> {
  const imageKey = await ensureAvatarKey(transport, stage, cacheFile, cache);
  if (!imageKey) return false;
  if (!(await putGroupAvatar(transport, chatId, imageKey, stage))) return false;
  const check = await checkGroupAvatar(transport, chatId, imageKey);
  if (check.state === "match") {
    debugLog("feishu.group.avatar_updated", { chatId, stage });
    return true;
  }
  debugLog("feishu.group.avatar_not_applied", {
    chatId,
    stage,
    reason: check.state === "unknown" ? check.reason : "mismatch",
    actual: check.state === "mismatch" ? check.actual : undefined,
  });
  return false;
}

/**
 * 保证某个群的头像等于它所在阶段的图：
 * 先 GET 比对（已一致就零写入），不一致才 PUT 并回读校验。
 */
export async function ensureGroupStageAvatar(
  transport: FeishuTransport,
  chatId: string,
  stage: AvatarStage,
  cacheFile: string,
  cache: AvatarCache = readCache(cacheFile),
): Promise<boolean> {
  const imageKey = await ensureAvatarKey(transport, stage, cacheFile, cache);
  if (!imageKey) return false;
  const check = await checkGroupAvatar(transport, chatId, imageKey);
  if (check.state === "match") return true;
  if (check.state === "unknown") {
    // 查不到飞书侧真实头像时不盲目重设，避免把好头像改成坏图
    debugLog("feishu.group.avatar_verify_unknown", { chatId, stage, reason: check.reason });
    return false;
  }
  return applyGroupStageAvatar(transport, chatId, stage, cacheFile, cache);
}

/** 一条待同步记录（纯数据，便于单测） */
export type AvatarSyncItem = {
  dir: string;
  chatId: string;
  stage: AvatarStage;
  avatarStage?: string;
};

/** 纯函数：哪些需要换头像（阶段目录 ≠ 已记录的头像阶段） */
export function planAvatarUpdates(items: AvatarSyncItem[]): AvatarSyncItem[] {
  return items.filter((item) => item.chatId && item.avatarStage !== item.stage);
}

/** 扫一遍需求池，收集「有群且头像阶段与所在阶段不一致」的任务 */
export function collectAvatarSyncItems(poolRoot: string): AvatarSyncItem[] {
  const items: AvatarSyncItem[] = [];
  for (const stage of AVATAR_STAGES) {
    const stageDir = join(poolRoot, stage);
    if (!existsSync(stageDir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(stageDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const dir = join(stageDir, entry);
      const file = join(dir, "manifest.json");
      if (!existsSync(file)) continue;
      try {
        const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        const chatId = typeof data.group_chat_id === "string" ? data.group_chat_id : "";
        if (!chatId) continue;
        const runtime = readNeedRuntimeState(dir);
        items.push({
          dir,
          chatId,
          stage,
          avatarStage: typeof runtime.avatar_stage === "string" ? runtime.avatar_stage : undefined,
        });
      } catch {
        continue;
      }
    }
  }
  return items;
}

/**
 * 同步一轮：把每个阶段群的头像对齐到它当前状态对应的图。
 * 判据是飞书侧真实头像（不是 manifest 标记）：标记写脏、头像被回退成默认图都能自愈。
 * 返回 `{ updated, failed }`（updated 只统计「标记与阶段不一致且本次修好」的），供日志与单测断言。
 */
export async function syncGroupStageAvatars(
  transport: FeishuTransport,
  cwd: string,
): Promise<{ updated: number; failed: number }> {
  const poolRoot = poolRootForCwd(cwd) ?? join(cwd, "知识库", "需求池");
  if (!existsSync(poolRoot)) return { updated: 0, failed: 0 };
  const items = collectAvatarSyncItems(poolRoot);
  if (items.length === 0) return { updated: 0, failed: 0 };
  const cacheFile = avatarCachePath(cwd);
  const cache = readCache(cacheFile);
  let updated = 0;
  let failed = 0;
  for (const item of items) {
    const ok = await ensureGroupStageAvatar(transport, item.chatId, item.stage, cacheFile, cache);
    if (ok) {
      if (item.avatarStage !== item.stage) {
        setNeedAvatarStage(item.dir, item.stage);
        updated += 1;
      }
    } else {
      failed += 1;
    }
  }
  debugLog("feishu.group.avatar_synced", { checked: items.length, updated, failed });
  return { updated, failed };
}

/**
 * 需求池当前的「群 → 阶段」快照（排序拼成一串，便于直接比较）。
 * 只有快照变了（需求目录换了阶段、或群换了）才值得重跑头像/播报同步；
 * 写文档、改设计稿会改 manifest，但不动阶段，不应该每次都触发 20 多个群的 GET。
 */
export function stageSnapshot(poolRoot: string): string {
  return collectAvatarSyncItems(poolRoot)
    .map((item) => `${item.chatId}\u0000${item.stage}`)
    .sort()
    .join("\n");
}

/** watch 依赖注入：单测注入假的 watch，不碰真实文件系统事件 */
type WatchFn = typeof watch;

/**
 * 监听需求池的阶段变化，阶段真的变了就立即回调（2026-12-20 用户反馈：阶段流转后群头像没改）。
 *
 * 做法：watch `知识库/需求池`（递归），事件后防抖，重算「群 → 阶段」快照与基线比对，
 * 真变了才回调。监听失败（目录不存在、平台不支持等）只记日志并返回空关闭函数，
 * 5 分钟轮询兜底不变。
 *
 * 返回关闭函数。
 */
export function watchStageChanges(
  poolRoot: string,
  onChange: () => void,
  opts: { debounceMs?: number; watchImpl?: WatchFn } = {},
): () => void {
  if (!existsSync(poolRoot)) return () => {};
  const debounceMs = opts.debounceMs ?? 800;
  const watchImpl = opts.watchImpl ?? watch;
  // 先记基线再建监听：期间若刚好变化，下一次事件比对时仍会触发（最坏也有 5 分钟轮询兜底）
  let baseline = stageSnapshot(poolRoot);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: FSWatcher;
  const onEvent = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      const next = stageSnapshot(poolRoot);
      if (next === baseline) return;
      baseline = next;
      onChange();
    }, debounceMs);
    timer.unref?.();
  };
  try {
    watcher = watchImpl(poolRoot, { recursive: true }, onEvent);
  } catch (error) {
    debugLog("feishu.group.stage_watch_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return () => {};
  }
  watcher.on("error", (error: unknown) => {
    debugLog("feishu.group.stage_watch_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  return () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    try {
      watcher.close();
    } catch {
      // 已关闭时 close 可能抛错，忽略即可
    }
  };
}
