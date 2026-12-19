/** Pi SDK 版本适配与原始消息解析，不持有会话状态。 */
import * as PiSdk from "@earendil-works/pi-coding-agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { FeishuBridgeRuntime } from "../../feishu/bridge-runtime.ts";
import type { RuntimeModel } from "../../feishu/runtime.ts";

export type ModelRuntimeAdapter = {
  getModel(provider: string, id: string): any;
  hasConfiguredAuth(model: any): boolean;
  getAvailable(): Promise<any[]>;
  sessionOptions: Record<string, unknown>;
};

/**
 * Pi changed its model-session API between releases. Keep the bridge usable
 * with both the AuthStorage/ModelRegistry API and the newer ModelRuntime API.
 */
export async function createModelRuntimeAdapter(): Promise<ModelRuntimeAdapter> {
  const sdk = PiSdk as any;
  if (typeof sdk.ModelRuntime?.create === "function") {
    const runtime = await sdk.ModelRuntime.create();
    return {
      getModel: (provider, id) => runtime.getModel(provider, id),
      hasConfiguredAuth: (model) => runtime.hasConfiguredAuth(model.provider),
      getAvailable: async () => [...await runtime.getAvailable()],
      sessionOptions: { modelRuntime: runtime },
    };
  }

  if (typeof sdk.AuthStorage?.create === "function" && typeof sdk.ModelRegistry?.create === "function") {
    const authStorage = sdk.AuthStorage.create();
    const modelRegistry = sdk.ModelRegistry.create(authStorage);
    return {
      getModel: (provider, id) => modelRegistry.find(provider, id),
      hasConfiguredAuth: (model) => modelRegistry.hasConfiguredAuth(model),
      getAvailable: async () => [...await modelRegistry.getAvailable()],
      sessionOptions: { authStorage, modelRegistry },
    };
  }

  throw new Error("当前 Pi 版本不支持创建飞书会话所需的模型运行时。");
}

/** 从 Pi AgentSession 事件中提取 assistant 最终可见文本增量 */
export function extractAssistantTextDelta(event: any): string | undefined {
  if (!event || typeof event !== "object") return undefined;
  // 标准：message_update + assistantMessageEvent.text_delta
  if (event.type === "message_update") {
    const ame = event.assistantMessageEvent;
    if (ame?.type === "text_delta" && typeof ame.delta === "string" && ame.delta) {
      return ame.delta;
    }
    // 兼容：delta 挂在 event 上
    if (typeof event.delta === "string" && event.delta) return event.delta;
  }
  // 兼容：顶层 text_delta
  if (event.type === "text_delta" && typeof event.delta === "string" && event.delta) {
    return event.delta;
  }
  return undefined;
}

export function extractLastAssistantText(session: AgentSession): string {
  const messages = [...(session.messages || [])].reverse();
  for (const msg of messages as any[]) {
    if (msg.role !== "assistant") continue;
    const content = msg.content;
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
      return content
        .map((p) => p?.type === "text" ? p.text : "")
        .join("")
        .trim();
    }
  }
  return "";
}

/** 把 Pi 原生模型对象转换成平台无关的 RuntimeModel（禁止原生对象泄漏到飞书层）。 */
export function toRuntimeModel(model: any): RuntimeModel {
  const input = Array.isArray(model?.input) ? model.input : [];
  return {
    provider: String(model?.provider ?? ""),
    id: String(model?.id ?? ""),
    name: typeof model?.name === "string" ? model.name : undefined,
    supportsImage: input.includes("image"),
  };
}

/**
 * 把 Pi 的 message_end 事件解析成平台无关的桥接事件（Pi 内部任务回传）。
 * 原 ConversationManager.handleMessageEnd 的等价逻辑。
 */
export function handlePiMessageEnd(
  bridge: FeishuBridgeRuntime | undefined,
  sessionId: string | undefined,
  sessionKey: string | undefined,
  message: any,
) {
  if (!bridge || !sessionId || !message) return;

  if (message.role === "toolResult" && message.toolName === "schedule_prompt") {
    const details = message.details || {};
    if (details.action !== "add") return;
    const rawJobs = Array.isArray(details.jobs) ? details.jobs : [];
    const jobs: Array<{ id: string; name?: string }> = [];
    for (const job of rawJobs) {
      if (!job?.id) continue;
      jobs.push({
        id: String(job.id),
        name: typeof job.name === "string" ? job.name : undefined,
      });
    }
    if (jobs.length) {
      bridge.handleJobEvent({ kind: "created", sessionId, sessionKey, jobs });
    }
    return;
  }

  if (message.role === "custom" && message.customType === "scheduled_prompt") {
    const details = message.details || {};
    const jobId = typeof details.jobId === "string" ? details.jobId : "";
    if (!jobId) return;

    if (details.mode === "subagent_done" && typeof details.output === "string") {
      bridge.handleJobEvent({
        kind: "done",
        sessionId,
        jobId,
        text: details.output,
        dedupeKey: `subagent_done:${jobId}:${message.id || details.output}`,
      });
      return;
    }

    if (details.mode === "subagent_error" && typeof details.error === "string") {
      bridge.handleJobEvent({
        kind: "error",
        sessionId,
        jobId,
        error: details.error,
        dedupeKey: `subagent_error:${jobId}:${message.id || details.error}`,
      });
      return;
    }

    bridge.handleJobEvent({ kind: "marker", sessionId, jobId });
    return;
  }

  if (message.role === "assistant") {
    const text = extractMessageText(message);
    bridge.handleJobEvent({
      kind: "output",
      sessionId,
      text,
      messageId: message.id,
      timestamp: message.timestamp,
    });
  }
}

function extractMessageText(message: any) {
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => part?.type === "text" ? part.text : "")
    .join("")
    .trim();
}
