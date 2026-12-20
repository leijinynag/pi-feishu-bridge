/**
 * 需求文档群：推进到版本后自动建群、@所有人 说明背景。
 *
 * 两条硬约束（实测/官方口径）：
 * - 建群与拉人都要权限：`im:chat:create` 已有，`im:chat.members:write_only` 未授权，
 *   所以带 memberOpenIds 时可能整体失败，失败要如实回给用户，不许静默；
 * - 新群名按「需求名-编号-任务集」排列，如 `水果机优化-R-20261206-v1.3.6`。
 */
import type { FeishuTransport } from "./transport.ts";
import { debugLog } from "./debug.ts";

/** 飞书群名上限；需求群和发版审查群共用。 */
export const MAX_GROUP_NAME = 60;

/** 版本号统一带 v 前缀：1.3.6 / v1.3.6 / 2026.11 都建成 `v…`，避免同一个版本在群名上一半带 v 一半不带 */
export function versionPrefix(version: string): string {
  const v = version.trim();
  if (!v) return "";
  return /^v/i.test(v) ? v : `v${v}`;
}

/** 只有推进版本时补 v，普通任务集名始终按原文展示。 */
export function buildGroupName(version: string, need: { id: string; name: string }): string {
  return buildCollectionGroupName(versionPrefix(version), need);
}

/** 群内首条消息：@所有人 + 背景/要做的事 */
export function buildAnnouncementText(need: { id: string; name: string; desc?: string }): string {
  const desc = (need.desc || "").trim();
  return [
    `<at user_id="all">所有人</at> 需求已排进版本，请相关同事认领：`,
    `需求：${need.name}（${need.id}）`,
    "【需求背景】",
    desc || "（需求描述待补充，先把背景补在群里）",
    "【要做的事】",
    "1. 产品在群内输出需求说明",
    "2. 确认后由机器人发起「推进开发」，状态转开发中",
  ].join("\n");
}

/** 按原来的 UTF-16 长度口径截断，避免切开表情的代理对。 */
function clipGroupPart(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
}

/** 新建和补建需求群共用。只重排显示，不改变需求 ID 或公告。 */
export function buildCollectionGroupName(collection: string, need: { id: string; name: string }): string {
  const id = need.id.trim();
  const match = /^(R-\d{8})-(.+)$/.exec(id);
  const name = need.name.trim();
  // 旧清单缺名称时 findNeedBrief 会直接回传 ID，从标准 ID 还原短名。
  const title = name && name !== id ? name : match?.[2] ?? "";
  let reference = id;
  if (match && match[2].startsWith(title)) {
    // 只剔除完整匹配的短名。同日重名保留 -2 等序号；改过名则保留原 ID。
    const suffix = match[2].slice(title.length);
    if (!suffix || /^-\d+$/.test(suffix)) reference = match[1] + suffix;
  }

  const label = collection.trim();
  const full = [title, reference, label].filter(Boolean).join("-");
  if (full.length <= MAX_GROUP_NAME) return full;

  // 优先保住编号和集名；异常长的历史数据也给每个非空段留出至少一个完整字符。
  const separators = [title, reference, label].filter(Boolean).length - 1;
  const room = MAX_GROUP_NAME - separators;
  const head = Math.min(2, title.length);
  const number = clipGroupPart(reference, room - head - Math.min(2, label.length));
  const tail = clipGroupPart(label, room - head - number.length);
  return [clipGroupPart(title, room - number.length - tail.length), number, tail].filter(Boolean).join("-");
}

/**
 * 非版本集建群的首条消息：只说明「进了哪个任务集、下一步做什么」。
 * 不能复用 `buildAnnouncementText` —— 那句「需求已排进版本」在普通集里是假话。
 */
export function buildCollectionAnnouncementText(
  need: { id: string; name: string; desc?: string },
  collection: string,
): string {
  const desc = (need.desc || "").trim();
  return [
    "【任务集】相关同事请进群跟进：",
    `任务集：${collection}`,
    `需求：${need.name}（${need.id}）`,
    "【需求背景】",
    desc || "（需求描述待补充，先把背景补在群里）",
    "【要做的事】",
    "1. 先在这个群把需求背景与验收口径补齐",
    "2. 推进到分析中/开发中的阶段播报会由机器人继续发到本群",
  ].join("\n");
}

