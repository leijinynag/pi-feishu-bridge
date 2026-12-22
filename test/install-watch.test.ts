import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultAgentDir,
  detectInstallDrift,
  parseReleasePath,
  releaseDirFromPath,
  resolveRunningReleaseFromArgv,
  versionOfRelease,
} from "../src/feishu/install-watch.ts";
import { createInstallDriftGuard } from "../src/feishu/install-drift-guard.ts";

const AGENT = "/home/u/.pi/agent";
const PI_PKG = "node_modules/@earendil-works/pi-coding-agent";

/** 造一个真的 managed 安装目录：releases/<ver>/node_modules/@earendil-works/pi-coding-agent/... */
function fakeInstall(releases: string[], current?: string) {
  const root = mkdtempSync(join(tmpdir(), "pi-install-"));
  const agentDir = join(root, "agent");
  for (const version of releases) {
    mkdirSync(join(agentDir, "install", "releases", version, PI_PKG), { recursive: true });
    writeFileSync(join(agentDir, "install", "releases", version, PI_PKG, "package.json"), "{}");
  }
  if (current) writeFileSync(join(agentDir, "install", "current-version"), `${current}\n`);
  return { root, agentDir, realAgent: realpathSync(agentDir) };
}

const releaseEntry = (agentDir: string, version: string) =>
  join(agentDir, "install", "releases", version, PI_PKG, "dist", "index.js");

test("parseReleasePath 取最后一个 install/releases 段，并拆出 agent 目录", () => {
  assert.deepEqual(
    parseReleasePath(`${AGENT}/install/releases/1.9.1/${PI_PKG}/dist/index.js`),
    { agentDir: AGENT, releaseDir: `${AGENT}/install/releases/1.9.1`, version: "1.9.1" },
  );
});

test("parseReleasePath 忽略非 managed 安装与非法版本段", () => {
  assert.equal(parseReleasePath("/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js"), undefined);
  assert.equal(parseReleasePath(undefined), undefined);
  assert.equal(parseReleasePath(`${AGENT}/install/releases/../node_modules/x.js`), undefined);
  assert.equal(parseReleasePath(`${AGENT}/install/releases/`), undefined);
});

test("releaseDirFromPath 与 versionOfRelease 口径一致（都用最后一个段）", () => {
  const p = `/mnt/backup/install/releases/0.0.1/node_modules/x.js/agent/install/releases/1.9.1/${PI_PKG}/dist/index.js`;
  const dir = releaseDirFromPath(p)!;
  assert.equal(versionOfRelease(dir), "1.9.1");
  assert.ok(dir.endsWith("/agent/install/releases/1.9.1"));
  assert.equal(versionOfRelease(`${AGENT}/install/releases/1.9.1`), "1.9.1");
  assert.equal(versionOfRelease(undefined), undefined);
});

