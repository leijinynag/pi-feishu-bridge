/** 首发、暂停和终态直达；运行中的同卡更新合并成一轮。 */
export const CARD_UPDATE_INTERVAL_MS = 30_000;

/** 运行中过程视窗只更新 progress 元件，独立节流，避免拖快正文/人数整卡刷新。 */
export const LIVE_PROGRESS_REFRESH_MS = 1_000;

/** 兼容旧的毫秒级配置。超出 Node 定时器范围会被当作 1ms，不能直接传给 setInterval。 */
export function cardUpdateInterval(value?: number): number {
  return Number.isSafeInteger(value) && value >= CARD_UPDATE_INTERVAL_MS && value <= 2_147_483_647
    ? value : CARD_UPDATE_INTERVAL_MS;
}

/** 等待在途更新后才能收尾，每条飞书写请求都要有上限。 */
export const CARD_REQUEST_TIMEOUT_MS = 10_000;

export type CardWriteResult = "ok" | "expired" | "failed";

/** HTTP 200 也可能是业务拒绝。只有流式关闭/超时值得重开，不用序号错和限流触发续流。 */
export function cardWriteResult(response: Response, code?: number): CardWriteResult {
  if (code === 300309 || code === 200850) return "expired";
  return response.ok && code === 0 ? "ok" : "failed";
}
