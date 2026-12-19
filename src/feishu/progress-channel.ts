/**
 * 进度通道：把卡片上的「过程清单」推上去的唯一出口。
 *
 * 两个目标元件：
 * - `progress`（markdown）：清单正文，走 `PUT /elements/progress/content`
 * - `progress_panel`（collapsible_panel）：只在收起模式下存在，走 `PATCH /elements/progress_panel`
 *   改标题 —— 面板一收，标题就是用户唯一能看出「还在干活」的地方
 *
 * 从 CardKitStream 抽出来的一层：那边只保留「正文怎么发」，
 * 「进度怎么发」的元件定位、去重、节流都在这里。
 */
import { debugLog } from "./debug.ts";
import { CARD_REQUEST_TIMEOUT_MS, cardWriteResult, type CardWriteResult } from "./card-update-policy.ts";
import { buildStepPanel } from "./card-builder.ts";
import type { ProgressStepDetail } from "./progress-note.ts";

export type ProgressSnapshot = { title: string; body: string };

export type ProgressChannelDeps = {
  /** progressMode=off 时为 false：所有推送直接跳过，零开销 */
  enabled: boolean;
  /** 是否用了折叠面板（没折叠就没有标题可改） */
  collapsed: boolean;
  baseUrl: () => string;
  /** 卡片还没建好时返回 undefined，此时此刻所有推送都要跳过 */
  cardId: () => string | undefined;
  getToken: () => Promise<string>;
  /** 取下一个严格递增的 sequence —— 全卡共享，两个元件与正文都从它取号 */
  nextSequence: () => number;
};

export class ProgressChannel {
  private readonly deps: ProgressChannelDeps;
  private source: (() => ProgressSnapshot) | undefined;
  private readonly body: ElementTextChannel;
  private lastTitle: string | null = null;

  constructor(deps: ProgressChannelDeps) {
    this.deps = deps;
    this.body = new ElementTextChannel(deps, "progress");
  }

  /**
   * 设置取数回调。用回调而不是一次性字符串：`timeout` / `action` 档的
   * 「已执行 Ns」必须随时间长，而 Pi 在单个工具运行期间**不发任何事件**，
   * 只有 tick 能驱动刷新。
   */
  setSource(source: (() => ProgressSnapshot) | undefined): void {
    if (!this.deps.enabled) return;
    this.source = source;
  }

