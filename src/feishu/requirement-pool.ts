/**
 * 需求任务池：临时池 / 版本池的建、列、改池、推进版本。
 *
 * 设计要点（对应需求「内部任务管理面板系统」）：
 * - 任务就是需求：池子里的任务落在 `知识库/需求池/规划中/`，靠 manifest 的 `pool` 区分临时池与版本池；
 * - 推进到版本 = 目录从 `规划中` 移到 `分析中`，同时写 `version` 与 `plan_at`；
 * - 版本实体不建表：版本号就是 manifest 的 `version` 字符串，列表时聚合去重；
 * - 本模块是唯一写需求池的地方，写入一律「临时文件 + rename」保证不出现半截 manifest。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import type { ArgFormKind } from "./arg-forms.ts";
import { debugLog } from "./debug.ts";
import { poolRootForCwd } from "./pool-workspace.ts";
import { replaceNeedRuntimeState } from "./need-runtime-state.ts";
import { migrateCollections } from "./collection-migrate.ts";
import { clearPoolDraft, readPoolDraft } from "./pool-draft.ts";
import { COMPLETE_COMMAND } from "./release-complete.ts";
import { ensureVersion, isVersionClosed, readVersions, type VersionRecord } from "./versions.ts";
import {
  TEMPORARY_COLLECTION_NAME,
  ensureCollection,
  findCollection,
  formatCollectionList,
  isCollectionClosed,
  isTemporaryCollectionName,
  readCollections,
  removeCollectionRecord,
  reopenCollection,
  writeCollectionsSafe,
} from "./collections.ts";
import {
  PLANNING_STAGE_DIR,
  POOL_VALUES,
  UNASSIGNED_COLLECTION,
  UNASSIGNED_POOL,
  type PoolName,
} from "./pool-types.ts";
import {
  REQUIREMENT_POOL_SEGMENTS,
  REQUIREMENT_STATUS_DIRS,
  resolvePoolRoot,
} from "./requirement-list.ts";

export {
  PLANNING_STAGE_DIR,
  POOL_VALUES,
  UNASSIGNED_POOL,
  UNASSIGNED_COLLECTION,
} from "./pool-types.ts";
export type { PoolName } from "./pool-types.ts";

/**
 * 阶段责任人角色。用途只有一个：状态流转时知道该 @ 谁（而不是泛泛地「请负责人」）。
 * 分析中 → 产品、开发中 → 开发、测试中 → 测试、待发布 → @所有人。
 */
export const OWNER_ROLES = ["产品", "开发", "测试"] as const;
export type OwnerRole = (typeof OWNER_ROLES)[number];

/** 角色 → manifest 字段（姓名 / open_id 分开存，姓名给人看、open_id 用来 @） */
export const OWNER_FIELDS: Record<OwnerRole, { name: string; openId: string }> = {
  产品: { name: "owner_product", openId: "owner_product_open_id" },
  开发: { name: "owner_dev", openId: "owner_dev_open_id" },
  测试: { name: "owner_tester", openId: "owner_tester_open_id" },
};

/** 阶段 → 该 @ 谁；`all` 表示 @所有人（待发布） */
export const STAGE_OWNER: Record<string, OwnerRole | "all"> = {
  分析中: "产品",
  开发中: "开发",
  测试中: "测试",
  待发布: "all",
};

/** `/pool-by` 的姓名等参数最多这么长，超了直接判非法，避免把整段话当人名 */
const MAX_ARG_LENGTH = 200;

export type PoolCommand =
  | { kind: "new"; pool: PoolName; desc: string }
  | { kind: "list"; pool: PoolName }
  | { kind: "push"; ids: string[]; version: string }
  | { kind: "move"; id: string; pool: PoolName }
  | { kind: "versions" }
  /** `/pool-push` 不带参数：上层发勾选卡片，而不是提示用法 */
  | { kind: "card" }
  /** `/pool-sync`：从 feedback 多维表格拉新记录入版本池（异步，由 handler 执行） */
  | { kind: "sync" }
  /** 命令缺参数：上层发参数表单卡片，而不是只提示用法 */
  | { kind: "form"; form: ArgFormKind }
  /** `/pool-edit <序号|需求ID> <补充内容>`：把补充内容追加到 01-需求.md */
  | { kind: "edit"; id: string; text: string }
  /** `/collection-new <名字>`：建任务集（任务集不属于任务池，独立分组） */
  | { kind: "collection-new"; name: string }
  /** `/collection-list`：列任务集与各自任务数 */
  | { kind: "collection-list" }
  /** `/task-move <任务ID> <任务集>`：把任务移到任意任务集（集不存在则自动建，可跨池） */
  | { kind: "task-move"; id: string; collection: string }
  /** `/collection-move <任务集> <池>`：把该集下的任务整体换池（任务集本身不属于池） */
  | { kind: "collection-move"; collection: string; pool: PoolName }
  /** `/pool`：发一张按钮面板（新建 / 看池 / 推进 / 说明），不用记命令名 */
  | { kind: "panel" }
  /** `/pool-undo <任务ID|序号>`：把推错的任务退回规划中 */
  | { kind: "undo"; ref: string }
  /** `/version-new <版本号>`：登记一个进行中版本 */
  | { kind: "version-new"; version: string }
  /** `/version-close <版本号>`：关掉版本，之后不允许再往里推 */
  | { kind: "version-close"; version: string }
  /** `/version-complete <版本> [--force]`：版本完结（四段判据 + 关闭 + 播报）；实际执行走异步分支 */
  | { kind: "version-complete"; version: string; force: boolean }
  /** `/collection-rename <旧集名> <新集名>`：任务集改名（其下任务跟着走） */
  | { kind: "collection-rename"; from: string; to: string }
  /** `/collection-delete <集名> [--force]`：删任务集；有任务时必须 --force（任务转为未归集） */
  | { kind: "collection-delete"; collection: string; force: boolean }
  /**
   * `/collection-merge <源集> | <目标集>`：源集整体并入目标集（含已发生产成员），源集记录删除。
   * 与 rename 的差别只有一条：目标已存在时 rename 拒绝、merge 允许。
   */
  | { kind: "collection-merge"; from: string; to: string }
  /** `/collection-reopen <集名>`：把自动关闭的任务集改回活跃，否则它收不进新任务 */
  | { kind: "collection-reopen"; name: string }
  /** `/pool-add [池] [任务集]`：把会话里存下的需求草稿落库成规划中任务 */
  | { kind: "add"; pool: PoolName; collection: string }
  /** `/pool-add` 不带参数：先看草稿再选池选集（卡片） */
  | { kind: "draft-card" }
  /**
   * `/set [任务集]`：把会话草稿直接加入任务集（2026-12-10 黄智样要求）。
   * 命令名取最短（/set），带上集名就预填进卡片，不带则按草稿里的集预填。
   */
  | { kind: "draft-set"; collection?: string }
  /**
   * 2026-12-09 退役的旧命令：池与版本并入任务集后，这些命令不再执行业务逻辑，
   * 只回一句「现在该怎么做」的指引（见 RETIRED_POOL_COMMANDS）。
   */
  | { kind: "retired"; name: string }
  /** `/pool-migrate`：手动重跑「版本 → 任务集」迁移（启动时已自动跑过一次，失败或回滚后兜底） */
  | { kind: "migrate" };

/** 池子任务记录：只带输出与推进需要的字段 */
export type PoolTask = {
  id: string;
  name: string;
  pool: string;
  /** 所属任务集；空串 = 未归集 */
  collection: string;
  version: string;
  createdAt: string;
  dir: string;
  /**
   * 所在阶段目录（规划中 / 分析中 / 开发中 / 测试中 / 待发布 / 已发生产）。
   * 版本视图与「能否完成」都要看它：只看目录名不再够，因为同一目录里既有版本内也有版本外任务。
   */
  stage: string;
};

const POOL_COMMAND_NAMES = [
  "pool",
  "set",
  "pool-undo",
  "pool-new",
  "pool-temp",
  "pool-version",
  "pool-push",
  "pool-move",
  "version-list",
  "pool-sync",
  "collection-new",
  "collection-list",
  "task-move",
  "collection-move",
  "version-new",
  "version-close",
  "version-complete",
  "collection-rename",
  "collection-delete",
  "collection-merge",
  "pool-edit",
  "pool-add",
] as const;

/**
 * 退役命令 → 替代做法（2026-12-09 口径：池与版本概念并入任务集）。
 *
 * 为什么不物理删解析分支：命令还挂在 slash-commands 注册表里，用户手打时会进来，
 * 直接返回 undefined 会让它被当成普通聊天文本发给大模型，用户得不到明确答复。
 * 留一个「退役 + 指路」的分支，比删干净更安全；业务执行分支不再被走到。
 */
