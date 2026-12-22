# pi-feishu-bridge

## 主要能力

- 通过扫码快速创建飞书/Lark 机器人，减少手动配置
- 支持私聊、普通群、群话题分别维护独立的 Pi 会话：**普通群整群共用一个会话**（引用回复不另起会话、上下文不断），**话题群按话题分会话**——包括 `chat_mode=topic` 的话题群和 `chat_mode=group` + `group_message_type=thread` 的**话题模式群**；群类型查不到时退回按 `thread_id` 判，同样不会把引用回复拆出去
- 支持群聊策略：
  - `open`：群里和话题里可直接回复，不需要 @，还需手动在飞书开发者后台开启机器人“**获取群组中所有消息**”的权限
  - `mention`：只有 `@` 机器人、命中关键词或回复机器人消息时才会回复（后两项可选开启）
- 支持图片、代码文件和文本文件等附件输入；图片识别取决于当前模型是否支持图片
- 支持压缩包（.zip）附件：下载到本地收件箱（`<工作区>/.pi/feishu/inbox/<消息ID>/`）并把路径写进 prompt，由 agent 自行解压读取，避免大日志包被上下文截断
- 支持解析飞书 interactive 告警卡片；回复一条消息或卡片时，可把原内容一并带给 Pi
- 支持群聊关键词触发、回复机器人消息继续追问
- 支持在飞书内切换当前会话的模型、工作区、历史会话和思考强度
- 收到消息后立即显示“正在回复…”。主卡每 30 秒合并推送变化的正文与人数；有思考、慢调用或工具实时输出时，按需展示单个展开的过程视窗并只刷新进度元件（1 秒合并）：最近步骤、实时输出尾部、思考流和工具前旁白，超出预算从头部滚动省略，收尾后收起为慢调用详情。独立人数卡也按 30 秒合并；等待选择、停止和结束不等刷新周期。
- 飞书关闭流式模式（`300309` / `200850`）后，桥接在原卡重开一次并补发最新状态。重开或补发失败时，同一张卡改用普通更新，不另发运行消息。
- 支持**定时任务**：在飞书里创建「每天 9:00 生成昨日日报」这类任务，到点自动让 Pi 跑一轮，结果用同样的流式卡片发回会话（群 / 私聊 / 群话题都行），任务列表、暂停、删除、改通知落点全部在飞书卡片里操作
- 支持渲染显示 Markdown 格式内容
- Pi agent 关闭后，仍有后台常驻服务可以对话，pi agent 无需前台运行

## 快速开始

#### 1. 安装

```bash
pi install npm:@suwenguang/pi-feishu-bridge
```

> npm 包名是 `@suwenguang/pi-feishu-bridge`（仓库名 `pi-feishu-bridge`），发布由 GitHub Actions 走 OIDC 信任发布，不用 token。
> 历史上 npm 上的 `ax-feishu-bridge` 是上游原作者（AX1202）的包，本仓是它的分支，不含那份的代码更新。

也可以从 Git 安装：

```bash
pi install git:github.com/suveng/pi-feishu-bridge
pi install git:gitee.com/suveng/pi-feishu-bridge   # 国内更快
```

#### 2. 初始化配置

在 Pi 里运行 `/feishu setup`，推荐选择“扫码自动创建飞书助手”，按提示扫描终端里的二维码即可。
如果已有现成的飞书/Lark 应用，也可以选择手动填写 App ID 和 App Secret。

扫码创建时会顺带申请两枚权限（确认页会列出差异，敏感权限需要管理员点同意）：

| 权限 | 作用 |
|---|---|
| `application:app_slash_command:write` | 斜杠指令面板注册（`/sched` 等） |
| `im:message.group_msg` | 获取群组中所有消息，群聊不 `@` 也能收（敏感权限） |

若租户拒绝敏感权限，流程会自动退回默认权限重新创建，之后可在开发者后台手动补开。

#### 3. 启动桥接

```bash
/feishu start
```

开了自动启动后，Pi 会话启动时会自动连上飞书/Lark。

#### 4. 开始聊天

在飞书/Lark 里打开机器人直接发消息：私聊直接发；群聊按群聊策略决定是否需要 `@`。

#### 会话怎么分（普通群 vs 话题群）

| 场景 | 对应的 Pi 会话 |
| --- | --- |
| 私聊 | 一个私聊一个会话 |
| 普通群 | **整群共用一个会话**：群里谁说话、平铺发还是**引用回复**、回复机器人消息，都落在同一个 Pi 会话，上下文连续 |
| 话题群 | **每个话题一个会话**：不同话题互不干扰；同一话题里引用回复仍留在该话题的会话（依赖能查到群类型，见下） |

「话题」包含两种飞书群形态，两者都按话题分会话、卡片都回复在话题里：

| 形态 | 字段 |
| --- | --- |
| 话题群 | `chat_mode = "topic"` |
| **话题模式群**（官方推荐） | `chat_mode = "group"` + `group_message_type = "thread"` |

> **话题群分会话依赖 `im:chat` 权限**：群类型（`chat_mode` / `group_message_type`）靠 `GET /im/v1/chats/:chat_id` 查，该权限在体检里是**非必需**。
> 缺权限时无法确认是普通群还是话题群，桥接会退回「消息带 `thread_id` 才当话题」的老判据：
> 话题群和话题模式群的每条话题消息都带 `thread_id`，所以分会话照常工作；普通群的引用回复只带 `root_id`/`parent_id`，不会因此另起会话。
> 想完全准确（包括“改通知到这里”按会话类型判定）就补开 `im:chat` / `im:chat:read` / `im:chat:readonly` 任一权限。

> **群类型缓存 5 分钟后自动过期**：群类型只从 `im.chat.get` 取，事件推送里没有。查到的结果按软 TTL 缓存
> `FEISHU_CHAT_MODE_TTL_MS`（默认 300000 = 5 分钟），到期后下一条消息重新查一次，所以把普通群改成
> 话题模式群（或改回来）**不用重启桥**，最多等一个 TTL 周期。要立刻生效就 `/feishu restart`；
> 查询失败（缺权限）的负缓存仍是 5 分钟，与正向缓存互不影响。

> **迁移说明**：修复前普通群的引用回复会各自落到 `group:<chatId>:thread:<id>` 这样的旧会话里。
> 升级后新消息**不再命中**这些旧 key（旧会话成孤儿，不会自动合并），普通群路由里残留的旧 `threadMessageId`
> 也会在群内**下一条消息到达时被清空**（不再粘性继承）；想找回旧上下文，用 `/resume` 手动切回对应的历史会话。

> 群聊策略设为 `open` 后，想不 @ 机器人就回复群内任何消息，需要应用具备“获取群组中所有消息”（`im:message.group_msg`）。
> 用扫码方式新建的应用已自动申请；**2026-11 之前建的老应用**需到飞书开发者后台 - 权限管理 - 补开该权限并发布新版本，否则飞书只会推送 `@` 机器人的群消息。

