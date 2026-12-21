/**
 * 任务集归集的执行层（2026-12-09 口径：任务集与版本统一，归集不改阶段）。
 *
 * 判定全在 `collection-version.ts`（纯函数）；本文件只负责读盘、写字段、建群、发群说明。
 * 为什么必须分层：判定有多个分支，单测要零依赖跑全；执行要 transport，混在一起就逼单测造飞书桩。
 *
 * 三条硬规则：
 * - 先判后写：已关闭的集、已发生产一律不落任何字段；
 * - 只写归属：`collection` 写盘时不碰阶段、不碰目录，`version` 一并清空（已退役）；
 * - 入集即建群：原本没群就建（需求名在前、集名在后），已有群保留原名。建群失败不回滚归属，只如实回报。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  TEMPORARY_COLLECTION_NAME,
  ensureCollection,
  findCollection,
  removeCollectionRecord,
  reopenCollection,
} from "./collections.ts";
import { planCollectionMove } from "./collection-version.ts";
import { debugLog } from "./debug.ts";
import { ensureCollectionGroup } from "./collection-group.ts";
import {
  collectionMembers,
  deleteCollection,
  findTaskAnywhere,
  mergeCollection,
  poolRootOf,
  renameCollection,
  resolveTaskRefs,
  type CollectionMember,
} from "./requirement-pool.ts";
import type { FeishuTransport } from "./transport.ts";

export type CollectionProvisionResult = { ok: boolean; lines: string[] };

import {
  announce,
  readManifestFile,
  safeWrite,
  writeFields,
} from "./collection-manifest.ts";


/**
 * 把一条任务归到目标集（四个入口共用：参数表单 task-move、/pool-add、nl-new、面板新建）。
 *
 * `taskRef` 可以是需求ID，也可以是规划中清单的序号（表单下拉 2026-12-10 起一律传需求ID，
 * 序号只留给用户手输 `/task-move 3 <任务集>` 这类文本命令）。
 * 2026-12-09 口径：归集只写归属、不改阶段；集名不再按版本号形态解释。
 */