// 注意：本仓 tsconfig 的 strict=false，不能用布尔判别式联合（窄化不生效），一律用可选字段
export type GroupProvisionResult = { ok: boolean; chatId?: string; error?: string };

/**
 * 把飞书 API 抛出的错误拆成「业务码 + 人看的文案 + 处置建议」。
 *
 * 为什么必须拆：axios 的 `error.message` 只有 `Request failed with status code 400`，
 * 真正原因（如 99991672「应用未开通权限」）在 `error.response.data` 里。
 * 2026-12-11 黄智样报「/代码建群没管理员」，日志只有 400，白查了半小时。
 */
export function describeApiError(error: unknown): { code?: number; text: string; hint?: string } {
  const resp = (error as { response?: { data?: { code?: unknown; msg?: unknown } } })?.response?.data;
  const code = typeof resp?.code === "number" ? resp.code : undefined;
  const msg = resp?.msg ? String(resp.msg) : error instanceof Error ? error.message : String(error);
  const text = code === undefined ? msg : `${msg}（code=${code}）`;
  // 权限类错误给出可执行的一句话：谁去哪个后台开哪个权限
  const hint = /99991672|im:chat\.managers|im:chat(?![a-z.])/.test(text)
    ? "（应用缺群管理权限：去飞书开发者后台给应用开通 im:chat 或 im:chat.managers:write_only，再发布一个应用版本）"
    : undefined;
  return { code, text: hint ? `${text}${hint}` : text, hint };
}

/** 建一个需求群；memberOpenIds 为空时只拉机器人自己，不会因为成员权限失败 */
export async function createRequirementGroup(
  transport: FeishuTransport,
  input: { name: string; memberOpenIds?: string[] },
): Promise<GroupProvisionResult> {
  const members = (input.memberOpenIds ?? []).filter(Boolean);
  // 重试一次：本机到飞书偶发 TLS/连接超时，首次失败不代表权限或参数问题
  for (let attempt = 1; attempt <= 2; attempt += 1) {
  try {
    const res = await transport.requestApi<{ code?: number; msg?: string; data?: { chat_id?: string } }>({
      url: "/open-apis/im/v1/chats",
      method: "POST",
      params: { user_id_type: "open_id" },
      data: {
        name: input.name,
        chat_mode: "group",
        chat_type: "private",
        user_id_list: members,
      },
    });
    const chatId = res?.data?.chat_id;
    if (!chatId) {
      const reason = res?.msg || `返回里没有 chat_id（code=${res?.code ?? "?"}）`;
      debugLog("feishu.group.create_failed", { name: input.name, attempt, reason });
      if (attempt < 2) continue;
      return { ok: false, error: `建群失败：${reason}` };
    }
    debugLog("feishu.group.created", {
      name: input.name,
      attempt,
      chatId,
      members: members.length,
    });
    return { ok: true, chatId };
  } catch (err) {
    const info = describeApiError(err);
    debugLog("feishu.group.create_throw", { name: input.name, attempt, code: info.code, text: info.text });
    if (attempt < 2) continue;
    const hint = /230002|no permission|Forbidden|99991672/i.test(info.text)
      ? "（需要在开发者后台给应用开通 im:chat.create 与 im:chat.members:write_only 并发布版本）"
      : "";
    return { ok: false, error: `建群失败：${info.text}${hint}` };
  }
  }
  return { ok: false, error: "建群失败：未执行" };
}

/** 群内发一条纯文本（@所有人 用 `<at user_id="all">`） */
/**
 * 给已有群改名（复用旧群时用）。
 * 飞书接口：`PUT /open-apis/im/v1/chats/:chat_id`，`name` 传新群名。
 * 2026-12-01 实测：同路径 `PATCH` 返回 404，只有 PUT 生效。
 */
export async function renameGroup(
  transport: FeishuTransport,
  chatId: string,
  name: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    await transport.requestApi({
      url: `/open-apis/im/v1/chats/${chatId}`,
      method: "PUT",
      data: { name },
    });
    return { ok: true };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    debugLog("feishu.group.rename_failed", { chatId, error });
    return { ok: false, error: `群改名失败：${error}` };
  }
}

/**
 * 往已有群里补人（复用旧群时用）。
 * 飞书接口：`POST /open-apis/im/v1/chats/:chat_id/members`。
 * 已在群里的人重复添加不报错，所以直接整批传。
 */
