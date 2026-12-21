/**
 * 非版本号任务集的随集建群（2026-12-06 用户口径：
 * 「修改任务集的流程，加任务集时，任务集不是版本号，假如没有群也要建群」）。
 *
 * 与版本集建群（`provision-groups.ts`）的四点区别：
 * - 群名用「需求名-编号-任务集名」，集名不额外补 v（`buildCollectionGroupName`）；
 * - 不推进阶段：任务留在原阶段（规划中也好、测试中也好），头像按**任务当前阶段**挂
 *   （规划中也有专属头像，2026-12-21 新增；阶段不在 AVATAR_STAGES 时才留空等推进后补）；
 * - 群公告是「已加入任务集」，不是「已排进版本」；
 * - 建群失败不回滚任何字段（阶段与集名本来就该保留），只写本地运行态的 `group_error` 并如实回报。
 *
 * 幂等：manifest 已有 `group_chat_id` 就直接返回，不建第二个群、也不改群名
 * （非版本集换集时群名会落后，属于已知取舍：改名要 transport 且语义未定，先不动）。
 */
import { debugLog } from "./debug.ts";
import type { FeishuTransport } from "./transport.ts";
import {
  findNeedBrief,
  poolRootOf,
  readOwners,
  setNeedAnnouncedStage,
  setNeedAvatarStage,
  setNeedGroupChat,
  setNeedGroupError,
} from "./requirement-pool.ts";
import { applyGroupStageAvatar, avatarCachePath, isAvatarStage, isGroupStage } from "./group-stage.ts";
import {
  buildCollectionAnnouncementText,
  buildCollectionGroupName,
  createRequirementGroup,
  resolveVisibleMembers,
  sendGroupAnnouncement,
  setGroupManagers,
} from "./group-provision.ts";

export type CollectionGroupResult = {
  /** 本次是否真的建了群 */
  created: boolean;
  /** 给用户看的一行结果（已建群 / 建群失败 / 无群可建时为空） */
  line?: string;
};

/**
 * 确保任务有一个随任务集而建的群。
 *
 * `stage` 由调用方传入（它已经读过盘），不用这里再猜：建群后立刻挂当前阶段头像
 * （规划中也有专属头像），否则群里会顶着上一阶段的图或默认头像。
 */
export async function ensureCollectionGroup(input: {
  transport: FeishuTransport;
  cwd: string;
  id: string;
  collection: string;
  stage: string;
  operatorOpenId?: string;
  includeEveryone?: boolean;
}): Promise<CollectionGroupResult> {
  const root = poolRootOf(input.cwd);
  if (!root) return { created: false };
  const brief = findNeedBrief(root, input.id);
  if (!brief) return { created: false };
  // 已有群保留原名，不重复建群。
  if (brief.groupChatId) return { created: false };

  const collection = input.collection.trim();
  const groupName = buildCollectionGroupName(collection, { id: brief.id, name: brief.name });
  // 群成员口径与版本集一致：可见员工 + 拉群操作人 + 三阶段责任人 + 需求提出人
  const owners = readOwners(brief.dir);
  const ownerOpenIds = [owners.productOpenId, owners.devOpenId, owners.testerOpenId].filter(Boolean) as string[];
  const includeEveryone = input.includeEveryone !== false;
  const visible = includeEveryone ? await resolveVisibleMembers(input.transport) : [];
  const members = Array.from(
    new Set([...visible, input.operatorOpenId ?? "", ...ownerOpenIds, brief.requester ?? ""].filter(Boolean)),
  );
  const managerOpenId = input.operatorOpenId || brief.requester || "";

  const created = await createRequirementGroup(input.transport, { name: groupName, memberOpenIds: members });
  if (!created.ok) {
    // 失败原因写进本地运行态状态：事后不用翻日志也能查（键 group_error），不写仓库 manifest
    setNeedGroupError(brief.dir, created.error);
    debugLog("feishu.collection.group_failed", { id: input.id, collection, error: created.error });
    return { created: false, line: `✗ ${input.id} 建群失败：${created.error ?? "未知原因"}（任务集已写入）` };
  }

  setNeedGroupChat(brief.dir, created.chatId);
  const managed = await setGroupManagers(input.transport, created.chatId, [managerOpenId]);
  // 建群即挂当前阶段头像（规划中也有专属图）；阶段不在头像范围时留空等推进后由定时同步补
  if (isAvatarStage(input.stage)) {
    if (await applyGroupStageAvatar(input.transport, created.chatId, input.stage, avatarCachePath(input.cwd))) {
      setNeedAvatarStage(brief.dir, input.stage);
    }
  }
  const sent = await sendGroupAnnouncement(
    input.transport,
    created.chatId,
    buildCollectionAnnouncementText({ id: brief.id, name: brief.name, desc: brief.desc.slice(0, 1200) }, collection),
  );
  // 规划中不写 announced_stage：定时器只扫四个推进阶段，推进后才会播报、也才该去重
  if (sent.ok && isGroupStage(input.stage)) setNeedAnnouncedStage(brief.dir, input.stage);
  debugLog("feishu.collection.group_created", {
    id: input.id,
    collection,
    chatId: created.chatId,
    noticeOk: sent.ok,
  });

  const lines = [`已建群「${groupName}」（任务集：${collection}）`];
  if (!sent.ok) lines.push(`群内消息发送失败：${sent.error ?? "未知原因"}`);
  if (!managed.ok) lines.push(managed.error ?? "设置群管理员失败");
  return { created: true, line: lines.join("；") };
}
