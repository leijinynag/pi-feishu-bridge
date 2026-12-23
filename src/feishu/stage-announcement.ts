/**
 * 状态播报（2026-12-01 用户要求「状态流转时在群里说明清楚」，交互优化第 ④ 项）。
 *
 * 为什么走定时器而不是回调：推进「开发中/测试中/待发布」发生在 Pi 侧（`kb_need_advance`），
 * 桥接进程拿不到那个事件；头像同步已经有 5 分钟一轮的扫描，播报搭同一班车，
 * 幂等靠本地运行态状态文件的 `announced_stage`（与 `avatar_stage` 分开记，互不影响）；
 * 不写仓库 manifest，避免定时器弄脏工作区。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { debugLog } from "./debug.ts";
import { poolRootForCwd } from "./pool-workspace.ts";
import { GROUP_STAGES, type GroupStage } from "./group-stage.ts";
import { STAGE_OWNER } from "./requirement-pool.ts";
import { readNeedRuntimeState, setNeedAnnouncedStage } from "./need-runtime-state.ts";
import { readStageOwners, stageBinding, type StageOwners } from "./stage-owners.ts";
import type { FeishuTransport } from "./transport.ts";

/** 各阶段的播报口径：一句话说清「现在到哪了、下一步谁做」 */
const STAGE_ACTIONS: Record<GroupStage, string> = {
  分析中: "需求已进入分析，请负责人补齐需求说明后推进开发。",
  开发中: "开发已开始，完成后由测试接手。",
  测试中: "开发已完成，进入测试，问题直接在群里提。",
  待发布: "测试已通过、需求已归档，等待发版上线。",
};

/** 播报文案：需求名 + 当前状态 + 下一步动作 + @ 阶段责任人 */
export function buildStageAnnouncementText(input: {
  name: string;
  stage: GroupStage;
  version?: string;
  /** 要 @ 的人：open_id 数组；传 `["all"]` 就是 @所有人（待发布） */
  mentions?: string[];
  /** 责任人未指派时的提示语（会附在最后一行） */
  missingNote?: string;
}): string {
  const versionLine = input.version ? `（版本 ${input.version}）` : "";
  const atPrefix = formatMentions(input.mentions ?? []);
  const lines = [
    `${atPrefix}【状态更新】${input.name}${versionLine} → ${input.stage}`,
    STAGE_ACTIONS[input.stage],
  ];
  if (input.missingNote) lines.push(input.missingNote);
  return lines.join("\n");
}

/** 把 open_id 列表拼成飞书 @ 语法；`all` 就是 @所有人 */
export function formatMentions(openIds: string[]): string {
  const unique = Array.from(new Set(openIds.filter(Boolean)));
  if (unique.length === 0) return "";
  if (unique.includes("all")) return `<at user_id="all">所有人</at> `;
  return `${unique.map((id) => `<at user_id="${id}"></at>`).join(" ")} `;
}

/** 阶段责任人缺失时的提示（不阻断播报，但让人知道该去绑定或指派） */
export const MISSING_OWNER_NOTE =
  "（这个阶段还没绑定 @ 人：发 /stage-owners 开发中 @某人 绑定一次，之后所有任务自动 @ 他）";

/** 一条待播报记录（纯数据，便于单测） */
export type AnnouncementItem = {
  dir: string;
  chatId: string;
  name: string;
  stage: GroupStage;
  version?: string;
  announcedStage?: string;
  /** 已经提前 @ 过的阶段（Pi 侧 `feishu_stage_notify` 写的 noticed_stages）；进阶段时不再重复 @ */
  noticedStages?: string[];
  /** 阶段责任人（姓名 + open_id）与提出人；用来决定 @ 谁 */
  ownerProduct?: string;
  ownerProductOpenId?: string;
  ownerDev?: string;
  ownerDevOpenId?: string;
  ownerTester?: string;
  ownerTesterOpenId?: string;
  requester?: string;
  requesterOpenId?: string;
};

/**
 * 该阶段该 @ 谁（2026-12-01 用户要求「不需要选，按状态自动 @ 特定的人」）：
 *   1. 任务 manifest 里已有的负责人字段（历史数据，读到就优先，最具体）；
 *   2. 阶段固定配置（`/stage-owners`，`stage-owners.json`）—— 默认就走这条，绑一次全自动；
 *   3. 分析中退回需求提出人（提出人天然要对齐这个阶段）；
 *   4. 待发布且没绑定时 @所有人；
 *   5. 都没有 → 不 @ 人，文案里提示去绑定。
 */
