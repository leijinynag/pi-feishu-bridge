/**
 * 任务池相关的卡片回调：面板按钮分页 / 表单子视图 / 推进卡提交 / 设置页阶段固定 @ 人。
 *
 * 2026-12-03 起任务池只保留 `/pool` 一个斜杠命令，其余操作全部改成面板里的按钮与表单，
 * 回调量一下子上来（原来散在 card-actions.ts 里，文件因此涨到 800 多行），所以单独成文：
 * 本文件只处理「池」这一类卡片，其它卡片类型仍在 card-actions.ts。
 *
 * 入口只有一个 `handlePoolCardCallback`：返回 `false` 表示「不是池卡片」，调用方继续往下判断。
 */
import { debugLog } from "./debug.ts";
import { runPoolCommand } from "./requirement-pool.ts";
import { parsePoolPanelActionValue, parsePoolPushActionValue } from "./pool-cards.ts";
import { handlePoolPanelAction, renderCollectionsPage, renderPoolPanel, renderTaskListPanel } from "./pool-panel-actions.ts";
import { collectionMembers, poolRootOf, promoteToVersion } from "./requirement-pool.ts";
import { applyCollectionAssignment, applyCollectionDelete } from "./collection-provision.ts";
import { createPanelTaskWithCollection } from "./pool-panel-new-task.ts";
import { handleCollectionSetCard, handleDraftAddCard, handleNlNewCard, withInferredSubmitOp } from "./pool-intent-actions.ts";
import type { DraftRuntime } from "./pool-draft-route.ts";
import { provisionGroupsFor } from "./provision-groups.ts";
import { isVersionClosed, matchExistingVersion } from "./versions.ts";
import { syncFeedbackToPool } from "./feedback-intake.ts";
import { findMemberByName, resolveMemberDirectory } from "./group-provision.ts";
import {
  BINDABLE_STAGES,
  formatStageOwners,
  readStageOwners,
  writeStageOwners,
  type BindableStage,
  type StageOwners,
} from "./stage-owners.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuCardAction } from "./types.ts";

/**
 * 识别「推进到版本」卡片的提交：只要表单里出现 ids / version / version_pick 任一键就算。
 * 用它把「用户真提交了但字段不全」与「陌生人构造的垃圾回调」分开 —— 前者必须回一句提示，
 * 否则用户点了「确认推进」什么反应都没有（没勾任务时 ids 是空数组，也属于这种情况）。
 */
export function poolPushSubmission(value: unknown): { taskCount: number; versionRaw: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const fields = (raw.form && typeof raw.form === "object" ? raw.form : raw) as Record<string, unknown>;
  const hasIds = Array.isArray(fields.ids);
  const typed = typeof fields.version === "string" ? fields.version.trim() : "";
  const picked = typeof fields.version_pick === "string" ? fields.version_pick.trim() : "";
  if (!hasIds && !typed && !picked) return undefined;
  const taskCount = hasIds ? (fields.ids as unknown[]).filter((v) => typeof v === "string").length : 0;
  return { taskCount, versionRaw: typed || picked };
}

/** 池卡片上无法执行时的统一出口：说一句人话，别让点击变成静默（没 transport 就只能写日志） */
async function notifyPoolNoop(
  transport: FeishuTransport | undefined,
  action: FeishuCardAction,
  content: string,
): Promise<undefined> {
  debugLog("feishu.pool.card_noop", { chatId: action.chatId, content });
  if (transport && action.chatId) await transport.sendText(action.chatId, content);
  return undefined;
}

/** 面板与设置页用到的固定回调名（其余靠 parse* 探测） */
const POOL_OPS = new Set([
  "back-to-pool",
  "pool-sync",
  "stage-owners-bind",
  "stage-owners-clear",
  "draft-add",
  "draft-set",
  "nl-new",
]);

/**
 * 处理任务池卡片回调。
 * 返回 `false` 表示这张卡不是池相关（调用方继续判断其它卡片类型）；
 * 返回 `undefined` 表示是池卡片但没有可刷新内容；返回对象则直接被 webhook 原地刷新卡片。
 */
/**
 * 面板回调里直接把归集结果画回卡片，所以异常必须就地转成一条失败文案：
 * 裸 await 一旦抛错，整个 callback 变成 rejected，用户点完看不到任何回执。
 */
async function assignSafely(
  input: Parameters<typeof applyCollectionAssignment>[0],
): Promise<{ ok: boolean; lines: string[] }> {
  try {
    return await applyCollectionAssignment(input);
  } catch (error) {
    debugLog("feishu.pool.panel_collection_failed", { taskRef: input.taskRef, error: String(error) });
    return { ok: false, lines: [`归集失败：${String(error)}`] };
  }
}

