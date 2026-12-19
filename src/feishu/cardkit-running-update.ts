/** 流式恢复失败后，仅替换原 CardKit 实体。没有消息发送入口，不能产生第二张运行卡。 */
import { buildCardKitCardJson } from "./card-builder.ts";
import type { CardKitClient } from "./cardkit-client.ts";
import { debugLog } from "./debug.ts";
import { byteLength } from "./progress-note.ts";

type RunningSnapshot = Omit<Parameters<typeof buildCardKitCardJson>[0], "status" | "streaming">;
const MAX_BYTES = 30_000;
const MAX_ATTEMPTS = 3;

/** 只裁预览，正文和步骤原始记录仍用于收尾。保留最新内容，不从半个代理对开始。 */
function tail(text: string | undefined, limit: number) {
  if (!text || text.length <= limit) return text;
  const end = text.slice(-limit).replace(/^[\uDC00-\uDFFF]/, "");
  return `… 仅显示最近内容\n${end}`;
}

function serialize(input: RunningSnapshot): string | undefined {
  const render = (snapshot: RunningSnapshot) => JSON.stringify(buildCardKitCardJson({
    ...snapshot, status: "running", streaming: false,
  }));
  const full = render(input);
  if (byteLength(full) < MAX_BYTES) return full;
  // JSON 转义、中文和表情的字节数都不同，按最终请求里的卡片 JSON 校验。
  for (let limit = 16_384; limit >= 512; limit /= 2) {
    const preview = render({
      ...input,
      body: tail(input.body, limit),
      progress: tail(input.progress, limit / 2),
      subagents: tail(input.subagents, limit),
    });
    if (byteLength(preview) < MAX_BYTES) return preview;
  }
}

export class RunningCardUpdate {
  private confirmed?: string;
  private pending?: string;
  private attempts = 0;

  async push(client: CardKitClient, snapshot: RunningSnapshot): Promise<void> {
    const data = serialize(snapshot);
    if (!data) {
      debugLog("feishu.cardkit.running_oversize", { cardId: client.cardId });
      return;
    }
    if (this.pending !== data) {
      this.pending = data;
      this.attempts = 0;
    }
    // 不创建重试定时器。只有下一次 30 秒刷新才可再试，内容变化后重新计数。
    if (this.confirmed === data || this.attempts >= MAX_ATTEMPTS) return;
    this.attempts++;
    if (await client.updateCard(data, false)) {
      this.confirmed = data;
      this.attempts = 0;
    }
  }
}