export async function applyCollectionAssignment(input: {
  transport: FeishuTransport;
  cwd: string;
  taskRef: string;
  collection: string;
  operatorOpenId?: string;
  includeEveryone?: boolean;
}): Promise<CollectionProvisionResult> {
  const { transport, cwd } = input;
  const root = poolRootOf(cwd);
  if (!root) return { ok: false, lines: ["没找到需求池目录（工作区根下的 知识库/需求池）。"] };
  const resolved = resolveTaskRefs(root, [input.taskRef]);
  if (resolved.errors.length > 0) return { ok: false, lines: resolved.errors };
  const id = resolved.ids[0];
  if (!id) return { ok: false, lines: ["没有选出任务。"] };

  const found = findTaskAnywhere(root, id);
  const releasedDir = join(root, "已发生产", id);
  const dir = found?.dir ?? (existsSync(join(releasedDir, "manifest.json")) ? releasedDir : undefined);
  const stage = found?.stage ?? (dir ? "已发生产" : "");
  if (!dir) return { ok: false, lines: [`找不到任务 ${id}`] };

  // 写前重读：算计划与写字段之间可能被别的回调改过
  const manifest = readManifestFile(dir);
  if (!manifest) return { ok: false, lines: [`任务 ${id} 的 manifest.json 不是合法 JSON，先修好再归集。`] };
  const currentCollection = String(manifest.collection ?? "").trim();
  const currentVersion = String(manifest.version ?? "").trim();
  const targetName = input.collection.trim();
  // 迁移期兜底：还没跑迁移的旧任务只有 version、没有 collection
  const currentCollectionEffective = currentCollection || currentVersion;
  const record = targetName ? findCollection(root, targetName) : undefined;
  const targetIsTemporary = targetName === TEMPORARY_COLLECTION_NAME;
  const plan = planCollectionMove({
    collection: targetName,
    currentCollection: currentCollectionEffective,
    stage,
    // 唯一临时任务池 hotfix 关闭后再次归集时自动重开，不当作冻结集拒绝（也不允许另建新的临时集）
    collectionClosed: record?.state === "已关闭" && !targetIsTemporary,
  });
  const now = new Date();
  const lines: string[] = [];

  switch (plan.kind) {
    case "reject-released":
      return { ok: false, lines: [`${id} 已上线（已发生产），不允许改归属。`] };
    case "reject-closed":
      return {
        ok: false,
        lines: [`任务集「${plan.collection}」已关闭，不能再收任务；请换一个活跃任务集。`],
      };
    case "noop": {
      // 已经就在目标集里：任务归属不动，但群若还没建就补建（2026-12-10 黄智样：「没群要建群」）。
      // ensureCollectionGroup 自带幂等（manifest 有 group_chat_id 直接返回不建），所以重复点不会建第二个群。
      const lines = [
        plan.collection
          ? `= ${id} 已在任务集「${plan.collection}」，无需重复归集。`
          : `= ${id} 本来就未归集，无需操作。`,
      ];
      if (targetIsTemporary && record?.state === "已关闭") {
        const reopened = reopenCollection(root, targetName, now, { reopenedBy: input.operatorOpenId });
        if (!reopened.ok) return { ok: false, lines: [`重开临时任务集失败：${reopened.error ?? "未知原因"}`] };
        if (!reopened.already) lines.push(`临时任务集已自动重开（hotfix 专用池常驻复用）。`);
      }
      if (plan.collection) {
        const grouped = await ensureCollectionGroup({
          transport,
          cwd,
          id,
          collection: plan.collection,
          stage,
          operatorOpenId: input.operatorOpenId,
          includeEveryone: input.includeEveryone,
        });
        if (grouped.line) lines.push(grouped.line);
        debugLog("feishu.collection.group_backfilled", { id, collection: plan.collection, created: grouped.created });
      }
      return { ok: true, lines };
    }
    case "leave": {
      writeFields(dir, { collection: "", version: "" }, now);
      lines.push(`已把 ${id} 从任务集「${plan.from}」移出，现在是未归集；群保留作历史记录。`);
      const note = await announce(transport, dir, id, `需求 ${id} 已移出任务集「${plan.from}」，本群保留作历史记录。`);
      if (note) lines.push(note);
      debugLog("feishu.collection.assigned_leave", { id, from: plan.from });
      return { ok: true, lines };
    }
    case "assign": {
      const ensured = ensureCollection(root, plan.collection, now);
      if (!ensured.ok) return { ok: false, lines: [`建任务集失败：${ensured.error ?? "未知原因"}`] };
      if (targetIsTemporary && record?.state === "已关闭") {
        const reopened = reopenCollection(root, targetName, now, { reopenedBy: input.operatorOpenId });
        if (!reopened.ok) return { ok: false, lines: [`重开临时任务集失败：${reopened.error ?? "未知原因"}`] };
      }
      writeFields(dir, { collection: plan.collection, version: "" }, now);
      lines.push(
        `已把 ${id} 归到任务集「${plan.collection}」${plan.from ? `（原「${plan.from}」）` : ""}；阶段仍是 ${stage}，归集不改阶段。`,
      );
      // 入集即建群：原本没群就建；已有群保留（改名走人工，不重复建第二个群）
      const grouped = await ensureCollectionGroup({
        transport,
        cwd,
        id,
        collection: plan.collection,
        stage,
        operatorOpenId: input.operatorOpenId,
        includeEveryone: input.includeEveryone,
      });
      if (grouped.line) lines.push(grouped.line);
      debugLog("feishu.collection.assigned", { id, collection: plan.collection, from: plan.from });
      return { ok: true, lines };
    }
  }
}

/**
 * 集改名：名字层面先换，再把每个任务快照里的 `collection` 写成新名（2026-12-09 口径）。
 *
 * 改名不动阶段、不动目录：任务集只是归属，改名不该引发推进（旧口径下「改成版本号」会自动推进）。
 * 为什么用快照：`renameCollection(..., {deferTasks:true})` 只改集登记，任务字段由这里逐条补写。
 */
