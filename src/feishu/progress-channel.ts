/** 运行卡只维护一个慢调用折叠面板；与正文、人数横幅共用刷新节奏和严格递增的序号。 */
import { debugLog } from "./debug.ts";
import { CARD_REQUEST_TIMEOUT_MS, cardWriteResult, type CardWriteResult } from "./card-update-policy.ts";
import { buildProgressPanel } from "./card-builder.ts";

export type ProgressSnapshot = { title: string; body: string; expanded?: boolean };

export type ProgressChannelDeps = {
  baseUrl: () => string;
  /** 卡片还没建好时返回 undefined，此时此刻所有推送都要跳过 */
  cardId: () => string | undefined;
  getToken: () => Promise<string>;
  /** 取下一个严格递增的 sequence —— 全卡共享，两个元件与正文都从它取号 */
  nextSequence: () => number;
};

type ElementDeps = ProgressChannelDeps & { enabled: boolean };

export class ProgressChannel {
  private readonly deps: ProgressChannelDeps;
  private source: (() => ProgressSnapshot) | undefined;
  private readonly body: ElementTextChannel;
  private lastTitle: string | null = null;
  private present = false;

  constructor(deps: ProgressChannelDeps) {
    this.deps = deps;
    this.body = new ElementTextChannel({ ...deps, enabled: true }, "progress");
  }

  /** 首帧和续段可能已带慢调用。只认实际发出的快照，不读建卡期间的后续事件。 */
  markCreated(snap: ProgressSnapshot) {
    this.present = Boolean(snap.body.trim());
    this.invalidate();
    if (this.present) {
      this.body.confirm(snap.body.trim());
      this.lastTitle = snap.title;
    }
  }

  setSource(source: (() => ProgressSnapshot) | undefined): void {
    this.source = source;
  }

  /** 当前快照（收尾时要拿它定格到终态卡上） */
  snapshot(): ProgressSnapshot {
    if (!this.source) return { title: "", body: "" };
    try {
      const snap = this.source();
      return {
        title: snap?.title ?? "",
        body: snap?.body ?? "",
        expanded: snap?.expanded === true,
      };
    } catch (e) {
      debugLog("feishu.progress.source_error", {
        error: e instanceof Error ? e.message : String(e),
      });
      return { title: "", body: "" };
    }
  }

  /** 重开后需要把刚才成功过的字段也补齐。 */
  invalidate() {
    this.body.invalidate();
    this.lastTitle = null;
  }

  /** 推送最新快照；内容与标题各走一条接口，各自去重 */
  async tick(flush = false): Promise<CardWriteResult> {
    const cardId = this.deps.cardId();
    if (!cardId) return "ok";
    const snap = this.snapshot();
    const visible = Boolean(snap.body.trim());
    // 收尾紧接着整卡更新，不在关流前单独增删组件。
    if (visible !== this.present) return flush ? "ok" : this.setPanel(cardId, snap);
    if (!visible) return "ok";
    const result = await this.body.put(snap.body, flush);
    if (result === "expired") return result;
    const title = await this.patchTitle(snap.title);
    return title === "ok" ? result : title;
  }

  /** 只有第一条慢调用才在正文前插入。运行估时被实际耗时纠正时也要移除空面板。 */
  private async setPanel(cardId: string, snap: ProgressSnapshot): Promise<CardWriteResult> {
    const panel = buildProgressPanel(snap.title, snap.body, snap.expanded === true);
    const method = panel ? "POST" : "DELETE";
    try {
      const token = await this.deps.getToken();
      const sequence = this.deps.nextSequence();
      const payload = panel ? {
        type: "insert_before", target_element_id: "content", elements: JSON.stringify([panel]),
      } : {};
      const path = panel ? "elements" : "elements/progress_panel";
      const res = await fetch(`${this.deps.baseUrl()}/open-apis/cardkit/v1/cards/${cardId}/${path}`, {
        method, signal: AbortSignal.timeout(CARD_REQUEST_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, sequence, uuid: `${cardId}_panel_${sequence}` }),
      });
      const { code } = await res.json() as { code?: number };
      const result = code === 200510 ? "expired" : cardWriteResult(res, code);
      // 网络超时后重试可能撞上已插入的同名面板；转为更新，不能再追加第二个。
      if (panel && code === 300301) {
        this.present = true;
        this.invalidate();
        return this.tick();
      }
      if (result !== "ok") {
        debugLog("feishu.progress.panel_error", { cardId, method, sequence, status: res.status, code });
        return result;
      }
      this.markCreated(snap);
      return "ok";
    } catch (error) {
      debugLog("feishu.progress.panel_throw", { cardId, method, error: String(error) });
      return "failed";
    }
  }

  /**
   * 改折叠面板标题。
   * 注意 `partial_element` 是 **JSON 字符串**（官方文档示例未转义，直接传对象会报错）。
   */
  private async patchTitle(title: string): Promise<CardWriteResult> {
    const content = title.trim();
    if (!content || content === this.lastTitle) return "ok";
    const cardId = this.deps.cardId();
    if (!cardId) return "ok";
    try {
      const token = await this.deps.getToken();
      const seq = this.deps.nextSequence();
      const res = await fetch(
        `${this.deps.baseUrl()}/open-apis/cardkit/v1/cards/${cardId}/elements/progress_panel`,
        {
          method: "PATCH",
          signal: AbortSignal.timeout(CARD_REQUEST_TIMEOUT_MS),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            partial_element: JSON.stringify({
              header: { title: { tag: "plain_text", content } },
            }),
            sequence: seq,
            uuid: `${cardId}_panel_${seq}`,
          }),
        },
      );
      const result = await res.json() as { code?: number };
      const outcome = cardWriteResult(res, result?.code);
      if (outcome !== "ok") {
        debugLog("feishu.cardkit.progress_title_error", {
          cardId, seq, status: res.status, code: result?.code,
        });
        return outcome;
      }
      this.lastTitle = content;
      return "ok";
    } catch (e) {
      debugLog("feishu.cardkit.progress_title_throw", {
        cardId,
        error: e instanceof Error ? e.message : String(e),
      });
      return "failed";
    }
  }
}

