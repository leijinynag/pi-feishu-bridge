import { processAttachments } from "./attachment-processor.ts";
import type { ConversationRuntime } from "./runtime.ts";
import { claimFeishuMessage, markFeishuMessage } from "./dedupe-store.ts";
import { debugLog } from "./debug.ts";
import { guardNearDuplicate, isDuplicateContent } from "./dedupe-guard.ts";
import { dispatchPoolIntent } from "./pool-intent-dispatch.ts";
import { loadConfig } from "./config.ts";
import { conversationKey, buildPromptWithQuote, parseMessageInput, stripRerunMarker, topicRootOf } from "./messages.ts";
import { buildPrompt } from "./message-prompt.ts";
import { resolveUserName, userNameLookupEnabled } from "./user-name.ts";
import { resolveFeishuSessionName } from "./session-name.ts";
import { ReplyCard, resolveCardTarget } from "./reply-card.ts";
import type { FeishuBridgeStore } from "./bridge-store.ts";
import type { FeishuTransport } from "./transport.ts";
import { handleFeishuCommand } from "./message-commands.ts";
import { buildIntakeDraftInstruction, detectSetWithoutDraft, sendIntakeCardAfterDraft } from "./pool-intake-auto.ts";
import { isTopicMessage } from "./command-card.ts";
import type { PendingIntake } from "./pool-intake-auto.ts";
import type { FeishuMessageHandlerHooks } from "./message-commands.ts";
import type { FeishuMessage } from "./types.ts";

export type { FeishuMessageHandlerHooks, RestartRequest } from "./message-commands.ts";

export class FeishuMessageHandler {
  private readonly seen = new Set<string>();
  private readonly recentContent = new Map<string, number>();
  /** 每个会话最近一次送进模型的正文，用于「同一句话重发」拦截 */
  private readonly recentPrompts = new Map<string, { text: string; at: number }>();
  private readonly conversations: ConversationRuntime;
  private readonly getTransport: () => FeishuTransport | undefined;
  private readonly bridgeStore?: FeishuBridgeStore;
  private readonly hooks: FeishuMessageHandlerHooks;

  constructor(
    conversations: ConversationRuntime,
    getTransport: () => FeishuTransport | undefined,
    bridgeStore?: FeishuBridgeStore,
    hooks?: FeishuMessageHandlerHooks,
  ) {
    this.conversations = conversations;
    this.getTransport = getTransport;
    this.bridgeStore = bridgeStore;
    this.hooks = hooks ?? {};
    // 连接可能尚未启动或已重连，查群信息时再取当前 transport。
    conversations.setNewSessionNameResolver?.((key, createdAt) =>
      resolveFeishuSessionName(key, createdAt, getTransport()));
  }

  reset() {
    this.seen.clear();
    this.recentContent.clear();
    this.recentPrompts.clear();
  }