## 飞书里怎么用

| 命令       | 作用                   |
| -------- | -------------------- |
| `/new`   | 保留历史和工作区，新建会话并恢复该工作区默认的模型和思考强度；未配置时使用 Pi 默认值 |
| `/resume` | 打开当前工作区的历史会话列表；可在卡片中切到全部会话 |
| `/model` | 手动选择当前会话的模型。普通新话题继承群模型；在话题里发 `/new` 后，该话题改用工作区默认，不改变群或其他话题 |
| `/thinking` | 打开思考强度选择卡片，切换当前模型实际支持的档位 |
| `/stop`  | 停止当前这条回复的处理          |
| `/workspace` | 查看当前会话绑定的工作区      |
| `/workspace /path/to/project` | 把当前会话切换到指定工作区，下一条消息生效 |
| `/status` | 查看当前会话的工作状态、模型、思考强度和上下文占用 |
| `/commands` | 查看机器人支持的全部命令 |
| `/config` | 查看运行时配置（仅限与机器人的私聊） |
| `/config groupKeywords 关键词1,关键词2` | 设置群聊关键词触发并立即生效 |
| `/config streamingReply false` | 关闭流式展示，改用普通回复卡片 |
| `/config clear groupKeywords` | 清除某项运行时配置覆盖 |
| `/restart` | 重启桥接进程并加载最新代码/配置，**会话上下文保留**（仅私聊；卡片原地变成「已重启」） |
| `/restart force` | 有回复正在生成时强制中止并重启 |
| `/sched` | 打开定时任务面板：列表、暂停/恢复、立即执行、改通知落点、删除、新建 |
| `/sched 新建` | 打开表单：名称 + 时间 + 任务内容 |
| `/sched 每天 9:00 \| 生成昨日日报` | 一句话建任务（`\|` 前是时间，后面是任务内容） |
| `/approvals` | 待我审批的单子（仅私聊；卡片里直接同意/拒绝） |
| `/setup` | 工作区配置体检：配置/权限/审批定义/指令注册/连接健康，一张卡给修复指引（仅私聊） |
| `/setup wizard` | 引导式配置向导：开始/恢复，人类步骤给深链+探针，agent 步骤自动跑（仅私聊、仅发起人） |
| `/setup done` | 复检当前人类步骤，探针通过才前进（等价卡上「我弄好了」） |
| `/setup create` → `/setup confirm-create` | Path A：Agent 建审批定义，先出示风险确认（API 建的定义删不掉），显式确认后才创建 |
| `/setup code <approval_code>` | Path B：控制台建好定义后把 code 交给 Agent |
| `/setup token <vt> [ek]` / `/setup skip-token` | 可选加固：写 token/encryptKey（需重启）或跳过（推荐） |
| `/setup reset` | 清空向导状态，重新开始 |

### 定时任务

任务跑到点，桥接会给它开一个**全新的 Pi 会话**（不继承你当前聊天的上下文），把任务内容作为提示词发过去，
结果用与聊天一样的流式卡片发回**任务创建时所在的会话**（私聊就发私聊，普通群回到群主消息流，话题群就回到那个话题）。

支持的时间写法：

| 写法 | 含义 |
| --- | --- |
| `每天 9:00` / `每日 9:00 21:00` | 每天（可多时刻） |
| `工作日 9:00` | 周一到周五 |
| `每周一 10:00` / `每星期六 10:00` | 每周固定一天 |
| `每月 1 日 9:00` | 每月固定日 |
| `每 30 分钟` / `每 2 小时` / `每 1 天` | 固定间隔（最小 1 分钟） |
| `cron 0 9 * * 1-5` | 标准五段 cron |
| `2026-12-01 10:00` | 一次性任务（跑完自动停用） |

行为约定：

- **通知落点**就是创建它的那个会话；面板里点「改通知到这里」可以随时换成当前会话（在哪改就通知到哪）。
  普通群里即使用「引用回复」的方式建任务，结果也发到群主消息流，不会挂到那条回复链上（升级即生效，旧任务不需要重建）。
- **机器睡了一晚或桥接停过**：每个任务只补跑**最近一次**，并在提示词里标注这是补跑，不会把错过的几十次都补一遍。
- **同一任务不会重入**：上一轮还在跑时，这一次直接跳过；不同任务之间也排队执行，避免几个大任务同时抢 CPU。
- **桥接没连上飞书时不消耗触发**：连上之后照常补跑，不会因为启动期那几分钟把一次触发吃掉。
- 任务卡片会显示上次执行结果；失败时执行错误也会写进任务状态，并在通知会话里发一条纯文本兜底。

### 进化审批闭环（/learn 的授权通道）

`/learn 应用` 的改动必须先过一张飞书审批单（`src/feishu/learn-approval.ts` 建单）。
建单成功后机器人会往发起会话发一张**审批卡**，不用再去飞书「审批」应用里操作：

- **同意 / 拒绝**：仅该审批单的**当前审批人**可点。服务端先查实例详情，按点击者 open_id
  精确匹配仍 PENDING 的任务（fail-closed：详情缺失/匹配不到一律拒绝），再代本人操作；
  其他人点击只回 toast 提示，绝不发出审批请求。
- **催办**：仅发起人可点。官方催办接口（instances/remind）仅 user_access_token，
  这里用**机器人私信**当前 PENDING 的审批人代替。
- **撤回**：仅发起人可点。前提：管理员在**审批管理后台 → 该审批定义 → 更多设置**勾选
  「允许撤销审批中的申请」；未开时卡片会写明要开哪个开关。
- **状态推送**：建单时自动调 `approvals/:code/subscribe`（tenant token）订阅审批事件，
  实例状态变更经既有 WS 通道（v1 事件 `approval_instance`）实时刷卡 + 会话通知；
  订阅成功后仍保留 60s 一次的安全轮询，订阅失败退回 5s 轮询（`learnApproval.pollIntervalSec` 可调）。
- **自动配置引导**：`learnApproval.approvalCode` 未配置/审批定义不可达时发**配置引导卡**
  （写明配置键、路径与审批后台链接）；API 缺权限时发**授权卡**（点名缺的 scope +
  去授权链接 + 「已授权，重试」按钮，授权后原地重试）。
- **待办列表（/approvals 与「刷新列表」按钮）**：只列配置的进化审批定义
  （`learnApproval.approvalCode`）下的待办——同意/拒绝固定用该 approval_code，
  别的定义的实例列出来也点不动；未配置时发配置引导卡。待办列表是个人数据，
  `/approvals` 仅限私聊；卡片被转发到群后点「刷新列表」同样被拒（按会话类型校验，
  确认不了会话类型也拒绝，fail-closed）。`tasks/query` 按 `page_token` 顺序翻页直到
  `has_more=false`，上限 10 页 × 50 条 = 500 条（交互式命令，延迟可控）；扫到上限仍有更多时
  卡片明示「列表可能不完整」，不静默截断。