export function pickStageMentions(
  item: AnnouncementItem,
  owners?: StageOwners,
): { openIds: string[]; missing?: string } {
  const role = STAGE_OWNER[item.stage];
  if (!role) return { openIds: [] };
  const bound = owners ? stageBinding(owners, item.stage) : undefined;
  // 待发布的默认是 @所有人，但用户显式绑了人就按绑定来
  if (role === "all") return bound ? { openIds: bound.openIds } : { openIds: ["all"] };
  const openId =
    role === "产品"
      ? item.ownerProductOpenId
      : role === "开发"
        ? item.ownerDevOpenId
        : item.ownerTesterOpenId;
  const name =
    role === "产品"
      ? item.ownerProduct ?? item.requester
      : role === "开发"
        ? item.ownerDev
        : item.ownerTester;
  if (openId) return { openIds: [openId] };
  if (bound) return { openIds: bound.openIds };
  // 分析中没绑定时退回提出人（提出人是这阶段必须对齐的人）
  if (role === "产品" && item.requesterOpenId) return { openIds: [item.requesterOpenId] };
  // 有姓名但没 open_id：说明指派时没在可见范围里匹配到人，文案里带上名字更可追
  return { openIds: [], missing: name ? `${MISSING_OWNER_NOTE}（当前记的是「${name}」）` : MISSING_OWNER_NOTE };
}

/** 纯函数：哪些需要播报（有群 + 阶段目录 ≠ 已播报阶段） */
export function planAnnouncements(items: AnnouncementItem[]): AnnouncementItem[] {
  return items.filter((item) => item.chatId && item.announcedStage !== item.stage);
}

/** 扫一遍需求池，收集「有群且阶段未播报」的任务 */
export function collectAnnouncementItems(poolRoot: string): AnnouncementItem[] {
  const items: AnnouncementItem[] = [];
  for (const stage of GROUP_STAGES) {
    const stageDir = join(poolRoot, stage);
    if (!existsSync(stageDir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(stageDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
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
          name: typeof data.name === "string" && data.name ? data.name : entry,
          stage,
          version: typeof data.version === "string" && data.version ? data.version : undefined,
          announcedStage:
            typeof runtime.announced_stage === "string" ? runtime.announced_stage : undefined,
          noticedStages: Array.isArray(runtime.noticed_stages)
            ? runtime.noticed_stages.filter((s): s is string => typeof s === "string")
            : undefined,
          ownerProduct: typeof data.owner_product === "string" ? data.owner_product : undefined,
          ownerProductOpenId:
            typeof data.owner_product_open_id === "string" ? data.owner_product_open_id : undefined,
          ownerDev: typeof data.owner_dev === "string" ? data.owner_dev : undefined,
          ownerDevOpenId:
            typeof data.owner_dev_open_id === "string" ? data.owner_dev_open_id : undefined,
          ownerTester: typeof data.owner_tester === "string" ? data.owner_tester : undefined,
          ownerTesterOpenId:
            typeof data.owner_tester_open_id === "string" ? data.owner_tester_open_id : undefined,
          requester: typeof data.requester_name === "string" ? data.requester_name : undefined,
          requesterOpenId: typeof data.requester === "string" ? data.requester : undefined,
        });
      } catch {
        continue;
      }
    }
  }
  return items;
}

/**
 * 同步一轮播报：把每个群的状态变化用文字发一次。
 * 返回 `{ announced, failed }`，供日志与单测断言。
 */
export async function syncStageAnnouncements(
  transport: FeishuTransport,
  cwd: string,
): Promise<{ announced: number; failed: number }> {
  const poolRoot = poolRootForCwd(cwd) ?? join(cwd, "知识库", "需求池");
  if (!existsSync(poolRoot)) return { announced: 0, failed: 0 };
  const pending = planAnnouncements(collectAnnouncementItems(poolRoot));
  if (pending.length === 0) return { announced: 0, failed: 0 };
  // 阶段固定 @ 人每轮读一次（文件很小，读错也不抛，readStageOwners 内部已降级）
  const owners = readStageOwners(cwd);
  let announced = 0;
  let failed = 0;
  for (const item of pending) {
    try {
      // 该阶段已经「开始前」提前 @ 过（分析完成 / 开发完成那一刻），进阶段这条只发文字不再 @ 人，避免同一人被 @ 两次
      const alreadyNoticed = (item.noticedStages ?? []).includes(item.stage);
      const mentions = alreadyNoticed
        ? { openIds: [] as string[], missing: undefined }
        : pickStageMentions(item, owners);
      await transport.sendText(
        item.chatId,
        buildStageAnnouncementText({ ...item, mentions: mentions.openIds, missingNote: mentions.missing }),
      );
      setNeedAnnouncedStage(item.dir, item.stage);
      announced += 1;
    } catch (err) {
      failed += 1;
      debugLog("feishu.group.announce_failed", {
        chatId: item.chatId,
        stage: item.stage,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  debugLog("feishu.group.announced", { pending: pending.length, announced, failed });
  return { announced, failed };
}
