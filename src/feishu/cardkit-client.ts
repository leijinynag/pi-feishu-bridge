/** 单张 CardKit 卡片的凭证、建卡与写入；所有元件和整卡更新共用一个序号。 */
import { debugLog } from "./debug.ts";
import { CARD_REQUEST_TIMEOUT_MS, cardWriteResult } from "./card-update-policy.ts";
import { withRetry } from "./retry.ts";

type CardKitResponse = { code: number; msg: string; data?: any };

/**
 * 卡片发到哪里：
 * - chatId：平铺成一条新消息（默认；多条 reply 会被飞书折叠成同一个回复簇，后到的盖住先到的）
 * - replyToMessageId：回复某条消息（话题群/回复链必须用这个，否则会新开话题）
 */
export type CardKitTarget = { chatId: string } | { replyToMessageId: string };

export class CardKitClient {
  cardId: string | null = null;
  private token: string | null = null;
  private tokenExpiry = 0;
  private sequence = 1;
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly domain: "feishu" | "lark";

  constructor(appId: string, appSecret: string, domain: "feishu" | "lark") {
    this.appId = appId;
    this.appSecret = appSecret;
    this.domain = domain;
  }

  nextSequence() { return ++this.sequence; }

  baseUrl() {
    return this.domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
  }

  async getToken(): Promise<string> {
    if (this.token && this.tokenExpiry > Date.now() + 60_000) return this.token!;
    const res = await fetch(`${this.baseUrl()}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      signal: AbortSignal.timeout(CARD_REQUEST_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
    });
    const j = (await res.json()) as CardKitResponse & { tenant_access_token?: string; expire?: number };
    if (j.code !== 0 || !j.tenant_access_token) throw new Error(`token: ${j.msg || res.status}`);
    this.token = j.tenant_access_token;
    this.tokenExpiry = Date.now() + (j.expire ?? 7200) * 1000;
    return this.token!;
  }

  async createAndSend(t: string, card: object, target: CardKitTarget): Promise<string | undefined> {
    const cr = await fetch(`${this.baseUrl()}/open-apis/cardkit/v1/cards`, {
      method: "POST",
      headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "card_json", data: JSON.stringify(card) }),
    });
    const c = (await cr.json()) as CardKitResponse;
    if (c.code !== 0 || !c.data?.card_id) {
      throw Object.assign(new Error(`create_card: ${c.msg || c.code}`), { code: c.code });
    }
    this.cardId = c.data.card_id as string;

    // 平铺（create）还是回复（reply）：多条 reply 会被飞书折叠，见 CardKitTarget 说明
    const isCreate = "chatId" in target;
    const sendUrl = isCreate
      ? `${this.baseUrl()}/open-apis/im/v1/messages?receive_id_type=chat_id`
      : `${this.baseUrl()}/open-apis/im/v1/messages/${target.replyToMessageId}/reply`;
    const sr = await fetch(sendUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(isCreate ? { receive_id: target.chatId } : {}),
        msg_type: "interactive",
        content: JSON.stringify({ type: "card", data: { card_id: this.cardId } }),
      }),
    });
    const s = (await sr.json()) as CardKitResponse & { data?: { message_id?: string } };
    if (s.code !== 0) {
      throw Object.assign(new Error(`send_card: ${s.msg || s.code}`), { code: s.code });
    }
    return s.data?.message_id;
  }

  /** 重开只尝试一次；关闭失败仍需让整卡终态有机会写入。 */
  async setStreaming(enabled: boolean, fullText = ""): Promise<boolean> {
    const config = enabled ? { streaming_mode: true } : {
      streaming_mode: false,
      summary: { content: (fullText.slice(0, 50) || "Pi").replace(/\s+/g, " ") },
    };
    try {
      return await this.write("/settings", { settings: JSON.stringify({ config }) }, !enabled);
    } catch (error) {
      debugLog("feishu.cardkit.settings_throw", { cardId: this.cardId, enabled, error: String(error) });
      return false;
    }
  }

  updateCard(data: string, final: boolean): Promise<boolean> {
    return this.write("", { card: { type: "card_json", data } }, final);
  }

  /** 同卡写操作共用序号。运行快照出错等下轮；终态没有下轮，保留原有网络重试。 */
  private async write(path: "" | "/settings", payload: object, final: boolean): Promise<boolean> {
    const cardId = this.cardId;
    if (!cardId) return false;
    const operation = path ? "settings" : "update";
    const send = async () => {
      const token = await this.getToken();
      const sequence = this.nextSequence();
      const res = await fetch(`${this.baseUrl()}/open-apis/cardkit/v1/cards/${cardId}${path}`, {
        method: path ? "PATCH" : "PUT",
        signal: AbortSignal.timeout(CARD_REQUEST_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, sequence, uuid: `${operation}_${cardId}_${sequence}` }),
      });
      const result = await res.json().catch(() => ({})) as CardKitResponse;
      if (cardWriteResult(res, result?.code) === "ok") return true;
      debugLog(`feishu.cardkit.${operation}_error`, {
        cardId, sequence, final, status: res.status, code: result?.code, msg: result?.msg,
      });
      return false;
    };
    return final ? withRetry(send, { maxRetries: 3, label: `feishu.cardkit.close_${operation}` }) : send();
  }
}
