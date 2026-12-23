/**
 * 发版审查执行器：逐套跑「版本 × 审查口径」的提示词 → 结论汇总成一条发到开发通知群。
 *
 * 2026-12-11 黄智样定：**不再建群**。原先每套各建一个群并在群里 @所有人 发结论，
 * 现在七套结论汇总成一条 webhook 文本发到开发通知群，过程卡片留在发起会话里（谁点的谁看）。
 *
 * 四条硬约束（02-设计-4.md §2.5 的口径不变）：
 * - **逐套串行**：七套并发会把同一个工作区的会话挤爆（一条会话同时只跑一轮），而且失败时说不清是谁挂了；
 * - **单套 20 分钟超时**：不设超时，一套卡死会让后面六套永远不开始，用户还以为「在跑」；
 * - **跑不出结论也要进汇总**：失败沉默比失败更糟，汇总里必须写清「这套没跑成，原因是 X」；
 * - **只读**：审查只读知识库与代码，绝不写需求目录。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { debugLog } from "./debug.ts";
import { mainRepoRootForPool } from "./pool-workspace.ts";
import { buildReviewSummaryText } from "./dev-notify.ts";
import { buildReviewMarkdown, reviewMarkdownFileName } from "./dev-notify-file.ts";
import type { ReplyCard } from "./reply-card.ts";
import { ReplyCard as ReplyCardCtor } from "./reply-card.ts";
import { buildReviewPrompt, findReviewKind, type ReviewKind } from "./release-review.ts";
import { patchReviewGroupState, readReviewGroups } from "./release-review-store.ts";
import { pendingNeeds, versionTasks, type ReleaseTask } from "./release-tasks.ts";
import type { ConversationRuntime } from "./runtime.ts";
import type { FeishuTransport } from "./transport.ts";

/**
 * 汇总出口的载荷：三份形态一次给全，出口自己选
 * （生产 = 优先 .md 文件，失败回退 webhook 文本；单测 = 假函数）。
 */
export type ReviewNotifyPayload = {
  /** 纯文本摘要（webhook 兜底用，已压短） */
  text: string;
  /** 完整 markdown 报告（发文件用，不截断） */
  markdown: string;
  /** 文件名（`.md`） */
  fileName: string;
};

export type ReviewNotify = (payload: ReviewNotifyPayload) => Promise<{ ok: boolean; error?: string }>;

/** 一轮审查跑完后的汇总文案（发起回执与最终汇总都用它，口径只写一处） */
export function formatReviewSuiteReply(suite: ReviewSuiteResult): string {
  if (suite.error) return suite.error;
  const lines = [`版本 ${suite.version} 审查已跑完（${suite.needs.length} 个待发布需求）：`];
  for (const item of suite.results) {
    lines.push(`${item.ok ? "✅" : "⚠️"} ${item.kindName}${item.ok ? "" : `：${item.error ?? "没跑成"}`}`);
  }
  if (suite.notify) {
    lines.push(
      suite.notify.ok
        ? "汇总已发到【开发通知群】。"
        : `⚠️ 汇总没发进开发通知群：${suite.notify.error ?? "未知原因"}（上面就是全部结果）`,
    );
  } else {
    lines.push("（本次没有汇总通知出口，上面就是全部结果）");
  }
  return lines.join("\n");
}

/** 单套审查的最长执行时间（20 分钟）：超时按失败处理并继续下一套 */
export const REVIEW_TIMEOUT_MS = 20 * 60 * 1000;
/** 上一轮 running 超过这么久仍无活动，判定为僵尸（进程被杀/重启），允许开新一轮 */
export const REVIEW_STALE_MS = 15 * 60 * 1000;

/** 池根 → 工作区根（`<cwd>/知识库/需求池` 去掉两层），用于断言会话读的是同一个仓 */
function workspaceOf(poolRoot: string): string | undefined {
  const mainRoot = mainRepoRootForPool(poolRoot);
  if (mainRoot) return mainRoot;
  const parts = poolRoot.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 3) return undefined;
  return poolRoot.replace(/[\\/]知识库[\\/]需求池[\\/]?$/, "");
}