配置（`<工作区>/.pi/feishu/config.pi.json`）：

```json
{ "learnApproval": { "approvalCode": "<审批定义的 approval_code>", "pollIntervalSec": 5 } }
```

所需 API 权限（开发者后台开通后**发布应用版本**生效）：

| 能力 | 接口（全部 tenant_access_token） | 权限（任一即可） |
| --- | --- | --- |
| 建单 | `POST /approval/v4/instances` | `approval:approval` 或 `approval:instance` |
| 查详情 | `GET /approval/v4/instances/:id` | `approval:approval` 或 `approval:approval:readonly` 或 `approval:instance` |
| 同意/拒绝 | `POST /approval/v4/tasks/approve`、`/tasks/reject` | `approval:approval` 或 `approval:approval:readonly` 或 `approval:task` |
| 撤回 | `POST /approval/v4/instances/cancel` | `approval:approval` 或 `approval:approval:readonly` 或 `approval:instance` |
| 事件订阅 | `POST /approval/v4/approvals/:code/subscribe` | `approval:approval` 或 `approval:definition` |
| 待办列表 | `GET /approval/v4/tasks/query` | `approval:approval:readonly` |
| 催办私信 | `POST /im/v1/messages` | 机器人发消息权限（桥接已有） |
| 刷新列表的会话校验 | `GET /im/v1/chats/:chat_id` | `im:chat` 或 `im:chat:read` 或 `im:chat:readonly` |

> **「刷新列表」按钮的权限前提**：待办列表卡的「刷新列表」按钮靠
> [GET /im/v1/chats/:chat_id](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat/get)
> 确认所在会话是私聊。未开通上表任一权限时，该按钮会 fail-closed：永远回
> 「无法确认当前会话类型」的 toast 而不出列表（不会发授权卡）；需要此按钮就补开该权限。

> **关于 `approval:approval:readonly`**（2026-12-10 复核官方文档）：它的官方名称是
> 「访问审批应用」，是旧版宽权限——官方文档把它列为同意/拒绝/撤回等**写接口**的
> 「任一即可」权限之一（见
> [tasks/approve](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/task/approve)、
> [tasks/reject](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/task/reject)、
> [instances/cancel](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/instance/cancel)
> 页面的「权限要求」栏），**不要因 `:readonly` 后缀把它当只读权限**。
> 但它**不能用于建单**（[instances/create](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/instance/create)
> 只收 `approval:approval` / `approval:instance`）。按最小权限原则，建议用
> `approval:task` / `approval:instance` / `approval:definition` 这类精确权限组合。

为什么不用新版接口（2026-12 查证官方文档，SDK 1.74）：新版 `tasks/pass`、`tasks/refuse`、
`instances/remind`、`instances/recall`、`instances/detail`、`instances/subscription` 只收
**user_access_token**（要新 OAuth 流程）；旧版等价接口收 tenant token + `user_id` 代操作，
能力对齐且无需用户授权。对照文档：
[pass](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/task/pass) /
[approve](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/task/approve) /
[refuse](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/task/refuse) /
[reject](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/task/reject) /
[recall](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/instance/recall) /
[cancel](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/instance/cancel) /
[subscription](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/instance/subscription) /
[事件订阅](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/approval-v4/approval/subscribe)。

局限：审批卡跟踪表在内存里，daemon 重启后旧卡不再自动刷新（`feishu_learn_approval_status`
工具仍可按实例号续查，权威口径不变）；多节点审批同意后卡片以服务端最新状态为准。

### 新工作区配置体检（/setup）

新工作区配好机器人后，在**私聊**里发 `/setup`，机器人跑一遍只读体检并回一张汇总卡
（`src/feishu/setup-doctor.ts`），逐项 ✅/❌/⚠️，每个失败项带修复动作：

| 检查项 | 探针（全部 tenant_access_token 只读） | 失败时的修复 |
| --- | --- | --- |
| 基础配置 | 读 `config.pi.json`（appId/appSecret/domain） | 配置键指引：键名 + 示例 + 路径，或 `/feishu setup` |
| 进化审批配置 | `learnApproval.approvalCode`（未配置仅 ⚠️，不用 /learn 可忽略） | 配置键指引 + 审批后台建定义步骤 |
| API 可达 + 机器人能力 | `GET /bot/v3/info`（无需权限） | 开启机器人能力 / 网络排查指引 |
| 权限授予状态 | `GET /application/v6/scopes`（无需权限，逐项 grant_status） | 「去授权」按钮点名缺的 scope（权限页 URL） |
| 审批定义 + 表单控件 | `GET /approval/v4/approvals/:code` + 控件解析 | 缺控件 → 审批后台加「多行文本」；缺权限 → 授权卡 |
| 斜杠指令注册 | `GET /application/v7/app_slash_commands` 对比注册表 | **一键修复**：重跑幂等注册（syncSlashCommands） |
| WS 长连接健康 | 复用 PR #7 的连接状态快照 | /feishu restart 指引 |

安全与能力边界（2026-12 查证 open.feishu.cn 官方文档）：

- **卡片按钮 fail-closed 私聊门**（PR #9 口径）：「重新检查」「一键注册指令」在服务端按
  `GET /im/v1/chats/:chat_id` 的 chat_mode 再校验一次；群聊、接口失败、业务码非 0、
  拿不到 chatId 一律拒绝，绝不跑体检或发写请求。该探针需要 `im:chat` / `im:chat:read` /
  `im:chat:readonly` 任一权限，未开通时按钮会永远回「无法确认会话类型」（体检里会 ⚠️ 提醒）。
- **不做自动改应用/自动发布**：application v7 的 `base/config/ability` PATCH 与 `publish`
  虽然收 tenant token（scope `application:application:patch`），但官方明确不支持
  「机器人助手等其他渠道」创建的自建应用（扫码 registerApp 建的正是此类），且改动要
  提交发布 + 审核才生效。所以体检只做只读诊断 + 引导手动步骤；唯一自动修复是重跑
  斜杠指令注册（幂等、桥接既有能力）。对照文档：
  [base/patch](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/application-v7/application-v7/application-base/patch) /
  [config/patch](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/application-v7/application-v7/application-config/patch) /
  [ability/patch](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/application-v7/application-v7/application-ability/patch) /
  [publish](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/application-v7/application-v7/application-publish/create)。
- **「允许撤销审批中的申请」开关无法通过 API 探测**：体检卡如实写明；撤回被拒时按
  审批卡提示去审批管理后台 → 该审批 → 更多设置勾选。
- 权限前提：体检本身只需桥接已有的基础权限；`GET /application/v6/scopes` 与
  `GET /bot/v3/info` 无需额外权限。被体检点名的权限（如
  `application:app_slash_command:write`、`im:message.group_msg`、审批组合）在开发者后台
  开通后需**发布应用版本**才生效，再点卡上「重新检查」。

### 引导式配置向导（/setup wizard）

