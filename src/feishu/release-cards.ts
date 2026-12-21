/**
 * 版本发布面板卡片：版本列表（看详情 / 发版审查 / 完成）、审查口径勾选、完成确认。
 *
 * 三条约定（02-设计-4.md §2.6）：
 * - 卡片的 value 一律带 `cwd`：卡片回调发生在 daemon 进程里，`process.cwd()` 可能是任意目录，
 *   不带 cwd 就会把版本写到别的工作区去；
 * - 审查口径勾选用 `multi_select_static` + `required: false`：飞书做不到「不勾就禁用提交」，
 *   只能放行提交后由服务端回一句「至少勾选一套审查」（用户 2026-12-02 拍板的「点后拒绝」）；
 * - 完成按钮**不满足条件时不渲染**：判据在服务端算（`canCompleteVersion`），卡片只负责把阻塞项摊开。
 *
 * 三张卡都是 **schema 2.0**（2026-12-10 黄智样要求「点了就在原面板里显示新内容」）：
 * 任务池面板卡是 2.0，只有同 schema 才能 `im.message.patch` 原地换内容；
 * 1.0 内容写到 2.0 卡上会被飞书拒（400 / ErrCode 200830 `schemaV2 card can not change schemaV1`），
 * 1.0 卡里放 2.0 组件（form / multi_select_static）则被客户端降级成「请升级至最新版本客户端」。
 */
import {
  cachedCollectionTasks,
  canCompleteVersion,
  completionBlockers,
  notReleased,
  unassignedSummary,
  type CompletionBlocker,
} from "./release-tasks.ts";
import { REVIEW_KINDS, type ReviewKind } from "./release-review.ts";
import { isTemporaryCollectionName, readCollections, type CollectionRecord } from "./collections.ts";
import { backToPoolRow, buttonRow, panelButton } from "./pool-panel-ui.ts";

/** 版本列表里一屏最多显示多少个版本（超出的用 /version-list 看） */
export const MAX_CARD_VERSION_ROWS = 10;
/** 完成卡片里最多列多少个阻塞项（全列会把卡片撑爆，超出只给数量） */
export const MAX_CARD_BLOCKERS = 10;

export type ReleaseCardAction =
  | { op: "versions"; cwd: string }
  | { op: "review-start"; version: string; kinds: string[]; cwd: string }
  | { op: "complete"; version: string; cwd: string }
  /** 确认卡上的「确认完成」：与「完成版本」（打开确认卡）分开，否则点一下就关无法二次确认 */
  | { op: "complete-confirm"; version: string; cwd: string };

/** 卡片提交回调的 value 解析：非法一律 undefined（陌生人构造的 value 不能把命令带偏） */
export function parseReleaseActionValue(value: unknown): ReleaseCardAction | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const op = typeof raw.op === "string" ? raw.op : "";
  const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
  if (!cwd) return undefined;
  if (op === "versions") return { op: "versions", cwd };
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!version) return undefined;
  if (op === "complete") return { op: "complete", version, cwd };
  if (op === "complete-confirm") return { op: "complete-confirm", version, cwd };
  if (op === "review-start") {
    const rawKinds = Array.isArray(raw.kinds) ? raw.kinds : [];
    const kinds = rawKinds.filter((k): k is ReviewKind => REVIEW_KINDS.some((def) => def.kind === k));
    return { op: "review-start", version, kinds: [...new Set(kinds)], cwd };
  }
  return undefined;
}

function plain(text: string): object {
  return { tag: "plain_text", content: text };
}


export type VersionRow = {
  /** 现在行 = 一个任务集（含预置「临时任务集」），不再只认版本号形态的集名 */
  record: CollectionRecord;
  /** 该任务集自己的成员数（含已发生产）。集口径：只看 `manifest.collection` 精确相等，
   * 不再按「版本号归一」合并 —— `v1.3.6` 与 `1.3.6` 是两个不同的集（黄智样 2026-12-10 指定）。 */
  total: number;
  /** 该任务集里还没发生产的条数 */
  pending: number;
  /** 与 `canCompleteVersion` 同口径：空版本也算不能完成 */
  canComplete: boolean;
  /** 阻塞清单（版本内未发生产 + 全局未归属待发布） */
  blockers: CompletionBlocker[];
};

/**
 * 从池根算出面板要显示的行：看的是**任务集清单**，不是旧的 `版本.json`。
 *
 * 2026-12-10 黄智样：发版审查与完成版本都要支持「临时任务集」。读 `版本.json` 的话
 * 临时任务集根本不在列表里，用户永远点不进去。已关闭的集不再显示按钮，但保留在列表里 ——
 * 用户要知道「这个集关过了、谁关的」。
 *
 * 判据必须用 `canCompleteVersion`：只数 `pending` 会把「未归属却停在待发布」的需求
 * 和「空集」都放过去，用户点了才知道不行。
 */