export async function applyCollectionRename(ctx: {
  transport: FeishuTransport;
  cwd: string;
  from: string;
  to: string;
  tasks: CollectionMember[];
  operatorOpenId?: string;
  includeEveryone?: boolean;
}): Promise<{ ok: boolean; lines: string[]; results: Array<{ taskId: string; ok: boolean; warn?: boolean; reason?: string }> }> {
  const { transport, cwd } = ctx;
  const root = poolRootOf(cwd);
  if (!root) return { ok: false, lines: ["没找到需求池目录。"], results: [] };
  const now = new Date();
  const from = ctx.from.trim();
  const targetName = ctx.to.trim();

  const occupied = findCollection(root, targetName);
  if (occupied && occupied.name !== from) {
    const results = ctx.tasks.map((task) => ({ taskId: task.id, ok: false, reason: `任务集「${targetName}」已存在` }));
    return { ok: false, lines: [`任务集「${targetName}」已存在，整批没有改名。`], results };
  }
  const renamed = renameCollection(root, from, targetName, now, { deferTasks: true });
  if (!renamed.ok) {
    const results = ctx.tasks.map((task) => ({ taskId: task.id, ok: false, reason: renamed.error ?? "改名失败" }));
    return { ok: false, lines: [`任务集改名失败：${renamed.error ?? "未知原因"}`], results };
  }

  const lines: string[] = [`任务集「${from}」已改名为「${targetName}」，逐条结果：`];
  const results: Array<{ taskId: string; ok: boolean; warn?: boolean; reason?: string }> = [];
  for (const task of ctx.tasks) {
    const failed = safeWrite(join(root, task.stage, task.id), { collection: targetName, version: "" }, now);
    if (failed) {
      results.push({ taskId: task.id, ok: false, reason: `写字段失败：${failed}` });
      continue;
    }
    results.push({ taskId: task.id, ok: true, reason: `${task.stage} 只改任务集，阶段与目录不变` });
  }

  for (const item of results) {
    lines.push(`${item.ok ? (item.warn ? "⚠" : "✓") : "✗"} ${item.taskId}：${item.reason ?? (item.ok ? "完成" : "失败")}`);
  }
  debugLog("feishu.collection.renamed_batch", {
    from,
    to: targetName,
    ok: results.filter((item) => item.ok && !item.warn).length,
    warned: results.filter((item) => item.ok && item.warn).length,
    failed: results.filter((item) => !item.ok).length,
  });
  void transport;
  return { ok: results.every((item) => item.ok), lines, results };
}

/** 删集：按阶段清字段并逐个发群说明；整集消失不代表任务消失 */
export async function applyCollectionDelete(ctx: {
  transport: FeishuTransport;
  cwd: string;
  name: string;
  /** false = 只删空集（表单里的「只删空集」选项）；有任务时报错不删 */
  force?: boolean;
  tasks?: CollectionMember[];
}): Promise<{ ok: boolean; lines: string[]; results: Array<{ taskId: string; ok: boolean; warn?: boolean; reason?: string }> }> {
  const root = poolRootOf(ctx.cwd);
  if (!root) return { ok: false, lines: ["没找到需求池目录。"], results: [] };
  const { transport } = ctx;
  const now = new Date();
  const name = ctx.name.trim();
  const tasks = ctx.tasks ?? collectionMembers(root, name);
  const removed = deleteCollection(root, name, ctx.force === true, now, { deferTasks: true });
  if (!removed.ok) {
    return { ok: false, lines: [`删除任务集失败：${removed.error ?? "未知原因"}`], results: [] };
  }
  const lines: string[] = [`已删除任务集「${name}」，逐条结果（任务本身没删）：`];
  const results: Array<{ taskId: string; ok: boolean; warn?: boolean; reason?: string }> = [];
  for (const task of tasks) {
    const dir = join(root, task.stage, task.id);
    if (task.stage === "规划中") {
      const failed = safeWrite(dir, { collection: "" }, now);
      results.push(
        failed
          ? { taskId: task.id, ok: false, reason: `写字段失败：${failed}` }
          : { taskId: task.id, ok: true, reason: "已退回未归集" },
      );
      continue;
    }
    const failed = safeWrite(dir, { collection: "", version: "" }, now);
    if (failed) {
      results.push({ taskId: task.id, ok: false, reason: `写字段失败：${failed}` });
      continue;
    }
    const note = await announce(
      transport,
      dir,
      task.id,
      `任务集「${name}」已删除，需求 ${task.id} 现在是未归集，本群保留作历史记录。`,
    );
    results.push({ taskId: task.id, ok: true, reason: "已清归属并退回未归集（阶段与目录不变）" });
    if (note) {
      results[results.length - 1].warn = true;
      results[results.length - 1].reason += note;
    }
  }
  for (const item of results) lines.push(`${item.ok ? (item.warn ? "⚠" : "✓") : "✗"} ${item.taskId}：${item.reason ?? "完成"}`);
  debugLog("feishu.collection.deleted_batch", { name, count: tasks.length });
  return { ok: results.every((item) => item.ok), lines, results };
}