体检告诉你「缺什么」，向导带你「一步步补齐」（`src/feishu/setup-wizard*.ts`，
依据 `.pi/feishu/approval-setup-report.md` 调研：官方文档 + 控制台 bundle 实测）。
私聊发 `/setup wizard` 开始，状态落盘（`setup-wizard.pi.json`），daemon 重启后原地恢复。
向导绑定首个发起人（owner）；若需换人接管，`/setup reset` 也只有发起人能用，
其他人只能停掉 daemon 后手删实例目录下的 `setup-wizard.pi.json` 再重新开始。
Path A 创建成功后若定义探针瞬时失败，**不会重复创建**：确认标记立即复位，
后续确认/「我弄好了」只复检既有定义（API 建的定义删不掉，防重是硬约束）。
**创建请求网络超时 = 结果未知（B5）**：POST 创建定义时超时/无业务码响应，服务端可能已创建
而响应没回来。官方没有 tenant token 的「按名查定义列表」API（审批概述方法列表只有 create +
按 code get；`search_launchable` 仅 user_access_token），无法自动对账，所以向导落盘
`createUncertainAt` 并**阻断一切自动重试**，出「结果未知」卡（附审批后台深链
`feishu.cn/approval/admin/approvalList?devMode=on`）：owner 去后台确认，已有定义就
`/setup code <approval_code>` 收编（探针通过才写配置，绝不重建）；确认没建再重新走
`/setup create` → `/setup confirm-create` 两段显式确认全新创建。绝不静默重 POST。
**卡片按钮与命令完全等价**（支持 agent 引导，也支持纯命令配置）：

| 阶段 | 谁做 | 内容 / 完成探针 |
| --- | --- | --- |
| 0 前置 | agent | 配置/连接检查，记录 owner open_id |
| 1 开权限 | **人类点** | 预填深链 `/auth?q=approval%3Aapproval&type=scope&token_type=tenant`（及 im:chat）；探针：`GET /application/v6/scopes` 授予状态 |
| 2 发版 | **人类点** | `/version` 页创建版本并提交发布；探针：只读审批接口区分 99991672（未生效）与「实例不存在」（已生效） |
| 3 建定义 | 分支 | **Path A**：`/setup create` 先出风险确认卡（官方告诫：API 建的定义**无法停用/删除**），`/setup confirm-create` 显式确认后才 POST（textarea 控件 + 审批人=owner + `revert_option=1` + `can_update_*=true`）；**Path B**：控制台建好后 `/setup code <code>`，定义探针（textarea 控件）通过才接受 |
| 4 写配置 | agent | 合并写 `learnApproval.approvalCode`（保留其余键，**无需重启**） |
| 5 订阅+复检 | agent | `approvals/:code/subscribe`（幂等）+ 完整 /setup 体检，failCount=0 才前进 |
| 6 可选加固 | 人类（默认跳过） | `event?tab=safe` 页取 token；`/setup token` 写入后**需 /restart 重启**（webhook 用启动快照）；核心流程走 WS 不需要，`/setup skip-token` 跳过 |

安全与诚实口径：

- **owner 门 + 私聊门，全 fail-closed**：向导属于启动它的那个私聊用户；命令复核发送者，
  按钮在服务端复核 `chat_mode`（拿不到/失败/业务码非 0 一律拒绝）；非 owner 或转发到群
  的卡片点击绝不触发配置写入/定义创建。Path A 确认是两段显式动作，绝不隐式创建。
- **创建结果未知 fail-closed（B5）**：网络超时/无业务码/响应缺 approval_code 一律按「可能已创建」
  处理：落盘标记、阻断自动重试（重启后仍拦），只接受 owner 收编既有 code 或重新显式确认创建。
- **不承诺全自动**：扫码 registerApp 建的应用被官方归为「机器人助手等其他渠道」，
  开权限/发版/设 token 都没有 API 可代办，必须人类在控制台点；向导给精确深链 + 只读探针。
- **撤销开关无法只读探测**：`revert_option=1` ↔「允许撤销审批中的申请」是推断映射；
  创建后撤回仍被拒时，按提示去审批后台「更多设置」勾选兑底。
- 控制台权限页当前路由是 `/auth`（bundle 实测，旧 `/permission` 已废弃，体检/授权卡已同步修正）。

### 会议机器人（/meeting）

让应用机器人作为独立参会者加入飞书视频会议、旁听会中事件、以机器人身份发言
（`src/feishu/meeting*.ts`，依据 `docs/meeting-bot-phase0.md` 的 Phase-0 核验：
open.feishu.cn 官方文档 + `@larksuiteoapi/node-sdk` typed `vc.bot.*` + 一次只读实测）。
**仅私聊、仅发起人（owner）**，状态落盘 `meeting.pi.json`，daemon 重启后 leave/status 可恢复。

| 命令 | 作用 |
| --- | --- |
| `/meeting join <会议号> [密码]` | 机器人加入会议（会议号通常 9 位数字；入会成功返回长 meeting_id） |
| `/meeting leave` | 机器人离开当前会议 |
| `/meeting say <文本>` | 以机器人身份在会中发一条文本消息 |
| `/meeting status` | 机器人会议状态 + 你的活跃会议（`user_active_meeting`，查不到时降级为本地状态） |
| `/meeting events` | 最近 15 分钟会议事件（入离会/发言/聊天/共享，接口轮询） |

**能力前提（重要）**：飞书「智能体入离会」能力处于**灰度/内测**，且本租户当前**未开通 vc 权限**
（实测 `vc.bot.userActiveMeeting` 返回 99991672）。需要：

- 应用身份权限 `vc:meeting.bot.join:write`（加入、离开会议）与 `vc:meeting.message:write`（发送会中消息和表情）；
  用户身份查活跃会议/事件可用 `vc:meeting.meetingevent:read`。开通后需**发布应用版本**才生效。
- 灰度白名单：开通权限后若仍 `20017 / ErrNotInGray`，需加入早鸟群或联系技术支持申请开通。
- 会议侧（每场会议，主持人操作）：开启 **AI 总结** → **安全** → 勾选 **允许智能体加入会议**；客户端 ≥7.68。

**fail-closed 口径**：未开通时各命令回「去授权 / 申请开通 / 会议侧开关」指引卡（点名缺的 scope +
深链 `/app/{appId}/auth?q={scope}&type=scope&token_type=tenant`），**绝不假装成功、不静默重试**；
非 owner / 群聊 / 身份缺失一律拒绝；已有会议状态或入会在途时绝不并发双入会。
**不建在不可用能力上**：事件订阅（`vc.bot.*_v1` 已暂缓对三方增量开放）与 realtime WS（文档未公开）
均不使用，MVP 走「主动入会 + 接口轮询」。申请开通指引与判定表见 `docs/meeting-bot-phase0.md`。

### 消息搜索（/search）

