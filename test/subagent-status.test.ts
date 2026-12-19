/**
 * pi-subagents 状态快照纯逻辑测试：解析 / 归并 / 脱敏 / 横幅 / 状态卡。
 * 卡片结构断言参照 AGENTS.md 的「结构 + 长度上限」要求。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  SUBAGENT_WIDGET_KEY,
  SUBAGENT_WIDGET_PREFIX,
  formatElapsedQuantized,
  parseSubagentSnapshot,
  parseSubagentWidgetContent,
  renderSubagentBanner,
  renderSubagentStatusCard,
  sanitizeSubagentText,
  snapshotFromFleet,
  summarizeSubagentSnapshot,
} from "../src/feishu/subagent-status.ts";

const T0 = 1_700_000_000_000;

function snapshotPayload(runs: unknown[]) {
  return {
    kind: "pi-subagents.async-status-snapshot",
    version: 1,
    generatedAt: T0,
    runs,
  };
}

test("widget 载荷解析：只认 subagent-async 与 PI_SUBAGENT_ASYNC_JSON 前缀", () => {
  const payload = snapshotPayload([
    { id: "run-1", kind: "subagent", label: "reviewer", state: "running", agent: "reviewer", children: [] },
  ]);
  const parsed = parseSubagentWidgetContent(SUBAGENT_WIDGET_KEY, [`${SUBAGENT_WIDGET_PREFIX}${JSON.stringify(payload)}`]);
  assert.equal(typeof parsed === "object" && parsed?.runs[0]?.id, "run-1");

  assert.equal(parseSubagentWidgetContent("other-widget", [`${SUBAGENT_WIDGET_PREFIX}{}`]), undefined);
  assert.equal(parseSubagentWidgetContent(SUBAGENT_WIDGET_KEY, undefined), "empty");
  assert.equal(parseSubagentWidgetContent(SUBAGENT_WIDGET_KEY, () => {}), undefined);
  assert.equal(parseSubagentWidgetContent(SUBAGENT_WIDGET_KEY, [`${SUBAGENT_WIDGET_PREFIX}{bad json`]), undefined);
});

test("快照校验：kind/version 不符按不可用处理，缺字段节点被丢弃", () => {
  assert.equal(parseSubagentSnapshot({ kind: "wrong", version: 1, runs: [] }), undefined);
  assert.equal(parseSubagentSnapshot({ kind: "pi-subagents.async-status-snapshot", version: 2, runs: [] }), undefined);
  const parsed = parseSubagentSnapshot({
    kind: "pi-subagents.async-status-snapshot",
    version: 1,
    runs: [null, "x", { id: "r1", state: "running" }],
  });
  assert.equal(parsed?.runs.length, 1);
  assert.equal(parsed?.runs[0].id, "r1");
});

test("归并活跃条目：优先列出活跃子步骤，带 progressText 与 currentTool", () => {
  const snapshot = parseSubagentSnapshot(snapshotPayload([
    {
      id: "run-1",
      kind: "subagent",
      label: "reviewer",
      state: "running",
      startedAt: T0,
      children: [
        {
          id: "step:0",
          kind: "step",
          label: "reviewer",
          state: "running",
          agent: "reviewer",
          startedAt: T0 + 1000,
          progressText: "正在独立评审 /repo/secret/file.ts",
          activity: { currentTool: "bash", turnCount: 3, toolCount: 4 },
        },
        { id: "step:1", kind: "step", label: "worker", state: "queued", agent: "worker", startedAt: T0 + 2000 },
      ],
    },
  ]))!;
  const view = summarizeSubagentSnapshot(snapshot);
  assert.equal(view.activeCount, 2);
  assert.equal(view.active[0].agent, "reviewer");
  assert.match(view.active[0].activity ?? "", /正在独立评审/);
  assert.match(view.active[0].activity ?? "", /bash/);
  assert.equal(view.active[0].activity?.includes("/repo/secret"), false, "路径需脱敏");
  assert.equal(view.active[1].state, "queued");
  assert.equal(view.hasFailure, false);
});

test("归并：无活跃子节点时回落父 run；失败状态会置 hasFailure", () => {
  const snapshot = parseSubagentSnapshot(snapshotPayload([
    { id: "run-2", kind: "subagent", label: "scout", state: "running", agent: "scout", startedAt: T0 + 50 },
    { id: "run-3", kind: "subagent", label: "worker", state: "failed", agent: "worker" },
  ]))!;
  const view = summarizeSubagentSnapshot(snapshot);
  assert.equal(view.activeCount, 1);
  assert.equal(view.active[0].agent, "scout");
  assert.equal(view.hasFailure, true);
  assert.equal(summarizeSubagentSnapshot(undefined).activeCount, 0);
});

test("fleet 兜底：把 activity 拆成 progressText / currentTool", () => {
  const snap = snapshotFromFleet({
    version: 1,
    entries: [{ key: "fleet-1", agent: "reviewer", startedAt: T0, activity: "正在独立评审 · bash" }],
  });
  assert.equal(snap?.runs[0].agent, "reviewer");
  assert.equal(snap?.runs[0].progressText, "正在独立评审");
  assert.equal(snap?.runs[0].activity?.currentTool, "bash");
  assert.equal(snapshotFromFleet({ entries: [] })?.runs.length, 0);
});

test("文本脱敏：单行化、密钥打码、绝对路径只留 basename、超长截断", () => {
  assert.equal(sanitizeSubagentText("a\nb   c"), "a b c");
  assert.equal(sanitizeSubagentText("key=ghp_12345678901234567890"), "key=***");
  const sanitized = sanitizeSubagentText("查看 /Users/kiki/project/secret.ts 的输出");
  assert.equal(sanitized.includes("/Users/kiki"), false);
  assert.match(sanitized, /…\/secret\.ts/);
  assert.equal(sanitizeSubagentText("x".repeat(100), 20).length, 20);
  assert.equal(sanitizeSubagentText("x".repeat(100), 20).endsWith("…"), true);
});

test("耗时量化到 5s 粒度：不会每秒触发卡片更新文案", () => {
  assert.equal(formatElapsedQuantized(4_999), "0s");
  assert.equal(formatElapsedQuantized(5_000), "5s");
  assert.equal(formatElapsedQuantized(65_000), "1:05");
});

test("横幅：最多列 3 个 + 等 N 个，带状态与耗时，长度受限", () => {
  const entries = [1, 2, 3, 4].map((i) => ({
    id: `run-${i}`,
    agent: `agent${i}`,
    state: "running",
    activity: "bash",
    startedAt: T0,
  }));
  const line = renderSubagentBanner(entries, T0 + 65_000);
  assert.equal(line.startsWith("🤖 子任务 4 个："), true);
  assert.equal(line.includes("等 4 个"), true);
  assert.equal(line.includes("agent4"), false);
  assert.match(line, /1:05/);
  assert.equal(renderSubagentBanner(entries, T0, 30).length, 30);
  assert.equal(renderSubagentBanner([], T0), "");
});

test("状态卡：active/frozen/done 三态结构、文案与长度上限", () => {
  const entries = [1, 2, 3, 4, 5, 6].map((i) => ({
    id: `run-${i}`,
    agent: `agent${i}`,
    state: "running",
    activity: "正在检查 /tmp/a/b.ts 并运行 bash",
    startedAt: T0,
  }));
  const view = { active: entries, activeCount: 6, totalRuns: 6, hasFailure: false };

  const active: any = renderSubagentStatusCard(view, { phase: "active", now: T0 + 10_000 });
  assert.equal(active.config.wide_screen_mode, true);
  assert.match(active.header.title.content, /6 个进行中/);
  assert.equal(active.header.template, "blue");
  const activeBody = active.elements[0].text.content;
  assert.match(activeBody, /agent1/);
  assert.match(activeBody, /另有 1 个/);
  assert.equal(activeBody.includes("/tmp/a/b.ts"), false);
  assert.equal(activeBody.length <= 2500, true);
  assert.equal(JSON.stringify(active).length < 30_000, true, "整卡必须低于飞书 30KB 上限");

  const frozen: any = renderSubagentStatusCard(view, { phase: "frozen", now: T0 });
  assert.equal(frozen.header.template, "grey");
  assert.match(frozen.header.title.content, /转入当前回复/);
  assert.match(frozen.elements[0].text.content, /当前回复卡顶部/);

  const done: any = renderSubagentStatusCard({ ...view, active: [], activeCount: 0, hasFailure: false }, { phase: "done" });
  assert.equal(done.header.template, "green");
  assert.match(done.header.title.content, /已结束/);
  const failed: any = renderSubagentStatusCard({ ...view, active: [], activeCount: 0, hasFailure: true }, { phase: "done" });
  assert.equal(failed.header.template, "orange");
  assert.match(failed.header.title.content, /已结束/);
});