export async function addGroupMembers(
  transport: FeishuTransport,
  chatId: string,
  openIds: string[],
): Promise<{ ok: boolean; error?: string }> {
  const ids = Array.from(new Set(openIds.filter(Boolean)));
  if (ids.length === 0) return { ok: true };
  try {
    await transport.requestApi({
      url: `/open-apis/im/v1/chats/${chatId}/members`,
      method: "POST",
      params: { member_id_type: "open_id" },
      data: { member_id_list: ids },
    });
    return { ok: true };
  } catch (err) {
    const info = describeApiError(err);
    // 232024=用户不在应用可见范围；230002=机器人不在群；缺 im:chat.members:write_only 也会落到这里
    debugLog("feishu.group.add_members_failed", { chatId, count: ids.length, ...info });
    return { ok: false, error: `群补人失败：${info.text}` };
  }
}

/**
 * 把群成员设为群管理员（任务池拉群时 = 拉群操作人）。
 * 飞书接口：`POST /open-apis/im/v1/chats/:chat_id/managers/add_managers`，`member_id_type=open_id`。
 * 限制：只有群主能指定管理员 —— 机器人建群后即群主，所以建群成功后立刻调用；
 * 权限 `im:chat`（已在用，群改名用的同一条）或 `im:chat.managers:write_only`。
 */
export async function setGroupManagers(
  transport: FeishuTransport,
  chatId: string,
  openIds: string[],
): Promise<{ ok: boolean; error?: string }> {
  const ids = Array.from(new Set(openIds.filter(Boolean)));
  if (ids.length === 0) return { ok: true };
  try {
    await transport.requestApi({
      url: `/open-apis/im/v1/chats/${chatId}/managers/add_managers`,
      method: "POST",
      params: { member_id_type: "open_id" },
      data: { manager_ids: ids },
    });
    return { ok: true };
  } catch (err) {
    const info = describeApiError(err);
    // 232038=操作者不是群主；缺 im:chat / im:chat.managers:write_only 也会落到这里
    debugLog("feishu.group.set_managers_failed", { chatId, count: ids.length, ...info });
    return { ok: false, error: `设置群管理员失败：${info.text}` };
  }
}

export async function sendGroupAnnouncement(
  transport: FeishuTransport,
  chatId: string,
  text: string,
): Promise<{ ok: boolean; messageId?: string; error?: string }> {
  try {
    const res = await transport.requestApi<{ code?: number; msg?: string; data?: { message_id?: string } }>({
      url: "/open-apis/im/v1/messages",
      method: "POST",
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "text",
        content: JSON.stringify({ text }),
      },
    });
    return { ok: true, messageId: res?.data?.message_id };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `群内发消息失败：${message}` };
  }
}

/** 把群 ID 写回 manifest（推进后建群成功才有值），失败不影响主流程 */
export function rememberGroupChat(
  needDir: string,
  chatId: string,
  readManifest: (dir: string) => Record<string, unknown> | undefined,
  writeManifest: (dir: string, data: Record<string, unknown>) => void,
): void {
  const data = readManifest(needDir);
  if (!data) return;
  data.group_chat_id = chatId;
  writeManifest(needDir, data);
}

/** 建群一次最多拉的人数（飞书单次建群的成员上限，留点余量） */
export const MAX_GROUP_MEMBERS = 90;

/**
 * 取「能使用 KK 的所有内部员工」的 open_id：
 * 1. `/contact/v3/scopes` 返回应用的通讯录权限范围（user_ids + department_ids），
 *    应用可见范围设成「全部成员」时 user_ids 为空、department_ids 非空；
 * 2. 对每个部门用 `find_by_department` 展开成员（缺通讯录权限时返回 403，按空处理并留痕）。
 * 失败一律降级为空数组：宁可只拉已知的人，也不要因为查通讯录失败而建不出群。
 */
