/**
 * 会话工作区失效回落（`/workspace` 指过的 worktree 被清理、需求目录搬家）。
 *
 * 口径（2026-12-23 用户要求「以 main 为准」）：存值还有效就照用；
 * 已不存在就回落默认工作区，由调用方清掉失效绑定。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolveWorkspacePathOrFallback } from "../src/feishu/workspace.ts";

const FALLBACK = "/repo/main";

test("TC-BRIDGE-WS-01 已绑定的工作区仍存在时原样返回", () => {
  const seen: string[] = [];
  const result = resolveWorkspacePathOrFallback("/repo/dev-r123", FALLBACK, (p) => {
    seen.push(p);
    return true;
  });
  assert.deepEqual(result, { path: "/repo/dev-r123", stale: false });
  assert.deepEqual(seen, ["/repo/dev-r123"]);
});

test("TC-BRIDGE-WS-02 目录已被清理时回落到默认工作区并标记失效", () => {
  const result = resolveWorkspacePathOrFallback("/repo/dev-r123", FALLBACK, () => false);
  assert.deepEqual(result, { path: FALLBACK, stale: true });
});

test("TC-BRIDGE-WS-03 从未绑定、空串或纯空白都直接用默认工作区（不算失效）", () => {
  for (const stored of [undefined, "", "   "]) {
    assert.deepEqual(resolveWorkspacePathOrFallback(stored, FALLBACK, () => false), {
      path: FALLBACK,
      stale: false,
    });
  }
});

test("TC-BRIDGE-WS-04 真实文件系统：临时目录删掉后确实回落", () => {
  // 不创建目录即相当于 worktree 已被清理
  const missing = "/tmp/pi-bridge-ws-not-exist-9f3a/dev-r123";
  assert.deepEqual(resolveWorkspacePathOrFallback(missing, FALLBACK), { path: FALLBACK, stale: true });
});
