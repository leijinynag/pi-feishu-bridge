/** 飞书会话的工具注入、选择题临界区和本轮运行记录。 */
import { Type } from "typebox";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { debugLog } from "../../feishu/debug.ts";
import { isNoticeStage, type NoticeStage } from "../../feishu/stage-notice.ts";
import type { ReplyCardSink } from "../../feishu/reply-card.ts";
import type { ReplyActivity } from "./reply-activity.ts";
import {
  buildAskCard,
  cancelAskBySession,
  failAsk,
  listPendingAsks,
  registerAsk,
  setAskCardMessage,
  type AskHistoryEntry,
  type AskOutcome,
  type AskQuestion,
} from "../../feishu/ask.ts";
import {
  formatApprovalOutcome,
  formatSubmitOutcome,
  type LearnApprovalResult,
  type LearnApprovalSubmitResult,
} from "../../feishu/learn-approval.ts";

export type ActiveRun = {
  /** 发起该轮的会话 key（话题 / 群 / 私聊）；跨 key 抢占时用来判断是不是同一个轮次 */
  key: string;
  session: AgentSession;
  runId?: string;
  stopped: boolean;
  status?: ReplyCardSink;
  activity?: ReplyActivity;
  /** 当前轮流式回调（由 promptWithImages 设置） */
  onDelta?: (delta: string) => void;
  /** 正在等 feishu_ask 作答：硬超时要顺延，不能把等待时间算成模型超时 */
  pausedForAsk?: boolean;
  /** 本轮已经答过的旧问题，附到下一张选择题卡顶部 */
  askHistory: AskHistoryEntry[];
};

export class PiSessionTools {
  protected readonly activeRuns = new Map<string, ActiveRun>();
  /**
   * 按 sessionId 登记同一批轮次：话题 / 群 / 私聊可能指向同一个 Pi 会话，
   * 只按 key 找会漏掉「旧轮是从另一个话题里跑起来的」这种情况。
   */
  protected readonly activeRunsBySession = new Map<string, ActiveRun>();
  /**
   * 发送「选择题」卡片的能力，由适配器注入（需要 transport，Runtime 层不直接碰飞书连接）。
   * 参数是当前会话 key 与卡片 JSON；返回卡片消息 ID（拿不到就不返回），
   * 超时后要用它原地刷新同一张卡。
   */
  private askSender?: (key: string, card: object) => Promise<string | undefined>;
  /** 原地刷新提问卡片的能力（patch 同一条消息），由适配器注入 */
  private askCardUpdater?: (messageId: string, card: object) => Promise<void>;
  /**
   * 【只提交】「进化审批」的能力，由适配器注入（需要飞书连接与审批配置，Runtime 层不直接碰）。
   * 传当前会话 key 与候选点正文，**立即**返回实例号，不等审批人。
   */
  private learnApprovalSubmitter?: (key: string, body: string) => Promise<LearnApprovalSubmitResult>;
  /**
   * 【只查询】按实例号查一次审批状态，由适配器注入。
   * 与提交拆开的原因：审批人要多久才点没有上限，提交后不能把整轮对话挂在等待上；
   * 超时/中断后靠这个能力拿同一个实例号续查，而不是重发一张单。
   */
  private learnApprovalQuerier?: (key: string, instanceCode: string) => Promise<LearnApprovalResult>;
  /**
   * 【只发送】阶段「提前 @」的能力，由适配器注入（需要飞书群连接，Runtime 层不直接碰）。
   * 返回 `{ok, message}`：ok=false 时 message 就是不能发的理由（没群 / 已 @ 过 / 找不到需求）。
   */
  private stageNoticeSender?: (
    key: string,
    needId: string,
    stage: NoticeStage,
    note?: string,
  ) => Promise<{ ok: boolean; message: string }>;
  /** 由适配器注入卡片发送器（飞书连接就绪后调用） */
  setAskSender(sender: (key: string, card: object) => Promise<string | undefined>) {
    this.askSender = sender;
  }