export const RETIRED_POOL_COMMANDS: Record<string, string> = {
  "pool-temp": "池已并入任务集：任务面板的「任务」页就是全部任务，不需要按池切换。",
  "pool-version": "池已并入任务集：任务集在面板「任务集」页查看。",
  "pool-push":
    "「推进到版本」已退役。归集请在面板点「移入任务集」（会自动建群）；推进阶段直接跟 KK 说「推进到开发中 / 测试中」。",
  "pool-move": "任务换池已退役：所有任务都在同一个任务池里，用「移入任务集」调整归属即可。",
  "collection-move": "集内整体换池已退役：任务集不再属于池，直接改集名或逐个任务归集。",
  "version-list": "版本清单已退役：发版在面板「发版」页按任务集操作。",
  "version-new": "版本概念已并入任务集：在面板「任务集」页点「＋新建任务集」即可。",
  "version-close": "关闭版本已退役：面板「发版」页点「发版并关闭任务集」，集内任务全部上线后自动关闭。",
};

export function isPoolCommandName(name: string): boolean {
  return (POOL_COMMAND_NAMES as readonly string[]).includes(name);
}

/**
 * 解析任务池命令。
 * 必须带前导斜杠（与斜杠指令面板一致），否则普通文本里的 `pool-new` 会被误判成命令。
 */
export function parsePoolCommand(text: string): PoolCommand | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const body = trimmed.slice(1).replace(/\s+/g, " ").trim();
  if (!body) return undefined;
  const spaceAt = body.indexOf(" ");
  const name = (spaceAt < 0 ? body : body.slice(0, spaceAt)).toLowerCase();
  const rest = spaceAt < 0 ? "" : body.slice(spaceAt + 1).trim();
  if (rest.length > MAX_ARG_LENGTH) return undefined;
  if (RETIRED_POOL_COMMANDS[name]) return { kind: "retired", name };

  switch (name) {
    case "pool":
      return rest ? undefined : { kind: "panel" };
    case "pool-undo": {
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0) return { kind: "form", form: "pool-undo" };
      if (tokens.length !== 1) return undefined;
      return { kind: "undo", ref: tokens[0] };
    }
    case "pool-new": {
      // `/pool-new <描述>` 默认进临时池；描述末尾写「版本池」「临时池」可显式指定池
      if (!rest) return undefined;
      const tokens = rest.split(" ").filter(Boolean);
      const tail = tokens[tokens.length - 1];
      if (tail === "临时池" || tail === "版本池") {
        // 末尾是池名：前面必须还有描述，否则算缺描述（`/pool-new 版本池` 不建任务）
        const desc = tokens.slice(0, -1).join(" ");
        return desc ? { kind: "new", pool: tail, desc } : undefined;
      }
      return { kind: "new", pool: "临时池", desc: rest };
    }
    case "pool-edit": {
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0) return { kind: "form", form: "pool-edit" };
      if (tokens.length < 2) return undefined;
      return { kind: "edit", id: tokens[0], text: tokens.slice(1).join(" ") };
    }
    case "set": {
      // 一定弹卡片：草稿入集要用户点头（集选错会建错群、拉错人）
      return { kind: "draft-set", collection: rest ? rest.slice(0, 30) : undefined };
    }
    case "pool-add": {
      // 不带参数：先看草稿（卡片里选池选集），带上池名则直接落库
      if (!rest) return { kind: "draft-card" };
      const tokens = rest.split(" ").filter(Boolean);
      const pool = (tokens[0] ?? "") as PoolName;
      if (!POOL_VALUES.includes(pool)) return undefined;
      return { kind: "add", pool, collection: tokens.slice(1).join(" ") };
    }
    case "pool-migrate":
      return rest ? undefined : { kind: "migrate" };
    case "pool-temp":
      return rest ? undefined : { kind: "list", pool: "临时池" };
    case "pool-version":
      return rest ? undefined : { kind: "list", pool: "版本池" };
    case "pool-push": {
      // 最后一个参数是版本号，前面全部是需求ID
      const tokens = rest.split(" ").filter(Boolean);
      // 不带参数就走勾选卡片（业务上「勾选」只能靠卡片控件，纯文本做不到）
      if (tokens.length === 0) return { kind: "card" };
      if (tokens.length < 2) return undefined;
      const version = tokens[tokens.length - 1];
      return { kind: "push", ids: tokens.slice(0, -1), version };
    }
    case "pool-move": {
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0) return { kind: "form", form: "pool-move" };
      if (tokens.length !== 2) return undefined;
      const pool = tokens[1] as PoolName;
      if (!POOL_VALUES.includes(pool)) return undefined;
      return { kind: "move", id: tokens[0], pool };
    }
    case "version-list":
      return rest ? undefined : { kind: "versions" };
    case "pool-sync":
      return rest ? undefined : { kind: "sync" };
    case "collection-new": {
      // `/collection-new <名字…>`：名字允许带空格，整段都是集名。
      // 任务集已与池解耦（2026-12-03），所以不再把尾部的「临时池/版本池」当字段剥掉 ——
      // 名字真叫「版本池」的任务集也该原样建出来。
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0) return { kind: "form", form: "collection-new" };
      return { kind: "collection-new", name: tokens.join(" ") };
    }
    case "collection-list":
      return rest ? undefined : { kind: "collection-list" };
    case "collection-reopen": {
      // `/collection-reopen <任务集名字>`：集名允许带空格，整段都是集名；
      // 不带参数时返回 undefined（上层提示用法），不从命令里猜要重开哪一个
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0) return undefined;
      return { kind: "collection-reopen", name: tokens.join(" ") };
    }
    case "task-move": {
      // `/task-move <任务ID> <任务集名字>`（集名字允许带空格，取后两段之前的部分作 ID）
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0) return { kind: "form", form: "task-move" };
      if (tokens.length < 2) return undefined;
      return { kind: "task-move", id: tokens[0], collection: tokens.slice(1).join(" ") };
    }
    case "collection-move": {
      // `/collection-move <任务集名字> <池>`，最后一段是池，前面都算集名字
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0) return { kind: "form", form: "collection-move" };
      if (tokens.length < 2) return undefined;
      const pool = tokens[tokens.length - 1] as PoolName;
      if (!POOL_VALUES.includes(pool)) return undefined;
      return { kind: "collection-move", collection: tokens.slice(0, -1).join(" "), pool };
    }
    case "version-new": {
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0) return { kind: "form", form: "version-new" };
      if (tokens.length !== 1) return undefined;
      return { kind: "version-new", version: tokens[0] };
    }
    case "version-close": {
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0) return { kind: "form", form: "version-close" };
      if (tokens.length !== 1) return undefined;
      return { kind: "version-close", version: tokens[0] };
    }
    case "version-complete": {
      // `/version-complete <版本> [--force]`
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0) return { kind: "form", form: "version-complete" };
      const force = tokens.includes("--force");
      const version = tokens.filter((t) => t !== "--force").join(" ").trim();
      if (!version) return { kind: "form", form: "version-complete" };
      return { kind: "version-complete", version, force };
    }
    case "collection-rename": {
      // `/collection-rename <旧集名> | <新集名>`：推荐用 `|` 分隔，两边都能带空格。
      // 不写 `|` 时退回旧口径（最后一段是新名），并在解析失败/找不到集时提示用 `|`。
      if (!rest) return { kind: "form", form: "collection-rename" };
      if (rest.includes("|")) {
        const [rawFrom, ...rawTo] = rest.split("|");
        const from = rawFrom.trim();
        const to = rawTo.join("|").trim();
        if (!from || !to) return undefined;
        return { kind: "collection-rename", from, to };
      }
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length < 2) return undefined;
      return {
        kind: "collection-rename",
        from: tokens.slice(0, -1).join(" "),
        to: tokens[tokens.length - 1],
      };
    }
    case "collection-delete": {
      // `/collection-delete <集名> [--force]`
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length === 0) return { kind: "form", form: "collection-delete" };
      const force = tokens.includes("--force");
      const name = tokens.filter((t) => t !== "--force").join(" ");
      if (!name) return undefined;
      return { kind: "collection-delete", collection: name, force };
    }
    case "collection-merge": {
      // `/collection-merge <源集> | <目标集>`：推荐 `|` 分隔（两边都能带空格）；
      // 不写 `|` 时要求恰好两段，避免「源集名里有空格」被猜错方向。
      if (!rest) return { kind: "form", form: "collection-merge" };
      if (rest.includes("|")) {
        const [rawFrom, ...rawTo] = rest.split("|");
        const from = rawFrom.trim();
        const to = rawTo.join("|").trim();
        if (!from || !to) return undefined;
        return { kind: "collection-merge", from, to };
      }
      const tokens = rest.split(" ").filter(Boolean);
      if (tokens.length !== 2) return undefined;
      return { kind: "collection-merge", from: tokens[0], to: tokens[1] };
    }
    default:
      return undefined;
  }
}