私聊发 `/search <关键词>`，以**你本人的用户身份**（`user_access_token`）搜索你可见的消息
（`src/feishu/search-*.ts`，SDK `im.message.search`）。结果卡含命中片段、会话名、时间与
「打开所在会话」深链（官方「打开聊天页面」applink），可点「下一页」翻页。
命令与按钮**仅本人在私聊可用**（owner + 私聊门全 fail-closed，口径同 /setup 向导；
翻页门用**点击发生地**会话复核，结果卡转发到群后点翻页会被拒绝）。

**首次使用需一次 OAuth 授权**（无有效令牌时自动发授权卡）：

1. **配置重定向 URL（必须人类点）**：开发者后台 **安全设置**（深链 `/app/{appId}/safe`）> **重定向 URL**，
   添加授权卡里给出的本机回调地址 `http://localhost:<port>/oauth/callback`（精确一致、含端口；
   端口按实例目录稳定派生，只需配一次）。飞书只放行白名单内的 redirect_uri，官方示例即用 localhost。
2. **开通权限并发布**：权限管理开通 `search:message`（搜消息）与 `offline_access`（离线刷新），提交发布生效。
3. **授权**：点「去授权」，在飞书授权页同意后自动跳回本机回调，桥接用 SDK 换 token 并按 owner 落盘。

令牌生命周期与安全：

- **scope**：`search:message` + `offline_access`；授权页 `accounts.feishu.cn/open-apis/authen/v1/authorize`，
  换 token / 刷新走 SDK `client.accessToken`（令牌端点 `accounts.feishu.cn/oauth/v3/token`）。
- **自动刷新**：`user_access_token` 约 2 小时有效（以接口返回 `expires_in` 为准），到期前 3 分钟自动用
  `refresh_token` 刷新（约 7 天有效，单次使用，刷新后立即落新值）；刷新失败 → 删令牌 → 重新授权卡。
- **state 防 CSRF**：授权请求的 state 随机生成、绑定 owner+chat、**单次消费 + 10 分钟有效期**；
  回调对未知/过期/已用过的 state 一律拒绝，绝不换 token。回调服务器**只绑 127.0.0.1**（owner 浏览器同机）。
- **令牌保管**：`access_token`/`refresh_token` 落盘 `search.pi.json`（chmod 0600），按 owner 隔离、绝不跨用户共享；
  **卡片与日志绝不出现令牌/code/state 的值**。
- **隐私**：搜索只能看到**你本人可见**的消息（用你自己的 user_access_token），不会读到他人私有消息；
  会话名 best-effort 查询（缺 `im:chat` 权限时退回 chat_id 展示，不阻塞搜索）。
- **链接口径（诚实声明）**：深链只到**所在会话**（官方 chat applink），不做消息级定位——
  客户端「复制消息链接」的 `client/message/link/open?token=` 中 token 是不透明加密值，
  无公开生成 API（larksuite/cli#1031），塞原始 message_id 无法解析；定位具体消息请在会话内按片段/时间查找。
- **日志脱敏**：SDK client/WSClient 用自定义脱敏 logger（只记错误 name/message），
  网络错误的原始 AxiosError（config.data 含 client_secret/refresh_token/code）绝不落 stdout/daemon.log。

## Pi 里怎么管理

| 命令                  | 作用                  |
| ------------------- | ------------------- |
| `/feishu setup`     | 打开初始化配置             |
| `/feishu start`     | 启动飞书桥接              |
| `/feishu stop`      | 停止飞书桥接              |
| `/feishu restart`   | 重启桥接，并重新加载最新代码和配置   |
| `/feishu status`    | 查看连接状态、当前 owner 和配置 |
| `/feishu autostart`        | 查看开机自启状态（登记的工作区、LaunchAgent、日志位置） |
| `/feishu autostart on`     | 把**当前工作区**登记进开机自启（macOS 登录即起，按工作区累计） |
| `/feishu autostart off`    | 只取消当前工作区（其它工作区继续自启；正在跑的 daemon 不停） |
| `/feishu autostart pi on\|off` | 旧语义：Pi 进程启动时是否自动拉起 daemon（仅当前会话） |
| `/feishu debug`     | 查看最近 20 条调试日志       |
| `/feishu reset`     | 清除配置和映射，但保留会话历史     |

## 配置

配置默认保存在 `<工作区>/.pi/feishu/config.json`。实例目录默认跟着工作区走（0.6.0 起），机器上不再有全局实例；设 `FEISHU_DATA_DIR` 可显式改到别处。若旧版留下的全局 `~/.pi/agent/feishu` 确实属于本工作区，桥接会在首次启动时把它整份搬进本工作区实例目录，并在日志里说明。

### 环境变量

| 变量                    | 说明                            |
| --------------------- | ----------------------------- |
| `FEISHU_DATA_DIR`     | 实例数据目录；默认跟着工作区走 = `<工作区>/.pi/feishu`（一般不用设），设了则整体改用该目录 |
| `FEISHU_ALLOW_FOREIGN_WORKSPACE` | 设为 `1` 时跳过「裸开保护」（见下方「同一台机器多开」）；仅在确需临时接管另一个工作区的机器人时用 |
| `FEISHU_APP_ID`       | 飞书/Lark 应用 ID                 |
| `FEISHU_APP_SECRET`   | 飞书/Lark 应用密钥                  |
| `FEISHU_DOMAIN`       | `feishu` 或 `lark`，默认 `feishu` |
| `FEISHU_GROUP_POLICY` | `open` 或 `mention`，默认 `open`  |
| `FEISHU_GROUP_KEYWORDS` | 群聊关键词，逗号或分号分隔；命中后无需 @ |
| `FEISHU_GROUP_ALSO_ON_REPLY` | `1` 时回复机器人消息可继续追问，无需再次 @ |
| `FEISHU_IGNORE_BOT_MESSAGES` | 是否忽略其他机器人消息，默认 `true` |
| `FEISHU_LANGUAGE`     | `zh` 或 `en`                   |
| `FEISHU_REACT_EMOJI`  | 收到消息时的表情回应，默认 `Get`      |
| `FEISHU_AUTO_START`   | `1` 或 `0`                     |
| `FEISHU_CARD_ACTION_MODE` | `webhook` 或 `ws`，默认 `webhook` |
| `FEISHU_CARD_ACTION_WEBHOOK_HOST` | 卡片回调监听地址，默认 `0.0.0.0` |
| `FEISHU_CARD_ACTION_WEBHOOK_PORT` | 卡片回调端口，按实例目录派生（稳定落在 `3003-3099`）；显式设置时优先 |
| `FEISHU_CARD_ACTION_WEBHOOK_PATH` | 卡片回调路径，默认 `/webhook/card` |
| `FEISHU_VERIFICATION_TOKEN` | 开发者后台「事件与回调」的 Verification Token：webhook 卡片回调签名校验 |
| `FEISHU_ENCRYPT_KEY` | 开发者后台「事件与回调」的 Encrypt Key：webhook 卡片回调解密与签名校验 |
| `FEISHU_PROMPT_NOTIFY_SEC` | 长任务超过多少秒后在飞书发一条“仍在处理中”提示，默认 `180`，`0` 关闭 |
| `FEISHU_PROMPT_TIMEOUT_SEC` | 任务硬超时秒数，超时后中止任务并报失败，默认 `0`（不设硬超时） |
| `FEISHU_PARSE_INTERACTIVE_CARDS` | 是否把 interactive 卡片转为 Pi 可读文字，默认 `true` |
| `FEISHU_INCLUDE_QUOTED_MESSAGE` | 回复/引用消息时是否带入原消息内容，默认 `true` |
| `FEISHU_USER_NAME_LOOKUP` | 是否在 `[飞书提出人]` 里带上发送者姓名（每会话首次收消息时查通讯录），默认 `true`；设为 `0` 后不再调 `contact/v3/users`，也不再需要通讯录字段权限 |
| `FEISHU_QUOTED_MESSAGE_MAX_CHARS` | 引用消息最多带入的字符数，默认 `8000` |
| `FEISHU_SEND_MAX_RETRIES` | 飞书接口临时失败时的重试次数，默认 `2` |
| `FEISHU_CHAT_MODE_TTL_MS` | 群类型（普通群 / 话题群）正向缓存时长（毫秒），默认 `300000`（5 分钟）；群形态变更最多等这么久自动生效，调大可省接口调用 |
| `FEISHU_STREAMING_REPLY` | 是否启用 CardKit 单卡流式回复，默认 `true` |
| `FEISHU_STREAM_PRINT_FREQUENCY_MS` | 流式逐字显示的刷新间隔，默认 `50` |
| `FEISHU_STREAM_PRINT_STEP` | 每次显示的字符数，默认 `1` |
| `FEISHU_STREAM_PUSH_INTERVAL_MS` | 主卡运行中合并推送正文/人数的间隔，默认且最短 `30000` 毫秒。旧配置低于该值时按 30 秒执行，不影响客户端逐字显示速度；运行中的过程视窗只更新进度元件，独立按 1 秒合并。 |
| `FEISHU_EXT_DEV`      | `1` 时显示本地开发标识 `DEV`           |