  /** 当前快照（收尾时要拿它定格到终态卡上） */
  snapshot(): ProgressSnapshot {
    if (!this.source) return { title: "", body: "" };
    try {
      const snap = this.source();
      return { title: snap?.title ?? "", body: snap?.body ?? "" };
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
    if (!this.deps.enabled || !this.deps.cardId()) return "ok";
    const snap = this.snapshot();
    const result = await this.body.put(snap.body, flush);
    if (result === "expired") return result;
    const title = await this.patchTitle(snap.title);
    return title === "ok" ? result : title;
  }

  /**
   * 关流式前强制推一次。
   * 关掉 streaming_mode 后内容接口就不能再用了，此刻不推就永远推不上去。
   */
  async flush(): Promise<void> {
    await this.tick(true);
  }

  /**
   * 改折叠面板标题。
   * 注意 `partial_element` 是 **JSON 字符串**（官方文档示例未转义，直接传对象会报错）。
   */
  private async patchTitle(title: string): Promise<CardWriteResult> {
    if (!this.deps.collapsed) return "ok"; // 没折叠面板就没标题可改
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
  private readonly deps: ProgressChannelDeps;
  private readonly elementId: string;
  private source: (() => string) | undefined;
  private last: string | null = null;
  private inFlight?: Promise<CardWriteResult>;
  private retryAt = 0;

  constructor(deps: ProgressChannelDeps, elementId: string) {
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

/** 面板元件 ID：`st_1`、`st_2`（飞书要求字母开头、只含字母数字下划线、≤20 字符） */
export function panelElementId(index: number): string {
  return `st_${index + 1}`;
}

export type StepPanelsDeps = ProgressChannelDeps & {
  /** 新面板插在哪个元件之前（运行卡是停止按钮）；返回 undefined 就追加到卡片末尾 */
  insertBefore: () => string | undefined;
  /** 最多建几个面板（默认 12：卡片 30KB / 200 元件的上限留余量） */
  maxPanels?: number;
  /** 面板通道彻底不可用时回调，调用方要退回 markdown 清单 */
  onDisabled?: (reason: string) => void;
};

/**
 * 每步一个折叠面板（**运行中也用**）。
 *
 * 为什么不再用 markdown 清单：飞书 markdown 的代码块只能整块铺开，跑 9 步就是 9 个
 * 代码框，而 markdown 本身不支持折叠。CardKit 允许运行中新增组件
 * （`POST /cards/:id/elements`），所以每结束一步就追加一个默认收起的面板：
 * **收起只看一行（✅ bash · 12ms · 命令摘要），展开能看完整命令与输出**。
 *
 * 上限与降级：面板多了会撞卡片体积（200860）/ 元件数（300305）上限，撞到就
 * disable 并回调 onDisabled，由调用方把清单退回 markdown —— 宁可丑，不能白刷。
 */
export class StepPanelsChannel {
  private readonly deps: StepPanelsDeps;
  private readonly maxPanels: number;
  private source: (() => ProgressStepDetail[]) | undefined;
  /** 已建出的面板个数（恒等于 steps 的前缀长度） */
  private added = 0;
  /** 已定格成终态的面板下标（不再重复 PUT） */
  private readonly settled = new Set<number>();
  private disabled = false;
  private inFlight = false;
  /** 连续失败次数：连错两次就不再死刷，退回 markdown 清单 */
  private failures = 0;

  constructor(deps: StepPanelsDeps) {
    this.deps = deps;
    this.maxPanels = Math.max(1, deps.maxPanels ?? 12);
  }

  get enabled(): boolean {
    return this.deps.enabled && !this.disabled;
  }

  get panelCount(): number {
    return this.added;
  }

  setSource(source: (() => ProgressStepDetail[]) | undefined): void {
    if (!this.deps.enabled) return;
    this.source = source;
  }

  /** 一轮扫描：先给新步骤建面板，再把刚结束的面板换成终态 */
  async tick(): Promise<void> {
    if (!this.enabled || !this.deps.cardId() || this.inFlight) return;
    const steps = this.source?.() ?? [];
    if (steps.length === 0) return;
    this.inFlight = true;
    try {
      while (this.added < steps.length && this.added < this.maxPanels) {
        const index = this.added;
        if (!(await this.addPanel(index, steps[index]))) return;
        this.added += 1;
        if (!steps[index].running) this.settled.add(index);
      }
      for (let index = 0; index < this.added; index += 1) {
        if (this.settled.has(index)) continue;
        const step = steps[index];
        if (!step || step.running) continue;
        if (!(await this.replacePanel(index, step))) return;
        this.settled.add(index);
      }
    } finally {
      this.inFlight = false;
    }
  }

  private async addPanel(index: number, step: ProgressStepDetail): Promise<boolean> {
    const cardId = this.deps.cardId();
    if (!cardId) return false;
    const id = panelElementId(index);
    const element = buildStepPanel(step, Date.now(), id);
    const target = this.deps.insertBefore();
    const payload: Record<string, unknown> = {
      type: target ? "insert_before" : "append",
      elements: JSON.stringify([element]),
    };
    if (target) payload.target_element_id = target;
    return this.send("POST", `${cardId}/elements`, payload, id);
  }

  private async replacePanel(index: number, step: ProgressStepDetail): Promise<boolean> {
    const cardId = this.deps.cardId();
    if (!cardId) return false;
    const id = panelElementId(index);
    const element = buildStepPanel(step, Date.now(), id);
    return this.send("PUT", `${cardId}/elements/${id}`, { element: JSON.stringify(element) }, id);
  }

  /** 发一条卡片操作；体积/元件数超限（重试也没用）就彻底 disable 并回调 */
  private async send(
    method: "POST" | "PUT",
    path: string,
    payload: Record<string, unknown>,
    elementId: string,
  ): Promise<boolean> {
    const cardId = this.deps.cardId();
    if (!cardId) return false;
    try {
      const token = await this.deps.getToken();
      const seq = this.deps.nextSequence();
      const res = await fetch(
        `${this.deps.baseUrl()}/open-apis/cardkit/v1/cards/${path}`,
        {
          method,
          signal: AbortSignal.timeout(CARD_REQUEST_TIMEOUT_MS),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ ...payload, sequence: seq, uuid: `${cardId}_${elementId}_${seq}` }),
        },
      );
      const text = await res.text();
      // CardKit 的业务错误也是 HTTP 200，code 才是判据
      let code = res.ok ? 0 : -res.status;
      if (res.ok) {
        try {
          code = Number((JSON.parse(text) as { code?: number }).code ?? 0);
        } catch {
          code = 0;
        }
      }
      if (code === 0) {
        debugLog("feishu.cardkit.step_panel_ok", { elementId, method });
        this.failures = 0;
        return true;
      }
      debugLog("feishu.cardkit.step_panel_error", {
        elementId,
        method,
        status: res.status,
        code,
        body: text.slice(0, 200),
      });
      // 200860 卡片体积超限 / 300305 元件数超 200：继续加只会一直失败，退回 markdown
      if (code === 200860 || code === 300305) {
        this.disable("over_limit");
        return false;
      }
      // 连错两次（目标元件不存在、sequence 落后、限频…）：过程不能凭空消失，退回 markdown 清单
      this.failures += 1;
      if (this.failures >= 2) this.disable(`panel_error:${code}`);
      return false;
    } catch (e) {
      debugLog("feishu.cardkit.step_panel_throw", {
        elementId,
        method,
        error: e instanceof Error ? e.message : String(e),
      });
      return false;
    }
  }

  private disable(reason: string): void {
    if (this.disabled) return;
    this.disabled = true;
    debugLog("feishu.cardkit.step_panels_disabled", { reason, added: this.added });
    this.deps.onDisabled?.(reason);
  }
}