/**
 * 正文、顶部状态栏与折叠清单各用一个文本通道。只缓存飞书已确认的内容，
 * 同一元件最多一个在途请求；慢网络时下一次 tick 取最新状态，不排队重播旧帧。
 */
export class ElementTextChannel {
  private readonly deps: ElementDeps;
  private readonly elementId: string;
  private source: (() => string) | undefined;
  private last: string | null = null;
  private inFlight?: Promise<CardWriteResult>;
  private retryAt = 0;

  constructor(deps: ElementDeps, elementId: string) {
    this.deps = deps;
    this.elementId = elementId;
  }

  setSource(source: (() => string) | undefined): void {
    if (!this.deps.enabled) return;
    this.source = source;
  }

  snapshot(): string {
    if (!this.source) return "";
    try {
      return this.source() ?? "";
    } catch (e) {
      debugLog("feishu.element.source_error", {
        elementId: this.elementId,
        error: e instanceof Error ? e.message : String(e),
      });
      return "";
    }
  }

  /** 插入整个面板时已经同步写入正文，下一帧不重发。 */
  confirm(content: string) {
    this.last = content;
    this.retryAt = 0;
  }

  /** 是否已经有内容成功写入过飞书（用于清空正文时决定要不要发占位空格）。 */
  hasSent(): boolean {
    return this.last !== null;
  }

  invalidate() {
    this.last = null;
    this.retryAt = 0;
  }

  tick(): Promise<CardWriteResult> {
    return this.put(this.snapshot());
  }

  async flush(): Promise<void> {
    await this.put(this.snapshot(), true);
  }

  async put(text: string, flush = false): Promise<CardWriteResult> {
    if (!this.deps.enabled) return "ok";
    if (flush && this.inFlight) await this.inFlight;
    if (this.inFlight || (!flush && Date.now() < this.retryAt)) return "ok";
    // 正文保留 Markdown 缩进，首段未到时保留「正在回复…」；空横幅用空格清除。
    if (this.elementId === "content" && !text) return "ok";
    const content = this.elementId === "content" ? text : text.trim() || " ";
    const cardId = this.deps.cardId();
    if (!cardId || content === this.last) return "ok";
    this.inFlight = this.write(cardId, content).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async write(cardId: string, content: string): Promise<CardWriteResult> {
    const channel = this.elementId === "progress" ? "progress" : "element";
    let outcome: CardWriteResult = "failed";
    try {
      const token = await this.deps.getToken();
      const seq = this.deps.nextSequence();
      const res = await fetch(
        `${this.deps.baseUrl()}/open-apis/cardkit/v1/cards/${cardId}/elements/${this.elementId}/content`,
        {
          method: "PUT",
          signal: AbortSignal.timeout(CARD_REQUEST_TIMEOUT_MS),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ content, sequence: seq, uuid: `${cardId}_${this.elementId}_${seq}` }),
        },
      );
      // CardKit 业务错误也会返回 HTTP 200；误记为成功会让稳定的人数长期停在上一帧。
      const result = await res.json() as { code?: number };
      outcome = cardWriteResult(res, result?.code);
      if (outcome === "ok") {
        this.last = content;
        this.retryAt = 0;
        return outcome;
      }
      debugLog(`feishu.cardkit.${channel}_error`, {
        cardId, elementId: this.elementId, seq, status: res.status, code: result?.code,
      });
    } catch (e) {
      debugLog(`feishu.cardkit.${channel}_throw`, {
        cardId, elementId: this.elementId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    this.last = null;
    this.retryAt = Date.now() + 1_000;
    return outcome;
  }
}
