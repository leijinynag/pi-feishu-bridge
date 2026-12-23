/**
 * 任务池专属 worktree 的路径解析与提交隔离。
 *
 * 覆盖：主工作区带 知识库/需求池 时 poolRootOf 转向仓库旁的 pool worktree，
 * 在主工作区之外落盘；commitPoolChanges 只提交 pool worktree，不碰主工作区。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { poolRootOf } from "../src/feishu/requirement-pool.ts";
import {
  alignPoolBranchWithMain,
  commitPoolChanges,
  publishPoolChanges,
  mainRepoRootForPool,
  poolRootForCwd,
  poolWorkspacePathFor,
  resetPoolWorkspaceForTests,
} from "../src/feishu/pool-workspace.ts";

const cleanup: string[] = [];
const oldEnv = {
  workspace: process.env.FEISHU_POOL_WORKSPACE,
  autosync: process.env.FEISHU_POOL_AUTOSYNC,
};

function restoreEnv() {
  if (oldEnv.workspace === undefined) delete process.env.FEISHU_POOL_WORKSPACE;
  else process.env.FEISHU_POOL_WORKSPACE = oldEnv.workspace;
  if (oldEnv.autosync === undefined) delete process.env.FEISHU_POOL_AUTOSYNC;
  else process.env.FEISHU_POOL_AUTOSYNC = oldEnv.autosync;
}

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-pool-ws-")));
  cleanup.push(dir);
  return dir;
}

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "core.quotepath=false", ...args], { encoding: "utf8" }).trim();
}

test.afterEach(() => {
  resetPoolWorkspaceForTests();
  restoreEnv();
});

test.after(() => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
});

test("环境变量指定 pool worktree 时直接使用该目录", () => {
  const root = makeTempDir();
  const workspace = join(root, "custom-pool");
  mkdirSync(join(workspace, "知识库", "需求池"), { recursive: true });
  process.env.FEISHU_POOL_WORKSPACE = workspace;
  process.env.FEISHU_POOL_AUTOSYNC = "0";
  assert.equal(poolRootForCwd(root), join(workspace, "知识库", "需求池"));
  assert.equal(poolWorkspacePathFor(root), workspace);
});

test("主工作区写需求池时自动建专属 worktree，且主工作区保持干净", () => {
  const root = makeTempDir();
  const origin = join(root, "origin.git");
  const main = join(root, "repo");
  mkdirSync(join(main, "知识库", "需求池"), { recursive: true });
  writeFileSync(join(main, "知识库", "需求池", "池说明.md"), "初始\n", "utf8");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", origin], { stdio: "ignore" });
  execFileSync("git", ["init", "--initial-branch=main", main], { stdio: "ignore" });
  gitIn(main, "config", "user.email", "test@example.com");
  gitIn(main, "config", "user.name", "Test");
  gitIn(main, "add", ".");
  gitIn(main, "commit", "-m", "init");
  gitIn(main, "remote", "add", "origin", origin);
  gitIn(main, "push", "origin", "main");
  gitIn(main, "fetch", "origin", "--quiet");

  delete process.env.FEISHU_POOL_WORKSPACE;
  process.env.FEISHU_POOL_AUTOSYNC = "0";
  resetPoolWorkspaceForTests();

  const poolRoot = poolRootOf(main);
  const workspace = poolWorkspacePathFor(main);
  assert.equal(poolRoot, join(workspace, "知识库", "需求池"));
  assert.equal(existsSync(join(poolRoot!, "池说明.md")), true);

  // 写 pool worktree 后主工作区必须仍然干净
  writeFileSync(join(poolRoot!, "新任务.md"), "任务\n", "utf8");
  assert.equal(gitIn(main, "status", "--porcelain"), "");
  assert.match(gitIn(workspace, "status", "--porcelain"), /新任务\.md/);

  const info = { mainRoot: main, workspace, poolRoot: poolRoot! };
  const committed = commitPoolChanges(info);
  assert.equal(committed.ok, true);
  assert.equal(committed.committed, true);
  assert.equal(gitIn(main, "status", "--porcelain"), "");
  assert.equal(gitIn(workspace, "log", "-1", "--pretty=%s"), "chore(任务池): 飞书面板变更同步");
  assert.equal(mainRepoRootForPool(poolRoot!), main);
});

test("publishPoolChanges 建 PR 合并后快进主工作区与 pool 分支", () => {
  const root = makeTempDir();
  const origin = join(root, "origin.git");
  const main = join(root, "repo");
  mkdirSync(join(main, "知识库", "需求池"), { recursive: true });
  writeFileSync(join(main, "知识库", "需求池", "池说明.md"), "初始\n", "utf8");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", origin], { stdio: "ignore" });
  execFileSync("git", ["init", "--initial-branch=main", main], { stdio: "ignore" });
  gitIn(main, "config", "user.email", "test@example.com");
  gitIn(main, "config", "user.name", "Test");
  gitIn(main, "add", ".");
  gitIn(main, "commit", "-m", "init");
  gitIn(main, "remote", "add", "origin", origin);
  gitIn(main, "push", "-u", "origin", "main");
  gitIn(main, "fetch", "origin", "--quiet");

  delete process.env.FEISHU_POOL_WORKSPACE;
  process.env.FEISHU_POOL_AUTOSYNC = "0";
  resetPoolWorkspaceForTests();
  const poolRoot = poolRootForCwd(main)!;
  const workspace = poolWorkspacePathFor(main);
  const info = { mainRoot: main, workspace, poolRoot };

  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const headFile = join(root, "fake-head");
  const fakeGitee = join(bin, "gitee");
  writeFileSync(
    fakeGitee,
    `#!/bin/sh
case "$1 $2" in
  "pr create")
    prev=""; head=""
    for arg in "$@"; do
      if [ "$prev" = "--head" ]; then head="$arg"; fi
      prev="$arg"
    done
    printf '%s' "$head" > "${headFile}"
    echo '{"number": 42}'
    ;;
  "pr review") exit 0 ;;
  "pr merge")
    tmp=$(mktemp -d)
    git clone "${origin}" "$tmp" >/dev/null 2>&1
    git -C "$tmp" config user.email test@example.com
    git -C "$tmp" config user.name Test
    head=$(cat "${headFile}")
    git -C "$tmp" merge --no-ff "origin/$head" -m "merge pool" >/dev/null 2>&1
    git -C "$tmp" push origin main >/dev/null 2>&1
    rm -rf "$tmp"
    echo '{"merged":true}'
    ;;
  "api "*) exit 0 ;;
esac
`,
    "utf8",
  );
  chmodSync(fakeGitee, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath ?? ""}`;
  try {
    writeFileSync(join(poolRoot, "新任务.md"), "任务\n", "utf8");
    assert.equal(commitPoolChanges(info).ok, true);
    const published = publishPoolChanges(info);
    assert.equal(published.ok, true, published.error);
    assert.equal(existsSync(join(main, "知识库", "需求池", "新任务.md")), true);
    assert.equal(gitIn(main, "status", "--porcelain"), "");
    assert.equal(gitIn(workspace, "status", "--porcelain"), "");
  } finally {
    process.env.PATH = oldPath;
  }
});

test("主线推进阶段后 alignPoolBranchWithMain 让 pool 分支跟上（无本地池提交）", () => {
  const root = makeTempDir();
  const origin = join(root, "origin.git");
  const main = join(root, "repo");
  mkdirSync(join(main, "知识库", "需求池", "开发中"), { recursive: true });
  writeFileSync(join(main, "知识库", "需求池", "池说明.md"), "初始\n", "utf8");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", origin], { stdio: "ignore" });
  execFileSync("git", ["init", "--initial-branch=main", main], { stdio: "ignore" });
  gitIn(main, "config", "user.email", "test@example.com");
  gitIn(main, "config", "user.name", "Test");
  gitIn(main, "add", ".");
  gitIn(main, "commit", "-m", "init");
  gitIn(main, "remote", "add", "origin", origin);
  gitIn(main, "push", "-u", "origin", "main");
  gitIn(main, "fetch", "origin", "--quiet");

  delete process.env.FEISHU_POOL_WORKSPACE;
  process.env.FEISHU_POOL_AUTOSYNC = "0";
  resetPoolWorkspaceForTests();
  const poolRoot = poolRootForCwd(main)!;
  const workspace = poolWorkspacePathFor(main);
  const info = { mainRoot: main, workspace, poolRoot };

  // 模拟 Pi 侧推进阶段：需求目录挪到测试中并合入主线（不经过桥接写池）
  mkdirSync(join(main, "知识库", "需求池", "测试中", "R-20261223-新需求"), { recursive: true });
  writeFileSync(
    join(main, "知识库", "需求池", "测试中", "R-20261223-新需求", "manifest.json"),
    "{\n  \"stage\": \"测试中\"\n}\n",
    "utf8",
  );
  gitIn(main, "add", ".");
  gitIn(main, "commit", "-m", "docs(req): 推进新需求至测试中");
  gitIn(main, "push", "origin", "main");
  gitIn(main, "fetch", "origin", "--quiet");
  assert.equal(existsSync(join(poolRoot, "测试中", "R-20261223-新需求")), false);

  const ff = alignPoolBranchWithMain(info);
  assert.equal(ff.ok, true, ff.error);
  assert.equal(ff.action, "ff");
  assert.equal(existsSync(join(poolRoot, "测试中", "R-20261223-新需求", "manifest.json")), true);
  assert.equal(gitIn(workspace, "status", "--porcelain"), "");

  // 已经对齐后再次调用是幂等的（不重复动作）
  const again = alignPoolBranchWithMain(info);
  assert.equal(again.ok, true);
  assert.equal(again.action, undefined);
});

test("pool 有本地池提交时 alignPoolBranchWithMain 走 rebase 跟上主线", () => {
  const root = makeTempDir();
  const origin = join(root, "origin.git");
  const main = join(root, "repo");
  mkdirSync(join(main, "知识库", "需求池"), { recursive: true });
  writeFileSync(join(main, "知识库", "需求池", "池说明.md"), "初始\n", "utf8");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", origin], { stdio: "ignore" });
  execFileSync("git", ["init", "--initial-branch=main", main], { stdio: "ignore" });
  gitIn(main, "config", "user.email", "test@example.com");
  gitIn(main, "config", "user.name", "Test");
  gitIn(main, "add", ".");
  gitIn(main, "commit", "-m", "init");
  gitIn(main, "remote", "add", "origin", origin);
  gitIn(main, "push", "-u", "origin", "main");
  gitIn(main, "fetch", "origin", "--quiet");

  delete process.env.FEISHU_POOL_WORKSPACE;
  process.env.FEISHU_POOL_AUTOSYNC = "0";
  resetPoolWorkspaceForTests();
  const poolRoot = poolRootForCwd(main)!;
  const workspace = poolWorkspacePathFor(main);
  const info = { mainRoot: main, workspace, poolRoot };

  // pool 上有本地面板写入（未推送的池提交）
  writeFileSync(join(poolRoot, "面板新任务.md"), "面板\n", "utf8");
  assert.equal(commitPoolChanges(info).committed, true);
  // 同时主线推进了新需求（另一个目录，避免文本冲突）
  mkdirSync(join(main, "知识库", "需求池", "测试中", "R-20261223-主线新需求"), { recursive: true });
  writeFileSync(
    join(main, "知识库", "需求池", "测试中", "R-20261223-主线新需求", "manifest.json"),
    "{}",
    "utf8",
  );
  gitIn(main, "add", ".");
  gitIn(main, "commit", "-m", "docs(req): 主线推进新需求");
  gitIn(main, "push", "origin", "main");
  gitIn(main, "fetch", "origin", "--quiet");

  const rebased = alignPoolBranchWithMain(info);
  assert.equal(rebased.ok, true, rebased.error);
  assert.equal(rebased.action, "rebase");
  assert.equal(existsSync(join(poolRoot, "面板新任务.md")), true);
  assert.equal(existsSync(join(poolRoot, "测试中", "R-20261223-主线新需求")), true);
  assert.equal(gitIn(workspace, "status", "--porcelain"), "");
});
