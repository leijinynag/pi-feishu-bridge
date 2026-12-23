/**
 * 运行态标记（播报/头像/提前@/建群错误）落本地忽略目录的回归用例：
 * 飞书桥接的定时器与工具不得再写仓库 manifest，避免只读工作区出现未提交改动。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import {
  needRuntimeStatePath,
  readNeedRuntimeState,
  readNoticedStagesState,
  resetMainRootCacheForTests,
  setNeedAnnouncedStage,
  setNeedAvatarStage,
  setNeedGroupError,
} from "../src/feishu/need-runtime-state.ts";

test("运行态标记只写 .pi/feishu 本地状态，不改仓库 manifest", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-runtime-state-"));
  try {
    const dir = join(cwd, "知识库", "需求池", "开发中", "R-DEMO");
    mkdirSync(dir, { recursive: true });
    const manifestFile = join(dir, "manifest.json");
    const manifestText = JSON.stringify({ id: "R-DEMO", name: "演示", stage: "开发中" }, null, 2) + "\n";
    writeFileSync(manifestFile, manifestText, "utf8");

    setNeedAnnouncedStage(dir, "开发中");
    setNeedAvatarStage(dir, "测试中");
    setNeedGroupError(dir, "建群失败原因");
    assert.equal(readFileSync(manifestFile, "utf8"), manifestText, "manifest 不得被运行态写入改动");
    const file = needRuntimeStatePath(dir);
    assert.equal(file, join(cwd, ".pi", "feishu", "need-runtime-state.json"));
    assert.equal(existsSync(file), true);
    const state = readNeedRuntimeState(dir);
    assert.equal(state.announced_stage, "开发中");
    assert.equal(state.avatar_stage, "测试中");
    assert.equal(state.group_error, "建群失败原因");
    assert.deepEqual(readNoticedStagesState(dir), []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("旧 manifest 字段可被一次性回退读取，写入本地状态后不再回退", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-runtime-legacy-"));
  try {
    const dir = join(cwd, "知识库", "需求池", "测试中", "R-OLD");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        id: "R-OLD",
        name: "旧任务",
        stage: "测试中",
        announced_stage: "开发中",
        noticed_stages: ["开发中"],
      }, null, 2),
      "utf8",
    );
    assert.equal(readNeedRuntimeState(dir).announced_stage, "开发中");
    assert.deepEqual(readNoticedStagesState(dir), ["开发中"]);
    setNeedAnnouncedStage(dir, "测试中");
    assert.equal(readNeedRuntimeState(dir).announced_stage, "测试中");
    // 本地状态文件存在后以它为准，修改旧 manifest 不影响读取
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
    manifest.announced_stage = "分析中";
    writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    assert.equal(readNeedRuntimeState(dir).announced_stage, "测试中");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

/** 建一个「主工作区 + 特性分支 worktree」的真实 git 环境 */
function makeWorktreeFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-state-wt-")));
  const mainRoot = join(root, "repo");
  mkdirSync(mainRoot, { recursive: true });
  const gitc = (args: string[]) =>
    execFileSync(
      "git",
      ["-C", mainRoot, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  gitc(["init", "-q"]);
  gitc(["commit", "-q", "--allow-empty", "-m", "init"]);
  const wtRoot = join(root, "repo-dev");
  gitc(["worktree", "add", "-q", "-b", "dev/r-test", wtRoot]);
  return { root, mainRoot, wtRoot, gitc };
}

test("TC-BRIDGE-STATE-01 特性 worktree 与主工作区共用同一份状态文件（以 main 为准）", () => {
  const { root, mainRoot, wtRoot, gitc } = makeWorktreeFixture();
  try {
    const rel = ["知识库", "需求池", "开发中", "R-WT"];
    const mainNeed = join(mainRoot, ...rel);
    const wtNeed = join(wtRoot, ...rel);
    mkdirSync(mainNeed, { recursive: true });
    mkdirSync(wtNeed, { recursive: true });
    resetMainRootCacheForTests();

    const expected = join(mainRoot, ".pi", "feishu", "need-runtime-state.json");
    assert.equal(needRuntimeStatePath(wtNeed), expected, "worktree 里的需求也要落到主工作区");
    assert.equal(needRuntimeStatePath(mainNeed), expected);

    // 从 worktree 推进阶段写的标记，主工作区能直接读到（不会重复播报/重复 @）
    setNeedAnnouncedStage(wtNeed, "开发中");
    assert.equal(readNeedRuntimeState(mainNeed).announced_stage, "开发中");
    setNeedAnnouncedStage(mainNeed, "测试中");
    assert.equal(readNeedRuntimeState(wtNeed).announced_stage, "测试中");
  } finally {
    resetMainRootCacheForTests();
    try {
      gitc(["worktree", "remove", "--force", join(root, "repo-dev")]);
    } catch {
      // 清理失败不影响断言结果
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("TC-BRIDGE-STATE-02 非 git 目录仍落就近工作区（单测/普通目录行为不变）", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-state-plain-"));
  try {
    const dir = join(cwd, "知识库", "需求池", "开发中", "R-PLAIN");
    mkdirSync(dir, { recursive: true });
    resetMainRootCacheForTests();
    assert.equal(needRuntimeStatePath(dir), join(cwd, ".pi", "feishu", "need-runtime-state.json"));
  } finally {
    resetMainRootCacheForTests();
    rmSync(cwd, { recursive: true, force: true });
  }
});