/**
 * 合并任务集（编排层）：把「源集」整体并入「目标集」，逐条改归属并到需求群说明。
 *
 * 顺序固定为「先写任务字段 → 再发群说明 → 最后删源集记录」：
 * 删记录放最后，任何一步失败都只停在「源集还在」这种安全状态，
 * 不会出现「任务挂着旧集名、清单里却没这个集」的悬空引用。
 *
 * 已发生产成员也一起改 —— 归集入口对它们一律 reject-released，
 * 「v1.3.6 / 1.3.6」这种同一版本两种写法的重复集只能靠合并收口（2026-12-10 黄智样提出）。
 */
export async function applyCollectionMerge(ctx: {
  transport: FeishuTransport;
  cwd: string;
  from: string;
  to: string;
}): Promise<{ ok: boolean; lines: string[]; results: Array<{ taskId: string; ok: boolean; warn?: boolean; reason?: string }> }> {
  const root = poolRootOf(ctx.cwd);
  if (!root) return { ok: false, lines: ["没找到需求池目录。"], results: [] };
  const { transport } = ctx;
  const now = new Date();
  const from = ctx.from.trim();
  const to = ctx.to.trim();
  // 先只校验 + 拿成员快照：以下三步顺序由本函数自己控制，不能交给 mergeCollection 一把写完
  const planned = mergeCollection(root, from, to, now, { deferTasks: true });
  if (!planned.ok) {
    return { ok: false, lines: [`合并任务集失败：${planned.error ?? "未知原因"}`], results: [] };
  }
  const tasks = planned.tasks ?? [];
  const results: Array<{ taskId: string; ok: boolean; warn?: boolean; reason?: string }> = [];
  for (const task of tasks) {
    const dir = join(root, task.stage, task.id);
    const failed =
      task.stage === "规划中"
        ? safeWrite(dir, { collection: to }, now)
        : safeWrite(dir, { collection: to, version: "" }, now);
    if (failed) {
      results.push({ taskId: task.id, ok: false, reason: `写字段失败：${failed}` });
      continue;
    }
    if (task.stage === "规划中") {
      results.push({ taskId: task.id, ok: true, reason: `已并到「${to}」（阶段与目录不变）` });
      continue;
    }
    const note = await announce(
      transport,
      dir,
      task.id,
      `任务集「${from}」已并入「${to}」，需求 ${task.id} 现在归在「${to}」下，本群保留作历史记录。`,
    );
    const reason = `已并到「${to}」（阶段与目录不变，已推进/上线任务也一并归集）`;
    results.push(note ? { taskId: task.id, ok: true, warn: true, reason: `${reason}${note}` } : { taskId: task.id, ok: true, reason });
  }
  const failedCount = results.filter((item) => !item.ok).length;
  if (failedCount > 0) {
    // 有失败就不删源集记录：宁可两个集暂时并存，也不要任务留着旧集名却查不到这个集
    const lines = [`合并「${from}」→「${to}」有 ${failedCount} 条失败，源任务集已保留，修好后重试：`];
    for (const item of results) {
      lines.push(`${item.ok ? (item.warn ? "⚠" : "✓") : "✗"} ${item.taskId}：${item.reason ?? "完成"}`);
    }
    debugLog("feishu.collection.merged_batch", { from, to, ok: results.length - failedCount, failed: failedCount });
    return { ok: false, lines, results };
  }
  const removed = removeCollectionRecord(root, from);
  if (!removed.ok) {
    return {
      ok: false,
      lines: [`任务已全部并到「${to}」，但移除源任务集记录失败：${removed.error ?? "未知原因"}（再点一次即可）`],
      results,
    };
  }
  const lines = [`已把任务集「${from}」并入「${to}」，逐条结果（任务本身没删）：`];
  for (const item of results) {
    lines.push(`${item.ok ? (item.warn ? "⚠" : "✓") : "✗"} ${item.taskId}：${item.reason ?? "完成"}`);
  }
  lines.push(`任务集清单里「${from}」已移除；阶段、目录、需求群都不变。`);
  debugLog("feishu.collection.merged_batch", { from, to, ok: results.length, failed: 0 });
  return { ok: true, lines, results };
}