  /**
   * 由适配器注入「阶段提前 @」发送器（飞书连接就绪后调用）。
   * 与轮询播报分工：轮询负责「已经进阶段了」的通知；这个负责「分析完成 / 开发完成那一刻」提前 @。
   */
  setStageNoticeSender(
    sender: (key: string, needId: string, stage: NoticeStage, note?: string) => Promise<{ ok: boolean; message: string }>,
  ) {
    this.stageNoticeSender = sender;
  }

  /** 由适配器注入进化审批【提交器】（飞书连接就绪后调用）：只建单，不等结果 */
  setLearnApprovalSubmitter(
    submitter: (key: string, body: string) => Promise<LearnApprovalSubmitResult>,
  ) {
    this.learnApprovalSubmitter = submitter;
  }

  /** 由适配器注入进化审批【查询器】（飞书连接就绪后调用）：按实例号查一次状态 */
  setLearnApprovalQuerier(querier: (key: string, instanceCode: string) => Promise<LearnApprovalResult>) {
    this.learnApprovalQuerier = querier;
  }

  /** 由适配器注入卡片更新器：超时后把卡片刷成「已超时」用 */
  setAskCardUpdater(updater: (messageId: string, card: object) => Promise<void>) {
    this.askCardUpdater = updater;
  }

