# 抢占：收到新消息就放弃旧任务

## 语义

不管桥接当前在干什么，只要收到新消息：**放弃旧任务 → 把旧卡片收干净 → 处理新消息**。
不因为旧轮是在哪个话题（`group:<chat>:thread:<id>` / `p2p:<open_id>`）或哪种卡片里跑起来的而失效。
只对 `messageDelivery = interrupt` 生效；`queue` 模式仍严格排队（等旧轮跑完再开新轮）。

## 代次模型（`src/adapters/pi/turn-output.ts`）

进程级槽表 `turns: Map<sessionId, TurnRecord>`，`TurnRecord = { generation, key?, startedAt, output }`，
`output` 保持原有字段（`cwd` / `origin` / `hold` / `finalText`）并新增 `superseded`。

- `generation` 是**进程内单调递增**的号，每次开槽取新值 —— 它就是所有权凭证。
- `close()` 只认自己那一次的代次，代次不符一律 no-op：被抢占 / 被重置的旧轮永远删不掉新轮的槽。
- `openTurn(id, cwd, origin, { key, preempt, hasLiveRun })`：
  - `!id` → 抛错，错误文案带现有占用者（key、占了多久、代次），否则无法定位撞了谁；
  - 已有记录 + `preempt` → 旧 `output` 标 `superseded`，装新记录，记 `feishu.turn.preempted`，**不抛错**；
  - 已有记录 + 非 preempt + **僵尸**（同 sessionId 已无活着的 ActiveRun，且 `startedAt` 超过 90 秒）
    → 直接接管，记 `feishu.turn.took_over_stale`；
  - 其余情况仍抛「身份缺失或已被占用」（带占用者诊断）。

## 跨 key 抢占（`PiConversationRuntime`）

1. `activeRunsBySession: Map<sessionId, ActiveRun>` 与 `activeRuns` 同点登记 / 清理 ——
   话题、群、私聊可能指向同一个 Pi 会话，只按 key 找会漏掉「旧轮在别的话题里跑」。
2. interrupt 模式下，`ensureSessionFresh` 拿到 `sessionId` 后先 `preemptActiveRuns`：
   按 key 与 sessionId 两个口径找出在跑的轮次（去重），对每个都做同一套停止流程 ——
   标 `stopped`、`cancelPendingAsk(旧 key)`、`stopImmediately`、`abort`。
3. 停止链**每步 3 秒护栏**（`runWithTimeout`），任一步超时或报错只记
   `feishu.prompt.preempt_step_failed` 继续下一步；`abort` 没收敛就 `disposeSessionAsync(key)` 强拆。
4. 抢占是 `await` 的：旧轮先收干净，新轮才开槽（旧代码用 `void` 发起，两边在赛跑）。
5. interrupt 模式**不再排到 `previousTurn(key)` 后面** —— 排了就把「打断」退化成「串行」；
   queue 模式保持原样。

## resetMemory 联动

`resetMemory()` 清 `sessions` / `queues` / `state` 的同时：清 `activeRuns` 与 `activeRunsBySession`，
`invalidateTurns()` 把现存槽全标 `superseded` 并腾空（记 `feishu.turn.invalidated`）。
不腾空的后果就是「队列一空新轮立刻开跑 → 撞旧槽 → 0.0s 报已被占用」。

## 未覆盖：上一代的选择题卡片

内存里挂着的「等你选择」在重置时会被就地刷成「已结束」（`buildAskCard(..., "canceled")`）。
**进程重启后留下的那张卡片刷新不到**：`ask.ts` 的 pending 记录只在内存，卡片消息 ID 没有持久化，
重启后既不知道哪个 chat、也不知道哪条 message。要做需要先持久化
`{ askId, key, cardMessageId }` 并在启动时逐个 patch，属于独立改动，本次未做。
