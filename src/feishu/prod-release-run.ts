/**
 * 「发版并关闭任务集」的**执行器**：按计划串行跑各端生产发版，全成功才归档并关集。
 *
 * 三条硬约束（2026-12-11 黄智样拍板）：
 * 1. **失败即停**：任一端失败立刻中止，后面端不再发，任务集不关闭 —— 不出现「一半新一半旧」；
 * 2. **二次确认后才执行**：本模块只接受「已经点过确认卡」的调用；计划要重算一遍（卡可能挂了几分钟）；
 * 3. **同一时刻只允许一个发版**：`prod-release/lock` 里是带 pid 的锁，进程死了/超 6 小时算过期。
 *
 * 输出走两个通道，**不依赖会被重启杀掉的那条 stdout**：
 * - 整段日志落 `<工作区>/.pi/feishu/prod-release/<时间>-<端>.log`；
 * - 进度与结果发给触发它的那个会话（`transport.sendText`）。
 *
 * 归档与关集复用 `completeCollection`（唯一事实是 `book --promote`），本模块不自己移目录。
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { completeCollection, formatCompleteCollectionReply } from "./collection-complete.ts";
import { debugLog } from "./debug.ts";
import { mainRepoRootForPool } from "./pool-workspace.ts";
import type { ProdReleasePlan, ReleaseTarget } from "./prod-release-plan.ts";
import type { FeishuTransport } from "./transport.ts";

/** 锁过期时间：正常多端串行可能 1 小时，超过 6 小时的一定是残留 */
const LOCK_TTL_MS = 6 * 60 * 60 * 1000;

export type RunCommand = (cmd: string[], cwd: string, logFile: string) => Promise<{ code: number; tail: string }>;

export type ReleaseStepResult = {
  key: string;
  label: string;
  ok: boolean;
  code: number;
  durationMs: number;
  logFile: string;
  tail: string;
};

export type ProdReleaseRunResult = {
  ok: boolean;
  steps: ReleaseStepResult[];
  /** 失败端（ok=false 时一定有） */
  failed?: ReleaseStepResult;
  /** 关闭任务集的结果文本（仅全成功时才有） */
  closeText?: string;
  error?: string;
};

/** 发版状态目录：跟着工作区走（`.pi/feishu` 已被 gitignore） */
export function releaseStateDir(repoRoot: string): string {
  return join(repoRoot, ".pi", "feishu", "prod-release");
}

type LockInfo = { pid: number; startedAt: string; collection: string };

function readLock(dir: string): LockInfo | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")) as LockInfo;
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 拿发版锁。有人正在发版 → 返回占用者信息（调用方原样回给用户）。
 * 进程已死或锁超 6 小时 → 视为残留直接回收（静默失败原则：锁不能把功能永久锁死）。
 */
export function acquireReleaseLock(
  repoRoot: string,
  collection: string,
  now: Date = new Date(),
): { ok: boolean; holder?: LockInfo; error?: string } {
  const dir = releaseStateDir(repoRoot);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "lock.json");
  if (existsSync(path)) {
    const holder = readLock(dir);
    const expired = holder ? now.getTime() - Date.parse(holder.startedAt) > LOCK_TTL_MS : true;
    const alive = holder ? pidAlive(holder.pid) : false;
    if (holder && alive && !expired) {
      return {
        ok: false,
        holder,
        error: `上一次发版（任务集 ${holder.collection}，pid ${holder.pid}）还在跑，等它结束再来。`,
      };
    }
    // 过期或占用进程已死：回收残留锁，继续本次发版
    debugLog("feishu.prod_release.lock_reclaimed", { holder, expired, alive });
  }
  const info: LockInfo = { pid: process.pid, startedAt: now.toISOString(), collection };
  writeFileSync(path, JSON.stringify(info, null, 2), "utf8");
  return { ok: true };
}

export function releaseReleaseLock(repoRoot: string): void {
  try {
    rmSync(join(releaseStateDir(repoRoot), "lock.json"), { force: true });
  } catch {
    // 释放失败不影响结果：下次启动会按 pid/超时回收
  }
}

