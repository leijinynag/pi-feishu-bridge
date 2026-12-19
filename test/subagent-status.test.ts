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

test("状态卡只展示人数，区分运行与排队；结构、字节上限和终态峰值", () => {
  const view = summarizeSubagentSnapshot({ runs: [{ id: "w", kind: "workflow", state: "running", children: [
    { id: "a", kind: "step", agent: "reviewer", state: "running", progressText: "敏感任务".repeat(10000) },
    { id: "b", kind: "step", agent: "scout", state: "running", activity: { currentTool: "bash" } },
    { id: "c", kind: "step", label: "机密", state: "queued" },
    { id: "check", kind: "host-step", state: "running" },
  ] }] });
  const active: any = renderSubagentStatusCard(view, { phase: "active" });
  assert.equal(active.config.wide_screen_mode, true);
  assert.equal(active.config.update_multi, true);
  assert.equal(active.header.template, "blue");
  assert.equal(active.header.title.tag, "plain_text");
  assert.match(active.header.title.content, /2 个运行中 · 1 个排队/);
  assert.equal(active.elements.length, 1);
  assert.equal(active.elements[0].tag, "div");
  assert.ok(active.elements[0].text.content.length > 0 && active.elements[0].text.content.length <= 2500);
  assert.doesNotMatch(JSON.stringify(active), /reviewer|scout|敏感任务|机密|bash/);
  assert.ok(Buffer.byteLength(JSON.stringify(active)) < 30_000);
  const done: any = renderSubagentStatusCard(summarizeSubagentSnapshot(), { phase: "done", peak: 2 });
  assert.match(done.header.title.content, /已结束/);
  assert.match(done.elements[0].text.content, /峰值.*2 个/);
  assert.equal(done.header.template, "green");
  const failed: any = renderSubagentStatusCard({ ...view, hasFailure: true }, { phase: "done", peak: 2 });
  assert.equal(failed.header.template, "orange");
  assert.match(failed.elements[0].text.content, /失败|停止/);
});

test("调度器、宿主步骤、完成的父节点不算人，嵌套代理和同名分支按身份计数", () => {
  const leaf = { id: "step:0", kind: "step", agent: "scout", state: "running" };
  const nested = { id: "child", kind: "subagent", state: "running", children: [leaf] };
  const graph = { id: "flow", kind: "workflow", state: "running", children: [
    { ...leaf, id: "a", runId: "one", children: [nested] },
    { ...leaf, id: "b", runId: "two" },
    { id: "host", kind: "host-step", state: "running" },
    { id: "empty", kind: "workflow", state: "queued" },
  ] };
  const view = summarizeSubagentSnapshot({ runs: [graph, nested, { ...nested, id: "two" }, { ...graph, id: "old", state: "complete" }] });
  assert.equal(view.active.length, 3);
  assert.equal(summarizeSubagentSnapshot({ runs: [{ ...graph, children: [] }] }).activeCount, 0);
  assert.equal(summarizeSubagentSnapshot({ runs: [{ ...nested, children: [{ ...leaf, state: "complete" }] }] }).activeCount, 0);
});

test("快照裁剪只报可见下限，缺状态的 fleet 不把工作流或排队猜成运行", () => {
  const snap = parseSubagentSnapshot({ ...snapshotPayload([{ id: "r", kind: "subagent", state: "running" }]),
    omitted: { runs: 0, children: 3, byteLimitExceeded: false } });
  const card = renderSubagentStatusCard(summarizeSubagentSnapshot(snap), { phase: "active" });
  assert.match(JSON.stringify(card), /至少 1 个运行中/);
  const fleet = snapshotFromFleet({ totalActive: 9, entries: [{ agent: "workflow" }, { agent: "scout" }] });
  const degraded = renderSubagentStatusCard(summarizeSubagentSnapshot(fleet), { phase: "active" });
  assert.doesNotMatch(JSON.stringify(degraded), /[1-9] 个运行中/);
});

test("父任务结束后子代理可以独立存活，但旧步骤自身不再占人数", () => {
  const child = { id: "nested", kind: "subagent", state: "running" };
  const view = summarizeSubagentSnapshot({ runs: [{ id: "root", kind: "subagent", state: "complete", children: [
    { id: "stale", kind: "step", state: "running" },
    { id: "done", kind: "step", state: "complete", children: [child] },
  ] }] });
  assert.equal(view.activeCount, 1);
  assert.equal(view.active[0].id, "nested");
});
