/** 聊天中的需求先保存为 Pi 会话草稿，确认入池后才建立正式任务。 */
import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { debugLog } from "./debug.ts";

export const DRAFT_STALE_HOURS = 24;
export const DRAFT_EXPIRE_DAYS = 7;
const EXPIRE_MS = DRAFT_EXPIRE_DAYS * 24 * 3600 * 1000;

export type PoolDraft = {
  sessionId: string;
  draftId: string;
  title: string;
  desc: string;
  doc?: string;
  pool?: string;
  collection?: string;
  createdAt: string;
};

/** 与知识库扩展 kb_pool_draft 共用磁盘协议。大小写不同的会话不能落到同一个文件。 */
export function poolDraftPath(cwd: string, sessionId: string): string | undefined {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId)) return;
  const key = createHash("sha256").update(sessionId).digest("hex");
  return join(cwd, ".pi", "feishu", `pool-draft.${key}.json`);
}

function loadDraft(file: string): PoolDraft | undefined {
  try {
    if (!lstatSync(file).isFile()) return;
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<PoolDraft>;
    if (!raw?.sessionId || typeof raw.draftId !== "string" || !/^[a-f0-9-]{36}$/.test(raw.draftId) ||
        typeof raw.createdAt !== "string" || !Number.isFinite(Date.parse(raw.createdAt))) return;
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const desc = typeof raw.desc === "string" ? raw.desc.trim() : "";
    if (!title && !desc) return;
    return {
      sessionId: raw.sessionId,
      draftId: raw.draftId,
      title: title || desc.slice(0, 20),
      desc: desc || title,
      doc: typeof raw.doc === "string" && raw.doc.trim() ? raw.doc : undefined,
      pool: typeof raw.pool === "string" ? raw.pool : undefined,
      collection: typeof raw.collection === "string" ? raw.collection : undefined,
      createdAt: raw.createdAt,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      debugLog("feishu.pool_draft.broken", { file, code: (error as NodeJS.ErrnoException).code ?? "invalid_json" });
    }
    return;
  }
}

/** 不猜测旧全局文件的归属；过期立即失效，不依赖清扫任务执行的时间。 */
export function readPoolDraft(cwd: string, sessionId?: string): PoolDraft | undefined {
  const file = sessionId && poolDraftPath(cwd, sessionId);
  if (!file) return;
  const draft = loadDraft(file);
  if (!draft || draft.sessionId !== sessionId || Date.now() - Date.parse(draft.createdAt) > EXPIRE_MS) return;
  return draft;
}

export type PoolDraftWriteResult = { ok: true } | { ok: false; error: string };

export function writePoolDraft(
  cwd: string,
  draft: Partial<Omit<PoolDraft, "sessionId" | "draftId">> & { desc: string },
  sessionId: string,
): PoolDraftWriteResult {
  const file = poolDraftPath(cwd, sessionId);
  if (!file) return { ok: false, error: "未识别当前 Pi 会话，不能保存草稿。" };
  const desc = (draft.desc ?? "").trim();
  if (!desc) return { ok: false, error: "desc 不能为空：先写一句话说清这个需求要做什么。" };
  const payload: PoolDraft = {
    ...draft,
    sessionId,
    draftId: randomUUID(),
    desc,
    title: (draft.title ?? "").trim() || desc.slice(0, 20),
    createdAt: draft.createdAt ?? new Date().toISOString(),
  };
  const tmp = `${file}.${payload.draftId}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
    return { ok: true };
  } catch (error) {
    removeTemporary(tmp);
    debugLog("feishu.pool_draft.write_failed", { file, error: String(error) });
    return { ok: false, error: `写草稿失败：${String(error)}` };
  }
}

function removeTemporary(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch (error) {
    debugLog("feishu.pool_draft.cleanup_failed", { file, error: String(error) });
  }
}

/**
 * 先原子取走这一版，重读版本后同步落库。并发点击只能有一个取到；落库期间另存的新稿不受影响。
 * 未落库时用不覆盖目标的硬链接归还，不能用 rename 覆盖别的进程刚写的新版本。
 */
function claimDraft(file: string, expected: PoolDraft, commit: (draft: PoolDraft) => boolean): boolean {
  const reserved = `${file}.${randomUUID()}.claim`;
  try {
    renameSync(file, reserved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  let committed = false;
  try {
    const current = loadDraft(reserved);
    if (current?.draftId === expected.draftId && current.sessionId === expected.sessionId) {
      committed = commit(current);
    }
    return committed;
  } finally {
    if (!committed) {
      try {
        linkSync(reserved, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          debugLog("feishu.pool_draft.restore_failed", { reserved, error: String(error) });
          throw new Error("原草稿回填失败，已保留领取文件，请先核对日志。");
        }
      }
    }
    removeTemporary(reserved);
  }
}

export function consumePoolDraft(
  cwd: string, sessionId: string, draftId: string, commit: (draft: PoolDraft) => boolean,
): boolean {
  const draft = readPoolDraft(cwd, sessionId);
  if (!draft || draft.draftId !== draftId) return false;
  return claimDraft(poolDraftPath(cwd, sessionId)!, draft, commit);
}

export function clearPoolDraft(cwd: string, sessionId?: string): void {
  const draft = readPoolDraft(cwd, sessionId);
  if (draft) consumePoolDraft(cwd, draft.sessionId, draft.draftId, () => true);
}

export function isDraftStale(draft: PoolDraft, now: Date = new Date()): boolean {
  const created = Date.parse(draft.createdAt);
  return !Number.isFinite(created) || now.getTime() - created > DRAFT_STALE_HOURS * 3600 * 1000;
}

/** 只清理本协议可核实归属的过期文件，跳过坏文件、无主旧稿和正在处理的临时文件。 */
export function pruneExpiredDraft(cwd: string, now: Date = new Date()): boolean {
  const dir = join(cwd, ".pi", "feishu");
  let removed = false;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      debugLog("feishu.pool_draft.scan_failed", { error: String(error) });
    }
    return false;
  }
  for (const name of names) {
    if (!/^pool-draft\.[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = join(dir, name);
    const draft = loadDraft(file);
    if (!draft || file !== poolDraftPath(cwd, draft.sessionId) || now.getTime() - Date.parse(draft.createdAt) <= EXPIRE_MS) continue;
    try {
      if (claimDraft(file, draft, () => true)) {
        removed = true;
        debugLog("feishu.pool_draft.expired", { file, createdAt: draft.createdAt });
      }
    } catch (error) {
      debugLog("feishu.pool_draft.prune_failed", { file, error: String(error) });
    }
  }
  return removed;
}

/** 入池卡片上展示的草稿摘要（不带正文，正文太长会撑爆卡片） */
export function formatDraftSummary(draft: PoolDraft, now: Date = new Date()): string {
  const lines = [
    `**草稿：**${draft.title}`,
    "",
    `**描述：**${draft.desc}`,
    "",
    draft.doc ? `**正文：**${draft.doc.replace(/\s+/g, " ").slice(0, 200)}${draft.doc.length > 200 ? "…" : ""}` : "**正文：**（无，只有一句话描述）",
  ];
  if (isDraftStale(draft, now)) {
    lines.push("", `> ⚠️ 这份草稿创建于 ${draft.createdAt.slice(0, 10)}，可能已过时，落库前先看一眼。`);
  }
  return lines.join("\n");
}