/** 真实执行：子进程输出同时写日志文件与内存尾窗（失败时回给用户看最后几百字） */
const spawnRun: RunCommand = (cmd, cwd, logFile) =>
  new Promise((resolvePromise) => {
    const tailBuf: string[] = [];
    const push = (text: string) => {
      try {
        appendFileSync(logFile, text);
      } catch {
        // 日志写不进去也不能影响发版本身
      }
      tailBuf.push(text);
      while (tailBuf.join("").length > 4000) tailBuf.shift();
    };
    push(`\n$ ${cmd.join(" ")}  (cwd=${cwd})\n`);
    let child;
    try {
      child = spawn(cmd[0], cmd.slice(1), { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      push(`启动失败: ${err instanceof Error ? err.message : String(err)}\n`);
      resolvePromise({ code: -1, tail: tailBuf.join("") });
      return;
    }
    child.stdout?.on("data", (buf: Buffer) => push(buf.toString()));
    child.stderr?.on("data", (buf: Buffer) => push(buf.toString()));
    child.on("error", (err) => {
      push(`进程错误: ${err.message}\n`);
    });
    child.on("close", (code) => resolvePromise({ code: code ?? -1, tail: tailBuf.join("") }));
  });

/** 单端多命令按序执行；任一条非 0 立刻返回失败 */
async function runTarget(
  target: ReleaseTarget,
  repoRoot: string,
  run: RunCommand,
  stamp: string,
): Promise<ReleaseStepResult> {
  const started = Date.now();
  const cwd = target.cwdRel ? join(repoRoot, target.cwdRel) : repoRoot;
  const logFile = join(releaseStateDir(repoRoot), `${stamp}-${target.key}.log`);
  let code = 0;
  let tail = "";
  for (const cmd of target.commands) {
    const out = await run(cmd, cwd, logFile);
    code = out.code;
    tail = out.tail;
    if (code !== 0) break;
  }
  return {
    key: target.key,
    label: target.label,
    ok: code === 0,
    code,
    durationMs: Date.now() - started,
    logFile,
    tail,
  };
}

function minutes(ms: number): string {
  const total = Math.max(1, Math.round(ms / 60_000));
  return `${total} 分钟`;
}

/** 失败回执：说清停在哪、日志在哪、怎么重来；**明确写任务集没关** */
export function formatFailureText(step: ReleaseStepResult, collection: string, done: ReleaseStepResult[]): string {
  const lines = [`❌ 发版失败：${step.label}（退出码 ${step.code}），任务集「${collection}」没有关闭。`];
  if (done.length > 0) {
    lines.push(`已成功发完 ${done.length} 个端：${done.map((s) => s.label).join("、")}（这些端已是新版本）。`);
  }
  lines.push(`日志：${step.logFile}`);
  const tail = step.tail.trim().split("\n").slice(-8).join("\n");
  if (tail) lines.push("最后输出：\n" + tail);
  lines.push("处理方式：修好后重新点「发版并关闭任务集」—— 已发的端会重新构建但结果一致（可原地重跑）。");
  return lines.join("\n");
}

/** 成功回执：逐端耗时 + 关集结果 */
export function formatSuccessText(steps: ReleaseStepResult[], closeText: string | undefined): string {
  const lines = ["✅ 全部端发版成功："];
  for (const step of steps) lines.push(`• ${step.label} · ${minutes(step.durationMs)}`);
  if (closeText) lines.push("", closeText);
  return lines.join("\n");
}

export type RunProdReleaseInput = {
  transport: FeishuTransport;
  chatId: string;
  plan: ProdReleasePlan;
  operatorOpenId?: string;
  operatorName?: string;
  /** 单测注入：替掉真实子进程 */
  runCommand?: RunCommand;
  /** 单测注入：替掉真实 completeCollection */
  complete?: (input: { collection: string; archive: string[] }) => Promise<{ ok: boolean; text: string }>;
  now?: Date;
};

/**
 * 执行一份已确认的发版计划。调用方负责「先回执再后台跑」（卡片回调不能等）。
 * 任何异常都收成结果对象并回执，不往飞书回调里抛。
 */
export async function runProdRelease(input: RunProdReleaseInput): Promise<ProdReleaseRunResult> {
  const { plan, transport, chatId } = input;
  const run = input.runCommand ?? spawnRun;
  const now = input.now ?? new Date();
  const stamp = `${now.toISOString().replace(/[:.]/g, "-")}`;
  const steps: ReleaseStepResult[] = [];

  if (!plan.ok) {
    const text = `这次没发：\n${plan.reasons.map((r) => `• ${r}`).join("\n")}`;
    await transport.sendText(chatId, text);
    return { ok: false, steps, error: "计划未通过预检" };
  }

  const lock = acquireReleaseLock(plan.repoRoot, plan.collection, now);
  if (!lock.ok) {
    const reason = lock.error ?? "上一次发版还在跑";
    await transport.sendText(chatId, `没发：${reason}`);
    return { ok: false, steps, error: reason };
  }

  try {
    await transport.sendText(
      chatId,
      [
        `🚀 开始发版：任务集「${plan.collection}」，${plan.targets.length} 个端，预估 ${plan.estimateMinutes} 分钟。`,
        `HEAD：${plan.head.slice(0, 8)}${plan.migrations.length > 0 ? `；含迁移 ${plan.migrations.length} 个` : "；无迁移"}`,
        `顺序：${plan.targets.map((t) => t.label).join(" → ")}`,
        "每端完成会在这里报一次；中途失败会立刻停下并保留任务集。",
      ].join("\n"),
    );

    for (const target of plan.targets) {
      debugLog("feishu.prod_release.target_start", { collection: plan.collection, key: target.key });
      const step = await runTarget(target, plan.repoRoot, run, stamp);
      steps.push(step);
      if (!step.ok) {
        await transport.sendText(chatId, formatFailureText(step, plan.collection, steps.slice(0, -1)));
        debugLog("feishu.prod_release.target_failed", { key: step.key, code: step.code });
        return { ok: false, steps, failed: step, error: `${step.label} 发版失败` };
      }
      await transport.sendText(chatId, `✅ ${step.label} 完成（${minutes(step.durationMs)}）`);
    }

    // 全端成功才归档 + 关集：归档唯一事实仍是 book --promote（completeCollection 内部调）
    const complete =
      input.complete ??
      (async () => {
        const result = await completeCollection({
          transport,
          poolRoot: plan.poolRoot,
          collection: plan.collection,
          operatorOpenId: input.operatorOpenId,
          operatorName: input.operatorName,
          now,
        });
        return {
          ok: result.ok,
          text: formatCompleteCollectionReply(result, plan.collection),
        };
      });
    const closed = await complete({ collection: plan.collection, archive: [] });
    await transport.sendText(chatId, formatSuccessText(steps, closed.text));
    debugLog("feishu.prod_release.done", { collection: plan.collection, targets: steps.length });
    return { ok: closed.ok, steps, closeText: closed.text };
  } finally {
    releaseReleaseLock(plan.repoRoot);
  }
}

/** 仓库根（供调用方在没拿到 plan 时定位状态目录） */
export function repoRootOfPool(poolRoot: string): string {
  return mainRepoRootForPool(poolRoot) ?? resolve(poolRoot, "..", "..");
}