export function buildVersionRows(poolRoot: string): VersionRow[] {
  // 临时任务集专供 hotfix 发版，不在普通版本发版面板出现（普通版本任务集照常显示）
  return readCollections(poolRoot)
    .filter((record) => !isTemporaryCollectionName(record.name))
    .map((record) => {
    const check = canCompleteVersion(poolRoot, record.name);
    // 行上的两个数字取**该集自己的成员**：版本口径会把 `v1.3.6` 与 `1.3.6` 归一后合并计数，
    // 两个集显示同一个 22 条（现网 669 条里 27 条有 collection、0 条有 version），
    // 用户看不出某个集到底装了哪些需求（黄智样 2026-12-10 拍板）。
    const members = cachedCollectionTasks(poolRoot, record.name);
    return {
      record,
      total: members.tasks.length,
      pending: notReleased(members).length,
      canComplete: check.ok,
      blockers: completionBlockers(poolRoot, record.name),
    };
  });
}

/**
 * 面板顶部那行「未归属 N 条」：按阶段分组，只统计未上线阶段（已发生产不算缺口）。
 *
 * 必须用全局口径 `unassignedSummary`：`row.blockers` 里的 unassigned 是「不属于这个版本」
 * （含别的版本的），逐行累加会把同一条需求数成 N 遍。
 */
export function formatUnassignedLine(poolRoot: string): string {
  const { total, counts } = unassignedSummary(poolRoot);
  if (total === 0) return "";
  const detail = Object.entries(counts)
    .map(([stage, n]) => `${stage} ${n}`)
    .join(" / ");
  return `\n有 ${total} 条需求没归属任何版本（${detail}），其中「待发布」的会阻塞版本完成。`;
}

/** 版本列表卡：每个版本一行说明 + 「发版审查」「完成」两个按钮（已关闭的只读） */
export function buildVersionsCard(input: { rows: VersionRow[]; cwd: string; poolRoot: string }): object {
  const rows = input.rows.slice(0, MAX_CARD_VERSION_ROWS);
  const more =
    input.rows.length > MAX_CARD_VERSION_ROWS
      ? `\n\n仅列出前 ${MAX_CARD_VERSION_ROWS} 个版本（共 ${input.rows.length} 个），其余用 /version-list 查看。`
      : "";
  const elements: object[] = [
    {
      tag: "markdown",
      content: `点「发版审查」选审查口径；点「完成版本」会先列出还没上线的需求，全部发生产后才能确认完成。临时任务集走 hotfix 发版，不在此面板。${formatUnassignedLine(input.poolRoot)}${more}`,
    },
    { tag: "hr" },
  ];
  for (const row of rows) {
    const closed = row.record.state === "已关闭";
    const head = `**${row.record.name}** · ${row.record.state}`;
    const detail = closed
      ? `${head}\n关闭于 ${formatDate(row.record.closed_at)}${row.record.closed_by_name ? `（${row.record.closed_by_name}）` : ""}`
      : `${head}\n需求 ${row.total} 条，其中 ${row.pending} 条还没上线`;
    elements.push({ tag: "markdown", content: detail });
    if (!closed) {
      // 「完成版本」一律渲染：不渲染的话用户永远看不到「哪些需求还没上线、卡在哪个阶段」，
      // 真正的二次确认在 `buildCompleteCard`（不满足条件时只有阻塞清单，没有确认按钮）。
      elements.push(
        buttonRow([
          panelButton("发版审查", { op: "review-start-card", version: row.record.name, cwd: input.cwd }),
          panelButton(
            "完成版本",
            { op: "complete", version: row.record.name, cwd: input.cwd },
            row.canComplete ? "primary" : "default",
          ),
        ]),
      );
    }
    elements.push({ tag: "hr" });
  }
  // 这张卡会把任务池面板整张替换掉（回调响应换卡），必须留一条回面板的路
  elements.push(backToPoolRow(input.cwd));
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: "blue", title: plain("版本发布面板") },
    body: { elements },
  };
}

/** 勾选卡提交按钮的固定 name：2.0 卡片表单提交时 behaviors 里的 value 可能被客户端整块丢掉，
 * 只能靠 name 认回「这是发版审查的提交」（与 arg-form 第二条防线同思路）。 */
export const REVIEW_SUBMIT_BUTTON_NAME = "review_start_submit";

/**
 * 审查口径勾选卡：七套固定口径，勾哪些跑哪些（一套都不勾也能提交，服务端会拒并提示）。
 *
 * 必须是 **schema 2.0**：`multi_select_static` 与 `form` 都是 2.0 组件，放进 1.0 卡里
 * 飞书不报错但客户端只显示「请升级至最新版本客户端，以查看内容」（2026-12-10 实测：
 * 点「发版审查」后卡片变空白，用户以为没反应）。
 */
