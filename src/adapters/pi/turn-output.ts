/** Pi 每个会话有独立扩展总线。只在真实轮次内暴露入站信封与定稿通道，不从模型正文解析收件人。 */
import { debugLog } from "../../feishu/debug.ts";
import type { TurnOrigin } from "../../feishu/runtime.ts";

export type TurnKind = "user" | "background";

export type TurnOutput = {
  readonly cwd: string;
  readonly origin?: Readonly<TurnOrigin>;
  /** 轮次来源：后台唤醒（agent_start 起的无主轮）不能挡住用户新消息 */
  readonly kind?: TurnKind;
  hold: boolean;
  finalText?: string;
  /** 已被新轮抢占 / 已被重置作废：本轮收尾不得再写卡片或定稿 */
  superseded?: boolean;
};

/**
 * 槽位记录：`generation` 是唯一的所有权凭证。
 * 旧轮手里的 close 闭包只认自己那一次的代次，因此永远删不掉新轮装进来的槽。
 */
export type TurnRecord = {
  readonly generation: number;
  /** 占用该槽的会话 key（诊断用：能看出旧轮是从哪个话题/卡片跑起来的） */
  readonly key?: string;
  readonly startedAt: number;
  readonly output: TurnOutput;
};

/** 僵尸槽判定：同 sessionId 已没有活着的运行轮，且占用超过这个时长 */
export const STALE_TURN_MS = 90_000;

const key = Symbol.for("pi.feishu.turn.v1");
const host = globalThis as unknown as Record<symbol, Map<string, TurnRecord>>;
export const turns = host[key] ??= new Map();

/** 进程内单调递增：每次开槽都取新值，所以两个闭包的代次永不可能相同 */
let lastGeneration = 0;

export type OpenTurnOptions = {
  /** 占用该槽的会话 key，只用于诊断与抢占日志 */
  key?: string;
  /** 抢占：旧轮未结束也直接接管（旧 output 标 superseded），不抛错 */
  preempt?: boolean;
  /** 轮次来源，缺省 user；background（网关唤醒）占用时会被用户轮次无条件让开 */
  kind?: TurnKind;
  /** 同 sessionId 是否还有活着的运行轮；僵尸接管判定用（缺省当作没有活轮） */
  hasLiveRun?: (sessionId: string) => boolean;
};

export function openTurn(id: string, cwd: string, origin?: TurnOrigin, opts: OpenTurnOptions = {}) {
  if (!id) throw new Error(`Pi 会话轮次身份缺失（id 为空）：${describeHolders()}`);
  const existing = turns.get(id);
  if (existing) {
    const ageMs = Date.now() - existing.startedAt;
    // 后台轮次让位（先做、做完就不再判占用）：agent_start 起的无主轮，开卡是异步的，
    // agent_end 偶尔迟到甚至不来；这类槽不代表用户在等结果，用户新消息一律直接接管，
    // 不排队、不报错。（2026-12-24 mac2 现场：后台轮次占槽不释放，群里 @机器人 秒失败）
    const yieldsBackground = opts.kind !== "background" && existing.output.kind === "background";
    if (yieldsBackground) {
      existing.output.superseded = true;
      turns.delete(id);
      debugLog("feishu.turn.background_released", {
        sessionId: id,
        key: opts.key,
        previousGeneration: existing.generation,
        ageMs,
      });
    } else {
      // 僵尸槽：占着的人已经不在了（没有活着的 ActiveRun）且已经很久 —— 直接接管，别让用户等下次重启
      const stale = ageMs > STALE_TURN_MS && !opts.hasLiveRun?.(id);
      if (opts.preempt || stale) {
        existing.output.superseded = true;
        debugLog(opts.preempt ? "feishu.turn.preempted" : "feishu.turn.took_over_stale", {
          sessionId: id,
          key: opts.key,
          previousKey: existing.key,
          previousGeneration: existing.generation,
          ageMs,
        });
      } else {
        throw new Error(`Pi 会话轮次身份缺失或已被占用：${describeHolder(id, existing, ageMs)}`);
      }
    }
  }
  const output: TurnOutput = {
    cwd,
    origin: origin && Object.freeze({ ...origin }),
    kind: opts.kind ?? "user",
    hold: false,
  };
  const record: TurnRecord = { generation: ++lastGeneration, key: opts.key, startedAt: Date.now(), output };
  turns.set(id, record);
  return {
    output,
    record,
    close() {
      // 代次不符一律 no-op：旧轮（被抢占 / 被重置）绝不能误删新轮的槽
      if (turns.get(id)?.generation !== record.generation) return;
      turns.delete(id);
    },
  };
}

/**
 * 桥接重置：现存槽全部标 superseded 并腾空。
 * 腾空是必须的 —— 队列清空后新轮会立刻开跑，留着旧槽就是「0.0s 就报已被占用」。
 */
export function invalidateTurns(reason: string): number {
  if (!turns.size) return 0;
  for (const record of turns.values()) record.output.superseded = true;
  const count = turns.size;
  turns.clear();
  debugLog("feishu.turn.invalidated", { reason, count });
  return count;
}

function describeHolder(id: string, record: TurnRecord, ageMs = Date.now() - record.startedAt) {
  return `${id} 被 key=${record.key ?? "?"} 占用了 ${Math.round(ageMs / 1000)}s（代次 ${record.generation}）`;
}

/** id 缺失时把现有占用者一起打出来，否则这条错误完全无法定位是谁撞了谁 */
function describeHolders() {
  if (!turns.size) return "当前没有任何会话轮次占用";
  return [...turns].map(([id, record]) => describeHolder(id, record)).join("；");
}

/** 置为待核验后，没有定稿也不得退回未核实的正文。 */
export function verifiedText(output?: TurnOutput) {
  return output?.finalText?.trim() || (output?.hold ? "本轮交付未核实，请查看待提交看板。" : undefined);
}

/** 后台唤醒没有新收件人。只在本订阅自己的轮次内收发，不能关闭新的用户轮。 */
export function externalOutput(id: string, cwd: string) {
  let active: ReturnType<typeof openTurn> | undefined;
  return {
    begin() {
      if (id && !turns.has(id)) active = openTurn(id, cwd, undefined, { kind: "background" });
    },
    held: () => active?.output.hold,
    end() {
      const text = verifiedText(active?.output);
      active?.close();
      active = undefined;
      return text;
    },
  };
}