export async function resolveVisibleMembers(transport: FeishuTransport): Promise<string[]> {
  const ids = new Set<string>();
  try {
    const res = await transport.requestApi<{
      code?: number;
      msg?: string;
      data?: { user_ids?: string[]; department_ids?: string[] };
    }>({
      url: "/open-apis/contact/v3/scopes",
      method: "GET",
      params: { user_id_type: "open_id", page_size: 100 },
    });
    const userIds = res?.data?.user_ids ?? [];
    for (const id of userIds) if (id) ids.add(id);
    const departmentIds = (res?.data?.department_ids ?? []).filter(Boolean);
    for (const departmentId of departmentIds.slice(0, 20)) {
      try {
        const page = await transport.requestApi<{
          code?: number;
          data?: { items?: Array<{ open_id?: string }>; has_more?: boolean; page_token?: string };
        }>({
          url: "/open-apis/contact/v3/users/find_by_department",
          method: "GET",
          params: {
            department_id: departmentId,
            user_id_type: "open_id",
            page_size: 100,
            department_id_type: "open_department_id",
          },
        });
        for (const item of page?.data?.items ?? []) {
          if (item?.open_id) ids.add(item.open_id);
        }
      } catch (err) {
        debugLog("feishu.group.department_failed", {
          departmentId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    debugLog("feishu.group.members_resolved", {
      users: userIds.length,
      departments: departmentIds.length,
      total: ids.size,
    });
  } catch (err) {
    debugLog("feishu.group.scopes_failed", { error: err instanceof Error ? err.message : String(err) });
  }
  return Array.from(ids).slice(0, MAX_GROUP_MEMBERS);
}

/** 通讯录名录：open_id → 姓名（指派负责人时按姓名匹配用） */
export type MemberEntry = { openId: string; name: string };

/** 名录缓存：5 分钟内复用，避免一次指派打一串通讯录接口 */
const DIRECTORY_TTL_MS = 5 * 60_000;
let directoryCache: { at: number; items: MemberEntry[] } = { at: 0, items: [] };

/** 仅供测试：清掉名录缓存 */
export function resetMemberDirectoryCache(): void {
  directoryCache = { at: 0, items: [] };
}

/**
 * 取「应用可见范围内的人」及其姓名。
 * 走 `/contact/v3/scopes` 拿 open_id，再 `users/batch` 批量换姓名（每次最多 50 个）。
 * 任何一步失败都降级为空名录并留痕：指派不到人只是 @ 不到，不该让命令整体失败。
 */
export async function resolveMemberDirectory(
  transport: FeishuTransport,
  options: { force?: boolean; now?: number } = {},
): Promise<MemberEntry[]> {
  const now = options.now ?? Date.now();
  if (!options.force && directoryCache.items.length > 0 && now - directoryCache.at < DIRECTORY_TTL_MS) {
    return directoryCache.items;
  }
  const openIds = await resolveVisibleMembers(transport);
  const items: MemberEntry[] = [];
  for (let i = 0; i < openIds.length; i += 50) {
    const chunk = openIds.slice(i, i + 50);
    try {
      const res = await transport.requestApi<{
        code?: number;
        msg?: string;
        data?: { items?: Array<{ open_id?: string; name?: string }> };
      }>({
        url: "/open-apis/contact/v3/users/batch",
        method: "GET",
        params: { user_ids: chunk.join(","), user_id_type: "open_id" },
      });
      for (const item of res?.data?.items ?? []) {
        if (item?.open_id) items.push({ openId: item.open_id, name: item.name?.trim() || "" });
      }
    } catch (err) {
      debugLog("feishu.group.directory_failed", {
        size: chunk.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  debugLog("feishu.group.directory_resolved", { total: items.length });
  if (items.length > 0) directoryCache = { at: now, items };
  return items;
}

/**
 * 按姓名找一个人：先精确匹配，再退回「包含」匹配；都不唯一时返回 undefined 并给出候选。
 * 返回结构用可选字段（本仓 strict=false，判别式联合不窄化）。
 */
export function findMemberByName(
  items: MemberEntry[],
  rawName: string,
): { entry?: MemberEntry; candidates: string[] } {
  const name = rawName.trim();
  if (!name) return { candidates: [] };
  const exact = items.filter((item) => item.name === name);
  if (exact.length === 1) return { entry: exact[0], candidates: [] };
  if (exact.length > 1) return { candidates: exact.map((item) => `${item.name}(${item.openId})`) };
  const fuzzy = items.filter((item) => item.name && item.name.includes(name));
  if (fuzzy.length === 1) return { entry: fuzzy[0], candidates: [] };
  if (fuzzy.length > 1) return { candidates: fuzzy.map((item) => item.name) };
  return { candidates: items.map((item) => item.name).filter(Boolean).slice(0, 20) };
}