/** 把一句话描述压成需求短名：去掉空白与常见标点，最多 20 字 */
export function shortenName(desc: string): string {
  const cleaned = desc
    .replace(/[\s，。！？、；：,.!?;:【】\[\]（）()「」《》"'`~@#$%^&*+=|\\/<>\-]/g, "")
    .slice(0, 20);
  return cleaned || "未命名任务";
}

function dateStamp(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function readManifest(dir: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
  } catch (err) {
    debugLog("feishu.pool.skip", { dir, error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

function stageDirs(): string[] {
  // 池任务在「规划中」，推进后的任务散落在四个常规阶段
  return [PLANNING_STAGE_DIR, ...REQUIREMENT_STATUS_DIRS];
}

/** 生成不重复的需求ID：同日同名追加 -2 / -3 */
function allocateNeedId(poolRoot: string, name: string, now: Date): string {
  const base = `R-${dateStamp(now)}-${name}`;
  let candidate = base;
  let seq = 2;
  while (stageDirs().some((d) => existsSync(join(poolRoot, d, candidate)))) {
    candidate = `${base}-${seq}`;
    seq += 1;
  }
  return candidate;
}

/** 建一条「规划中」的任务，返回需求ID 与目录 */
export function createPlannedTask(
  poolRoot: string,
  input: {
    desc: string;
    pool: PoolName;
    requester?: string;
    requesterName?: string;
    collection?: string;
    /** 完整需求正文（来自会话草稿）；给了就写进 01-需求.md 的「需求说明」小节 */
    doc?: string;
    now: Date;
  },
): { ok: boolean; id?: string; dir?: string; error?: string } {
  const name = shortenName(input.desc);
  const id = allocateNeedId(poolRoot, name, input.now);
  const dir = join(poolRoot, PLANNING_STAGE_DIR, id);
  // 带任务集入池时顺手登记任务集，避免「集只存在于 manifest、/collection-list 里看不到」
  let collection = input.collection?.trim() ?? "";
  if (collection) {
    // 任务集与池解耦（2026-12-03）：带集入池只登记集名，任务自己的 pool 照旧来自 input.pool
    const ensured = ensureCollection(poolRoot, collection, input.now);
    if (!ensured.ok) return { ok: false, error: ensured.error };
    // 已关闭的集是发版完成后的冻结态：建任务直接落进去等于往台账里塞人，一律拒（2026-12-14）。
    // 唯一临时任务池是 hotfix 专用常驻池：关闭后再次使用自动重开，不要求新建第二个临时集。
    if (isCollectionClosed(poolRoot, collection)) {
      if (collection === TEMPORARY_COLLECTION_NAME) {
        const reopened = reopenCollection(poolRoot, collection, input.now);
        if (!reopened.ok) return { ok: false, error: reopened.error ?? "重开临时任务集失败" };
      } else {
        return { ok: false, error: `任务集「${collection}」已关闭，不能再收任务；换一个活跃的任务集或新建一个` };
      }
    }
  }
  const nowIso = input.now.toISOString();
  const manifest: Record<string, unknown> = {
    id,
    name,
    stage: PLANNING_STAGE_DIR,
    features: [],
    owner_product: "",
    owner_dev: "",
    owner_tester: "",
    // requester 存 open_id（建群拉人要用），requester_name 存姓名（展示用）；老调用只传 requester 时两边都记
    requester: input.requester || "",
    requester_name: input.requesterName || input.requester || "",
    requester_at: nowIso,
    created_at: nowIso,
    files: ["01-需求.md"],
    updated_at: nowIso,
    ends: ["proto"],
    pool: input.pool,
    collection,
    version: "",
    group_chat_id: "",
  };
  try {
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileAtomic(
      join(dir, "01-需求.md"),
      [
        `# ${name}`,
        "",
        `- 需求ID：${id}`,
        `- 任务池：${input.pool}`,
        `- 状态：规划中`,
        `- 提出人：${input.requesterName || input.requester || "未记录"}`,
        "",
        "## 1、需求原文",
        "",
        input.desc,
        "",
        ...(input.doc?.trim()
          ? ["## 2、需求说明", "", input.doc.trim(), ""]
          : []),
      ].join("\n"),
    );
  } catch (err) {
    // 建到一半失败要清掉，避免留下没有 manifest 的空目录
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败只留痕 */
    }
    const message = err instanceof Error ? err.message : String(err);
    debugLog("feishu.pool.create_failed", { id, error: message });
    return { ok: false, error: `创建任务失败：${message}` };
  }
  debugLog("feishu.pool.created", { id, pool: input.pool });
  return { ok: true, id, dir };
}

/** 读池任务：只读「规划中」，按创建时间倒序 */
export function readPoolTasks(poolRoot: string, pool?: PoolName): PoolTask[] {
  const dir = join(poolRoot, PLANNING_STAGE_DIR);
  let names: string[] = [];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name);
  } catch {
    return [];
  }
  const out: PoolTask[] = [];
  for (const entry of names) {
    const taskDir = join(dir, entry);
    const data = readManifest(taskDir);
    if (!data) continue;
    const record: PoolTask = {
      id: typeof data.id === "string" && data.id ? data.id : entry,
      name: typeof data.name === "string" && data.name ? data.name : entry,
      pool: typeof data.pool === "string" && data.pool ? data.pool : UNASSIGNED_POOL,
      collection: typeof data.collection === "string" ? data.collection : "",
      version: typeof data.version === "string" ? data.version : "",
      createdAt: typeof data.created_at === "string" ? data.created_at : "",
      dir: taskDir,
      stage: PLANNING_STAGE_DIR,
    };
    if (pool && record.pool !== pool) continue;
    out.push(record);
  }
  // 创建时间倒序；时间缺失的排最后，同时间按需求ID 倒序保证稳定
  return out.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
    return b.id.localeCompare(a.id, "zh-Hans-CN");
  });
}

/** 池子清单文案 */
export function formatPoolList(pool: PoolName, tasks: PoolTask[], poolRoot?: string): string {
  if (tasks.length === 0) {
    // 池里没任务时也要把任务集露出来：否则用户建过集却在两个池子里都看不到，
    // 会以为集没建成功（2026-12-01 实际反馈）。传了 poolRoot 才查，不传保持旧文案不变。
    const hint = poolRoot ? formatCollectionList(poolRoot, []) : "";
    return hint ? `${pool} · 暂无任务。\n${hint}` : `${pool} · 暂无任务。`;
  }
  const lines = [`${pool} · 共 ${tasks.length} 条`];
  tasks.forEach((t, i) => {
    const version = t.version ? ` · ${t.version}` : "";
    const collection = t.collection ? ` · ${t.collection}` : ` · ${UNASSIGNED_COLLECTION}`;
    lines.push(`${i + 1}. ${t.id} · ${t.name}${version}${collection}`);
  });
  lines.push("可以直接用序号：/task-move 3 <任务集>（归集不改阶段，选了集会建群）");
  return lines.join("\n");
}

/** 改池：把任务在临时池与版本池之间移动（只改 manifest 的 pool 字段） */
export function moveTaskToPool(
  poolRoot: string,
  id: string,
  pool: PoolName,
): { ok: boolean; id?: string; note?: string; error?: string } {
  const dir = findTaskDirAnywhere(poolRoot, id);
  if (!dir) {
    return { ok: false, error: `哪个阶段都找不到任务 ${id}（已推进的任务也能换池；要从版本退回池请用 /pool-undo）` };
  }
  const data = readManifest(dir);
  if (!data) return { ok: false, error: `任务 ${id} 的 manifest 不是合法 JSON` };
  const collection = typeof data.collection === "string" ? data.collection.trim() : "";
  data.pool = pool;
  // 任务集与池解耦（2026-12-03）：换池只改任务自己的 pool，不再动它所属的任务集
  // （同一个任务集可以同时装临时池与版本池的任务，所以这里没有任何「集跟着换池」的连带动作）。

  writeFileAtomic(join(dir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
  // 池只对规划中任务有意义（2026-12-06 口径收口）：已推进任务改池不会出现在任何池清单里，
  // 只在它退回规划中时生效 —— 必须回一句说明，否则用户以为任务已经挪到另一个池了。
  const stage = basename(dirname(dir));
  const note =
    stage && stage !== PLANNING_STAGE_DIR
      ? `该任务已在${stage}，池改成${pool}只在它退回规划中时生效`
      : "";
  debugLog("feishu.pool.moved", { id, pool, collection, stage });
  return { ok: true, id, note };
}

/**
 * 推进到版本：目录 规划中 → 分析中，写 version 与 plan_at。
 * 返回逐个结果，失败的单条不影响其它条（批量推进时部分失败要能说清）。
 */
export function promoteToVersion(
  poolRoot: string,
  ids: string[],
  version: string,
  now: Date,
  /** 同时写入的任务集名（版本集入集自动推进）：与 stage/version 同一次写盘，避免「推进了但没有归属」 */
  collection?: string,
): {
  promoted: string[];
  /** 原来已推进、只是没写版本号的需求：原地补上版本（不搬目录、不建群） */
  assigned: string[];
  already: string[];
  failed: Array<{ id: string; error: string }>;
} {
  const promoted: string[] = [];
  const assigned: string[] = [];
  // 已经推进过（卡片被重复点击、或多人同时点）：不算失败，只提示「无需重复推进」
  const already: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  // 空串表示「不碰集归属」（旧的推进卡与 /pool-push 不收集名），非空才写
  const targetCollection = collection?.trim() ?? "";
  // 推进即登记版本：版本表里没有就自动建「进行中」，已关闭则整批拒绝（避免往旧版本里塞需求）
  const versionCheck = ensureVersion(poolRoot, version, now);
  if (!versionCheck.ok) {
    for (const id of ids) failed.push({ id, error: versionCheck.error ?? "版本不可用" });
    return { promoted, assigned, already, failed };
  }
  for (const id of ids) {
    const from = join(poolRoot, PLANNING_STAGE_DIR, id);
    if (!existsSync(join(from, "manifest.json"))) {
      // 已上线的需求不许再改归属：它已经发过生产，改版本号会让「版本完成的条数」对不上
      if (existsSync(join(poolRoot, "已发生产", id, "manifest.json"))) {
        failed.push({ id, error: `${id} 已上线，不允许改归属` });
        continue;
      }
      const movedTo = REQUIREMENT_STATUS_DIRS.find((stage) =>
        existsSync(join(poolRoot, stage, id, "manifest.json")),
      );
      if (movedTo) {
        // 存量需求（上线前就推进过、manifest 没有 version）在这里补版本：
        // 原地写 version，不搬目录、不重建群 —— 建群会把它当「新推进」重发播报、把群头像退回分析中。
        const needDir = join(poolRoot, movedTo, id);
        const existed = readManifest(needDir);
        const existedVersion = String(existed?.version ?? "").trim();
        if (existed && !existedVersion) {
          existed.version = version;
          if (targetCollection) existed.collection = targetCollection;
          existed.plan_at = existed.plan_at ?? now.toISOString();
          existed.updated_at = now.toISOString();
          try {
            writeFileAtomic(join(needDir, "manifest.json"), `${JSON.stringify(existed, null, 2)}\n`);
            assigned.push(id);
            debugLog("feishu.pool.version_assigned", { id, version, stage: movedTo });
          } catch (err) {
            failed.push({ id, error: err instanceof Error ? err.message : String(err) });
          }
          continue;
        }
        already.push(`${id}（已在${movedTo}${existedVersion ? `，版本 ${existedVersion}` : ""}）`);
      } else {
        failed.push({ id, error: "规划中找不到该任务，可能已被删除" });
      }
      continue;
    }
    const to = join(poolRoot, "分析中", id);
    if (existsSync(to)) {
      const existed = readManifest(to);
      const existedVersion = String(existed?.version ?? "");
      if (existedVersion === version) already.push(`${id}（已在 ${version} 的分析中）`);
      else failed.push({ id, error: `分析中已存在同名需求${existedVersion ? `（版本 ${existedVersion}）` : ""}` });
      continue;
    }
    const data = readManifest(from);
    if (!data) {
      failed.push({ id, error: "manifest 不是合法 JSON" });
      continue;
    }
    data.stage = "分析中";
    data.version = version;
    if (targetCollection) data.collection = targetCollection;
    data.plan_at = now.toISOString();
    data.updated_at = now.toISOString();
    try {
      writeFileAtomic(join(from, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
      mkdirSync(dirname(to), { recursive: true });
      renameSync(from, to);
      promoted.push(id);
      debugLog("feishu.pool.promoted", { id, version });
    } catch (err) {
      failed.push({ id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { promoted, assigned, already, failed };
}

/** 版本清单：聚合四个阶段里 manifest.version，按版本号倒序 */
export function listVersions(poolRoot: string): Array<{ version: string; count: number; stages: Record<string, number> }> {
  const map = new Map<string, { count: number; stages: Record<string, number> }>();
  for (const stage of REQUIREMENT_STATUS_DIRS) {
    const dir = join(poolRoot, stage);
    let names: string[] = [];
    try {
      names = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const entry of names) {
      const data = readManifest(join(dir, entry));
      const version = typeof data?.version === "string" ? data.version.trim() : "";
      if (!version) continue;
      const slot = map.get(version) ?? { count: 0, stages: {} };
      slot.count += 1;
      slot.stages[stage] = (slot.stages[stage] ?? 0) + 1;
      map.set(version, slot);
    }
  }
  return [...map.entries()]
    .map(([version, v]) => ({ version, count: v.count, stages: v.stages }))
    .sort((a, b) => b.version.localeCompare(a.version, "zh-Hans-CN"));
}

export function formatVersionList(
  items: Array<{ version: string; count: number; stages: Record<string, number> }>,
  records: VersionRecord[] = [],
): string {
  if (items.length === 0 && records.length === 0) {
    return "还没有任务集：在面板「任务集」页点「＋新建任务集」，再把任务移进去即可。";
  }
  const lines = [`版本清单 · 共 ${Math.max(items.length, records.length)} 个版本`];
  const seen = new Set<string>();
  for (const record of records) {
    seen.add(record.name);
    const hit = items.find((item) => item.version === record.name);
    const detail = hit
      ? Object.entries(hit.stages)
          .map(([stage, n]) => `${stage}${n}`)
          .join("/")
      : "无任务";
    lines.push(`• ${record.name} · ${record.state} · ${hit?.count ?? 0} 条（${detail}）`);
  }
  for (const item of items) {
    if (seen.has(item.version)) continue;
    const detail = Object.entries(item.stages)
      .map(([stage, n]) => `${stage}${n}`)
      .join("/");
    lines.push(`• ${item.version} · 未登记 · ${item.count} 条（${detail}）`);
  }
  return lines.join("\n");
}

/** 命令执行入口：返回给用户的文本；写操作失败时把原因原样告诉用户 */

/**
 * 把任务移到任务集：集不存在则自动建（池 = 任务当前所在池）。
 *
 * 规划中/分析中/开发中的任务都能移（2026-12-06 黄智样：全部任务清单里每条都要有「移入任务集」）：
 * 已推进任务按目录原地改 manifest.collection，不改阶段、不搬目录。
 * 测试中/待发布一律拒绝：改归属会让版本台账漏项，与面板详情页 canRegroup 同一道门禁
 * （两个入口必须同口径，否则 `/task-move` 能绕过面板按钮把任务从版本集里摘出去）。
 */
export function moveTaskToCollection(
  poolRoot: string,
  id: string,
  collection: string,
  now: Date,
): { ok: boolean; createdCollection?: boolean; error?: string } {
  const dir = findTaskDirAnywhere(poolRoot, id);
  if (!dir) {
    return { ok: false, error: `哪个阶段都找不到任务 ${id}` };
  }
  // 阶段门禁：测试中/待发布的归属已进版本台账，改集会让台账漏项（与面板详情页 canRegroup 同口径）
  const stage = basename(dirname(dir));
  if (stage === "测试中" || stage === "待发布") {
    return {
      ok: false,
      error: `任务 ${id} 已在「${stage}」，不能改任务集（会让版本台账漏项）：先在面板任务详情里点「撤销推进」退回分析中再改。`,
    };
  }
  const data = readManifest(dir);
  if (!data) return { ok: false, error: `任务 ${id} 的 manifest 不是合法 JSON` };
  const name = collection.trim();
  if (!name) return { ok: false, error: "任务集名字不能为空" };
  // 任务集不属于池：建集时只传名字（任务自己的 pool 保持不变，可跨池归集）
  const ensured = ensureCollection(poolRoot, name, now);
  if (!ensured.ok) return { ok: false, error: ensured.error };
  // 已关闭的集不能再收任务（2026-12-14）：/task-move 文本命令走这里，先前只有归集卡那边拦。
  // 唯一临时任务池例外：它专供 hotfix，关闭后再次移入自动重开，不另建第二个临时集。
  if (isCollectionClosed(poolRoot, name)) {
    if (name === TEMPORARY_COLLECTION_NAME) {
      const reopened = reopenCollection(poolRoot, name, now);
      if (!reopened.ok) return { ok: false, error: reopened.error ?? "重开临时任务集失败" };
    } else {
      return { ok: false, error: `任务集「${name}」已关闭，不能再收任务；换一个活跃的任务集再移入` };
    }
  }
  data.collection = name;
  data.updated_at = now.toISOString();
  writeFileAtomic(join(dir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
  debugLog("feishu.pool.task_moved_collection", { id, collection: name, created: ensured.created });
  return { ok: true, createdCollection: ensured.created };
}

/**
 * 把任务集下的任务整体换池（任务集本身不属于池，只改其下任务的 pool）。
 * 旧语义是「任务集换池」，任务集去池化后改为此语义；命令名保留，避免用户记新命令。
 */
export function moveCollectionToPool(
  poolRoot: string,
  collection: string,
  pool: PoolName,
  now: Date,
): { ok: boolean; moved: number; promotedMoved?: number; already?: boolean; error?: string } {
  const name = collection.trim();
  const record = findCollection(poolRoot, name);
  const tasks = allStageTasks(poolRoot).filter((task) => task.collection === name);
  if (!record && tasks.length === 0) return { ok: false, moved: 0, error: `找不到任务集「${name}」` };
  let moved = 0;
  let promotedMoved = 0;
  let already = true;
  // 集与池是跨阶段字段，已推进任务也要一起改，否则撤销回来会带着旧池
  for (const task of tasks) {
    if (task.pool === pool) continue;
    already = false;
    const file = join(task.dir, "manifest.json");
    const data = readManifest(task.dir);
    if (!data) continue;
    data.pool = pool;
    data.updated_at = now.toISOString();
    writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
    moved += 1;
    // 已推进任务的池只在退回规划中时生效（2026-12-06 口径收口）：单独计数，好让调用方说明
    if (task.stage && task.stage !== PLANNING_STAGE_DIR) promotedMoved += 1;
  }
  debugLog("feishu.pool.collection_tasks_moved", { collection: name, pool, moved, promotedMoved });
  return already ? { ok: true, moved: 0, already: true } : { ok: true, moved, promotedMoved };
}


/** 任务集改名：集清单换名 + 其下任务的 collection 一起换名（同池内唯一） */
export function renameCollection(
  poolRoot: string,
  from: string,
  to: string,
  now: Date,
  /**
   * deferTasks = 只改集清单与名字、不碰任务字段，把受影响任务回给调用方（R-20261206）。
   * 版本集改名要逐条建群/写 version，那些动作需要 transport，只能在回调层做；
   * requirement-pool.ts 没有 transport，所以这里只交出快照。
   */
  options: { deferTasks?: boolean } = {},
): { ok: boolean; moved: number; error?: string; tasks?: CollectionMember[] } {
  const oldName = from.trim();
  const newName = to.trim();
  if (!oldName || !newName) return { ok: false, moved: 0, error: "任务集名字不能为空" };
  if (newName.length > 30) return { ok: false, moved: 0, error: "任务集名字最长 30 个字符" };
  if (oldName === TEMPORARY_COLLECTION_NAME) {
    return { ok: false, moved: 0, error: `「${TEMPORARY_COLLECTION_NAME}」是唯一临时任务池，不能改名` };
  }
  if (isTemporaryCollectionName(newName)) {
    return { ok: false, moved: 0, error: `临时任务池只有一个「${TEMPORARY_COLLECTION_NAME}」，不能改成「${newName}」` };
  }
  if (oldName === newName) return { ok: true, moved: 0 };
  const record = findCollection(poolRoot, oldName);
  // 历史数据里可能有「只在任务上、没进清单」的集：只要任务里有这个名字就允许改名，
  // 顺手把它登记进清单（否则它永远出现在「未登记的集」里，改不动也删不掉）
  const usedTasks = collectionMembers(poolRoot, oldName);
  if (!record && usedTasks.length === 0) {
    return {
      ok: false,
      moved: 0,
      error: `找不到任务集「${oldName}」。写法：/collection-rename <旧集名> | <新集名>（名字带空格时用 | 分隔）`,
    };
  }
  if (findCollection(poolRoot, newName)) {
    return { ok: false, moved: 0, error: `任务集「${newName}」已存在，换个名字` };
  }
  if (record) {
    const all = readCollections(poolRoot).map((c) => (c.name === oldName ? { ...c, name: newName } : c));
    writeCollectionsSafe(poolRoot, all);
  } else {
    // 未登记集：直接按新名字补登记（任务集不属于池，不再猜它属于哪个池）
    const registered = ensureCollection(poolRoot, newName, now);
    if (!registered.ok) return { ok: false, moved: 0, error: registered.error };
  }
  // 名字层面换完就交差：任务字段由编排层逐条处理（是否建群/写 version 取决于新旧集名）
  if (options.deferTasks) {
    debugLog("feishu.pool.collection_renamed", { from: oldName, to: newName, moved: 0, deferred: true });
    return { ok: true, moved: usedTasks.length, tasks: usedTasks };
  }
  let moved = 0;
  for (const task of usedTasks) {
    const data = readManifest(task.dir);
    if (!data) continue;
    data.collection = newName;
    data.updated_at = now.toISOString();
    writeFileAtomic(join(task.dir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
    moved += 1;
  }
  debugLog("feishu.pool.collection_renamed", { from: oldName, to: newName, moved });
  return { ok: true, moved, tasks: usedTasks };
}

/**
 * 合并任务集：源集的全部成员（含「已发生产」）改到目标集名下，成功后删掉源集记录。
 *
 * 为什么要单独一条命令：已发生产任务的归集会走 `reject-released`（collection-version.ts），
 * 它们没有任何入口能改归属，所以「v1.3.6 / 1.3.6」这种同一版本两种写法一旦出现，
 * 只能靠合并收口 —— 删集会把一批已上线任务变成永久未归集，改名又只能改一个字面量。
 *
 * @param options.deferTasks 只校验 + 返回成员快照，不动清单与任务字段。
 *   有 transport 的编排层（collection-provision.applyCollectionMerge）必须先发群说明再落盘，
 *   而本文件拿不到 transport，所以把落盘交回给上层；顺序固定为「写字段 → 发群 → 删源集记录」，
 *   任何一步失败都不会留下「集记录没了、任务还挂着旧集名」的悬空引用。
 */
export function mergeCollection(
  poolRoot: string,
  from: string,
  to: string,
  now: Date,
  options: { deferTasks?: boolean } = {},
): { ok: boolean; moved: number; error?: string; failed?: string[]; tasks?: CollectionMember[] } {
  const source = from.trim();
  const target = to.trim();
  if (!source || !target) return { ok: false, moved: 0, error: "源任务集与目标任务集都不能为空" };
  if (source === target) return { ok: false, moved: 0, error: "源任务集与目标任务集相同，不用合并" };
  if (target.length > 30) return { ok: false, moved: 0, error: "任务集名字最长 30 个字符" };
  if (source === TEMPORARY_COLLECTION_NAME) {
    return { ok: false, moved: 0, error: `「${TEMPORARY_COLLECTION_NAME}」是唯一临时任务池，不能并入别的集` };
  }
  if (isTemporaryCollectionName(target) && target !== TEMPORARY_COLLECTION_NAME) {
    return {
      ok: false,
      moved: 0,
      error: `临时任务池只有一个「${TEMPORARY_COLLECTION_NAME}」，不能并入「${target}」`,
    };
  }

  let targetRecord = findCollection(poolRoot, target);
  // 往冻结的批次里塞任务会让版本统计再次失真，所以已关闭的集一般不能当目标；
  // 唯一临时任务池例外：被 hotfix 关闭后再次合并进来会自动重开。
  if (targetRecord?.state === "已关闭" && target === TEMPORARY_COLLECTION_NAME) {
    const reopened = reopenCollection(poolRoot, target, now);
    if (!reopened.ok) return { ok: false, moved: 0, error: reopened.error ?? "重开临时任务集失败" };
    targetRecord = findCollection(poolRoot, target);
  }
  if (targetRecord?.state === "已关闭") {
    return {
      ok: false,
      moved: 0,
      error: `任务集「${target}」已关闭，不能并进去；换一个活跃的任务集再合并`,
    };
  }
  const sourceRecord = findCollection(poolRoot, source);
  const members = collectionMembers(poolRoot, source);
  if (!sourceRecord && members.length === 0) {
    return {
      ok: false,
      moved: 0,
      error: `找不到任务集「${source}」（清单里没有，也没有任务挂在这个名字下）`,
    };
  }
  // 目标集只在任务上出现过（未登记）时先补登记：否则并进去以后它仍是「看不见的集」
  if (!targetRecord) {
    const ensured = ensureCollection(poolRoot, target, now);
    if (!ensured.ok) return { ok: false, moved: 0, error: ensured.error ?? "创建目标任务集失败" };
  }
  if (options.deferTasks) {
    return { ok: true, moved: members.length, tasks: members };
  }

  let moved = 0;
  const failed: string[] = [];
  for (const task of members) {
    const data = readManifest(task.dir);
    if (!data) {
      failed.push(task.id);
      continue;
    }
    data.collection = target;
    // version 已退役（版本并入任务集）：残留只会让老判断把任务算进另一个批次
    data.version = "";
    data.updated_at = now.toISOString();
    try {
      writeFileAtomic(join(task.dir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
      moved += 1;
    } catch (err) {
      failed.push(task.id);
      debugLog("feishu.pool.collection_merge_write_failed", {
        id: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // 有写失败就保留源集记录：宁可两个集暂时并存，也不要「任务挂着旧集名、清单里却没有这个集」
  if (failed.length > 0) {
    return {
      ok: false,
      moved,
      failed,
      error: `${failed.length} 个任务写入失败（${failed.join("、")}）；源任务集已保留，修好再合并`,
    };
  }
  const removed = removeCollectionRecord(poolRoot, source);
  if (!removed.ok) return { ok: false, moved, error: removed.error ?? "移除源任务集记录失败" };
  debugLog("feishu.pool.collection_merged", { from: source, to: target, moved });
  return { ok: true, moved };
}

/**
 * 删任务集：有任务时必须 --force（任务退回「未归集」，不删任务本身）。
 * 池子任务的删除请求一律不做 —— 任务丢了比多一条更难查。
 */
export function deleteCollection(
  poolRoot: string,
  collection: string,
  force: boolean,
  now: Date,
  /** deferTasks = 不动任务字段（版本集删集要发群说明，需 transport，只能在回调层做） */
  options: { deferTasks?: boolean } = {},
): { ok: boolean; released: number; error?: string; tasks?: CollectionMember[] } {
  const name = collection.trim();
  if (name === TEMPORARY_COLLECTION_NAME) {
    return { ok: false, released: 0, error: `「${TEMPORARY_COLLECTION_NAME}」是唯一临时任务池，不能删除；成员可移出或并入其它集` };
  }
  const record = findCollection(poolRoot, name);
  // 未登记的集（只在任务上）同样可删（2026-12-01 修：原来看得见、删不掉）
  const tasks = collectionMembers(poolRoot, name);
  if (!record && tasks.length === 0) {
    return { ok: false, released: 0, error: `找不到任务集「${name}」（也没有任务挂在这个名字下）` };
  }
  if (tasks.length > 0 && !force) {
    return {
      ok: false,
      released: 0,
      error: `任务集「${name}」下还有 ${tasks.length} 个任务，先用 /task-move <序号|需求ID> <别的集> 挪走，或加 --force 把它们退回未归集`,
    };
  }
  // 集记录必须先删（延后动任务字段时也一样）：只清任务字段不删登记，面板会「删了还在」
  writeCollectionsSafe(
    poolRoot,
    readCollections(poolRoot).filter((c) => c.name !== name),
  );
  if (options.deferTasks) {
    debugLog("feishu.pool.collection_deleted", { name, released: 0, force, deferred: true });
    return { ok: true, released: tasks.length, tasks };
  }
  for (const task of tasks) {
    const data = readManifest(task.dir);
    if (!data) continue;
    data.collection = "";
    data.updated_at = now.toISOString();
    writeFileAtomic(join(task.dir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
  }
  debugLog("feishu.pool.collection_deleted", { name, released: tasks.length, force });
  return { ok: true, released: tasks.length };
}

/** 两个池一起看（面板「看全部任务」按钮用）：按池分组，序号仍以规划中全量清单为准 */
export function formatAllPoolList(tasks: PoolTask[]): string {
  if (tasks.length === 0) {
    return "规划中还没有任务。用 /pool-new <描述> 建一条。";
  }
  const lines = [`规划中任务 · 共 ${tasks.length} 条`];
  for (const pool of POOL_VALUES) {
    const items = tasks.filter((t) => t.pool === pool);
    if (items.length === 0) continue;
    lines.push(`【${pool}】`);
    for (const task of items) {
      const index = tasks.indexOf(task) + 1;
      const collection = task.collection ? ` · ${task.collection}` : " · 未归集";
      lines.push(`${index}. ${task.id} · ${task.name}${collection}`);
    }
  }
  return lines.join("\n");
}

/**
 * 所有阶段的任务（规划中 + 已推进）。
 * 任务集与池是跨阶段字段：只改规划中的话，已推进任务上会留旧集名/旧池，
 * 之后撤销回来就会冒出「看不见但存在」的集（2026-12-01 修）。
 */
export function allStageTasks(poolRoot: string): PoolTask[] {
  return [...readPoolTasks(poolRoot), ...promotedTaskList(poolRoot)];
}

/**
 * 所有阶段任务 + 已发生产（任务集视图与删集判据专用）。
 *
 * 为什么不能直接用 `allStageTasks`：它不含已发生产，而任务集是**跨阶段**分组 ——
 * 拿不含上线的清单去数集内成员，会把「集里其实有 9 条已上线任务」显示成 0 条，
 * 从而给出 force:false 的删集确认卡，执行层却因 9 条成员而拒绝（2026-12-10 实测）。
 */
export function allStageTasksIncludingReleased(poolRoot: string): PoolTask[] {
  return [...readPoolTasks(poolRoot), ...promotedTaskList(poolRoot, { includeReleased: true })];
}

/** 集内一条任务的快照（R-20261206：改名/删集要按「改前」的集名与版本号逐条判定） */
export type CollectionMember = {
  id: string;
  dir: string;
  stage: string;
  collection: string;
  version: string;
};

/**
 * 扫出挂在某个任务集下的所有任务（五阶段 + 已发生产）。
 *
 * 为什么不用 `allStageTasks`：它不含已发生产，而改名/删集必须把上线任务也改成新集名，
 * 否则版本清单里会留一个永远归不了零的旧集。
 */
export function collectionMembers(poolRoot: string, name: string): CollectionMember[] {
  const target = name.trim();
  const out: CollectionMember[] = [];
  if (!target) return out;
  for (const stage of [PLANNING_STAGE_DIR, ...REQUIREMENT_STATUS_DIRS, "已发生产"]) {
    const stageDir = join(poolRoot, stage);
    let names: string[] = [];
    try {
      names = readdirSync(stageDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const id of names) {
      const dir = join(stageDir, id);
      const data = readManifest(dir);
      if (!data) continue;
      const collection = String(data.collection ?? "").trim();
      if (collection !== target) continue;
      out.push({ id, dir, stage, collection, version: String(data.version ?? "").trim() });
    }
  }
  return out;
}

/** 在任意阶段找任务的目录（规划中优先） */
function findTaskDirAnywhere(poolRoot: string, id: string): string | undefined {
  for (const stage of [PLANNING_STAGE_DIR, ...REQUIREMENT_STATUS_DIRS]) {
    const dir = join(poolRoot, stage, id);
    if (existsSync(join(dir, "manifest.json"))) return dir;
  }
  return undefined;
}

/** 规划中任务的全量清单（与 /pool-temp 展示顺序一致），序号即 list 里的 1、2、3 */
export function planningTaskList(poolRoot: string): PoolTask[] {
  return readPoolTasks(poolRoot);
}

/**
 * 把「序号」翻译成需求ID：允许用户不抄长 ID，直接写 `3` 或 `1,3`。
 * 非数字按原样当 ID 用；越界序号进 errors。
 */
export function resolveTaskRefs(
  poolRoot: string,
  refs: string[],
): { ids: string[]; errors: string[] } {
  const list = planningTaskList(poolRoot);
  const ids: string[] = [];
  const errors: string[] = [];
  for (const raw of refs) {
    const ref = raw.trim().replace(/^#/, "");
    if (!ref) continue;
    if (!/^\d+$/.test(ref)) {
      ids.push(ref);
      continue;
    }
    const index = Number(ref);
    const hit = list[index - 1];
    if (!hit) {
      errors.push(`序号 ${index} 超出范围（当前规划中共 ${list.length} 条）`);
      continue;
    }
    ids.push(hit.id);
  }
  return { ids, errors };
}

/** 在规划中/分析中/开发中/测试中/待发布里找任务目录（不存在返回 undefined） */
export function findTaskAnywhere(
  poolRoot: string,
  id: string,
): { dir: string; stage: string } | undefined {
  for (const stage of [PLANNING_STAGE_DIR, "分析中", "开发中", "测试中", "待发布"]) {
    const dir = join(poolRoot, stage, id);
    if (existsSync(join(dir, "manifest.json"))) return { dir, stage };
  }
  return undefined;
}

/**
 * 取「已推进任务」清单（分析中 → 待发布，阶段内按创建时间倒序）。
 * `/pool-undo <序号>` 的序号按这份清单算：要撤销的任务一定已经离开规划中，
 * 用规划中的序号定位不到它（2026-12-01 实测踩到）。
 */
export function promotedTaskList(
  poolRoot: string,
  /** includeReleased = 连「已发生产」一起扫（任务集视图要它，池视图与序号定位不要） */
  options: { includeReleased?: boolean } = {},
): PoolTask[] {
  const out: PoolTask[] = [];
  const stages = options.includeReleased
    ? [...REQUIREMENT_STATUS_DIRS, "已发生产"]
    : REQUIREMENT_STATUS_DIRS;
  for (const stage of stages) {
    const stageDir = join(poolRoot, stage);
    let names: string[] = [];
    try {
      names = readdirSync(stageDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => e.name);
    } catch {
      continue;
    }
    const stageTasks: PoolTask[] = [];
    for (const entry of names) {
      const dir = join(stageDir, entry);
      const data = readManifest(dir);
      if (!data) continue;
      stageTasks.push({
        id: typeof data.id === "string" && data.id ? data.id : entry,
        name: typeof data.name === "string" && data.name ? data.name : entry,
        pool: typeof data.pool === "string" && data.pool ? data.pool : UNASSIGNED_POOL,
        collection: typeof data.collection === "string" ? data.collection : "",
        version: typeof data.version === "string" ? data.version : "",
        createdAt: typeof data.created_at === "string" ? data.created_at : "",
        dir,
        stage,
      });
    }
    stageTasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    out.push(...stageTasks);
  }
  return out;
}

/** 把 `/pool-undo` 的引用翻成需求ID：数字按「已推进任务清单」序号，其余按 ID 原样 */
export function resolvePromotedRef(
  poolRoot: string,
  ref: string,
): { id?: string; error?: string } {
  const raw = ref.trim().replace(/^#/, "");
  if (!raw) return { error: "缺少任务ID或序号" };
  if (!/^\d+$/.test(raw)) return { id: raw };
  const list = promotedTaskList(poolRoot);
  const hit = list[Number(raw) - 1];
  if (!hit) {
    return { error: `序号 ${raw} 超出范围（当前已推进任务共 ${list.length} 条）` };
  }
  return { id: hit.id };
}

/**
 * 把补充内容追加到任务的 `01-需求.md`（原文不改，另起「补充说明」小节存证）。
 * 只动这一个文件 + manifest 的 updated_at：需求正文的正式改写仍由 agent 在会话里做。
 */
export function appendNeedNote(
  poolRoot: string,
  ref: string,
  text: string,
  now: Date = new Date(),
): { ok: boolean; id?: string; error?: string } {
  const note = text.trim();
  if (!note) return { ok: false, error: "补充内容不能为空" };
  // 序号按规划中清单算；直接给需求ID 则任何阶段都认
  let id = ref.trim().replace(/^#/, "");
  if (/^\d+$/.test(id)) {
    const resolved = resolveTaskRefs(poolRoot, [id]);
    if (resolved.errors.length > 0) return { ok: false, error: resolved.errors[0] };
    id = resolved.ids[0];
  }
  const found = findTaskAnywhere(poolRoot, id);
  if (!found) return { ok: false, error: `任何阶段都找不到任务 ${id}` };
  const file = join(found.dir, "01-需求.md");
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const existing = existsSync(file) ? readFileSync(file, "utf8") : `# ${id}\n`;
  const next = `${existing.replace(/\s+$/, "")}\n\n## 补充说明（${stamp}）\n\n${note}\n`;
  try {
    writeFileAtomic(file, next);
    const data = readManifest(found.dir);
    if (data) {
      writeFileAtomic(
        join(found.dir, "manifest.json"),
        `${JSON.stringify({ ...data, updated_at: now.toISOString() }, null, 2)}\n`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    debugLog("feishu.pool.edit_failed", { id, error: message });
    return { ok: false, id, error: `写需求说明失败：${message}` };
  }
  debugLog("feishu.pool.edited", { id, stage: found.stage, length: note.length });
  return { ok: true, id };
}

/**
 * 撤销推进：把任务从后面阶段搬回规划中，清掉版本/计划时间/头像记录。
 * 群不删（机器人没有解散群权限），只在回复里提示群号，让人手工处理。
 */
export function undoTask(
  poolRoot: string,
  ref: string,
  now: Date = new Date(),
): {
  ok: boolean;
  id?: string;
  name?: string;
  fromStage?: string;
  groupChatId?: string;
  error?: string;
} {
  const resolvedRef = resolvePromotedRef(poolRoot, ref);
  if (resolvedRef.error) return { ok: false, error: resolvedRef.error };
  const id = resolvedRef.id as string;
  const found = findTaskAnywhere(poolRoot, id);
  if (!found) return { ok: false, error: `任何阶段都找不到任务 ${id}` };
  if (found.stage === PLANNING_STAGE_DIR) {
    return { ok: false, id, error: `任务 ${id} 本来就在规划中，无需撤销` };
  }
  const data = readManifest(found.dir);
  if (!data) return { ok: false, id, error: `任务 ${id} 的 manifest 不是合法 JSON` };
  const target = join(poolRoot, PLANNING_STAGE_DIR, id);
  if (existsSync(target)) {
    return { ok: false, id, error: `规划中已存在同名任务 ${id}，请先手工处理后重试` };
  }
  try {
    // 老工作区可能还没有 规划中 目录（撤销是第一条进去的），先补出来再搬
    mkdirSync(join(poolRoot, PLANNING_STAGE_DIR), { recursive: true });
    renameSync(found.dir, target);
  } catch (err) {
    return { ok: false, id, error: `搬目录失败：${err instanceof Error ? err.message : String(err)}` };
  }
  const moved = readManifest(target) ?? data;
  moved.stage = PLANNING_STAGE_DIR;
  moved.updated_at = now.toISOString();
  delete moved.version;
  delete moved.plan_at;
  delete moved.avatar_stage;
  // 撤销后重新推进到同一阶段必须能再播报一次，所以播报/提前@ 标记也要清；
  // 运行态标记全部改存本地状态文件，manifest 里的旧字段一并清掉并重置状态。
  delete moved.announced_stage;
  delete moved.noticed_stages;
  delete moved.group_error;
  const groupChatId = typeof moved.group_chat_id === "string" ? moved.group_chat_id : "";
  const name = typeof moved.name === "string" && moved.name ? moved.name : id;
  try {
    writeFileAtomic(join(target, "manifest.json"), `${JSON.stringify(moved, null, 2)}\n`);
    replaceNeedRuntimeState(target, {});
  } catch (err) {
    // 目录已经搬走了，manifest 却没写成功 → 把目录搬回去，别留「目录在规划中、stage 还是开发中」的不一致
    try {
      renameSync(target, found.dir);
    } catch {
      debugLog("feishu.pool.undo_rollback_failed", { id, target });
    }
    return { ok: false, id, error: `写 manifest 失败，已回滚：${err instanceof Error ? err.message : String(err)}` };
  }
  debugLog("feishu.pool.undone", { id, name, from: found.stage, groupChatId });
  return { ok: true, id, name, fromStage: found.stage, groupChatId };
}

/** 读某一任务上已指派的阶段责任人（姓名 + open_id） */
export function readOwners(taskDir: string): {
  product?: string;
  dev?: string;
  tester?: string;
  productOpenId?: string;
  devOpenId?: string;
  testerOpenId?: string;
} {
  const data = readManifest(taskDir);
  if (!data) return {};
  const pick = (key: string): string | undefined =>
    typeof data[key] === "string" && data[key] ? (data[key] as string) : undefined;
  return {
    product: pick("owner_product"),
    dev: pick("owner_dev"),
    tester: pick("owner_tester"),
    productOpenId: pick("owner_product_open_id"),
    devOpenId: pick("owner_dev_open_id"),
    testerOpenId: pick("owner_tester_open_id"),
  };
}

export function runPoolCommand(
  cwd: string,
  command: PoolCommand,
  requester?: string,
  requesterOpenId?: string,
  /**
   * 同步返回前把「这次到底推进/补归属了哪些需求」交出去。
   * 建群只看这个，不能看命令里的原始 ids：混了已推进需求时会把它们也拉去建群（重发播报 + 群头像回退）。
   */
  onResult?: (result: { promoted: string[]; assigned: string[] }) => void,
): string {
  const pool = resolvePoolRoot(cwd);
  if (!pool.ok) return pool.message;
  switch (command.kind) {
    case "new": {
      const created = createPlannedTask(pool.root, {
        desc: command.desc,
        pool: command.pool,
        requester: requesterOpenId,
        requesterName: requester,
        now: new Date(),
      });
      if (!created.ok) return created.error;
      // 序号只能用 /pool-temp、/pool-version 查（没有 /pool-list 这条命令，写过会让人发一条不存在的命令）
      return `已登记 ${created.id}\n状态：规划中（未归集的话，可在面板点「移入任务集」建群；序号见面板「任务」页）`;
    }
    case "list":
      return formatPoolList(command.pool, readPoolTasks(pool.root, command.pool), pool.root);
    case "move": {
      const resolved = resolveTaskRefs(pool.root, [command.id]);
      if (resolved.errors.length > 0) return resolved.errors[0];
      const targetId = resolved.ids[0] ?? command.id;
      const moved = moveTaskToPool(pool.root, targetId, command.pool);
      if (!moved.ok) return moved.error;
      return moved.note ? `已把 ${targetId} 移到${command.pool}。${moved.note}。` : `已把 ${targetId} 移到${command.pool}。`;
    }
    case "push": {
      if (isVersionClosed(pool.root, command.version)) {
        return `版本 ${command.version} 已关闭，不能推进；用 /version-new 起一个新版本号。`;
      }
      const closed = ensureVersion(pool.root, command.version, new Date());
      if (!closed.ok) return closed.error ?? "版本登记失败";
      const resolved = resolveTaskRefs(pool.root, command.ids);
      const result = promoteToVersion(pool.root, resolved.ids, command.version, new Date());
      for (const error of resolved.errors) result.failed.push({ id: "序号", error });
      onResult?.({ promoted: result.promoted, assigned: result.assigned });
      const lines: string[] = [];
      if (result.promoted.length > 0) {
        lines.push(`已推进到 ${command.version}（状态：分析中）：${result.promoted.join("、")}`);
      }
      if (result.assigned.length > 0) {
        lines.push(`已给 ${command.version} 补上版本号（原来已推进）：${result.assigned.join("、")}`);
      }
      for (const dup of result.already) lines.push(`= ${dup}，无需重复推进`);
      for (const fail of result.failed) lines.push(`✗ ${fail.id}：${fail.error}`);
      return lines.join("\n") || "没有可推进的任务。";
    }
    case "versions":
      return formatVersionList(listVersions(pool.root), readVersions(pool.root));
    case "version-new": {
      const created = ensureVersion(pool.root, command.version, new Date());
      if (!created.ok) return created.error ?? "版本登记失败";
      return created.created
        ? `已新建版本 ${command.version}（进行中）。用 /pool-push <序号|需求ID> ${command.version} 推进任务。`
        : `版本 ${command.version} 已在登记表里（进行中），直接推进即可。`;
    }
    case "version-close":
      // 关版本要先判定「全部需求已发生产」、关完还要播报到运营群，
      // 本函数是同步纯函数（拿不到 transport）：真正的执行在 message-handler 的异步分支。
      return `关闭版本请用 ${COMPLETE_COMMAND} ${command.version}（会先校验全部需求已发生产，再播报到运营群）。`;
    case "version-complete":
      return `${COMPLETE_COMMAND} 需要联网校验与播报，请直接在对话里发命令（此路径只处理同步指令）。`;
    case "collection-rename": {
      const renamed = renameCollection(pool.root, command.from, command.to, new Date());
      if (!renamed.ok) return renamed.error ?? "任务集改名失败";
      return `已把任务集「${command.from}」改名为「${command.to}」，其下 ${renamed.moved} 个任务一并换名。`;
    }
    case "collection-reopen": {
      // 自动关集（集内需求全部发生产就会关）的反向入口：人工发版后想再往同一个集收任务时用
      const reopened = reopenCollection(pool.root, command.name, new Date(), {
        reopenedBy: requesterOpenId,
        reopenedByName: requester,
      });
      if (!reopened.ok) return reopened.error ?? "重开任务集失败";
      if (reopened.already) return `任务集「${command.name}」本来就是活跃的，不用重开。`;
      return `已重开任务集「${command.name}」，现在可以往里放任务了。`;
    }
    case "collection-delete": {
      const deleted = deleteCollection(pool.root, command.collection, command.force, new Date());
      if (!deleted.ok) return deleted.error ?? "删除任务集失败";
      return deleted.released > 0
        ? `已删除任务集「${command.collection}」，其下 ${deleted.released} 个任务退回未归集（任务本身没删）。`
        : `已删除空任务集「${command.collection}」。`;
    }
    case "collection-merge": {
      const merged = mergeCollection(pool.root, command.from, command.to, new Date());
      if (!merged.ok) return merged.error ?? "任务集合并失败";
      return merged.moved > 0
        ? `已把任务集「${command.from}」并入「${command.to}」，${merged.moved} 个任务改到新集名下（阶段、目录、需求群都不变）。`
        : `任务集「${command.from}」下没有任务，已把这条集记录并进「${command.to}」。`;
    }
    case "collection-new": {
      const ensured = ensureCollection(pool.root, command.name, new Date());
      if (!ensured.ok) return ensured.error;
      if (ensured.created) {
        return `已新建任务集「${command.name}」。用 /task-move <任务ID> ${command.name} 把任务放进去（任务集与池无关，可加任意池的任务）。`;
      }
      // 同名集已存在：已关闭的要明说不能收人（2026-12-14），否则「不用重复建」会让人以为拓它就能归集
      if (isCollectionClosed(pool.root, command.name)) {
        if (command.name.trim() === TEMPORARY_COLLECTION_NAME) {
          return `临时任务集（hotfix 专用）已关闭；下次归集/新建任务时会自动重开，不用另建临时集。`;
        }
        return `任务集「${command.name}」已关闭，不能再收任务：换个名字建新的，或先在面板任务集页把它删掉。`;
      }
      return `任务集「${command.name}」已存在，不用重复建。`;
    }
    case "collection-list":
      return formatCollectionList(pool.root, readPoolTasks(pool.root));
    case "task-move": {
      const resolved = resolveTaskRefs(pool.root, [command.id]);
      if (resolved.errors.length > 0) return resolved.errors[0];
      const targetId = resolved.ids[0] ?? command.id;
      const moved = moveTaskToCollection(pool.root, targetId, command.collection, new Date());
      if (!moved.ok) return moved.error;
      const extra = moved.createdCollection ? `（顺带新建了任务集「${command.collection}」）` : "";
      return `已把 ${targetId} 移到任务集「${command.collection}」${extra}。`;
    }
    case "collection-move": {
      const moved = moveCollectionToPool(pool.root, command.collection, command.pool, new Date());
      if (!moved.ok) return moved.error;
      if (moved.already) return `任务集「${command.collection}」下的任务本来就在${command.pool}，没有变化。`;
      // 池只对规划中任务有意义（2026-12-06 口径收口）：已推进的那些不会出现在池清单里，只说清楚
      const promoted = moved.promotedMoved
        ? `；其中 ${moved.promotedMoved} 个已推进，它们的池只在退回规划中时生效`
        : "";
      return `已把任务集「${command.collection}」下的 ${moved.moved} 个任务移到${command.pool}（任务集本身不属于池）${promoted}。`;
    }
    case "add": {
      const draft = readPoolDraft(cwd);
      if (!draft) {
        return "还没有需求草稿。先在会话里把需求聊成形，我存好草稿后再发 /pool-add。";
      }
      const created = createPlannedTask(pool.root, {
        desc: draft.desc,
        doc: draft.doc,
        pool: command.pool,
        collection: command.collection || draft.collection || "",
        requester: requesterOpenId,
        requesterName: requester,
        now: new Date(),
      });
      if (!created.ok) return created.error ?? "入池失败";
      // 落库成功立刻删草稿，避免下次 /pool-add 重复入池
      clearPoolDraft(cwd);
      const collectionNote = command.collection ? `，任务集「${command.collection}」` : "";
      return `已按草稿入任务池${collectionNote}：${created.id}\n状态：规划中（未归集的话，可在面板点「移入任务集」建群）`;
    }
    case "draft-card":
      // 卡片由 handler 直接发；纯文本兜底
      return "看草稿并入池需要卡片，发送 /pool-add 即可。";
    case "draft-set":
      // 同上：卡片由 handler 直接发，走到这里说明调用方没接卡片，给一句能自救的提示
      return "把草稿加入任务集需要卡片：发送 /set 即可。";
    case "edit": {
      const edited = appendNeedNote(pool.root, command.id, command.text, new Date());
      if (!edited.ok) return edited.error ?? "补充失败";
      return `已补充到 ${edited.id} 的需求说明（01-需求.md 末尾新增「补充说明」小节）。`;
    }
    case "undo": {
      const undone = undoTask(pool.root, command.ref, new Date());
      if (!undone.ok) return undone.error ?? "撤销失败";
      const groupNote = undone.groupChatId
        ? `\n群 ${undone.groupChatId} 还留着（机器人没有解散群权限），需要的话手工解散或在群里说明作废。`
        : "";
      return `已把 ${undone.id} 从${undone.fromStage}退回规划中，任务集归属已清空。${groupNote}`;
    }
    case "migrate": {
      const result = migrateCollections(pool.root, new Date());
      if (result.error) return `任务集迁移失败：${result.error}`;
      const head = `任务集迁移完成：新建 ${result.createdCollections.length} 个、冻结 ${result.closedCollections.length} 个、迁移任务 ${result.movedTasks.length} 个`;
      if (result.failedTasks.length === 0) return head + "。";
      const shown = result.failedTasks
        .slice(0, 5)
        .map((item) => `${item.id}（${item.error}）`)
        .join("；");
      return `${head}；失败 ${result.failedTasks.length} 个：${shown}${result.failedTasks.length > 5 ? " …" : ""}`;
    }
    case "retired":
      return RETIRED_POOL_COMMANDS[command.name] ?? "这条命令已退役，请用面板操作。";
    case "form":
      // 正常路径不会走到这里（handler 已发卡片），纯文本环境给一行用法兜底
      return `这条命令需要参数：${command.form}。发 /pool 用面板操作，或补齐参数后重发。`;
    case "panel":
      // 面板是卡片，由 handler 直接发；这里给纯文本兜底（测试与降级用）
      return "任务池面板需要卡片，发送 /pool 即可（群内请 @ 机器人）。";
    case "card":
    case "sync":
      // 卡片与拉表都是异步的，由 handler 直接处理；这里不该被调用，返回空串让上层兜底
      return "";
    default:
      return "未知的池子命令。";
  }
}

/** 供上层拼装「池子根目录」用（桥接 handler 需要拿到 root 才能继续建群等动作） */
export function poolRootOf(cwd: string): string | undefined {
  // 主工作区只读：需求池数据统一走专属 pool worktree（见 pool-workspace.ts）
  return poolRootForCwd(cwd);
}

/** 需求简报：建群要用到需求名与需求原文（取 01-需求.md 正文） */
export function findNeedBrief(
  poolRoot: string,
  needId: string,
): { id: string; name: string; desc: string; dir: string; requester?: string; groupChatId?: string } | undefined {
  for (const stage of [PLANNING_STAGE_DIR, ...REQUIREMENT_STATUS_DIRS]) {
    const dir = join(poolRoot, stage, needId);
    const data = readManifest(dir);
    if (!data) continue;
    let desc = "";
    try {
      desc = readFileSync(join(dir, "01-需求.md"), "utf8").trim();
    } catch {
      desc = "";
    }
    return {
      id: String(data.id ?? needId),
      name: String(data.name ?? needId),
      desc,
      dir,
      requester: typeof data.requester === "string" && data.requester ? data.requester : undefined,
      groupChatId:
        typeof data.group_chat_id === "string" && data.group_chat_id ? data.group_chat_id : undefined,
    };
  }
  return undefined;
}

/** 把建好的群 ID 写回 manifest；失败只记日志，不影响推进结果 */
export function setNeedGroupChat(needDir: string, chatId: string): boolean {
  const data = readManifest(needDir);
  if (!data) return false;
  data.group_chat_id = chatId;
  try {
    writeFileAtomic(join(needDir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`);
    return true;
  } catch (err) {
    debugLog("feishu.pool.group_chat_write_failed", {
      needDir,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

// 运行态标记（announced_stage / avatar_stage / group_error / noticed_stages）统一落
// 已忽略的 `.pi/feishu/need-runtime-state.json`，不再写仓库 manifest，避免后台定时器弄脏工作区。
export { setNeedAnnouncedStage, setNeedAvatarStage, setNeedGroupError } from "./need-runtime-state.ts";
