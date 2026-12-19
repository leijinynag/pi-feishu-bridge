/** 仅为新建的飞书聊天生成标题，不读取首条消息，也不持有可改名的 Pi 会话。 */
import { loadConfig } from "./config.ts";
import { debugLog } from "./debug.ts";
import type { FeishuTransport } from "./transport.ts";
import { resolveUserName } from "./user-name.ts";

type ChatInfo = { code: number; data?: { name?: string; owner_id?: string } };
const LOOKUP_BUDGET_MS = 2000;

function creationTime(timestamp: string): string {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(timestamp));
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** 终端标题必须是单行，群名和姓名中不保留控制字符。 */
function label(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
}

export async function resolveFeishuSessionName(
  key: string,
  createdAt: string,
  transport: Pick<FeishuTransport, "requestApi" | "getBotOpenId"> | undefined,
): Promise<string | undefined> {
  const peer = /^p2p:([^:]+)$/.exec(key)?.[1];
  const chatId = /^group:([^:]+)(?::thread:[^:]+)?$/.exec(key)?.[1];
  if (!peer && !chatId) return undefined;

  const stamp = creationTime(createdAt);
  let chat = peer ? "私聊" : "群聊";
  let person = "";
  // 群资料和通讯录共用一个等待上限。姓名超时仍保留群名，迟到的结果不能回写标题。
  let lookupStage = peer ? "peer" : "chat";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>(resolve => {
    timer = setTimeout(() => {
      debugLog("feishu.session_name.timeout", { stage: lookupStage });
      resolve(undefined);
    }, LOOKUP_BUDGET_MS);
  });
  try {
    let userId = peer;
    if (chatId && transport) {
      const response = await Promise.race([transport.requestApi<ChatInfo>({
        url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`,
        method: "GET", params: { user_id_type: "open_id" },
      }), deadline]);
      if (response?.code === 0) {
        chat = label(response.data?.name) || chat;
        // 机器人建的群通常没有 owner_id；不能用第一位发言者代替群主。
        const owner = response.data?.owner_id?.trim();
        if (owner && owner !== transport.getBotOpenId()) userId = owner;
      } else if (response) {
        debugLog("feishu.session_name.chat_unavailable", { code: response.code });
      }
    }
    if (userId) {
      lookupStage = peer ? "peer" : "owner";
      person = label(await Promise.race([resolveUserName(userId, loadConfig()), deadline]));
    }
  } catch (error) {
    debugLog("feishu.session_name.lookup_failed", { stage: lookupStage, error: error instanceof Error ? error.name : "unknown" });
  } finally {
    clearTimeout(timer);
  }
  return [person, chat, stamp].filter(Boolean).join("｜");
}