### config.json 字段

也可以写进 `config.json`（优先级：环境变量 > config.json > 默认值）：

| 字段                   | 说明                            |
| --------------------- | ----------------------------- |
| `promptNotifySec`     | 长任务超过多少秒后在飞书发一条“仍在处理中”提示，默认 `180`，`0` 关闭 |
| `promptTimeoutSec`    | 任务硬超时秒数，超时后中止任务并报失败，默认 `0` |

长任务（跑测试、构建、批量处理）默认**不会**被报为“任务失败”：到达 `promptNotifySec` 只提示“任务仍在处理中”，卡片保持“回复中”，完成后正常送达。只有显式设 `promptTimeoutSec` 才硬超时。修改后执行 `/feishu restart` 生效。

等用户作答（`feishu_ask` 选择题）的时间**不计入**硬超时，选择题本身**不设自动超时**：卡片一直停在「等待选择」，直到用户点选/自由输入，或被停止按钮、新消息打断。建议把 `promptTimeoutSec` 设为 `0`，便于一眼看出实际耗时口径。

### 运行时配置

以下设置可在**与机器人的私聊**里用 `/config` 立即修改，无需重启，并保存到 `<工作区>/.pi/feishu/runtime-overrides.json`：

```text
/config
/config groupKeywords 报警,告警
/config groupAlsoOnReply true
/config streamingReply false
/config clear groupKeywords
/config clear all
```

可热更新的范围仅包括 `groupPolicy`、`groupKeywords`、`groupAlsoOnReply`、`ignoreBotMessages`、`reactEmoji`、`language` 及流式展示参数；应用凭证、引用消息展开和连接方式不能通过聊天修改。`tlsSystemCa`（默认 `true`）控制扫码注册前是否自动把系统 CA 并进 Node 默认 CA，见下方「企业环境」章节。

## 同一台机器多开（多工作区 / 多机器人）

**硬前提：一个工作区一个机器人（各自的 `appId`）。** 飞书长连接是集群模式、**不广播** —— 同一个应用即使开了多条连接，每条事件也只会随机推给其中一条。两个实例共用一个 `appId` 会互相抢连接（日志里出现 `system busy`），并让消息随机落到错误的工作区。连接锁按 `appId` 全局互斥，就是为了拦住这种误配。

**实例目录跟着工作区走（0.6.0 起）**：不需要设任何环境变量，每个工作区天然用自己的 `<工作区>/.pi/feishu`，配置、状态、日志、去重、附件都只认本工作区：

```bash
cd ~/work/a && pi     # 工作区 A：直接用
cd ~/work/b && pi     # 工作区 B：直接用（各自机器人凭证写在各自的 .pi/feishu 里）
```

升级说明：旧版把 `~/.pi/agent/feishu` 当全局主实例。升级后首次在某个工作区启动时，如果那份旧数据确实属于这个工作区（属主记录或锁 owner 指向它），会**整份搬进**本工作区实例目录；不属于本工作区时只打印一句提示，绝不搬走别人的数据。

**裸开保护**：万一某个工作区共用别人的机器人（例如显式 `FEISHU_DATA_DIR` 指到了别处的实例），桥接会**拒绝自动启动**，状态栏显示「连接属于其他工作区」，并在会话启动时弹一次提示。归属判据：

1. **连接锁当前 owner 的 cwd**（有 daemon 在跑时有效）；
2. **属主工作区记录**（实例目录下的 `owner-workspace.json`）—— 每次成功连上都会记下当时的工作区，所以原 daemon 停了、锁空着也拦得住。

确需临时接管时，设 `FEISHU_ALLOW_FOREIGN_WORKSPACE=1`，或在本目录手动 `/feishu restart`（手动命令不受本保护限制，并会把这目录更新为新的属主）。

**故意不隔离的**只有连接锁 `~/.pi/agent/locks.json`：它必须全局唯一，否则两个实例都能抢到同一个机器人。回调端口按实例目录稳定派生，同一目录每次算出的端口一样，所以飞书开放平台里的回调地址只需配一次；要指定具体端口就显式设 `FEISHU_CARD_ACTION_WEBHOOK_PORT`，显式值优先。

## 会保存哪些文件