  /**
   * 取消某会话里挂着的选择题，并把那张卡片刷成「提问已结束」。
   * 返回被取消的条数（供日志/测试断言）。
   */
  protected async cancelPendingAsk(key: string, reason: string): Promise<number> {
    const canceled = cancelAskBySession(key);
    if (!canceled.length) return 0;
    debugLog("feishu.ask.canceled", { key, reason, count: canceled.length });
    const updater = this.askCardUpdater;
    if (updater) {
      for (const record of canceled) {
        if (!record.cardMessageId) continue;
        try {
          await updater(
            record.cardMessageId,
            buildAskCard(record.askId, record.questions, record.answers, "canceled"),
          );
        } catch (error) {
          debugLog("feishu.ask.cancel_card_failed", {
            askId: record.askId,
            key,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return canceled.length;
  }

  /**
   * 把所有会话里挂着的选择题一起作废并刷成「已结束」卡片（桥接重置时用）。
   * 返回被取消的条数。
   */
  protected async cancelAllPendingAsks(reason: string): Promise<number> {
    const keys = new Set(listPendingAsks().map((record) => record.key));
    let canceled = 0;
    for (const key of keys) {
      try {
        canceled += await this.cancelPendingAsk(key, reason);
      } catch {
        // 单张卡刷失败不能挡住后面的会话
      }
    }
    return canceled;
  }

  /**
   * 发一张选择题卡片给「发起这次提问的会话」，并等用户点击。
   * 全部答完 → 返回答案；**不设自动超时**，用户不点就一直等（被新消息/停止打断时才取消）。
   *
   * key 必须由调用方（工具闭包）显式传入：activeTurnKeys 是所有会话共用的栈顶，
   * 私聊/群聊并发时会取到别的会话，导致卡片发错聊天（跨会话串台）。
   */
  protected async askUser(sessionKey: string, questions: AskQuestion[]): Promise<AskOutcome> {
    const key = sessionKey;
    if (!key) throw new Error("当前没有活跃的飞书会话");
    if (!this.askSender) throw new Error("飞书连接未就绪");

    const sender = this.askSender;
    const run = this.activeRuns.get(key);
    const history = run?.askHistory ?? [];

    // 进入临界区：先把正在流式的卡定格成「等你选择」，并告诉硬超时这里在等人
    if (run) run.pausedForAsk = true;
    await this.pauseCardForAsk(run);

    let outcome: AskOutcome | undefined;
    try {
      outcome = await new Promise<AskOutcome>((resolve) => {
        const record = registerAsk(key, questions, resolve);
        const askCard = buildAskCard(record.askId, questions, record.answers, "pending", history);
        // 每次都平铺新卡，绝不复用旧卡原地改写。
        // 回归背景：本轮第一次提问作答后 resume 会开出一段新回复卡，此时若把第二次
        // 提问写回第一张旧卡，新问题就停留在旧位置上、新回复卡又排在它下面 ——
        // 用户看到的是「选择题卡被盖住 / 顺序颠倒」，还会误点新回复卡上的停止。
        debugLog("feishu.ask.card_creating", {
          askId: record.askId,
          key,
          historyCount: history.length,
        });
        const send = sender(key, askCard);
        void send
          .then((messageId) => {
            // 回填卡片消息 ID，取消刷卡片时要用
            if (!messageId) return;
            setAskCardMessage(record.askId, messageId);
          })
          .catch((error) => {
            debugLog("feishu.ask.send_failed", {
              askId: record.askId,
              key,
              error: error instanceof Error ? error.message : String(error),
            });
            // 发送失败 ≠ 用户没选：走 failAsk，让模型知道这道题用户根本没看到
            failAsk(record.askId);
          });
      });
    } finally {
      if (run) run.pausedForAsk = false;
      // 记下本轮已答的旧问题，供本轮下一张选择题卡展示
      if (run && outcome) {
        for (const answer of outcome.answers) {
          if (answer.chosen) run.askHistory.push({ question: answer.question, chosen: answer.chosen });
        }
      }
      // 关键不变量：出临界区时绝不允许留下 paused 卡（详见 settleCardAfterAsk）
      await this.settleCardAfterAsk(run, outcome);
    }

    debugLog("feishu.ask.settled", {
      key,
      timedOut: outcome.timedOut,
      canceled: Boolean(outcome.canceled),
      answered: outcome.answers.filter((answer) => answer.chosen).length,
      total: outcome.answers.length,
    });
    return outcome;
  }

  /** 进入选择题等待：把流式卡定格成「等你选择」，失败不影响提问本身 */
  private async pauseCardForAsk(run: ActiveRun | undefined): Promise<void> {
    const card = run?.status;
    if (!card) return;
    try {
      await card.pauseForAsk("等你选择");
    } catch (error) {
      debugLog("feishu.ask.pause_card_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 选择题临界区出口：无论哪条路径，都必须把 paused 消掉。
   * - 正常作答 / 超时 → resume()：把暂停卡翻成「已选择」，再开一段新卡继续写
   * - 被取消（停止/新消息打断）→ 直接收尾成「已停止」：那一轮已经作废，不能再开新卡
   */
  private async settleCardAfterAsk(
    run: ActiveRun | undefined,
    outcome: AskOutcome | undefined,
  ): Promise<void> {
    const card = run?.status;
    if (!card) return;
    try {
      // canceled 只有一个真正要停卡的来源：整轮被停止 / 被新消息打断
      // （stopConversation / interruptActiveRun 都是先把 run.stopped 置 true 再取消提问）。
      // 提问卡片发送失败走的是 sendFailed（不是 canceled）：那种情况本轮还在继续，
      // 把卡停在「已停止」会让最后的 completeWithAnswer 被终态守卫直接丢掉。
      const stopped = Boolean(outcome?.canceled) && Boolean(run?.stopped);
      if (!stopped) {
        await card.resume();
        return;
      }
      await card.finish("stopped", "提问已结束");
    } catch (error) {
      debugLog("feishu.ask.settle_card_failed", {
        canceled: Boolean(outcome?.canceled),
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      // 兜底：上面两步都没能把它拉出 paused 时，绝不允许把中间态留在卡片上
      if (card.paused) {
        try {
          await card.finish("stopped", "已停止");
        } catch {}
      }
    }
  }

  /**
   * feishu_ask：把选择题渲染成飞书卡片按钮，用户点完再把结果交回模型。
   * 作为 customTools 注入会话（桥接扩展不在会话里加载，所以不能靠 registerTool）。
   * 工具按会话创建，闭包持有该会话的 key，保证卡片只发回提问所在的那个会话。
   */
  /**
   * 阶段「提前 @」工具（2026-12-02 用户要求）：分析完成、开发之前 @ 开发；开发完成、测试之前 @ 测试。
   *
   * 为什么要模型主动调而不是桥接轮询：轮询看到的是「已经进阶段了」，那时开发/测试已经开始了；
   * 用户要的是「进来之前就告诉人」。所以由流程在收尾那一刻调一次，桥接只负责发。
   * 幂等：服务端按本地运行态状态文件里的 noticed_stages 去重，同一阶段重复调只回一句「已经 @ 过」。
   */
  protected buildStageNotifyTool(sessionKey: string) {
    return {
      name: "feishu_stage_notify",
      label: "Feishu Stage Notify",
      description:
        "Pre-notify the stage owner in the requirement's Feishu group BEFORE the stage starts: "
        + "stage='开发中' when the requirement doc is finished and you are about to ask whether to start development; "
        + "stage='测试中' when development is done and you are about to advance the requirement to testing. "
        + "Sends one @ message; the bridge will not @ the same person again when the stage announcement fires.",
      promptSnippet: "提前 @ 阶段责任人（分析完成→开发、开发完成→测试）的飞书群消息。",
      promptGuidelines: [
        "Call feishu_stage_notify with stage='开发中' right BEFORE asking the user whether to advance to development (需求文档定稿之后、推荐「推进开发」按钮出现之前)。",
        "Call feishu_stage_notify with stage='测试中' right BEFORE advancing the requirement to 测试中 (代码已合入、单测绿之后)。",
        "If it returns a reason such as 该需求还没有需求群, just continue the flow — do not create a group for it and do not ask the user.",
        "Never call it twice for the same stage; a duplicate call answers 「已经提前 @ 过」 and sends nothing.",
      ],
      parameters: Type.Object({
        need_id: Type.String({ description: "需求ID，如 R-20261202-动画礼物播放比例异常" }),
        stage: Type.String({ description: "只接受「开发中」或「测试中」" }),
        note: Type.Optional(
          Type.String({ description: "可选的一句话补充（会单独一行跟在通知后面），比如要对方先看哪份文档" }),
        ),
      }),
      execute: async (_toolCallId: string, params: unknown) => {
        const raw = (params ?? {}) as { need_id?: unknown; stage?: unknown; note?: unknown };
        const needId = String(raw.need_id ?? "").trim();
        const stage = String(raw.stage ?? "").trim();
        const note = typeof raw.note === "string" ? raw.note : undefined;
        if (!needId) return askToolResult("Error: need_id 不能为空。");
        if (!isNoticeStage(stage)) return askToolResult("Error: stage 只接受「开发中」或「测试中」。");
        if (!this.stageNoticeSender) {
          return askToolResult("Error: 当前环境没有接入飞书群，无法发阶段 @；跳过即可，继续原流程。");
        }
        try {
          const outcome = await this.stageNoticeSender(sessionKey, needId, stage, note);
          return askToolResult(outcome.message);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return askToolResult(`Error: 发阶段 @ 失败：${message}。跳过即可，继续原流程。`);
        }
      },
    };
  }

  protected buildAskTool(sessionKey: string) {
    return {
      name: "feishu_ask",
      label: "Feishu Ask",
      description:
        "Ask the user to pick from options in the Feishu chat. Renders an interactive card with buttons and returns the user's choices. "
        + "Use this instead of asking option questions as plain text (e.g. 'reply 1A 2A 3A') — typing letters back is a terrible experience.",
      promptSnippet: "Ask the user multiple-choice questions as clickable Feishu card buttons (飞书的提问工具)。",
      promptGuidelines: [
        "Replying through Feishu and the user must choose between options: call feishu_ask, never list options as plain text.",
        "Keep option labels short (<= 10 chars) and in business wording; every option's description MUST give its pros and cons in one line each (「好处：…；坏处：…」). Non-technical requests MUST be phrased in business language — no proto field / table / function names.",
        "At most 4 questions per call; each question gets 2-4 options.",
        "Ask everything you need in ONE call (up to 4 questions). Ask again later only when the next question truly depends on the previous answer.",
      ],
      parameters: Type.Object({
        questions: Type.Array(
          Type.Object({
            header: Type.String({ description: "短标题，<= 16 字，如「货币范围」" }),
            question: Type.String({
              description:
                "完整问题。业务类需求用业务语言（不写 proto 字段名 / 表名 / 函数名）；"
                + "技术口径题可保留技术名，但必须附一句业务影响",
            }),
            options: Type.Array(
              Type.Object({
                label: Type.String({ description: "按钮上的短标签（<= 10 字），用业务词，如「发奖赠送」" }),
                description: Type.Optional(
                  Type.String({
                    description:
                      "这道选项的好处与坏处，各一句，形如「好处：…；坏处：…」；推荐项要注明「推荐」",
                  }),
                ),
              }),
              { minItems: 2, maxItems: 4 },
            ),
          }),
          { minItems: 1, maxItems: 4 },
        ),
      }),
      execute: async (_toolCallId: string, params: unknown) => {
        const questions = normalizeAskQuestions((params as { questions?: unknown })?.questions);
        if (!questions.length) {
          return askToolResult("Error: questions 需要 1-4 个问题，每个 2-4 个选项。");
        }
        try {
          return askToolResult(formatAskOutcome(await this.askUser(sessionKey, questions)));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return askToolResult(`Error: ${message}，请改用纯文本向用户提问。`);
        }
      },
    };
  }

  /**
   * 进化审批工具（两个）：把「改文件」这件事变成一道必须过的审批。
   *
   * - `feishu_learn_approval_submit`：只建单，**立即返回实例号**，不等审批人。
   * - `feishu_learn_approval_status`：按实例号查一次状态，给「隔一会儿续查」用。
   *
   * 拆成两个的原因：审批人可能十分钟后才点，旧工具在一个 execute 里 await 轮询到超时，
   * 会把整轮对话卡死，且期间一旦打断（插话 / resume）就永远拿不到结论——实例其实建好了。
   * 与 feishu_ask 一样是**会话级注入**的：需要当前会话的 key 才能拿到发起人 open_id。
   * 本地「派」（无飞书桥接）不会注册本工具，因此 /learn 应用 在派里会退化提示。
   */
  protected buildLearnApprovalTools(sessionKey: string) {
    return [
      {
        name: "feishu_learn_approval_submit",
        label: "Feishu Learn Approval Submit",
        description:
          "Submit a Feishu approval instance for an evolution (/learn) and return its instance code immediately. "
          + "It does NOT wait for the approver. Check the outcome later with feishu_learn_approval_status. "
          + "ONLY an APPROVED result may you modify any file.",
        promptSnippet: "Submit an evolution (/learn) approval request to a real Feishu approval form.",
        promptGuidelines: [
          "Before modifying ANY file for /learn 应用, call feishu_learn_approval_submit, then poll feishu_learn_approval_status with the instance code.",
          "Put the authorized candidate points verbatim into body so the approver knows exactly what will be changed.",
          "Never submit a second instance for the same approval: reuse the instance code you already got.",
        ],
        parameters: Type.Object({
          body: Type.String({
            description:
              "Approval content: the candidate points to be applied (id, target file, what will change). Be specific.",
          }),
        }),
        execute: async (_toolCallId: string, params: unknown) => {
          const body = String((params as { body?: unknown })?.body ?? "").trim();
          if (!body) return askToolResult("Error: body 不能为空，请填要落地的候选点内容。");
          if (!this.learnApprovalSubmitter) {
            return askToolResult(
              "Error: 当前环境没有接入飞书审批通道，无法为进化取授权。请在飞书会话里执行 /learn 应用 <编号>。",
            );
          }
          try {
            return askToolResult(formatSubmitOutcome(await this.learnApprovalSubmitter(sessionKey, body)));
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return askToolResult(`Error: 提交进化审批失败：${message}。一个字都不要改，把原因告诉用户。`);
          }
        },
      },
      {
        name: "feishu_learn_approval_status",
        label: "Feishu Learn Approval Status",
        description:
          "Check one Feishu approval instance by its instance code. "
          + "Returns APPROVED / PENDING / REJECTED / CANCELED. ONLY APPROVED authorizes file changes; "
          + "a timeout or interruption is NOT a rejection — query the same instance code again instead of resubmitting.",
        promptSnippet: "Query the status of a submitted evolution (/learn) approval instance.",
        promptGuidelines: [
          "Never modify any file unless this tool returns APPROVED.",
          "Reuse the instance code from feishu_learn_approval_submit; do not create a second instance.",
        ],
        parameters: Type.Object({
          instanceCode: Type.String({
            description: "The approval instance code returned by feishu_learn_approval_submit.",
          }),
        }),
        execute: async (_toolCallId: string, params: unknown) => {
          const instanceCode = String((params as { instanceCode?: unknown })?.instanceCode ?? "").trim();
          if (!instanceCode) return askToolResult("Error: instanceCode 不能为空。");
          if (!this.learnApprovalQuerier) {
            return askToolResult(
              "Error: 当前环境没有接入飞书审批通道，无法查询审批状态。请在飞书会话里执行 /learn 应用 <编号>。",
            );
          }
          try {
            return askToolResult(
              formatApprovalOutcome(await this.learnApprovalQuerier(sessionKey, instanceCode)),
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            // 查不到绝不放行：告诉模型按在途处理，拿同一实例号再查
            return askToolResult(
              `Error: 查询进化审批状态失败：${message}。一个字都不要改；`
              + `稍后用 feishu_learn_approval_status 传同一实例号 ${instanceCode} 续查（不要重复提交）。`,
            );
          }
        },
      },
    ];
  }
}

/** 整理 feishu_ask 的入参：丢空项、label 去重、限幅到 1-4 问题 × 2-4 选项 */
function normalizeAskQuestions(input: unknown): AskQuestion[] {
  if (!Array.isArray(input)) return [];
  const questions: AskQuestion[] = [];
  for (const raw of input.slice(0, 4)) {
    const item = raw as { header?: unknown; question?: unknown; options?: unknown };
    const question = String(item?.question ?? "").trim();
    if (!question) continue;
    const seen = new Set<string>();
    const options: { label: string; description?: string }[] = [];
    for (const rawOption of Array.isArray(item?.options) ? item.options.slice(0, 4) : []) {
      const option = rawOption as { label?: unknown; description?: unknown };
      const label = String(option?.label ?? "").trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      const description = String(option?.description ?? "").trim();
      options.push(description ? { label, description } : { label });
    }
    if (options.length < 2) continue;
    const header = String(item?.header ?? "").trim();
    questions.push({ header: header || question.slice(0, 16), question, options });
  }
  return questions;
}

/** 把用户选择整理成交给模型的文本 */
function formatAskOutcome(outcome: AskOutcome): string {
  // 卡片没发出去时绝不能报「未选择」：模型会把那当成用户的决定，接着按默认值往下答
  if (outcome.sendFailed) {
    return "选择题卡片发送失败：用户没有收到这道题，请勿把未作答当成用户的决定。"
      + "要么重新调用 feishu_ask 再问一次，要么改用纯文本提问。";
  }
  const lines = outcome.answers.map(
    (answer, index) => `${index + 1}. [${answer.header}] ${answer.question} → ${answer.chosen ?? "（未选择）"}`,
  );
  const body = `用户的选择：\n${lines.join("\n")}`;
  return outcome.timedOut ? `${body}\n\n（等待点击超时，未作答项按「未选择」处理。）` : body;
}

function askToolResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}
