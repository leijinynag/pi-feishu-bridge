/**
 * 任务集「发版归档」编排：把成员从「测试中 / 待发布」迁到「已发生产」。
 *
 * 为什么不自己移目录：归档的唯一事实是生产发版的补账入口
 * `scripts/deploy/prod_release_notify.py book --need-id X --promote`
 * （锁内写发版事件 + 改 manifest + git 提交，重跑幂等）。桥接只做编排，不当第二套真相。
 *
 * 2026-12-11 用户定：发版＝发生产环境，所以「发版并关闭任务集」允许成员此刻还停在测试中 / 待发布，
 * 由本模块就地归档，不再要求用户先手工归档一趟。
 */
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { debugLog } from "./debug.ts";
import { mainRepoRootForPool } from "./pool-workspace.ts";

const execFileAsync = promisify(execFile);

export type ArchiveMembersResult = {
  ok: boolean;
  /** 归档成功的需求 ID */
  archived: string[];
  /** 归档失败的需求（附脚本输出摘要） */
  failed: { id: string; error: string }[];
  error?: string;
};

/** 注入点：单测用它替掉真实子进程（不跑 python） */
export type ArchiveRunCmd = (
  args: string[],
  cwd: string,
) => Promise<{ stdout: string; stderr: string }>;

/**
 * 逐个把成员归档到「已发生产」。
 *
 * 串行执行：`book --promote` 内部会 `git commit`，并发跑必撞 `index.lock`。
 * 任一失败立刻中止并返回已成功的清单 —— 成功的保持（脚本幂等，重跑不重复写事件），
 * 失败与未执行的都不动，绝不出现「归档了一半还顺手关掉任务集」。
 */
export async function archiveCollectionMembers(input: {
  poolRoot: string;
  needIds: string[];
  /** 仓库根；默认按 知识库/需求池 往上两级 */
  repoRoot?: string;
  scriptPath?: string;
  runCmd?: ArchiveRunCmd;
}): Promise<ArchiveMembersResult> {
  const archived: string[] = [];
  const failed: { id: string; error: string }[] = [];
  const needIds = input.needIds.filter((id) => id.trim().length > 0);
  if (needIds.length === 0) return { ok: true, archived, failed };

  const repoRoot = input.repoRoot ?? mainRepoRootForPool(input.poolRoot) ?? resolve(input.poolRoot, "..", "..");
  const scriptPath = input.scriptPath ?? join(repoRoot, "scripts", "deploy", "prod_release_notify.py");
  if (!existsSync(scriptPath)) {
    return {
      ok: false,
      archived,
      failed,
      error: `找不到生产发版归档脚本：${scriptPath}（任务集未关闭）`,
    };
  }
  const run: ArchiveRunCmd =
    input.runCmd ??
    (async (args, cwd) =>
      execFileAsync(args[0], args.slice(1), { cwd, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }));

  for (const id of needIds) {
    try {
      const out = await run(
        ["python3", scriptPath, "book", "--need-id", id, "--promote"],
        repoRoot,
      );
      archived.push(id);
      debugLog("feishu.collection.archive_member", {
        needId: id,
        stdout: out.stdout.trim().slice(-400),
      });
    } catch (err) {
      const detail =
        err && typeof err === "object" && "stderr" in err
          ? String((err as { stderr?: unknown }).stderr ?? "").trim()
          : "";
      const message = err instanceof Error ? err.message : String(err);
      const error = (detail || message).slice(-400);
      failed.push({ id, error });
      debugLog("feishu.collection.archive_member_failed", { needId: id, error });
      return {
        ok: false,
        archived,
        failed,
        error: `归档 ${id} 失败，任务集未关闭：${error}`,
      };
    }
  }
  return { ok: true, archived, failed };
}
