/** 单张 CardKit 卡片的凭证、建卡与写入；所有元件和整卡更新共用一个序号。 */
import { debugLog } from "./debug.ts";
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

  /** 关闭 streaming_mode（只做一次） */
  async stopStreaming(fullText: string): Promise<void> {
    const t = await withRetry(() => this.getToken(), {
      maxRetries: 3,
      label: "feishu.cardkit.close_token",
    });

    // 收尾这一步必须重试：CardKit 卡的 header 还是「回复中」，
    // 一次 fetch failed 就会让这张卡永远停在「回复中」，只能靠人手动忽略。
    const settingsRes = await withRetry(() =>
      fetch(`${this.baseUrl()}/open-apis/cardkit/v1/cards/${this.cardId}/settings`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          settings: JSON.stringify({
            config: {
              streaming_mode: false,
              summary: { content: (fullText.slice(0, 50) || "Pi").replace(/\s+/g, " ") },
            },
          }),
          sequence: ++this.sequence,
          uuid: `c_${this.cardId}_${this.sequence}`,
        }),
      }),
      { maxRetries: 3, label: "feishu.cardkit.close_settings" },
    );
    if (!settingsRes.ok) {
      debugLog("feishu.cardkit.settings_error", {
        status: settingsRes.status,
        body: (await settingsRes.text()).slice(0, 300),
      });
    }
  }

  async updateCard(t: string, finalCard: object) {
    const updateRes = await withRetry(() =>
      fetch(`${this.baseUrl()}/open-apis/cardkit/v1/cards/${this.cardId}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          card: {
            type: "card_json",
            data: JSON.stringify(finalCard),
          },
          sequence: ++this.sequence,
          uuid: `u_${this.cardId}_${this.sequence}`,
        }),
      }),
      { maxRetries: 3, label: "feishu.cardkit.close_update" },
    );
    const updateJson = (await updateRes.json().catch(() => ({}))) as CardKitResponse;
    return { updateRes, updateJson };
  }
}
