/**
 * 回复卡的流式配置解析（纯函数，无 IO 之外的状态）。
 *
 * 从 reply-card.ts 抽出来的一层：这里只回答「卡片该怎么发」，
 * reply-card.ts 只负责「按这套参数把卡片编排出去」。
 *
 * 取值优先级：调用方显式 override > 环境变量 > runtime 配置 > 内置默认。
 * 这里只解析流式参数；慢调用展示不受配置影响。
 */
import { loadConfig, runtimeEnv } from "./config.ts";
import { cardUpdateInterval } from "./card-update-policy.ts";

export type ReplyCardStreamOptions = {
  enabled?: boolean;
  /** CardKit 客户端打印间隔 ms（默认 50） */
  printFrequencyMs?: number;
  /** CardKit 每次打印字符数（默认 1） */
  printStep?: number;
  /** 运行中正文、人数与进度的合并推送间隔，默认且最短 30 秒（单位 ms） */
  pushIntervalMs?: number;
};

export function resolveStreamOptions(override?: ReplyCardStreamOptions) {
  const cfg = loadConfig();
  return {
    enabled: override?.enabled ?? cfg?.streamingReply !== false,
    printFrequencyMs: Math.max(
      20,
      override?.printFrequencyMs
        ?? parseEnvInt("FEISHU_STREAM_PRINT_FREQUENCY_MS")
        ?? cfg?.streamPrintFrequencyMs
        ?? 50,
    ),
    printStep: Math.max(
      1,
      override?.printStep
        ?? parseEnvInt("FEISHU_STREAM_PRINT_STEP")
        ?? cfg?.streamPrintStep
        ?? 1,
    ),
    pushIntervalMs: cardUpdateInterval(
      override?.pushIntervalMs
        ?? parseEnvInt("FEISHU_STREAM_PUSH_INTERVAL_MS")
        ?? cfg?.streamPushIntervalMs,
    ),
  };
}

function parseEnvInt(name: string): number | undefined {
  const v = runtimeEnv(name)?.trim();
  if (!v) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : undefined;
}
