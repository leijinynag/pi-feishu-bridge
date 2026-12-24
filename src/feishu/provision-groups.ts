/**
 * 推进到版本后按需求逐条建群 / 复用群并 @所有人。
 * 抽成独立文件是为了让 message-handler.ts 不越 500 行硬上限（见 Skill file-size）；
 * 调用方：pool-panel-callbacks.ts（面板推进与推进卡提交）、card-actions.ts（其它建群场景）。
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
import { applyGroupStageAvatar, avatarCachePath } from "./group-stage.ts";
import {
  addGroupMembers,
  buildAnnouncementText,
  buildGroupName,
  createRequirementGroup,
  resolveVisibleMembers,
  sendGroupAnnouncement,
  setGroupManagers,
} from "./group-provision.ts";

export async function provisionGroupsFor(
  transport: FeishuTransport,
  cwd: string,
  ids: string[],
  version: string,
  memberOpenIds: string[] = [],
  options: { includeEveryone?: boolean } = {},
): Promise<string[]> {
  const includeEveryone = options.includeEveryone !== false;
  const root = poolRootOf(cwd);
  if (!root) return [];
  const lines: string[] = [];
  for (const id of ids) {
    const brief = findNeedBrief(root, id);
    if (!brief) continue;
    // 群成员 = 能用 KK 的全部员工 + 推送人 + 阶段责任人 + 需求提出人
    // （只建不加人的群等于白建，用户根本看不到）
    const owners = readOwners(brief.dir);
    const ownerOpenIds = [owners.productOpenId, owners.devOpenId, owners.testerOpenId].filter(Boolean) as string[];
    const visible = includeEveryone ? await resolveVisibleMembers(transport) : [];
    const members = Array.from(
      new Set([...visible, ...memberOpenIds, ...ownerOpenIds, brief.requester ?? ""].filter(Boolean)),
    );
    // 群管理员 = 拉群操作人（用户 2026-12-04 定：拉人进群时第一个设为管理员）；
    // 自动建群没有操作人时退化成需求提出人，都没有就不设（不让随机员工当管理员）。
    const managerOpenId = memberOpenIds.find((id) => Boolean(id)) || brief.requester || "";

    // 撤销后重新推进只复用原群，不按新命名规则覆盖历史群名或人工改名。
    if (brief.groupChatId) {
      const chatId = brief.groupChatId;
      const added = await addGroupMembers(transport, chatId, members);
      const managed = await setGroupManagers(transport, chatId, [managerOpenId]);
      if (await applyGroupStageAvatar(transport, chatId, "分析中", avatarCachePath(process.cwd()))) {
        setNeedAvatarStage(brief.dir, "分析中");
      }
      const resent = await sendGroupAnnouncement(
        transport,
        chatId,
        buildAnnouncementText({ id: brief.id, name: brief.name, desc: brief.desc.slice(0, 1200) }),
      );
      if (resent.ok) setNeedAnnouncedStage(brief.dir, "分析中");
      const notes = [`已复用原群${resent.ok ? "并 @所有人" : ""}（需求 ${id}，版本 ${version}）`];
      if (!added.ok) notes.push(added.error ?? "群补人失败");
      if (!managed.ok) notes.push(managed.error ?? "设置群管理员失败");
      if (!resent.ok) notes.push(`群内消息发送失败：${resent.error}`);
      lines.push(notes.join("；"));
      debugLog("feishu.pool.group_reused", { id, chatId, noticeOk: resent.ok });
      continue;
    }

    const groupName = buildGroupName(version, brief);
    const created = await createRequirementGroup(transport, { name: groupName, memberOpenIds: members });
    if (!created.ok) {
      // 把失败原因写进本地运行态状态，事后不用翻日志也能查（键 group_error），不写仓库 manifest
      setNeedGroupError(brief.dir, created.error);
      lines.push(`✗ ${id} ${created.error}`);
      continue;
    }
    setNeedGroupChat(brief.dir, created.chatId);
    // 新群立刻把拉群操作人设为管理员（机器人是群主，这时候才有权指定）
    const managed = await setGroupManagers(transport, created.chatId, [managerOpenId]);
    // 新群立刻挂「分析中」头像（桥接不再自动同步头像，建群这一步负责首次设置）
    if (await applyGroupStageAvatar(transport, created.chatId, "分析中", avatarCachePath(process.cwd()))) {
      setNeedAvatarStage(brief.dir, "分析中");
    }
    const sent = await sendGroupAnnouncement(
      transport,
      created.chatId,
      buildAnnouncementText({ id: brief.id, name: brief.name, desc: brief.desc.slice(0, 1200) }),
    );
    if (sent.ok) setNeedAnnouncedStage(brief.dir, "分析中");
    lines.push(
      sent.ok
        ? `已建群「${groupName}」并 @所有人（需求 ${id}，版本 ${version}）`
        : `已建群「${groupName}」，但群内消息发送失败：${sent.error}`,
    );
    if (!managed.ok) lines.push(managed.error ?? "设置群管理员失败");
    debugLog("feishu.pool.group_created", { id, chatId: created.chatId, ok: sent.ok });
  }
  return lines;
}
