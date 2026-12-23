/**
 * 工作区路径解析与校验（平台无关，各 Runtime 适配器共用）。
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function resolveWorkspacePath(input: string) {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("请在 /workspace 后面带上目录路径，例如：/workspace /Users/ax/project");
  }

  const expanded = trimmed === "~" || trimmed.startsWith("~/")
    ? join(homedir(), trimmed.slice(2))
    : trimmed;

  if (!isAbsolute(expanded)) {
    throw new Error("当前只支持绝对路径或 ~/ 开头的路径。");
  }

  const resolved = resolve(expanded);
  ensureWorkspaceExists(resolved);
  return realpathSync(resolved);
}

export function ensureWorkspaceExists(path: string) {  if (!existsSync(path)) {
    throw new Error(`工作区不存在：${path}`);
  }

  let stat;
  try {
    stat = statSync(path);
  } catch {
    throw new Error(`无法访问工作区：${path}`);
  }

  if (!stat.isDirectory()) {
    throw new Error(`工作区不是目录：${path}`);
  }
}

/**
 * 会话工作区解析（2026-12-23 用户要求「以 main 为准」）：
 * 存下来的路径不存在（特性分支 worktree 被清理、需求目录搬家）就回落到默认工作区。
 *
 * 返回 `stale: true` 表示存值已失效，调用方据此清掉绑定并留痕。
 * `exists` 可注入，便于零文件系统依赖地测两种情况。
 */
export function resolveWorkspacePathOrFallback(
  stored: string | undefined,
  fallback: string,
  exists: (path: string) => boolean = existsSync,
): { path: string; stale: boolean } {
  const trimmed = stored?.trim();
  if (!trimmed) return { path: fallback, stale: false };
  if (exists(trimmed)) return { path: trimmed, stale: false };
  return { path: fallback, stale: true };
}