/** 会话绑路由所需的最小接口（prod 用 bridge store，单测可省） */
export type ScheduledRouteBinder = {
  bindScheduledRoute(key: string, target: { chatId: string; threadMessageId?: string }): void;
};

export type ReviewRunResult = {
  kind: ReviewKind | string;
  kindName: string;
  ok: boolean;
  /** 审查会话落在哪个会话（不建群后 = 发起审查的那个会话） */
  chatId?: string;
  round?: number;
  /** 这套为什么没跑成（汇总里也有一份，这里给调用方做二次汇总用） */
  error?: string;
  /** 模型给出的完整结论（成功才有） */
  answer?: string;
};

export type ReviewSuiteResult = {
  version: string;
  needs: ReleaseTask[];
  results: ReviewRunResult[];
  /** 一套都没跑（例如版本内没有待发布需求）时给用户的整体说明 */
  error?: string;
  /** 汇总消息的发送结果（没传 notify 时没有这个字段） */
  notify?: { ok: boolean; error?: string };
};

/** 审查会话 key：版本 × 口径 × 轮次，每轮全新会话，避免上一轮上下文污染结论 */
export function reviewSessionKey(version: string, kind: string, round: number): string {
  return `review:${version}:${kind}:${round}`;
}

/**
 * 跑一轮审查。
 *
 * @param input.kinds 用户勾选的口径（顺序即执行顺序）
 * @param input.reportChatId 发起审查的会话：流式卡片与路由都挂在这里（不建群了，没有别的群可用）
 * @param input.notify 汇总消息出口；不传就只把结论放回 results（单测与「没配 webhook」时）
 * @param input.conversations 不传则不跑模型（单测与「桥接没连上 pi」时的降级）
 */
