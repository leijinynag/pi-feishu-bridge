/**
 * 群头像设置的纯逻辑用例（不联网、不真调飞书）。
 * 覆盖：阶段→图片映射、图片资源存在、缓存路径、PUT 回读校验、阶段快照。
 * 自动扫池同步已去掉（2026-12-24）：头像由主会话在阶段推进时主动设（Skill feishu-collab §2.7）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GROUP_STAGES,
  AVATAR_STAGES,
  avatarAssetPath,
  avatarCachePath,
  isAvatarStage,
  isGroupStage,
  applyGroupStageAvatar,
  avatarKeyMatches,
  ensureGroupStageAvatar,
} from "../src/feishu/group-stage.ts";

const roots: string[] = [];

/** 临时目录（供缓存文件等用） */
function makeRoot(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-avatar-root-"));
  roots.push(base);
  return base;
}

function writeManifest(dir: string, data: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test("TC-POOL-25 六个阶段各有图片资源，且能定位到文件", () => {
  assert.deepEqual([...GROUP_STAGES], ["分析中", "开发中", "测试中", "待发布"]);
  // 头像阶段比播报阶段多「规划中」与「已发生产」（2026-12-21 用户要求：规划中建群即有头像、上线后换成已发布）
  assert.deepEqual([...AVATAR_STAGES], ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"]);
  for (const stage of AVATAR_STAGES) {
    const file = avatarAssetPath(stage);
    assert.ok(file.endsWith(".png"), file);
    const size = statSync(file).size;
    assert.ok(size > 1000, `${stage} 图片疑似损坏：${size} 字节`);
  }
  // 六个阶段用的是六张不同的图
  const paths = new Set(AVATAR_STAGES.map((stage) => avatarAssetPath(stage)));
  assert.equal(paths.size, 6);
  assert.ok(avatarAssetPath("规划中").endsWith("planning.png"));
  assert.ok(avatarAssetPath("已发生产").endsWith("released.png"));
  // 非法阶段名不算（播报/建群仍只认四个推进阶段）
  assert.equal(isGroupStage("规划中"), false);
  assert.equal(isGroupStage("已发生产"), false);
  assert.equal(isGroupStage("开发中"), true);
  // 头像阶段含规划中与已发生产
  assert.equal(isAvatarStage("规划中"), true);
  assert.equal(isAvatarStage("已发生产"), true);
  assert.equal(isAvatarStage("不存在"), false);
});

test("TC-POOL-28 image_key 缓存落在工作区 .pi/feishu 下", () => {
  assert.equal(avatarCachePath("/w/x"), "/w/x/.pi/feishu/group-avatars.json");
});

// 2026-12-21 用户反馈「创建群聊后没有自动更新头像」：规划中目录的群也要进同步计划
// （需求新建时就建群，任务停在规划中，之前规划中不在扫描范围，群一直是默认头像）
test("TC-POOL-79 applyGroupStageAvatar 用 PUT 更新群信息并回读校验", async () => {
  const calls: { url: string; method: string; data?: unknown }[] = [];
  const fakeTransport = {
    requestApi: async (req: { url: string; method: string; data?: unknown }) => {
      calls.push(req);
      if (req.method === "GET") {
        return { code: 0, data: { avatar: "https://s3-imfile.feishucdn.com/x/v3_fake_key~?image_size=100x100" } };
      }
      return { code: 0 };
    },
  } as unknown as Parameters<typeof applyGroupStageAvatar>[0];
  const cwd = makeRoot();
  const cacheFile = join(cwd, "group-avatars.json");
  // 缓存里已有 key，避免真去上传图片
  const ok = await applyGroupStageAvatar(fakeTransport, "oc_demo", "开发中", cacheFile, { 开发中: "v3_fake_key" });
  assert.equal(ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "PUT");
  assert.equal(calls[0].url, "/open-apis/im/v1/chats/oc_demo");
  assert.deepEqual(calls[0].data, { avatar: "v3_fake_key" });
  // 改完必须回读群信息，确认头像真的换了
  assert.equal(calls[1].method, "GET");
  assert.equal(calls[1].url, "/open-apis/im/v1/chats/oc_demo");
});

test("TC-POOL-168 PUT 返回 code != 0 时不算成功，也不回读", async () => {
  const calls: { method: string }[] = [];
  const fakeTransport = {
    requestApi: async (req: { method: string }) => {
      calls.push(req);
      return { code: 230020, msg: "no permission" };
    },
  } as unknown as Parameters<typeof applyGroupStageAvatar>[0];
  const cacheFile = join(makeRoot(), "group-avatars.json");
  const ok = await applyGroupStageAvatar(fakeTransport, "oc_demo", "开发中", cacheFile, { 开发中: "v3_fake_key" });
  assert.equal(ok, false);
  assert.deepEqual(
    calls.map((call) => call.method),
    ["PUT"],
  );
});

// TC-POOL-169：飞书对无效 image_key 也回 code=0，必须靠回读头像识破「假成功」
test("TC-POOL-169 PUT 回 code=0 但头像没变，仍判失败", async () => {
  const fakeTransport = {
    requestApi: async (req: { method: string }) => {
      if (req.method === "GET") {
        return { code: 0, data: { avatar: "https://s3-imfile.feishucdn.com/x/v3_default_emoji~" } };
      }
      return { code: 0, msg: "success" };
    },
  } as unknown as Parameters<typeof applyGroupStageAvatar>[0];
  const cacheFile = join(makeRoot(), "group-avatars.json");
  const ok = await applyGroupStageAvatar(fakeTransport, "oc_demo", "待发布", cacheFile, { 待发布: "v3_want_key" });
  assert.equal(ok, false);
});

// TC-POOL-170：头像已一致时只回读、不重复 PUT（定时同步每 5 分钟一轮，不能反复写）
test("TC-POOL-170 ensureGroupStageAvatar 已一致时零写入", async () => {
  const calls: { method: string }[] = [];
  const fakeTransport = {
    requestApi: async (req: { method: string }) => {
      calls.push(req);
      return { code: 0, data: { avatar: "https://cdn/v3_same_key~" } };
    },
  } as unknown as Parameters<typeof ensureGroupStageAvatar>[0];
  const cacheFile = join(makeRoot(), "group-avatars.json");
  const ok = await ensureGroupStageAvatar(fakeTransport, "oc_demo", "测试中", cacheFile, { 测试中: "v3_same_key" });
  assert.equal(ok, true);
  assert.deepEqual(
    calls.map((call) => call.method),
    ["GET"],
  );
});

// TC-POOL-171：头像比对是「URL 里包含该 image_key」，不是全等
test("TC-POOL-171 avatarKeyMatches 用包含关系比对并拒绝空值", () => {
  assert.equal(avatarKeyMatches("https://cdn/v1/abc-123~?image_size=100x100", "abc-123"), true);
  assert.equal(avatarKeyMatches("abc-123", "abc-123"), true);
  assert.equal(avatarKeyMatches("https://cdn/v1/other~", "abc-123"), false);
  assert.equal(avatarKeyMatches(undefined, "abc-123"), false);
  assert.equal(avatarKeyMatches("https://cdn/v1/abc-123~", ""), false);
});