export function buildReviewPickCard(input: { version: string; cwd: string }): object {
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: "blue", title: plain(`发版审查 · ${input.version}`) },
    body: {
      elements: [
        {
          tag: "markdown",
          content:
            "勾选要跑的审查口径（可多选）：每套各建一个群，群名 = 版本名称-审查名称，跑完直接 @所有人 在群里发结论。\n" +
            "审查只读，不会阻断版本完成。",
        },
        { tag: "hr" },
        {
          tag: "form",
          name: "review_start_form",
          elements: [
            {
              tag: "multi_select_static",
              name: "kinds",
              placeholder: plain("选择审查口径"),
              // required:false 是刻意的：飞书没有「不勾就禁用按钮」，只能提交后由服务端拒绝并说清原因
              required: false,
              options: REVIEW_KINDS.map((def) => ({ text: plain(def.name), value: def.kind })),
            },
            {
              tag: "button",
              name: REVIEW_SUBMIT_BUTTON_NAME,
              type: "primary",
              text: plain("开始审查"),
              action_type: "form_submit",
              // 2.0 卡的 form 提交按钮：回传值必须写在 behaviors 里，顶层 value 会被丢掉
              form_action_type: "submit",
              behaviors: [
                { type: "callback", value: { op: "review-start", version: input.version, cwd: input.cwd } },
              ],
            },
          ],
        },
        // 勾选卡同样是把面板换掉的二级卡，不能让人卡在这里回不去
        backToPoolRow(input.cwd),
      ],
    },
  };
}

/**
 * 从已发出的勾选卡 JSON 里解析回版本名：behaviors 被丢失时的最后一道兜底。
 * 只认自己那张卡的标题（`发版审查 · <版本>`），解不出就返回 undefined，绝不猜。
 */
export function parseReviewPickCardVersion(content: string | undefined): string | undefined {
  if (!content) return undefined;
  try {
    const parsed = JSON.parse(content) as unknown;
    const card = (parsed as { card?: unknown }).card ?? parsed;
    // 两种形态都要认：
    // ① `card_msg_content_type=user_card_content` 拿到的完整 2.0 卡 → header.title.content；
    // ② 不带该参数时飞书降级成的 1.0 视图 → 顶层 title（元素只到「请升级至最新版本客户端」）。
    const headerTitle = (card as { header?: { title?: { content?: unknown } } }).header?.title?.content;
    const title = typeof headerTitle === "string" ? headerTitle : (card as { title?: unknown }).title;
    if (typeof title !== "string") return undefined;
    const matched = /^发版审查\s*·\s*(.+)$/.exec(title.trim());
    const version = matched?.[1]?.trim();
    return version ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 完成版本确认卡：canComplete 时给确认按钮，否则把阻塞项列清楚。
 * blockers 为空且 canComplete=false 只可能是「版本内 0 条需求」，提示用 /version-complete --force。
 */
export function buildCompleteCard(input: {
  version: string;
  cwd: string;
  total: number;
  canComplete: boolean;
  /** 阻塞清单：`unassigned=true` 的条目会标出「未归属任何版本」 */
  blockers: CompletionBlocker[];
}): object {
  const elements: object[] = [];
  if (input.canComplete) {
    elements.push({
      tag: "markdown",
      content: `版本内 ${input.total} 条需求已全部发生产。\n完成后版本状态变为「已关闭」，并 @所有人 播报到运营群。`,
    });
    elements.push(
      buttonRow([panelButton("确认完成", { op: "complete-confirm", version: input.version, cwd: input.cwd }, "primary")]),
    );
  } else if (input.blockers.length === 0) {
    elements.push({
      tag: "markdown",
      content: "版本内没有需求，不能直接完成。确需关闭请用 `/version-complete <版本> --force` 并在命令里说明原因。",
    });
  } else {
    const lines = ["还不能完成，以下需求尚未发生产："];
    const all = input.blockers.slice(0, MAX_CARD_BLOCKERS);
    for (const item of all) {
      const where = item.unassigned ? "待发布但未归属任何版本" : `当前 ${item.task.stage}`;
      lines.push(`• ${item.task.name}（${item.task.id}）· ${where}`);
    }
    const rest = input.blockers.length - all.length;
    if (rest > 0) lines.push(`…另有 ${rest} 条，用 /version-list 查看全部。`);
    lines.push("等它们都变成「已发生产」再回来点完成。");
    elements.push({ tag: "markdown", content: lines.join("\n") });
  }
  elements.push(backToPoolRow(input.cwd));
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: input.canComplete ? "green" : "orange",
      title: plain(`完成版本 · ${input.version}`),
    },
    body: { elements },
  };
}

function formatDate(raw?: string): string {
  if (!raw) return "未记录时间";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 版本列表卡上「发版审查」按钮的 value：点它先出勾选卡（op=review-start-card 由 card-actions 就地替换） */
export function isReviewStartCardValue(value: unknown): value is { op: "review-start-card"; version: string; cwd: string } {
  if (!value || typeof value !== "object") return false;
  const raw = value as Record<string, unknown>;
  return raw.op === "review-start-card" && typeof raw.version === "string" && typeof raw.cwd === "string";
}