export async function runVersionReview(input: {
  transport: FeishuTransport;
  poolRoot: string;
  version: string;
  kinds: string[];
  reportChatId: string;
  conversations?: ConversationRuntime;
  bridgeStore?: ScheduledRouteBinder;
  notify?: ReviewNotify;
  timeoutMs?: number;
  now?: () => Date;
  /** 关掉卡片（单测用）：默认每套在发起会话里开一张流式卡片 */
  useCard?: boolean;
}): Promise<ReviewSuiteResult> {
  const now = input.now ?? (() => new Date());
  const result = versionTasks(input.poolRoot, input.version);
  const needs = pendingNeeds(result);
  if (needs.length === 0) {
    return {
      version: input.version,
      needs,
      results: [],
      error: `版本 ${input.version} 没有「待发布」的需求，无需审查。`,
    };
  }

  const results: ReviewRunResult[] = [];
  const store = readReviewGroups(input.poolRoot);
  const chatId = input.reportChatId;
  for (const rawKind of input.kinds) {
    const def = findReviewKind(rawKind);
    if (!def) continue;
    const kindName = def.name;
    const prev = store[input.version]?.[def.kind];
    const round = (prev?.rounds ?? 0) + 1;
    // 僵尸判定：上一轮 running 但早就没动静（进程重启/被杀），不判僵尸会永远卡在「正在跑」
    if (prev?.status === "running" && prev.started_at) {
      const age = now().getTime() - new Date(prev.started_at).getTime();
      if (age < REVIEW_STALE_MS) {
        results.push({
          kind: def.kind,
          kindName,
          ok: false,
          chatId,
          round: prev.rounds,
          error: `上一轮还在跑（开始于 ${prev.started_at}），等它结束或 15 分钟后再试。`,
        });
        continue;
      }
      debugLog("feishu.release.review_stale", { version: input.version, kind: def.kind, age });
    }

    // chat_id 落发起会话：不建群了，这个字段只用来标「这一轮是谁发起的」，下一轮不再复用它建群
    patchReviewGroupState(input.poolRoot, input.version, def.kind, {
      chat_id: chatId,
      rounds: round,
      status: "running",
      started_at: now().toISOString(),
      last_error: undefined,
    });

    let answer = "";
    let failure: string | undefined;
    if (!input.conversations) {
      failure = "桥接没有可用的会话运行时，无法执行审查。";
    } else {
      const key = reviewSessionKey(input.version, def.kind, round);
      const timeoutMs = input.timeoutMs ?? REVIEW_TIMEOUT_MS;
      let card: ReplyCard | undefined;
      let timerId: ReturnType<typeof setTimeout> | undefined;
      try {
        // 绑路由失败 = 回复会掉进默认会话（人看不到），宁愿这套直接判失败也不许静默跑
        if (input.bridgeStore) {
          try {
            input.bridgeStore.bindScheduledRoute(key, { chatId });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`审查会话没有绑定到会话 ${chatId}：${message}`);
          }
        }
        // 会话实际工作区必须就是本池所在的工作区，否则读的是别的仓的代码/知识库
        const runtime = input.conversations as ConversationRuntime & {
          getWorkspace?: (key: string) => string | undefined;
        };
        const expectedRoot = workspaceOf(input.poolRoot);
        const actualRoot = runtime.getWorkspace?.(key);
        if (expectedRoot && actualRoot && actualRoot !== expectedRoot) {
          patchReviewGroupState(input.poolRoot, input.version, def.kind, {
            chat_id: chatId,
            rounds: round,
            status: "failed",
            last_run_at: now().toISOString(),
            last_error: `会话工作区不一致：${actualRoot} ≠ ${expectedRoot}`,
          });
          results.push({
            kind: def.kind,
            kindName,
            ok: false,
            chatId,
            round,
            error: `审查会话跑在 ${actualRoot}，不是 ${expectedRoot}，结论不可信，已中止。`,
          });
          continue;
        }
        if (input.useCard !== false) {
          card = new ReplyCardCtor(key, { chatId }, input.transport);
          card.setTitle(`🔍 ${def.name} · ${input.version}`);
          await card.start();
        }
        const run = (async () => {
          await input.conversations!.newConversation(key, async () => {});
          await input.conversations!.promptWithImages(
            key,
            buildReviewPrompt({ poolRoot: input.poolRoot, version: input.version, def, needs }),
            [],
            async (reply) => {
              answer = reply || "";
              if (card) await card.completeWithAnswer(answer || "（本轮没有输出）");
            },
            card,
            (delta) => card?.append(delta),
          );
        })();
        // 单套超时：不设超时会让后面几套永远不开始，用户还以为是「在跑」
        const timeout = new Promise<never>((_, reject) => {
          timerId = setTimeout(
            () => reject(new Error(`超过 ${Math.round(timeoutMs / 60000)} 分钟没跑完`)),
            timeoutMs,
          );
        });
        await Promise.race([run, timeout]);
        if (!answer.trim()) failure = "模型没有返回结论。";
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      } finally {
        if (timerId) clearTimeout(timerId);
      }
    }

    patchReviewGroupState(input.poolRoot, input.version, def.kind, {
      chat_id: chatId,
      rounds: round,
      status: failure ? "failed" : "done",
      last_run_at: now().toISOString(),
      last_error: failure ?? undefined,
    });
    debugLog("feishu.release.review_round", {
      version: input.version,
      kind: def.kind,
      round,
      ok: !failure,
    });
    results.push({ kind: def.kind, kindName, ok: !failure, chatId, round, error: failure, answer });
  }

  // 七套跑完统一汇总一条：不再逐套往群里刷消息（2026-12-11 决定）
  let notify: ReviewSuiteResult["notify"];
  if (input.notify) {
    const answers: Record<string, string> = {};
    for (const item of results) if (item.answer) answers[item.kind] = item.answer;
    const text = buildReviewSummaryText({
      version: input.version,
      needCount: needs.length,
      results,
      answers,
      now: now(),
    });
    const at = now();
    const payload: ReviewNotifyPayload = {
      text,
      markdown: buildReviewMarkdown({ version: input.version, needCount: needs.length, results, at }),
      fileName: reviewMarkdownFileName(input.version, at),
    };
    const sent = await input.notify(payload);
    notify = sent.ok ? { ok: true } : { ok: false, error: sent.error };
    if (!sent.ok) debugLog("feishu.release.review_notify_failed", { version: input.version, error: sent.error });
  }

  return { version: input.version, needs, results, notify };
}
