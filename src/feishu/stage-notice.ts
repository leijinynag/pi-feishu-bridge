/**
 * 阶段「提前 @」通知（2026-12-02 用户要求）。
 *
 * 原来的 @ 发生在阶段**已经变了**之后：桥接扫需求池发现目录阶段变了就播报并 @。
 * 用户要的是「分析完成、开发之前」与「开发完成、测试之前」就 @ ——
 * 也就是流程走到那个节点的那一刻，由 Pi 侧主动调 `feishu_stage_notify` 工具发出，
 * 不再等轮询（每 5 分钟那轮已于 2026-12 按用户要求删掉，现在只有目录监听驱动）。进阶段时那条播报仍然发，但**不再重复 @ 同一个角色**（见 stage-announcement.ts）。
 *
 * 幂等：本地运行态状态文件里记 `noticed_stages`（数组），同一阶段只提前 @ 一次；
 * 不写仓库 manifest（避免后台写脏工作区）；写失败不抛错，只是下次可能重复 @ 一次。
 */
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { findNeedBrief } from "./requirement-pool.ts";
import { poolRootForCwd } from "./pool-workspace.ts";
import { markStageNoticedState, readNoticedStagesState } from "./need-runtime-state.ts";
import { readStageOwners, stageBinding } from "./stage-owners.ts";
import { formatMentions } from "./stage-announcement.ts";

/** 目前只支持这两个「开始前」时点；待发布不走这里（要 @所有人，且是收尾） */
export const NOTICE_STAGES = ["开发中", "测试中"] as const;
export type NoticeStage = (typeof NOTICE_STAGES)[number];

export function isNoticeStage(value: unknown): value is NoticeStage {
  return typeof value === "string" && (NOTICE_STAGES as readonly string[]).includes(value);
}

/** 提前 @ 的文案：一句话说清「到哪了、下一步就等你」 */
const STAGE_NOTICE_BODY: Record<NoticeStage, string> = {
  开发中: "分析已完成、需求文档已定稿，确认后即可进入开发。",
  测试中: "开发已完成（代码已合入），可以开始测试了。",
};

const STAGE_NOTICE_TITLE: Record<NoticeStage, string> = {
  开发中: "【待开发】",
  测试中: "【待测试】",
};

/**
 * 文案拼装（纯函数）。
 * `mentions` 为 open_id 列表；没绑到人时回落一句提示，不能静默不吭声。
 */
export function buildStageNoticeText(input: {
  needId: string;
  name: string;
  stage: NoticeStage;
  version?: string;
  mentions: string[];
  note?: string;
  missingNote?: string;
}): string {
  const versionText = input.version ? ` · ${input.version}` : "";
  const at = formatMentions(input.mentions);
  const lines = [
    `${at}${STAGE_NOTICE_TITLE[input.stage]}${input.name}（${input.needId}${versionText}）`,
    STAGE_NOTICE_BODY[input.stage],
  ];
  if (input.note && input.note.trim()) lines.push(input.note.trim());
  if (input.missingNote) lines.push(input.missingNote);
  return lines.join("\n");
}

/** 该阶段还没绑定人时的提示（与播报同一句话，避免两套说法） */
export function noticeMissingOwner(stage: NoticeStage): string {
  return `（这个阶段还没绑定 @ 人：发 /stage-owners ${stage} @某人 绑定一次，之后自动 @ 他）`;
}

/** 直接读 manifest.json（requirement-pool 的 readManifest 不对外，读坏了就当空） */
function readManifestJson(needDir: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(join(needDir, "manifest.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** 读本地运行态状态里已提前 @ 过的阶段；读不到就当空数组 */
export function readNoticedStages(needDir: string): string[] {
  return readNoticedStagesState(needDir);
}

/** 记下「这个阶段已经提前 @ 过」，幂等；失败只留痕不抛 */
export function markStageNoticed(needDir: string, stage: string): boolean {
  return markStageNoticedState(needDir, stage);
}

/**
 * 规划结果。注意本仓 `strict` 关闭（含 strictNullChecks），判别联合的 `ok` 收窄不生效，
 * 所以这里用可选字段而不是 `{ok:true} | {ok:false}` —— 调用方按 `ok` 分支判断。
 */
export type StageNoticePlan = {
  ok: boolean;
  /** ok=false 时为什么发不了（没群 / 已 @ 过 / 找不到需求） */
  reason?: string;
  /** ok=true：需求目录 */
  needDir?: string;
  /** ok=true：需求群 chat_id */
  chatId?: string;
  /** ok=true：消息正文 */
  text?: string;
};

/**
 * 规划一次提前 @：找需求 → 找群 → 定 @ 谁 → 拼文案。
 * 不发消息、不写盘（方便单测），真正的发送由适配器做。
 *
 * 谁被 @：与阶段播报同一套优先级 —— manifest 里已指派的负责人优先，其次 `/stage-owners` 绑定；
 * 都没绑就发一条不 @ 人的提示，让提需求的人知道该去绑。
 */
export function planStageNotice(input: {
  cwd: string;
  needId: string;
  stage: NoticeStage;
  note?: string;
}): StageNoticePlan {
  const poolRoot = poolRootForCwd(input.cwd) ?? join(input.cwd, "知识库", "需求池");
  const brief = findNeedBrief(poolRoot, input.needId);
  if (!brief) return { ok: false, reason: `没有找到需求 ${input.needId}（知识库/需求池下没有这个目录）` };
  if (!brief.groupChatId) {
    return { ok: false, reason: `需求 ${input.needId} 还没有需求群，没有可发 @ 的地方`, needDir: brief.dir };
  }
  if (readNoticedStages(brief.dir).includes(input.stage)) {
    return { ok: false, reason: `${input.needId} 的「${input.stage}」已经提前 @ 过，不重复发`, needDir: brief.dir };
  }

  // 负责人优先级：manifest 指派 > 阶段固定绑定（与播报一致）
  const data = readManifestJson(brief.dir);
  const manifestOpenId =
    input.stage === "开发中"
      ? typeof data.owner_dev_open_id === "string" && data.owner_dev_open_id
        ? data.owner_dev_open_id
        : ""
      : typeof data.owner_tester_open_id === "string" && data.owner_tester_open_id
        ? data.owner_tester_open_id
        : "";
  const bound = stageBinding(readStageOwners(input.cwd), input.stage);
  const mentions = manifestOpenId ? [manifestOpenId] : (bound?.openIds ?? []);
  const version = typeof data.version === "string" ? data.version : "";
  const text = buildStageNoticeText({
    needId: brief.id,
    name: brief.name,
    stage: input.stage,
    version,
    mentions,
    note: input.note,
    missingNote: mentions.length === 0 ? noticeMissingOwner(input.stage) : undefined,
  });
  return { ok: true, needDir: brief.dir, chatId: brief.groupChatId, text };
}
