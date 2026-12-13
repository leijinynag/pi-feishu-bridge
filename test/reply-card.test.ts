import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCardKitCardJson,
  buildReplyCard,
  buildStopButton,
  parseStopTaskActionValue,
  STOP_ACTION,
} from "../src/feishu/card-builder.ts";

function hasStopControl(card: unknown) {
  const s = JSON.stringify(card);
  return s.includes("停止") && s.includes(STOP_ACTION);
}

function headerTitle(card: any) {
  return card?.header?.title?.content;
}

test("running interactive card always has stop button", () => {
  const card = buildReplyCard({ key: "k1", status: "running", body: "hi", runId: "r1" });
  assert.equal(headerTitle(card), "回复中");
  assert.equal(hasStopControl(card), true);
  assert.equal(JSON.stringify(card).includes("任务"), false);
});

test("done interactive card has no stop button", () => {
  const card = buildReplyCard({ key: "k1", status: "done", body: "最终回复" });
  assert.equal(headerTitle(card), "回复");
  assert.equal(hasStopControl(card), false);
  assert.match(JSON.stringify(card), /最终回复/);
});

test("CardKit running card must include stop button and streaming config", () => {
  const card = buildCardKitCardJson({
    status: "running",
    body: "",
    key: "p2p:user",
    runId: "run-1",
    streaming: true,
    printFrequencyMs: 50,
    printStep: 1,
  }) as any;
  assert.equal(card.schema, "2.0");
  assert.equal(headerTitle(card), "回复中");
  assert.equal(card.config.streaming_mode, true);
  assert.equal(card.config.streaming_config.print_step.default, 1);
  assert.equal(hasStopControl(card), true);
  // content element id for CardKit PUT path
  const md = card.body.elements.find((e: any) => e.tag === "markdown");
  assert.equal(md.element_id, "content");
  assert.equal(md.content, "正在回复…");
  const btn = card.body.elements.find((e: any) => e.tag === "button");
  assert.ok(btn);
  assert.equal(btn.type, "danger");
  assert.equal(btn.behaviors?.[0]?.type, "callback");
  assert.equal(btn.behaviors?.[0]?.value?.action, STOP_ACTION);
  assert.equal(btn.behaviors?.[0]?.value?.key, "p2p:user");
  assert.equal(btn.behaviors?.[0]?.value?.runId, "run-1");
});

test("CardKit done card updates header and removes stop", () => {
  const card = buildCardKitCardJson({
    status: "done",
    body: "完整答案",
    key: "p2p:user",
    runId: "run-1",
    streaming: false,
  }) as any;
  assert.equal(headerTitle(card), "回复");
  assert.equal(card.config.streaming_mode, false);
  assert.equal(hasStopControl(card), false);
  assert.match(JSON.stringify(card), /完整答案/);
});

test("CardKit stopped/failed headers", () => {
  const s = buildCardKitCardJson({ status: "stopped", body: "半段", key: "k" }) as any;
  const f = buildCardKitCardJson({ status: "failed", body: "err", key: "k" }) as any;
  assert.equal(headerTitle(s), "已停止");
  assert.equal(headerTitle(f), "出错了");
  assert.equal(hasStopControl(s), false);
  assert.equal(hasStopControl(f), false);
});

test("buildStopButton payload is parseable by stop handler", () => {
  const btn = buildStopButton("conv-key", "run-xyz") as any;
  const parsed = parseStopTaskActionValue(btn.value);
  assert.deepEqual(parsed, { key: "conv-key", runId: "run-xyz" });
  const parsedBehavior = parseStopTaskActionValue(btn.behaviors[0].value);
  assert.deepEqual(parsedBehavior, { key: "conv-key", runId: "run-xyz" });
});

test("regression: streaming running card without key must not silently drop stop contract when key provided", () => {
  // 无 key 时无法回调停止，但有 key 时绝不能丢按钮（防 CardKit 路径回归）
  const withKey = buildCardKitCardJson({ status: "running", key: "k", runId: "r", streaming: true });
  const withoutKey = buildCardKitCardJson({ status: "running", streaming: true });
  assert.equal(hasStopControl(withKey), true);
  assert.equal(hasStopControl(withoutKey), false);
});

test("CardKit paused card keeps the stop button and reports 等你选择", () => {
  const card = buildCardKitCardJson({
    status: "paused",
    body: "前半段",
    note: "等你选择",
    key: "p2p:user",
    runId: "run-1",
    streaming: false,
  }) as any;
  assert.equal(headerTitle(card), "等你选择");
  assert.equal(card.config.streaming_mode, false, "暂停时必须关掉流式，否则卡还在涨字");
  assert.equal(hasStopControl(card), true, "暂停期间用户还得能中止这一轮");
  assert.match(JSON.stringify(card), /前半段/);

  const interactive = buildReplyCard({ key: "k", status: "paused", body: "前半段", note: "等你选择" });
  assert.equal(headerTitle(interactive), "等你选择");
  assert.equal(hasStopControl(interactive), true);
});

test("CardKit answered card is grey and drops the stop button", () => {
  const card = buildCardKitCardJson({ status: "answered", body: "前半段", key: "k" }) as any;
  assert.equal(headerTitle(card), "已选择");
  assert.equal(card.header.template, "grey");
  assert.equal(hasStopControl(card), false);
});

test("continuation card can override the default header title", () => {
  const running = buildCardKitCardJson({ status: "running", key: "k", title: "回复（接上条）", streaming: true }) as any;
  assert.equal(headerTitle(running), "回复（接上条）");
  const done = buildReplyCard({ key: "k", status: "done", body: "x", title: "回复（接上条）" });
  assert.equal(headerTitle(done), "回复（接上条）");
});

test("收尾卡把每步渲染成折叠面板，含完整入参与出参", async () => {
  const { buildCardKitCardJson } = await import("../src/feishu/card-builder.ts");
  const card: any = buildCardKitCardJson({
    status: "done",
    body: "回答正文",
    steps: [
      {
        toolName: "bash",
        ok: true,
        aborted: false,
        awaiting: false,
        running: false,
        ms: 47,
        summary: "tail -4 ~/github/.pi/feishu/restart-trace.log",
        args: "tail -4 ~/github/.pi/feishu/restart-trace.log",
        output: "19:22:39 [pid 65652] 结束",
      },
    ],
  });
  const panels = card.body.elements.filter((el: any) => el.tag === "collapsible_panel");
  // 这张卡没开清单：只剩一个外层「执行过程」面板，每步面板收在里面
  assert.equal(panels.length, 1);
  assert.match(panels[0].header.title.content, /执行过程（共 1 步）/);
  const step = panels[0].elements.find((el: any) =>
    String(el.header?.title?.content ?? "").includes("bash"),
  );
  assert.ok(step, "没找到 bash 的执行详情面板");
  assert.match(step.header.title.content, /✅ \*\*bash\*\*/);
  assert.match(step.header.title.content, /47ms/);
  const text = JSON.stringify(step.elements);
  assert.match(text, /入参/);
  assert.match(text, /tail -4 ~\/github\/\.pi\/feishu\/restart-trace\.log/);
  assert.match(text, /出参/);
  assert.match(text, /19:22:39/);
  assert.equal(step.expanded, false);
});