  async handle(msg: FeishuMessage) {
    const transport = this.getTransport();
    if (!transport) return;

    /**
     * 本轮结局，finally 里据此把「收到消息」时贴的表情收尾：
     * done → DONE，failed → CRY，ignored（去重命中 / 空消息）→ 直接摘掉。
     */
    let outcome: "done" | "failed" | "ignored" = "ignored";
    /**
     * `/set` 且当前没有草稿：不弹空表单，改为让 pi 先落地草稿，这一轮跑完桥接自己弹入集卡
     * （2026-12-11 黄智样：有草稿用草稿，没草稿也应该能加进任务集）
     */
    let pendingIntake: PendingIntake | undefined;
    /** 本地包装 markFeishuMessage：顺手记下结局，避免每个出口各写一遍 */
    const mark = async (status: "replied" | "ignored" | "failed", error?: string) => {
      if (status === "replied") outcome = "done";
      else if (status === "failed") outcome = "failed";
      await markFeishuMessage(msg.messageId, status, error);
    };

    try {
      if (this.seen.has(msg.messageId)) return;
      if (!(await claimFeishuMessage(msg.messageId))) return;
      this.seen.add(msg.messageId);
      if (this.seen.size > 2000) this.seen.clear();

      const cfg = loadConfig();
      const parsed = parseMessageInput(msg, transport.getBotOpenId(), {
        parseInteractiveCards: cfg?.parseInteractiveCards !== false,
      });
      let text = parsed.text || "";
      const key = conversationKey(msg);
      this.bridgeStore?.bindConversation(key, msg);

      // 展开引用/回复的父消息（告警卡片场景）
      let quoted: { msgType: string; text: string } | null = null;
      if (cfg?.includeQuotedMessage !== false && (msg.parentId || msg.rootId)) {
        const q = await transport.getQuotedContext(
          msg,
          transport.getBotOpenId(),
          cfg?.quotedMessageMaxChars ?? 8000,
        );
        if (q?.text) {
          quoted = { msgType: q.msgType, text: q.text };
          for (const a of q.attachments || []) parsed.attachments.push(a);
        }
      }

      debugLog("feishu.handler.parsed", {
        messageId: msg.messageId,
        key,
        chatMode: msg.chatMode,
        threadId: msg.threadId || msg.rootId || msg.parentId,
        textLength: text.length,
        source: parsed.source,
        quoted: Boolean(quoted),
        attachments: parsed.attachments.map((item) => ({
          kind: item.kind,
          fileKey: item.fileKey,
          fileName: item.fileName,
        })),
      });

      if (!parsed.attachments.length) {
        if (!text && !quoted) {
          await mark("ignored");
          return;
        }
        if (text) {
          // 先用正则挡一道：只有真正的 `/set`（后面跟空白或结束）才去问工作区目录，
          // 否则 `/setup` 这类命令会白跑一次 getStatus（测试桩里没有这个方法，会直接抛）
          if (/^\/set(?:\s|$)/.test(text.trim())) {
            const sessionId = await this.conversations.getSessionId?.(key);
            pendingIntake = detectSetWithoutDraft(text, this.conversations.getStatus(key).cwd, sessionId);
          }
          if (!pendingIntake) {
            const handled = await this.handleCommand(msg, key, text);
            if (handled) {
              await mark("replied");
              return;
            }
          }
        }
      }

      // 「重发 / /again」是显式要求重跑：剥掉前缀后照常开新一轮
      const withoutMarker = stripRerunMarker(text);
      const forceRerun = withoutMarker !== text;
      if (forceRerun) text = withoutMarker;

      if (!forceRerun && isDuplicateContent({ recentContent: this.recentContent, msg, key, text, attachments: parsed.attachments })) {
        await mark("ignored");
        return;
      }

      // 自然语言下单（2026-12-02）：「建任务到 1.3.6 任务集并拉群」这类整句不交给 LLM 猜，
      // 直接把池 / 任务集 / 版本预填进卡片让人确认。没命中就照旧走下面的大模型流程。
      if (!forceRerun && !parsed.attachments.length) {
        const intentHandled = await dispatchPoolIntent({ msg, key, text, cwd: this.conversations.getStatus(key).cwd, transport });
        if (intentHandled) {
          await mark("replied");
          return;
        }
      }

      if (!forceRerun && (await guardNearDuplicate({ recentPrompts: this.recentPrompts, replyText: (id: string, body: string) => transport.replyText(id, body), msg, key, text }))) {
        await mark("replied");
        return;
      }

      // 改写放在去重之后：两条一模一样的 /set 仍按原文判重，不会被改写后的长文本掩盖
      if (pendingIntake) text = buildIntakeDraftInstruction(pendingIntake);

      // 进程级前置门（安装漂移）：放在所有过滤之后、真正调模型之前。
      // 返回非 undefined 表示已经接管这一轮（不发请求模型），本消息按已回复收尾。
      if (this.hooks.beforePrompt) {
        const guardReply = await this.hooks.beforePrompt({ msg, key });
        if (guardReply !== undefined) {
          if (guardReply) await transport.replyText(msg.messageId, guardReply);
          await mark("replied");
          return;
        }
      }

      const model = await this.conversations.getSelectedModel(key);
      const modelSupportsImage = Boolean(model?.supportsImage);
      debugLog("feishu.handler.model", {
        messageId: msg.messageId,
        key,
        model: model ? `${model.provider}/${model.id}` : undefined,
        modelSupportsImage,
      });

      const processed = await processAttachments(msg, parsed.attachments, modelSupportsImage, transport);
      const { imageInputs, fileSections, downloadErrors, skippedImageCount } = processed;

      if (skippedImageCount > 0 && imageInputs.length === 0 && !fileSections.length && !text.trim()) {
        await transport.replyText(
          msg.messageId,
          "当前模型不支持图片解析。请先发送 /model 并切换到支持图片的模型后，再重发图片。",
        );
        await mark("replied");
        return;
      }

      if (downloadErrors.length && !imageInputs.length && !fileSections.length && !text.trim()) {
        await transport.replyText(msg.messageId, `没有可处理的内容：${downloadErrors.join("；")}`);
        await mark("replied");
        return;
      }

      // 提出人姓名（可选增强）：查不到（缺 contact 字段权限 / 超时 / 网络）就降级回 open_id，
      // 绝不阻塞消息处理，也不抛错（见 user-name.ts 的口径）。
      // `userNameLookup: false` 时连这一路接口都不打，直接用 open_id（2026-12 用户要求可关）。
      const senderName = userNameLookupEnabled(cfg) ? await resolveUserName(msg.senderOpenId, cfg) : undefined;
      const basePrompt = buildPrompt(msg, text, fileSections, imageInputs, skippedImageCount, modelSupportsImage, downloadErrors, senderName);
      const prompt = buildPromptWithQuote(basePrompt, quoted);
      // 单卡：全程 header；流式参数来自 config/env
      const useStreaming = cfg?.streamingReply !== false;
      // 发到哪里由 resolveCardTarget 统一决定：普通会话平铺，话题群才 reply
      // 话题落点走 topicRootOf（与 conversationKey 同源）：普通群的引用回复不带走 thread，
      // 群类型未知（缺 im:chat）时退回按 thread_id 判
      const route = this.bridgeStore?.getRoute(key) ?? {
        chatId: msg.chatId,
        chatType: msg.chatType,
        lastMessageId: msg.messageId,
        threadMessageId: topicRootOf(msg),
      };
      const card = new ReplyCard(key, resolveCardTarget(route), transport, {
        enabled: useStreaming,
        printFrequencyMs: cfg?.streamPrintFrequencyMs,
        printStep: cfg?.streamPrintStep,
        pushIntervalMs: cfg?.streamPushIntervalMs,
      });
      await card.start();

      let turnSessionId: string | undefined;
      await this.conversations.promptWithImages(
        key,
        prompt,
        imageInputs,
        async (reply) => {
          // 回答回调仍处于本轮串行队列内，离开队列后 /new 或 /resume 可能已切换绑定。
          if (pendingIntake && !turnSessionId) turnSessionId = await this.conversations.getSessionId?.(key);
          await card.completeWithAnswer(reply || "（无内容）");
        },
        card,
        useStreaming ? (delta) => card.append(delta) : undefined,
        cfg?.appId ? {
          appId: cfg.appId, messageId: msg.messageId, senderOpenId: msg.senderOpenId,
          chatId: msg.chatId, chatType: msg.chatType, topic: isTopicMessage(msg),
        } : undefined,
      );
      if (pendingIntake) {
        await sendIntakeCardAfterDraft({
          turnSessionId,
          conversations: this.conversations,
          key,
          transport,
          chatId: msg.chatId,
          messageId: msg.messageId,
          ...(msg.chatType ? { chatType: msg.chatType } : {}),
          // 话题群里草稿卡也要落回当前话题，否则用户在话题详情里看不到
          ...(isTopicMessage(msg) ? { topic: true } : {}),
          pending: pendingIntake,
        });
      }
      await mark("replied");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      debugLog("feishu.handler.error", { messageId: msg.messageId, error: message });
      await mark("failed", message);
      await this.getTransport()?.replyText(msg.messageId, `Pi error: ${message}`);
    } finally {
      // 任何出口都要收尾，否则「收到」表情会一直贴在消息上
      await transport.settleReaction(msg.messageId, outcome);
    }
  }

  /**
   * 斜杠命令总入口（实现已拆到 message-commands.ts，本方法只做透传）。
   * 返回 true 表示已处理（调用方不再把这句交给 LLM）。
   */
  private async handleCommand(msg: FeishuMessage, key: string, text: string) {
    // 2026-12-11 拆到 message-commands.ts（本文件曾 540 行、越过 500 行硬上限）
    return handleFeishuCommand(
      { conversations: this.conversations, getTransport: this.getTransport, hooks: this.hooks },
      msg,
      key,
      text,
    );
  }

}

// 兼容既有调用方（测试与部分卡片仍从本文件导入这两个函数）
export { buildPrompt } from "./message-prompt.ts";
export { provisionGroupsFor } from "./provision-groups.ts";