| 路径                               | 内容                |
| -------------------------------- | ----------------- |
| `<工作区>/.pi/feishu/config.json` | 机器人凭证和基础配置        |
| `<工作区>/.pi/feishu/runtime-overrides.json` | 通过私聊 `/config` 保存的运行时配置覆盖 |
| `<工作区>/.pi/feishu/state.json`  | 飞书会话和 Pi 会话的映射    |
| `<工作区>/.pi/feishu/schedules.pi.json` | 定时任务定义与上次执行结果 |
| `<工作区>/.pi/feishu/meeting.pi.json` | 会议机器人状态（当前会议 / owner，重启可恢复） |
| `<工作区>/.pi/feishu/search.pi.json` | /search 的用户令牌（0600）、OAuth 授权请求与搜索分页会话 |
| `<工作区>/.pi/feishu/bridge.json` | 从飞书发起的 Pi 任务路由信息  |
| `<工作区>/.pi/feishu/debug.log`   | 调试日志              |
| `<工作区>/.pi/feishu/daemon.log`  | daemon 标准输出日志        |
| `<工作区>/.pi/feishu/owner-workspace.json` | 属主工作区记录（搬迁与裸开保护用来判断这份数据属于谁） |
| `<工作区>/.pi/feishu/inbox/`      | 附件收件箱 |
| `~/.pi/agent/locks.json`         | 当前飞书连接的 owner 锁（故意全局唯一）   |
| `~/.pi/agent/sessions/`          | 每个飞书会话对应的 Pi 会话文件 |

设了 `FEISHU_DATA_DIR` 时整表挪到 `$FEISHU_DATA_DIR/`，只有 `locks.json` 例外，它始终留在全局。

## 使用注意

- 图片能不能被识别，取决于当前选中的模型是否支持图片输入。
- 对一条消息或卡片点“回复”后，Pi 会看到原消息内容和你的新问题；这不是把原消息再次发送到群里。
- `/feishu reset` 只清配置和映射，不删会话历史。
- 同一条消息按消息 ID 去重，5 秒内一字不差的重复正文不会再跑一遍。
- 同一个人在同一会话里，**10 分钟内内容相似度 > 90%** 的消息不再开新一轮（改个错别字重发属于这种），只回一句提示；确实要重跑就在开头加「重发」，例如 `重发 把刚才那段再讲一遍`（也可用 `/again`）。短消息（「好」「继续」）不参与这个判断。
- 从 TUI、CLI 或其他渠道创建的任务，不会主动发到飞书。
- `/workspace` 只支持绝对路径或 `~/` 开头的路径。
- 卡片回调默认监听 `0.0.0.0:<派生端口>/webhook/card`，需在飞书开发者后台把交互卡片回调地址指到一个外部可访问的 URL。
- **webhook 卡片回调的签名校验**：在 `config.pi.json` 配置开发者后台「事件与回调」页的
  `verificationToken` / `encryptKey`（或环境变量 `FEISHU_VERIFICATION_TOKEN` / `FEISHU_ENCRYPT_KEY`），
  桥接会把它们接进卡片回调处理器做签名校验/解密。覆盖范围按配置精确如下：
  - **两项都配**：旧版平铺回调走 sha1 签名校验，schema2.0/加密回调走 sha256 签名校验（加密的再 AES 解密），全覆盖。
  - **只配 verificationToken**：旧版平铺走 sha1；schema2.0 回调 SDK 本身不验签，桥接在包装层
    补了一道 `header.token` 与 `verificationToken` 的常量时间比对（`crypto.timingSafeEqual`，错/缺即拒）；加密回调解不开自然被拒。也全覆盖。
  - **只配 encryptKey（已知局限）**：schema2.0/加密回调有 sha256 校验，但**旧版平铺格式仍不校验**——
    它只能由 verificationToken 验，而解密后的旧版回调与平铺格式无法区分、不能一拒了之。
    启动时会打警告点名这一缺口；要全覆盖请两项都配。
  - **两项都没配**：保持旧行为（两种格式都不校验，也不做新鲜度判定），启动时打警告：能访问该端口的任何人都可伪造卡片动作（含审批同意/拒绝）。
  - **重放/新鲜度（B4 起包装层覆盖）**：配置了任一凭据时，包装层额外校验时间戳新鲜度——
    schema2.0 取 `header.create_time`（官方口径微秒级，兼容毫秒/秒数量级），旧版平铺取签名请求头
    `x-lark-request-timestamp`（秒级）；超过窗口（默认 5 分钟，`cardActionReplayWindowMs` /
    `FEISHU_CARD_ACTION_REPLAY_WINDOW_MS` 可配）或超前时钟偏差（默认 60s，`cardActionClockSkewMs` /
    `FEISHU_CARD_ACTION_CLOCK_SKEW_MS` 可配）一律拒绝并留 `feishu.card.webhook.replay_rejected` 日志；
    配了凭据的 schema2.0 缺 `create_time` fail-closed。包装层的 `header.token` 比对改用
    `crypto.timingSafeEqual`（先守长度差）。**SDK 内部比对不变**：sha1/sha256 签名比对仍是 SDK 里的
    非常量时间 `===`（不改 SDK 内部）；窗口内的重放未做 nonce/event_id 去重，介意者改用 WS 通道
    （`cardActionMode=ws`，不需要这两项）。

## 企业环境：自签根证书 / `SELF_SIGNED_CERT_IN_CHAIN`

**现象：只有扫码注册（登录换票）失败，日常收发消息正常。** 企业内网里飞书客户端 LSA 会把
`accounts.feishu.cn` 劫持到内网地址，并用自签企业根证书（如 ByteDance LSA Root CA）现场签发证书。
系统钥匙串信任它，Node 内置 CA 不信任 —— 于是走 `accounts.feishu.cn` 的扫码注册报
`SELF_SIGNED_CERT_IN_CHAIN`（`self-signed certificate in certificate chain`），
而走 `open.feishu.cn`（公网 DigiCert）的消息收发、卡片不受影响。很容易被误判成权限或应用配置问题。

### 三条诊断命令（macOS）

```bash
dscacheutil -q host -a name accounts.feishu.cn    # 解析到内网地址（如 10.0.0.88）就是被劫持了
openssl s_client -connect accounts.feishu.cn:443 -servername accounts.feishu.cn 2>/dev/null | grep -E "issuer|subject"
ps -Ao pid,comm | grep lsa                       # 看到 /usr/local/bin/lsa 说明飞书 LSA 在跑
```

三者对上了（内网 IP + `LSA Root CA` 签发 + LSA 进程在跑）就是这个场景。

### 两种修法（二选一）

桥接在**扫码注册入口**会先探测一次 TLS：证书不被信任时自动把系统 CA 并进 Node 默认 CA 再重试
（等价 `node --use-system-ca`，不改启动脚本、不重启进程），并在通知里说明。自动修补不适用于你的环境时：

1. **Node >= 22.15 / 24（推荐）**：启动前 `export NODE_OPTIONS=--use-system-ca`
2. **任意版本**：`export NODE_EXTRA_CA_CERTS=/path/to/corp-root-ca.pem`；macOS 导出企业根证书：
   `security find-certificate -a -c "LSA Root CA" -p /Library/Keychains/System.keychain > corp-root-ca.pem`

不想让桥接自动改进程 CA：`/config tlsSystemCa false` —— 只提示修法，不动 Node 默认 CA。

### 别用的两个做法

- **往 `NO_PROXY` 补飞书域名**：实测无效。劫持和自签证书发生在代理之外，`NO_PROXY` 全填了照样报证书错。
- **`NODE_TLS_REJECT_UNAUTHORIZED=0`**：这是关掉全局证书校验，`client_secret` / `tenant_access_token` 全程裸奔，不要用。

