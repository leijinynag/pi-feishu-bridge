/**
 * 群头像状态同步的纯逻辑用例（不联网、不真调飞书）。
 * 覆盖：阶段→图片映射、图片资源存在、幂等计划、需求池扫描过滤。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GROUP_STAGES,
  AVATAR_STAGES,
  avatarAssetPath,
  avatarCachePath,
  collectAvatarSyncItems,
  isAvatarStage,
  isGroupStage,
  planAvatarUpdates,
  applyGroupStageAvatar,
  avatarKeyMatches,
  ensureGroupStageAvatar,
  type AvatarSyncItem,
} from "../src/feishu/group-stage.ts";

const roots: string[] = [];

function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-avatar-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of AVATAR_STAGES) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return root;
}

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

test("TC-POOL-26 幂等计划：只挑「头像阶段 ≠ 所在阶段」且有群的", () => {
  const items: AvatarSyncItem[] = [
    { dir: "/a", chatId: "oc_1", stage: "开发中", avatarStage: "分析中" },
    { dir: "/b", chatId: "oc_2", stage: "开发中", avatarStage: "开发中" },
    { dir: "/c", chatId: "oc_3", stage: "测试中" },
    { dir: "/d", chatId: "", stage: "测试中" },
  ];
  const plan = planAvatarUpdates(items);
  assert.deepEqual(
    plan.map((item) => item.dir),
    ["/a", "/c"],
  );
});

test("TC-POOL-27 扫需求池：只收有 group_chat_id 的，坏文件跳过", () => {
  const root = makePool();
  writeManifest(join(root, "分析中", "R-1"), { id: "R-1", group_chat_id: "oc_a", avatar_stage: "分析中" });
  writeManifest(join(root, "开发中", "R-2"), { id: "R-2", group_chat_id: "oc_b" });
  writeManifest(join(root, "测试中", "R-3"), { id: "R-3" }); // 没建群
  writeManifest(join(root, "待发布", "R-4"), { id: "R-4", group_chat_id: "" }); // 群已丢
  mkdirSync(join(root, "测试中", "R-坏"), { recursive: true });
  writeFileSync(join(root, "测试中", "R-坏", "manifest.json"), "{ 坏掉了", "utf8");

  const items = collectAvatarSyncItems(root);
  assert.deepEqual(
    items.map((item) => item.chatId).sort(),
    ["oc_a", "oc_b"],
  );
  assert.equal(items.find((item) => item.chatId === "oc_b")?.stage, "开发中");
  // 只有 R-2 需要换头像
  assert.deepEqual(
    planAvatarUpdates(items).map((item) => item.chatId),
    ["oc_b"],
  );
});

test("TC-POOL-28 image_key 缓存落在工作区 .pi/feishu 下", () => {
  assert.equal(avatarCachePath("/w/x"), "/w/x/.pi/feishu/group-avatars.json");
});

// 2026-12-21 用户反馈「创建群聊后没有自动更新头像」：规划中目录的群也要进同步计划
// （需求新建时就建群，任务停在规划中，之前规划中不在扫描范围，群一直是默认头像）
test("TC-POOL-173 规划中目录的群也进头像同步，计划更新到规划中图", () => {
  const root = makePool();
  writeManifest(join(root, "规划中", "R-new"), { id: "R-new", group_chat_id: "oc_planning" });
  const items = collectAvatarSyncItems(root);
  const hit = items.find((item) => item.chatId === "oc_planning");
  assert.ok(hit, "规划中的群应被扫到");
  assert.equal(hit.stage, "规划中");
  assert.ok(avatarAssetPath(hit.stage).endsWith("planning.png"));
  assert.deepEqual(
    planAvatarUpdates(items).map((item) => item.chatId),
    ["oc_planning"],
  );
});

// 2026-12-21 用户要求：已发布生产的也要把对应群聊头像更新为「已发布」
test("TC-POOL-172 已发生产目录的群也进头像同步，计划更新到已发布", () => {
  const root = makePool();
  writeManifest(join(root, "已发生产", "R-old"), { id: "R-old", group_chat_id: "oc_released" });
  const items = collectAvatarSyncItems(root);
  const hit = items.find((item) => item.chatId === "oc_released");
  assert.ok(hit, "已发生产的群应被扫到");
  assert.equal(hit.stage, "已发生产");
  assert.ok(avatarAssetPath(hit.stage).endsWith("released.png"));
  assert.deepEqual(
    planAvatarUpdates(items).map((item) => item.chatId),
    ["oc_released"],
  );
});

// TC-POOL-79：改群头像必须用 PUT（PATCH 实测 404，写了也白写），且改完要回读校验
// TC-POOL-168：PUT 返回业务错误码（code != 0）不得当成功——SDK 的 request 不抛异常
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
