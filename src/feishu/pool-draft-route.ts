/** 飞书回调没有可靠的话题根。用发卡成功返回的消息 ID 保存原会话，绝不接受表单传来的路径。 */
import type { FeishuCardAction } from "./types.ts";
import type { ConversationRuntime } from "./runtime.ts";
import { debugLog } from "./debug.ts";
import { DRAFT_EXPIRE_DAYS, poolDraftPath } from "./pool-draft.ts";

export type DraftRuntime = Pick<ConversationRuntime, "getStatus" | "getSessionId">;
export type DraftRoute = {
  key: string;
  cwd: string;
  chatId: string;
  sessionId: string;
  draftId?: string;
  op?: "draft-set" | "draft-add";
};

// 每个桥接实例独立。失去绑定的旧卡必须重发，不能根据点卡人猜测原来的话题。
const routes = new WeakMap<DraftRuntime, Map<string, DraftRoute & { expires: number }>>();
const MAX_ROUTES = 2048;
export const STALE_DRAFT = "这张卡没有可确认的当前草稿（会话已切换、草稿已更新或已处理）。请在原会话重新发 /set。";

export function bindDraftCard(runtime: DraftRuntime, messageId: string | undefined, route: DraftRoute): void {
  if (!runtime || !messageId || typeof messageId !== "string" || !route.chatId ||
      !poolDraftPath(route.cwd, route.sessionId)) return;
  let map = routes.get(runtime);
  if (!map) {
    map = new Map();
    routes.set(runtime, map);
  }
  if (map.size >= MAX_ROUTES) map.delete(map.keys().next().value!);
  map.set(messageId, { ...route, expires: Date.now() + DRAFT_EXPIRE_DAYS * 86400000 });
}

/** /pool 重绘沿用原消息 ID；私聊仅本人，群内允许同群协作者确认，话题按原 key 读取。 */
export async function currentDraftRoute(
  runtime: DraftRuntime | undefined, action: FeishuCardAction, submit = false,
): Promise<DraftRoute | undefined> {
  const route = runtime && routes.get(runtime)?.get(action.messageId);
  if (!route || route.expires <= Date.now() || route.chatId !== action.chatId || !action.operatorOpenId) return;
  const group = `group:${route.chatId}`;
  if (route.key !== `p2p:${action.operatorOpenId}` && route.key !== group && !route.key.startsWith(`${group}:thread:`)) return;
  if (submit) {
    const value = action.value as { op?: string; draftId?: string } | undefined;
    if (!route.draftId || route.op !== value?.op) return;
    // 某些客户端丢回调 value：只允许该卡原本的按钮名兜底，不能借用另一版草稿。
    const button = route.op === "draft-set" ? "set_submit" : "draft_submit";
    if (value.draftId === undefined ? action.name !== button : value.draftId !== route.draftId) return;
  }
  try {
    const sessionId = await runtime.getSessionId?.(route.key);
    if (sessionId === route.sessionId && runtime.getStatus(route.key).cwd === route.cwd &&
        routes.get(runtime)?.get(action.messageId) === route) return route;
  } catch (error) {
    debugLog("feishu.pool_draft.session_unavailable", { messageId: action.messageId, error: String(error) });
  }
  return;
}
