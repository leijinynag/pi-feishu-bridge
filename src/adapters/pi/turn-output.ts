/** Pi 每个会话有独立扩展总线。只在真实轮次内暴露入站信封与定稿通道，不从模型正文解析收件人。 */
import type { TurnOrigin } from "../../feishu/runtime.ts";

export type TurnOutput = {
  readonly cwd: string;
  readonly origin?: Readonly<TurnOrigin>;
  hold: boolean;
  finalText?: string;
};

const key = Symbol.for("pi.feishu.turn.v1");
const host = globalThis as unknown as Record<symbol, Map<string, TurnOutput>>;
export const turns = host[key] ??= new Map();

export function openTurn(id: string, cwd: string, origin?: TurnOrigin) {
  // 同一个 session 被两个 key 同时恢复时不能让 A 的收件人或定稿串到 B。
  if (!id || turns.has(id)) throw new Error("Pi 会话轮次身份缺失或已被占用");
  const output: TurnOutput = { cwd, origin: origin && Object.freeze({ ...origin }), hold: false };
  turns.set(id, output);
  return {
    output,
    close() {
      if (turns.get(id) === output) turns.delete(id);
    },
  };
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
      if (id && !turns.has(id)) active = openTurn(id, cwd);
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