export async function handlePoolCardCallback(input: {
  action: FeishuCardAction;
  transport: FeishuTransport | undefined;
  conversations?: DraftRuntime;
}): Promise<Record<string, unknown> | undefined | false> {
  const { transport } = input;
  // 表单提交卡片的顶层 value 可能被飞书丢弃（2026-12-11：/set 点确认无反应），按按钮 name 兑底认回 op
  const action = withInferredSubmitOp(input.action);
  const rawValue = (action.value ?? {}) as Record<string, unknown>;
  const poolPushRaw = action.formValue ?? action.value;
  // 先判断「这是不是池卡片」：不是就立刻交回去，别把别的卡片吞掉
  const isPoolOp = typeof rawValue.op === "string" && POOL_OPS.has(rawValue.op);
  const isPanel = Boolean(parsePoolPanelActionValue(action.value, action.formValue));
  const isPush = Boolean(parsePoolPushActionValue(poolPushRaw)) || poolPushSubmission(poolPushRaw) !== undefined;
  if (!isPoolOp && !isPanel && !isPush) return false;

    // 推进卡片上的「返回任务池」：把同一张卡换回面板（不另发消息），与首屏一样带上「全部任务」清单
    if (rawValue.op === "back-to-pool") {
      // 二级卡（版本清单 / 发版审查 / 发版确认）都自带 cwd：不能用 daemon 的 process.cwd() 猜工作区
      const backCwd = typeof rawValue.cwd === "string" && rawValue.cwd ? rawValue.cwd : process.cwd();
      const root = poolRootOf(backCwd);
      if (!root) {
        return notifyPoolNoop(
          transport,
          action,
          "没找到需求池目录（工作区根下的 知识库/需求池），先把知识库放回去再点一次。",
        );
      }
      return renderTaskListPanel(root, { cwd: backCwd });
    }

    // 面板「设置 → 同步需求池」：从 feedback 多维表格拉新问题入版本池，只要一条命令就能跑
    // 表格读取要好几秒，所以先刷成「处理中」，跑完 patch 回同一张卡。
    if ((action.value as Record<string, unknown> | undefined)?.op === "pool-sync") {
      if (!transport) {
        debugLog("feishu.pool.sync_skipped", { reason: "no_transport" });
        return undefined;
      }
      const cwd = process.cwd();
      const root = poolRootOf(cwd);
      if (!root) return undefined;
      // 面板卡是 schema 2.0，结果卡（renderPoolPanel）同为 2.0：直接 patch 原地刷成结果，
      // 不再另发一条消息（黄智样 2026-12-10：「结果要在原来那张卡里显示」）。
      void syncFeedbackToPool(transport, cwd, root)
        .then((text) =>
          transport.updateCard(
            action.messageId,
            renderPoolPanel(root, { page: "tasks", cwd, view: { title: "同步结果", content: text } }),
          ),
        )
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          debugLog("feishu.pool.sync_failed", { error: message });
          return transport.updateCard(
            action.messageId,
            renderPoolPanel(root, {
              page: "tasks",
              cwd,
              notice: { level: "error", content: `同步失败：${message}` },
            }),
          );
        });
      return renderPoolPanel(root, {
        page: "tasks",
        cwd,
        notice: { level: "info", content: "正在从 feedback 多维表格拉新问题，完成后结果会发在这一条卡片下面。" },
      });
    }

    // 面板「设置 → 阶段固定 @ 人」提交：姓名靠可见范围反查 open_id（与文本命令同一条路径）
    if ((action.value as Record<string, unknown> | undefined)?.op === "stage-owners-bind") {
      if (!transport) {
        debugLog("feishu.pool.stage_owners_bind_skipped", { reason: "no_transport" });
        return undefined;
      }
      const cwd = process.cwd();
      const root = poolRootOf(cwd);
      if (!root) return undefined;
      const form = (action.formValue ?? {}) as Record<string, unknown>;
      const stage =
        typeof form.v1 === "string" && (BINDABLE_STAGES as readonly string[]).includes(form.v1)
          ? (form.v1 as BindableStage)
          : undefined;
      if (!stage) {
        return renderPoolPanel(root, {
          page: "settings",
          cwd,
          notice: { level: "error", content: "先在下拉里选一个阶段，再点「绑定」。" },
        });
      }
      // 姓名不再手输：人员选择器（multi_select_person）提交的就是 open_id 数组；
      // 旧卡（升级前发出去的那张）仍可能回字符串姓名，保留那条解析路径。
      const selected = Array.isArray(form.v2) ? form.v2.filter((item): item is string => typeof item === "string") : [];
      const legacyNames =
        typeof form.v2 === "string"
          ? form.v2
              .split(/[,，、\s]+/)
              .map((item) => item.trim())
              .filter(Boolean)
          : [];
      const wantAll = form.all === true || legacyNames.some((item) => item === "所有人" || item.toLowerCase() === "all");
      const current = readStageOwners(cwd);
      let openIds: string[] = [];
      let names: string[] = [];
      const problems: string[] = [];
      if (wantAll) {
        openIds = ["all"];
      } else if (selected.length > 0) {
        // 选择器直接给 open_id：不再按姓名反查，也不会撞重名；名字只用名录补展示，缺了就用 open_id 兑底
        const directory = transport ? await resolveMemberDirectory(transport) : [];
        const nameOf = new Map(directory.map((item) => [item.openId, item.name]));
        openIds = Array.from(new Set(selected));
        names = openIds.map((openId) => nameOf.get(openId) || openId);
      } else if (legacyNames.length > 0) {
        const directory = await resolveMemberDirectory(transport);
        for (const raw of legacyNames) {
          const matched = findMemberByName(directory, raw);
          if (matched.entry) {
            if (!openIds.includes(matched.entry.openId)) {
              openIds.push(matched.entry.openId);
              names.push(matched.entry.name);
            }
          } else if (matched.candidates.length > 0) {
            problems.push(`「${raw}」重名或近似：${matched.candidates.join("、")}，请写全名`);
          } else {
            problems.push(`可见范围里没找到「${raw}」`);
          }
        }
      }
      if (openIds.length === 0) {
        return renderPoolPanel(root, {
          page: "settings",
          cwd,
          notice: {
            level: "error",
            content:
              problems.length > 0
                ? `${problems.join("；")}。改完再点「绑定」。`
                : "先选择器里选人，或勾「@所有人」，再点「绑定」。",
          },
        });
      }
      const next: StageOwners = { ...current, [stage]: { openIds: Array.from(new Set(openIds)), names } };
      const written = writeStageOwners(cwd, next);
      if (!written.ok) {
        return renderPoolPanel(root, {
          page: "settings",
          cwd,
          notice: { level: "error", content: written.error || "写配置失败。" },
        });
      }
      debugLog("feishu.stage_owners.bound", { stage, count: openIds.length, viaPanel: true });
      return renderPoolPanel(root, {
        page: "settings",
        cwd,
        view: { title: "当前阶段固定 @ 人", content: formatStageOwners(readStageOwners(cwd)) },
        notice: {
          level: "success",
          content: `已绑定「${stage}」→ ${openIds.includes("all") ? "@所有人" : names.join("、")}。以后任务流转到这个阶段会自动 @ 他们。`,
        },
      });
    }

    // 面板「设置 → 解绑阶段 @ 人」提交：只选阶段，删掉该阶段的绑定
    if ((action.value as Record<string, unknown> | undefined)?.op === "stage-owners-clear") {
      if (!transport) {
        debugLog("feishu.pool.stage_owners_clear_skipped", { reason: "no_transport" });
        return undefined;
      }
      const cwd = process.cwd();
      const root = poolRootOf(cwd);
      if (!root) return undefined;
      const form = (action.formValue ?? {}) as Record<string, unknown>;
      const stage =
        typeof form.v1 === "string" && (BINDABLE_STAGES as readonly string[]).includes(form.v1)
          ? (form.v1 as BindableStage)
          : undefined;
      if (!stage) {
        return renderPoolPanel(root, {
          page: "settings",
          cwd,
          notice: { level: "error", content: "先在下拉里选一个阶段，再点「解绑」。" },
        });
      }
      const current = readStageOwners(cwd);
      const had = (current[stage]?.openIds.length ?? 0) > 0;
      const next: StageOwners = { ...current };
      delete next[stage];
      const written = writeStageOwners(cwd, next);
      if (!written.ok) {
        return renderPoolPanel(root, {
          page: "settings",
          cwd,
          notice: { level: "error", content: written.error || "写配置失败。" },
        });
      }
      debugLog("feishu.stage_owners.cleared", { stage, had });
      return renderPoolPanel(root, {
        page: "settings",
        cwd,
        view: { title: "当前阶段固定 @ 人", content: formatStageOwners(readStageOwners(cwd)) },
        notice: {
          level: "success",
          content: had ? `已解绑「${stage}」的固定 @ 人，这个阶段不再自动 @。` : `「${stage}」本来就没绑定，无需解绑。`,
        },
      });
    }

    // 任务池面板（/pool）：新建任务 / 看池 / 打开推进卡片 / 命令说明
    // 2026-12-03 起全部**就地刷新原卡片**（以前每种操作都另发一条消息，点几下就刷屏），
    // 结果区用折叠面板挂在按钮下方，所以这里直接 return 卡片而不是发文本。
    const panelAction = parsePoolPanelActionValue(action.value, action.formValue);
    if (panelAction) {
      const root = poolRootOf(process.cwd());
      if (!root) {
        // 连需求池都找不到时没卡片可刷，只能回一句文本
        if (transport && action.chatId) {
          await transport.sendText(action.chatId, "当前工作区下没有 知识库/需求池，无法操作任务池。");
        }
        return undefined;
      }
      // 阶段固定 @ 人表单：人员选择器的候选项来自应用可见成员名录（带 5 分钟缓存，同一轮多次打开不重复打接口）
      const members =
        panelAction.op === "form" && panelAction.kind === "stage-owners" && transport
          ? await resolveMemberDirectory(transport)
          : undefined;
      // 2026-12-14 黄智样口径：建任务必选任务集（池已退役，任务集是建群与发版的唯一归属）。
      // 提交侧再拦一次：表单里的 required 只对能触发校验的客户端生效，旧卡片与手工构造的回调都挡不住。
      if (panelAction.op === "new" && !panelAction.collection.trim()) {
        return renderPoolPanel(root, {
          page: "tasks",
          cwd: process.cwd(),
          notice: {
            level: "error",
            content: "建任务必须先选任务集：先点「＋新建任务集」建一个，再回来建任务。",
          },
        });
      }
      // 面板「新建任务」带了任务集（普通集或版本号形态的都算）：建任务后立刻归集，归集内部会建群
      // （2026-12-10 黄智样口径：选了集就要有群）。归集只写 collection、不改阶段，
      // 所以普通集不会被顺带推进。handlePoolPanelAction 拿不到 transport，建群只能在这一层做。
      if (transport && panelAction.op === "new" && panelAction.collection.trim()) {
        const panelCwd = process.cwd();
        const created = await createPanelTaskWithCollection({
          transport,
          root,
          cwd: panelCwd,
          desc: panelAction.desc,
          pool: panelAction.pool,
          collection: panelAction.collection,
          operatorOpenId: action.operatorOpenId,
        });
        if (!created.ok) {
          // 任务没建出来 → 提示条；建出来但归集失败 → 同样用提示条把「去任务集页再归集」说清
          return renderPoolPanel(root, {
            page: "tasks",
            cwd: panelCwd,
            notice: { level: "error", content: created.lines.join("\n") },
          });
        }
        return renderPoolPanel(root, {
          page: "tasks",
          cwd: panelCwd,
          view: { title: `已建任务 ${created.id}`, content: created.lines.join("\n") },
        });
      }
      // 面板「确认删除任务集」：要按阶段清字段、给版本集成员发群说明，必须在有 transport 的这一层走编排
      // （pool-panel-actions.ts 里的同名分支只是无 transport 时的兜底，只清 collection）
      if (transport && panelAction.op === "collection-delete-confirm") {
        const panelCwd = process.cwd();
        const deleted = await applyCollectionDelete({
          transport,
          cwd: panelCwd,
          name: panelAction.name,
          force: panelAction.force === true,
          tasks: collectionMembers(root, panelAction.name),
        });
        debugLog("feishu.pool.panel_collection_delete_delegated", { name: panelAction.name, ok: deleted.ok });
        return renderCollectionsPage(root, panelCwd, {
          level: deleted.ok ? "success" : "error",
          content: deleted.lines.join("\n"),
        });
      }
      // 面板「移出任务集」：要发群说明（群保留），同样必须在有 transport 的这一层执行
      if (transport && panelAction.op === "task-leave-submit") {
        const panelCwd = process.cwd();
        const assigned = await assignSafely({
          transport,
          cwd: panelCwd,
          taskRef: panelAction.id,
          collection: "",
          operatorOpenId: action.operatorOpenId,
        });
        return renderPoolPanel(root, {
          page: "tasks",
          cwd: panelCwd,
          view: { title: "移出任务集", content: assigned.lines.join("\n") },
        });
      }
      return await handlePoolPanelAction({ action, panelAction, cwd: process.cwd(), members, conversations: input.conversations });
    }

    // 任务池「推进到版本」卡片提交：表单字段在 formValue 里（飞书 form_submit 的形态）
    const poolPush = parsePoolPushActionValue(poolPushRaw);
    // 版本号不是必填项（下拉预选 + 手填二者其一），两个都空时飞书不拦；
    // 回面板并说清缺了哪一项，否则用户点「确认推进」像没反应。
    const pushForm = poolPushSubmission(poolPushRaw);
    const pushRoot = poolRootOf(process.cwd());
    if (!poolPush && pushForm) {
      if (!pushRoot) {
        return notifyPoolNoop(transport, action, "没找到需求池目录（工作区根下的 知识库/需求池），没法推进。");
      }
      const reason =
        pushForm.taskCount === 0
          ? "还没勾选任务：先点任务前面的勾选框（可多选），再点「确认推进」。"
          : !pushForm.versionRaw
            ? "版本号必填：先在下拉里选一个已有版本，或在「新版本号」里填一个（如 1.2.0）后重新提交。"
            : `版本号格式不对：「${pushForm.versionRaw}」不像版本号，按 1.2.0 这样的格式填。`;
      return renderPoolPanel(pushRoot, {
        cwd: process.cwd(),
        page: "tasks",
        notice: { level: "error", content: reason },
      });
    }
    if (poolPush) {
      if (!transport) {
        debugLog("feishu.pool.push_skipped", { reason: "no_transport", ids: poolPush.ids });
        return;
      }
      // daemon 的工作目录就是工作区根，卡片回调里没有会话 key，用 process.cwd() 找需求池
      if (!pushRoot) return;
      if (isVersionClosed(pushRoot, poolPush.version)) {
        return renderPoolPanel(pushRoot, {
          cwd: process.cwd(),
          page: "tasks",
          notice: {
            level: "error",
            content: `版本 ${poolPush.version} 已关闭，不能推进；到「版本」页新建一个版本号再来。`,
          },
        });
      }
      const result = promoteToVersion(pushRoot, poolPush.ids, poolPush.version, new Date());
      const lines: string[] = [];
      if (result.promoted.length > 0) {
        lines.push(`已推进到 ${poolPush.version}（状态：分析中）：${result.promoted.join("、")}`);
      }
      for (const dup of result.already) lines.push(`= ${dup}，无需重复推进`);
      for (const fail of result.failed) lines.push(`✗ ${fail.id}：${fail.error}`);
      // 推进成功的逐条建群并 @所有人（复用 handler 里那套：拉人、头像、播报、失败写 manifest）
      const groupLines = result.promoted.length
        ? await provisionGroupsFor(transport, process.cwd(), result.promoted, poolPush.version, [
            action.operatorOpenId ?? "",
          ])
        : [];
      lines.push(...groupLines);
      const content = lines.join("\n") || "没有可推进的任务。";
      debugLog("feishu.pool.card_pushed", {
        ids: poolPush.ids,
        version: poolPush.version,
        promoted: result.promoted.length,
        lines: lines.length,
      });
      // 提交完回到任务页并就地展示结果：不新发消息，用户视线不离开这张卡
      return renderPoolPanel(pushRoot, {
        cwd: process.cwd(),
        page: "tasks",
        view: { title: `推进到 ${poolPush.version}`, content },
        notice: result.promoted.length
          ? {
              level: "success",
              content: `已推进 ${result.promoted.length} 条到 ${poolPush.version}，群与头像已同步。`,
            }
          : { level: "info", content: "这次没有任务被推进（已在目标版本或推进失败），详见下面的清单。" },
      });
    }

    // 草稿入池卡片（/pool-add）与自然语言建任务卡片：两条都要「建完再决定是否推进/建群」，
    // 逻辑已下沉到 pool-intent-actions.ts（本文件只做分派，避免顶过 500 行）
    const draftValue = action.value as { op?: string } | undefined;
    if (draftValue?.op === "draft-add") {
      await handleDraftAddCard({ action, transport, conversations: input.conversations });
      return;
    }
    // `/set` 卡片：草稿 → 建任务 → 归集建群（集必填）
    if (draftValue?.op === "draft-set") {
      await handleCollectionSetCard({ action, transport, conversations: input.conversations });
      return;
    }
    const nlValue = action.value as { op?: string; session?: string; cwd?: string } | undefined;
    if (nlValue?.op === "nl-new") {
      await handleNlNewCard({ action, transport });
      return;
    }


  // 池卡片上的按钮如果没被任何分支接住，回一句话 —— 静默失败用户只能反复点、然后来问
  if ((isPoolOp || isPanel || isPush) && transport) {
    await notifyPoolNoop(
      transport,
      action,
      "这个按钮暂时没有可执行的操作（可能卡片是旧版本）。重新发 /pool 打开任务池再试一次。",
    );
  }
  return false;
}