test("默认 resolver 从 argv[1] 反推（覆盖真实 daemon 形状，而不是只测注入桩）", () => {
  const { agentDir } = fakeInstall(["1.9.1"]);
  const entry = releaseEntry(agentDir, "1.9.1");
  // pi 的 node_modules/.bin/pi 是软链，realpath 后才落在 release 里
  const binDir = join(agentDir, "install", "releases", "1.9.1", "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  symlinkSync(`../@earendil-works/pi-coding-agent/dist`, join(binDir, "pi"), "dir");
  assert.equal(resolveRunningReleaseFromArgv(["node", entry]), `${agentDir}/install/releases/1.9.1`);
  // data: / file: 入口（jiti 求值扩展时）与没有 argv[1] 时都不能乱认
  assert.equal(resolveRunningReleaseFromArgv(["node", "data:text/javascript,1"]), undefined);
  assert.equal(resolveRunningReleaseFromArgv(["node"]), undefined);
});

test("默认 agent 目录读 PI_CODING_AGENT_DIR（不是 PI_AGENT_DIR）", () => {
  const saved = { dir: process.env.PI_CODING_AGENT_DIR, wrong: process.env.PI_AGENT_DIR };
  try {
    process.env.PI_AGENT_DIR = "/wrong/place";
    delete process.env.PI_CODING_AGENT_DIR;
    assert.match(defaultAgentDir(), /\.pi\/agent$/);
    process.env.PI_CODING_AGENT_DIR = "/custom/agent";
    assert.equal(defaultAgentDir(), "/custom/agent");
  } finally {
    if (saved.dir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved.dir;
    if (saved.wrong === undefined) delete process.env.PI_AGENT_DIR;
    else process.env.PI_AGENT_DIR = saved.wrong;
  }
});

test("默认探测：跑在当前版本上时无漂移（真目录 + 真 exists 判定）", () => {
  const { agentDir, realAgent } = fakeInstall(["1.9.1"], "1.9.1");
  const drift = detectInstallDrift({
    agentDir,
    resolvePiPackage: () => releaseEntry(agentDir, "1.9.1"),
  });
  assert.equal(drift.drifted, false);
  assert.equal(drift.runningVersion, "1.9.1");
  assert.equal(drift.installedVersion, "1.9.1");
  assert.equal(drift.reason, undefined);
  assert.ok(drift.installedRelease?.startsWith(realAgent));
});

test("daemon 还在旧 release 上时判定为漂移", () => {
  const { agentDir } = fakeInstall(["1.8.0", "1.9.1"], "1.9.1");
  const drift = detectInstallDrift({
    agentDir,
    resolvePiPackage: () => releaseEntry(agentDir, "1.8.0"),
  });
  assert.equal(drift.drifted, true);
  assert.equal(drift.runningVersion, "1.8.0");
  assert.equal(drift.installedVersion, "1.9.1");
});

test("旧 release 目录已被 pi update 删掉时仍能判定（realpath 失败不误判）", () => {
  const { agentDir } = fakeInstall(["1.9.1"], "1.9.1");
  const drift = detectInstallDrift({
    agentDir,
    resolvePiPackage: () => releaseEntry(agentDir, "1.8.0"), // 目录不存在
  });
  assert.equal(drift.drifted, true);
  assert.equal(drift.runningVersion, "1.8.0");
});

test("软链 agent 目录（/home → /data00）不会被当成两套安装", () => {
  const { root, agentDir } = fakeInstall(["1.9.1"], "1.9.1");
  const link = join(root, "agent-link");
  symlinkSync(agentDir, link, "dir");
  // 进程跑在软链路径下，current-version 从真实路径读
  const drift = detectInstallDrift({
    agentDir: realpathSync(agentDir),
    resolvePiPackage: () => releaseEntry(link, "1.9.1"),
  });
  assert.equal(drift.drifted, false);
  assert.equal(drift.reason, undefined);
});

test("current-version 指向的 release 还没落盘时不重启（等 update 装完）", () => {
  const { agentDir } = fakeInstall(["1.8.0"], "2.0.0");
  const drift = detectInstallDrift({
    agentDir,
    resolvePiPackage: () => releaseEntry(agentDir, "1.8.0"),
  });
  assert.equal(drift.drifted, false);
  assert.equal(drift.reason, "installed_release_missing");
});

test("另一个 agent 目录的 release 不触发本目录重启", () => {
  const mine = fakeInstall(["1.8.0"], "1.9.1");
  const other = fakeInstall(["1.8.0"], "1.9.1");
  const drift = detectInstallDrift({
    agentDir: mine.agentDir,
    resolvePiPackage: () => releaseEntry(other.agentDir, "1.9.1"),
  });
  assert.equal(drift.drifted, false);
  assert.equal(drift.reason, "different_agent_dir");
});

test("两边任一侧未知时一律视为无法判定", () => {
  const { agentDir } = fakeInstall(["1.9.1"], "1.9.1");
  const noRunning = detectInstallDrift({ agentDir, resolvePiPackage: () => undefined });
  assert.equal(noRunning.drifted, false);
  assert.equal(noRunning.reason, "no_running_release");

  const noVersion = detectInstallDrift({
    agentDir,
    resolvePiPackage: () => releaseEntry(agentDir, "1.9.1"),
    readCurrentVersion: () => undefined,
  });
  assert.equal(noVersion.drifted, false);
  assert.equal(noVersion.reason, "no_current_version");
});

// ---------------------------------------------------------------- guard 动作侧

const driftResult = (over: Partial<ReturnType<typeof detectInstallDrift>> = {}) => ({
  runningRelease: `${AGENT}/install/releases/1.8.0`,
  runningVersion: "1.8.0",
  installedRelease: `${AGENT}/install/releases/1.9.1`,
  installedVersion: "1.9.1",
  drifted: true,
  ...over,
});

function makeGuard(over: Partial<Parameters<typeof createInstallDriftGuard>[0]> = {}) {
  const calls = { restart: 0, shutdown: 0, timers: [] as Array<{ fn: () => void; ms: number }>, debug: [] as string[] };
  const guard = createInstallDriftGuard({
    probe: () => driftResult(),
    isDaemon: () => true,
    hasAnyActiveRun: () => false,
    restart: async () => {
      calls.restart += 1;
      return { ok: true };
    },
    scheduleShutdown: (fn, ms) => calls.timers.push({ fn, ms }),
    shutdown: () => {
      calls.shutdown += 1;
    },
    debug: (event) => calls.debug.push(event),
    ...over,
  });
  return { guard, calls };
}

test("漂移时重启一次、回空正文（重启卡片已发），1.2s 后才杀自己", async () => {
  const { guard, calls } = makeGuard();
  assert.equal(await guard({ messageId: "m1", chatId: "c1" }), "");
  assert.equal(calls.restart, 1);
  assert.equal(calls.timers.length, 1);
  assert.equal(calls.timers[0].ms, 1200);
  assert.equal(calls.shutdown, 0, "调度之后还没到点，不应该立刻退出");
  calls.timers[0].fn();
  assert.equal(calls.shutdown, 1);
  // 同一进程内不再触发第二次
  assert.equal(await guard({ messageId: "m2", chatId: "c1" }), undefined);
  assert.equal(calls.restart, 1);
});

test("有会话在生成时只提示、不重启，下一句话再试", async () => {
  const { guard, calls } = makeGuard({ hasAnyActiveRun: () => true });
  const reply = await guard({ messageId: "m1", chatId: "c1" });
  assert.match(String(reply), /已升级（1\.8\.0 → 1\.9\.1）/);
  assert.match(String(reply), /再发一条消息/);
  assert.equal(calls.restart, 0);
  assert.equal(calls.timers.length, 0);
});

test("检查时不忙、请求重启时已有回复在生成：把实时忙状态交给 restart，不排 shutdown", async () => {
  let callsToHasActiveRun = 0;
  const { guard, calls } = makeGuard({
    hasAnyActiveRun: () => {
      callsToHasActiveRun += 1;
      return callsToHasActiveRun > 1; // 第一次检查空闲，请求重启时另一个会话已开始生成
    },
    restart: async ({ hasActiveRun }) =>
      hasActiveRun
        ? { ok: false, error: "当前还有回复在生成。等它结束再试，或发 `/restart force` 强制中止并重启。" }
        : { ok: true },
  });
  const reply = await guard({ messageId: "m1", chatId: "c1" });
  assert.match(String(reply), /自动重启没成功：当前还有回复在生成/);
  assert.equal(calls.timers.length, 0, "不应调度 shutdown");
});

test("重启失败时复位，下一次消息还能重试", async () => {
  let attempt = 0;
  const { guard, calls } = makeGuard({
    restart: async () => {
      attempt += 1;
      return attempt === 1 ? { ok: false, error: "gateway 锁被占用" } : { ok: true };
    },
  });
  const failed = await guard({ messageId: "m1", chatId: "c1" });
  assert.match(String(failed), /自动重启没成功：gateway 锁被占用/);
  assert.equal(calls.timers.length, 0);
  assert.equal(await guard({ messageId: "m2", chatId: "c1" }), "");
  assert.equal(attempt, 2);
});

test("重启抛错也不吞消息，下一句仍可重试", async () => {
  let attempt = 0;
  const { guard } = makeGuard({
    restart: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("spawn ENOENT");
      return { ok: true };
    },
  });
  assert.match(String(await guard({ messageId: "m1", chatId: "c1" })), /自动重启报错/);
  assert.equal(await guard({ messageId: "m2", chatId: "c1" }), "");
});

test("非 daemon（TUI）不重启，也不探测", async () => {
  let probed = 0;
  const { guard, calls } = makeGuard({
    isDaemon: () => false,
    probe: () => {
      probed += 1;
      return driftResult();
    },
  });
  assert.equal(await guard({ messageId: "m1", chatId: "c1" }), undefined);
  assert.equal(probed, 0);
  assert.equal(calls.restart, 0);
});

test("无漂移时放行，且解析失败只记一次日志", async () => {
  const { guard, calls } = makeGuard({
    probe: () => driftResult({ drifted: false, reason: "no_running_release" }),
  });
  assert.equal(await guard({ messageId: "m1", chatId: "c1" }), undefined);
  assert.equal(await guard({ messageId: "m2", chatId: "c1" }), undefined);
  assert.deepEqual(calls.debug, ["feishu.install_drift.unresolved"]);
});

// --------------------------------------------- beforePrompt 门在 handler 里的接线

async function runHandler(hook: (input: { msg: { messageId: string }; key: string }) => Promise<string | undefined>) {
  // 认领/去重落盘是跨进程持久的，消息 id 必须每次唯一
  const messageId = `om_drift_${process.pid}_${Math.random().toString(36).slice(2)}`;
  const { FeishuMessageHandler } = await import("../src/feishu/message-handler.ts");
  const replies: Array<{ messageId: string; text: string }> = [];
  const prompted: string[] = [];
  const transport = {
    getBotOpenId: () => "ou_bot",
    replyText: async (messageId: string, text: string) => {
      replies.push({ messageId, text });
    },
    sendText: async () => undefined,
    replyCard: async () => "om_card",
    createCard: async () => "om_card",
    settleReaction: async () => undefined,
  };
  const conversations = {
    getStatus: () => ({ cwd: "/tmp/drift", hasActiveRun: false }),
    hasAnyActiveRun: () => false,
    bindConversation: () => undefined,
    promptWithImages: async (_key: string, prompt: string) => {
      prompted.push(prompt);
    },
    getSelectedModel: async () => ({ provider: "fake", id: "fake", supportsImage: false }),
  };
  const handler = new FeishuMessageHandler(conversations as any, () => transport as any, undefined, {
    beforePrompt: hook,
  });
  await handler.handle({
    messageId,
    chatId: "oc_drift",
    chatType: "p2p",
    chatMode: "p2p",
    senderOpenId: "ou_user",
    msgType: "text",
    content: JSON.stringify({ text: "帮我看看这个" }),
  } as any);
  return { replies, prompted, conversations, messageId };
}

test("beforePrompt 回复走 replyText，并且不会再调模型", async () => {
  const { replies, prompted, messageId } = await runHandler(async () => "桥接要重启，稍后重发");
  assert.deepEqual(replies, [{ messageId, text: "桥接要重启，稍后重发" }]);
  assert.equal(prompted.length, 0);
});

test("beforePrompt 返回空串时不额外回正文（重启卡片已发）", async () => {
  const { replies, prompted } = await runHandler(async () => "");
  assert.equal(replies.length, 0);
  assert.equal(prompted.length, 0);
});

test("beforePrompt 返回 undefined 时照旧交给模型", async () => {
  const { prompted } = await runHandler(async () => undefined);
  assert.equal(prompted.length, 1);
});