## 常见问题

**机器人没回复？** 先看三件事：机器人是否已创建并配置好、`/feishu start` 是否跑过、群聊策略是否要求 `@`。

**群里发消息机器人不理？** `mention` 策略下需要 `@` 机器人；`open` 策略下可直接回复，但应用必须具备“获取群组中所有消息”（`im:message.group_msg`）——老应用/手动创建的应用要到开发者后台补开并发布版本。

**两个工作区的机器人互相抢连接 / 消息落错工作区？** 看是不是两个实例用了同一个 `appId` —— 必须一个工作区一个自建应用。只有在显式设了 `FEISHU_DATA_DIR`、把两个工作区指到同一实例目录时才会撞车，此时「裸开保护」会拒绝自动启动并标注「连接属于其他工作区」。

**全局和工作区各装了一份插件，会不会打架？** 不会，两份都留着即可，新版按**作用域隔离**：
工作区副本优先（版本不旧于全局时），全局副本在工作区内自动让位，只在没有工作区副本时兜底；
同作用域内重复加载先到先得。让位是静默的，只在 `debug.pi.log` 留一条
`feishu.extension.copy_deferred`（含 `scope` / `reason` / `activeEntry`），生效那份记
`feishu.extension.copy_active`。判定与加载顺序无关，靠磁盘上的 `<cwd>/.pi/settings.json` 声明
与两边 `package.json` 版本比较得出。例外是 daemon：它用 `-e <入口>` 显式加载、只加载列表里的那份，
此时按 `argv` 顺序判定（`reason: explicit-single` / `explicit-order`），不会让位给一份根本没加载的副本。

**飞书一直连不上，`daemon.log` 里反复出现 `[feishu] daemon found existing owner, exiting`？** 先确认插件至少 0.6.7：老版本在同一 Pi 进程里加载两份桥接扩展时，会各 spawn 一个 daemon 并互相把对方写的网关锁判成 busy。征兆很固定：`debug.pi.log` 里先 `feishu.gateway.lock_acquired`、约 200ms 后 `feishu.gateway.lock_busy`，且 `ownerPid` 与 `currentPid` 是同一个数；`ps` 里能看到两条 `tail -f /dev/null | exec pi … -e …` 但 `-e` 路径不同。0.6.7 起同 pid 的锁按「复用」而不是「busy」处理，0.6.8 起两份副本按作用域隔离。

**能开机自启动吗？** 能（0.8.0 起，仅 macOS）。`/feishu autostart on` 会把**当前工作区**登记进系统级自启，多个工作区可累计：

- 触发方式是 LaunchAgent `~/Library/LaunchAgents/com.suveng.pi-feishu.autostart.plist`（`RunAtLoad` 登录即跑，`KeepAlive.SuccessfulExit=false` 只随崩溃重启 —— 否则关掉自启会变无限重启循环）。
- 它只启动一个**守护脚本**（`scripts/autostart-supervisor.mjs`），每 20s 巡检各工作区实例：daemon 没在跑就用与 `startDaemon` 完全相同的命令拉起来（`tail -f /dev/null | exec pi --mode rpc -e <入口>`），同一 appId 被别的工作区持有时不抢。
- 登记表在 `~/.pi/agent/feishu-autostart.json`，守护日志 `~/.pi/agent/feishu-autostart.log`；关自启用 `/feishu autostart off`（只移除当前工作区，最后一个移除时连带卸载 LaunchAgent）。
- 单个机器人不想参与自启，在它的 `config.pi.json` 里写 `"autoStart": false` 即可跳过。
- 不写死 node 路径：plist 只跑 `/bin/sh <包内 autostart-launch.sh>`，由它现找 node（fnm/brew 升级后不会静默失效）。
- 与旧 `autoStart` 的区别：`/feishu autostart pi on|off` 管的是「Pi 进程启动时拉起 daemon」，只管当前会话；开机自启是系统级的。

## 发布（维护者）

npm 包名 `@suwenguang/pi-feishu-bridge`，发布由 GitHub Actions 走 **OIDC 信任发布**，仓库里不放任何 token。
tag 一推就自动发，不需要任何人扫码。

### 发一个版本

```bash
cd .pi/git/gitee.com/suveng/pi-feishu-bridge
npm version patch --no-git-tag-version   # 或 minor / 手改 package.json
git commit -am "chore(发布): 0.6.3"
git tag v0.6.3
git push origin main v0.6.3              # gitee
git push github main v0.6.3              # GitHub（触发 Actions）
```

成功征兆（三步都要看到，缺一条就是没发成）：

1. https://github.com/suveng/pi-feishu-bridge/actions 里 `publish` 运行变绿，日志末尾有 `+ @suwenguang/pi-feishu-bridge@0.6.3`
2. 日志里出现 `Provenance statement published to transparency log`（OIDC 签名成功）
3. 等 1-2 分钟后 `npm view @suwenguang/pi-feishu-bridge version --registry=https://registry.npmjs.org` 返回新版本号

> 发布成功后 registry 还要 1-2 分钟才可见，期间 `npm view` 报 404 属正常（新包风控），不要重发。

### 也可以手动触发

Actions 页面 → `publish` → Run workflow（`workflow_dispatch`），条件同样是 `package.json` 的版本号还没发过。

### 前置配置（只在首次或改包名/改仓库时做一次）

1. **首次发布必须手动**：npm 不允许给「还不存在的包」预配 OIDC，第一个版本只能用 `npm login` + 2FA 手动 `npm publish --access public`。
   非交互环境（脚本 / Agent）下 npm 会把 2FA 链接打码成 `***`，要用 pty 才能拿到真链接：`script -q /dev/null npm publish --access public`。
2. **Trusted Publisher**：https://www.npmjs.com/package/@suwenguang/pi-feishu-bridge/access
   —— Publisher `GitHub Actions` / Organization `suveng` / Repository `pi-feishu-bridge` / Workflow filename `publish.yml` / Environment 留空。
   四项逐字匹配，改工作流文件名就必须同步改这里，否则发布报 `E404 ... could not be found or you do not have permission`。
3. **仓库内 `.npmrc` 必须固定官方源**（`registry=https://registry.npmjs.org/`）：本机全局 `.npmrc` 用的是 npmmirror，
   一旦 `package-lock.json` 里出现 `registry.npmmirror.com` 的 `resolved` 地址，CI 的 `npm ci` 会直接失败：
   `npm error code EALLOWREMOTE` / `Fetching packages of type "remote" have been disabled`。
   遇到时的修法：删掉 `package-lock.json` → `npm install --package-lock-only --registry=https://registry.npmjs.org` 重新生成。

### npm 作用域说明

本账号 npm 用户名是 `suwenguang`，`@suveng` 作用域属于另一个账号（用户 `suveng`），本项目无法使用。
