# dsh-background-task-engine

[![npm latest](https://img.shields.io/npm/v/dsh-background-task-engine?label=npm%20latest)](https://www.npmjs.com/package/dsh-background-task-engine)
[![license](https://img.shields.io/github/license/yzzshanyin-rgb/dsh-background-task-engine)](LICENSE)

**[English](README.en.md) | 中文**

给 **DeepSeek Harness（DSH）** 用的持久化后台任务引擎：可复用的任务模板、有序线性步骤、单次运行账本、进度与历史查询、失败/中断后的人工恢复，以及可选的 DSH 原生定时关联。

它不重写调度器、Agent Loop、作业注册表或存储后端，只复用宿主已有的 `ctx.schedule`、`ctx.storageDomain` 和 `ctx.tools`。

**让 DSH 从“能够执行任务的 AI Agent”，进一步变成“能够规范管理、持续推进、追踪和恢复任务的 AI 工作平台”**

- [安装](#安装)
- [工具](#工具)
- [任务看板](#任务看板)
- [执行协议](#执行协议)
- [数据模型](#数据模型)
- [配置](#配置)
- [错误码](#错误码)
- [安全](#安全)
- [升级](#升级)
- [排障](#排障)
- [开发](#开发)

## 安装

### 支持范围

| 项 | 声明 | 实测 |
|---|---|---|
| DSH | `engines.dsh: >=0.2.2-rc.3` | 实测范围见宿主报告 |
| Node | `engines.node: >=22` | 24.13.0 |
| 存储 | 必须挂载 `ctx.storageDomain` | 官方 base bundle 的 `storage-domain backend: json` |
| 调度 | 可选；未挂载时手动任务照常可用 | 同版本 Schedule |
| 平台 | 桌面版（Web GUI 由宿主 `ctx.webServer` 提供） | macOS |

实际验证范围以 [宿主验收报告](docs/HOST-E2E-REPORT.md) 为准。升级前请按 [离线备份与恢复](docs/BACKUP-RESTORE.md) 校验数据。

已验证的宿主接口（V1.2.0 基线，详见 `docs/API-COMPATIBILITY-AUDIT.md`）：
`ctx.tools.register`、`ctx.storageDomain.open`、`ctx.schedule.create/edit/view/run`、`ctx.webServer.register`、插件配置表单（volatile）。

```sh
# 从 npm 安装默认发布版本
dsh plugin --profile <名称> add dsh-background-task-engine

# 或从本地目录安装
dsh plugin --profile <名称> add /绝对路径/dsh-background-task-engine
```

**用目录方式安装时，请先在该目录执行 `npm install`。** 插件会 `import '@deepseek-ai/schemastery'`，缺少 `node_modules` 时宿主会报
`ERR_MODULE_NOT_FOUND`。走 registry 规格则自带依赖，不需要本地 checkout。

也可以直接在应用内操作：**插件** 页面 → **添加插件** → 粘贴 `dsh-background-task-engine` → 安装 → 启用。

安装后重启应用，在 **插件** 页面确认 `background-task-engine` 一行已启用；该行会显示本包的标题、描述与图标。

bundle patch 除插件行外不含任何其他内容，因此安装它不会改动任何别的设置：

```yaml
- insert:
    - id: background-task-engine
      name: 'dsh-background-task-engine'
      config: { ... }
```

## 工具

14 个模型可见工具，统一返回
`{ success: true, ... }` 或 `{ success: false, error: { code, message, retryable, relatedRunId? } }`。

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `task_create` | 创建模板（1–10 步） | `title`、`description?`、`steps[]`、`copyFromTaskId?`、`tags?`、`favorite?`、`requestId?` |
| `task_list` | 列出本会话的模板 | `status?`、`query?`、`tag?`、`tags?`、`favorite?`、`limit?`、`cursor?` |
| `task_get` | 读取单个模板与最近运行 | `taskId`、`includeRuns?` |
| `task_update` | 修改标题、描述、步骤、状态、标签或收藏 | `taskId`、`expectedRevision`、变更字段 |
| `task_archive` | 软归档，保留历史 | `taskId`、`expectedRevision` |
| `task_schedule` | 预览规则或管理原生定时关联 | `action`、`taskId?`、`timing?`、`scheduleRule?`、`count?` |
| `task_run` | 立即手动执行 | `taskId`、`manualRunId?`、`defer?` |
| `task_run_begin` | 认领一次运行（任务 / 排队中的运行 / 投递原文） | `taskId?`、`runId?`、`triggerPayload?`、`scheduleId?`、`occurrenceKey?`、`idempotencyKey?` |
| `task_step_report` | 上报步骤状态 | `runId`、`stepId`、`action`、`summary?`、`error?` |
| `task_run_finish` | 提交运行结果（succeeded / failed / blocked / interrupted，阻塞后仅 failed / interrupted） | `runId`、`status`、`summary?`、`error?` |
| `task_run_history` | 分页查询运行历史 | `taskId`、`status?`、`limit?`、`cursor?` |
| `task_resume` | 恢复失败/中断/阻塞的运行 | `runId`、`confirmation?` |
| `task_run_heartbeat` | 上报心跳并续租，防止被误判失联 | `runId`、`executionToken?`、`note?` |
| `task_engine_status` | 查引擎诊断：存储/定时可用性、活动与中断计数、完整性、最近扫描 | `includeIntegrity?` |

**模板管理和定时预览**

- 创建模板时可传 `requestId`。同一会话重试同一请求请复用原 ID，改变创建内容时请换新 ID。
- 创建和更新时可传 `favorite` 和 `tags`。标签忽略大小写去重，最多 10 个，每个最多 20 字符。更新时省略标签会保留原值，传 `[]` 清空。列表按 `tag` 精确匹配，按 `tags` 同时匹配所有指定标签，`favorite: false` 仅列出未收藏任务。
- 用 `task_schedule(action:"preview", timing:{kind:"daily",hour:9,minute:0,timeZone:"Asia/Shanghai"}, count:3)` 估算未来 1–3 次触发时间。也可只传 `action:"preview"` 和 `taskId` 查看本会话任务已保存的规则。预览不写入、不投递。固定间隔从预览时刻估算，实际触发以 DSH 为准。已暂停规则的预览会返回状态和警告，不会启用规则。其他操作仍须传 `taskId`。

`task_schedule` 支持 `preview`、`create`、`update`、`pause`、`resume`、`delete`、`run_now`、`status`、`reconcile`。timing 接受 `at`、`every`、`rrule`、`cron`、`daily`、`weekly`；其中 `daily`/`weekly` 会被转换成等价的 `RRULE`，以减少对宿主 shapes 的依赖。插件只保存 `scheduleId` 与少量引用，绝不复制 Cron 状态。

对账停在 `failed_needs_user` 时，先从 `task_schedule(action:"status")` 获取待核对的 `operationId` 和当前 `revision`。在 DSH 定时设置核对候选规则的任务、会话和时间，然后调用 `task_schedule(action:"reconcile", taskId, operationId, expectedRevision, confirmed:true)`。也可在看板的任务详情 → 定时操作记录中点击「重新对账」。一次对账只复查宿主并更新本地关联或台账。若仍有冲突，在 DSH 处理候选规则后重新对账。创建操作在确认宿主已没有候选规则后，可重新用 `create` 创建。

看板读取会展示队列是否超过认领期限。立即执行、继续投递、试触发和看板恢复使用调用方生成的 `requestId`，允许 8–100 个字母、数字、下划线或连字符。重试原请求继续使用同一个 ID。

## 任务看板

点击输入框下方的「任务」打开看板。可切换紧凑和展开模式。先核对标题中的会话来源和 ID，尤其是手动切换或沿用上次输入时。复制执行指令后，需要回到任务所属会话发送。取消正在排队的运行前，请核对任务与运行 ID。

- **批量操作**可选择已加载的任务，最多 50 条。搜索后保留勾选。提交前可移除筛选外的任务，保留它们需要再次确认。大批量操作后，定时预览使用独立额度，已核对的冲突项可逐条确认重试。
- **步骤和定时**支持折叠步骤、确认删除非空步骤、保存前预览定时。「周一至周五」不调整法定节假日或调休。一次性时间有夏令时歧义时，可输入带时区偏移的明确时间。
- **待处理和已读**分别统计。看板入口仅短暂显示本会话最近读到的待处理数量。将当前通知标为已读只影响当前浏览器会话，仍需处理异常。
- **列表**：名称、状态、触发方式、最近运行结果、更新时间；支持按状态筛选、按名称搜索、按更新时间排序。
- **任务详情**：步骤、定时状态与下次执行时间、定时操作台账（含失败原因）、最近 20 次运行。
- **运行详情**：步骤时间线（等待/执行中/已完成/失败/跳过）、开始与完成时间、失败原因与类别、最近心跳与租约、
  是否需要人工确认；恢复按钮会带上人工确认说明。
- **立即执行**：在列表或详情点击后，服务端冻结当前模板并创建排队运行，页面直接打开该运行。点击「复制执行指令」，在原会话让 Agent 认领并执行。认领前可取消，也可核对投递结果和认领期限。
- **操作**：暂停、恢复、归档、恢复运行。写操作由服务端统一校验权限与状态。
- **通知**：打开「结果与提醒」查看成功、失败及待核验异常，点击定位到对应运行或任务。已读状态保存在当前浏览器会话，处理异常仍需对应操作。

运行详情提供服务端计算的进度、等待时间、执行耗时和产出引用。活跃运行默认每 5 秒刷新，后台或关闭看板时暂停；网络失败会保留上次数据、标注过期并逐步退避至 60 秒。定时详情分别展示宿主投递回执、匹配的运行和试触发结果。有回执但尚无运行时显示等待认领。

本机看板路由缺少可验证的逐请求宿主会话授权，当前使用复制指令路径。开启自动投递配置仍需宿主提供经过验证的投递适配；详情见 [TOP1 验收记录](docs/TOP1-ACCEPTANCE.md)。

任务管理中心还提供「概览」「定时计划」「运行历史」「待处理」和「引擎诊断」。在任务列表可新建、搜索、按标签筛选或收藏；在详情可编辑、复制和管理定时。保存查验任务版本，遇到版本冲突会保留表单输入。批量操作逐项返回结果。定时保存失败时，已创建的任务仍可在详情和定时台账中查看。

看板数据来自插件自己的宿主路由 `/dsh-background-task/api/*`，按当前会话过滤；插件不提供会话枚举接口，
也不会用别的会话去查数据。会话取自插槽参数/启动清单/地址栏，都取不到时会请你粘贴一次 Session ID。

## 执行协议

运行由**调用方 Agent 在自己的授权上下文中**执行。没有独立 worker 进程，也不会把
`followup` 回执当作执行完成。

1. `task_run` 或 `task_run_begin` → 取得 `runId`、模板快照与步骤列表。
2. 按 `order` 顺序对每一步调用 `task_step_report(action:"started")`。
3. 结束时报告 `task_step_report(action:"completed" | "failed")` 并给出真实摘要。只有可选步骤可以报告 `skipped`；
   `completed` 必须满足该步骤的 `completionCriteria`。
4. 缺少输入、等待审批或外部条件不满足 → `task_run_finish(status:"blocked", summary:"…")`，并在摘要中写明在等什么。
5. 全部必需步骤 completed → `task_run_finish(status:"succeeded")`。
   步骤较长（外部命令、大批量文件）时，在步骤之间调用 `task_run_heartbeat(runId: …)`，
   让看板与引擎知道你还在跑，而不是失联。
6. 失败 → 先 `task_step_report(action:"failed", error:{…})`，**再**
   `task_run_finish(status:"failed")`。

进度恒为 `floor(已完成必需步骤数 / 必需步骤总数 × 100)`，并且始终由已持久化的步骤记录重算——不采信调用方自报。

### 定时触发

`task_schedule` 创建时会把带 `task_id_json` 的提示词写入宿主定时任务。投递到达后：

```text
task_run_begin({ triggerPayload: "<投递消息原文>" })
```

工具从投递原文提取 `task_id_json`、`schedule_id_json` 与 `occurrence_at`。引擎按所属会话、任务、规则和 UTC 瞬时识别定时触发，时间必须包含秒和时区，最多保留 9 位小数。相同瞬时的不同偏移写法命中同一条原始运行，返回 `deduplicated: true`，不再发执行凭证。历史原文保留。证据冲突时停止相关定时新建，按[离线备份与恢复](docs/BACKUP-RESTORE.md)保全数据，人工核对。

**看板使用提示**

- 宿主已投递仅说明消息入队。定时详情按需核对最近回执，满 120 秒仍未匹配时请查看原会话。试触发结果不明时先点“核对试触发”。人工核实后，可选择“已核对，关闭本次提醒”，该操作保留原记录且不会再次执行。原请求仍可能生效，另发可能重复执行。核对凭据单次使用，5 分钟后失效。
- 批量操作每次最多 50 项。只核对未完成项，比较版本、状态和标签后再确认。断连后即使已达到目标状态，也无法据此判断本次操作是否生效。
- “加载更多”只取下一页，多页时暂停自动刷新。列表排序变化后可点“刷新已加载页”。关闭面板会清除分页缓存和本批结果。
- 保存前可查看未来最多三次的规则时间与本地时间。夏令时缺时可能使每日规则跳过当天，Cron 估算可能顺延。实际投递以宿主为准。详见[开发验证记录](docs/PRD-FINAL-VERIFICATION.md)。

## 数据模型

StorageDomain 单元为 `dsh_background_task_engine`，schema 版本 `2`
（必须用下划线形式：宿主的单元名规则是 `/^[a-z][a-z0-9_]*$/`）。

| 表 | 主键 | 内容 |
|---|---|---|
| `tasks` | `taskId` | 模板、状态、revision、所属会话、步骤、定时引用 |
| `task_runs` | `runId` | 状态、触发来源、快照、进度、时间、摘要/错误、`resumesRunId`、心跳/租约/执行凭证/失败类别 |
| `task_run_steps` | `runId/stepId` | 本次运行的步骤状态、尝试次数、时间、摘要/错误、失败类别、恢复策略 |
| `idempotency` | `taskId/idempotencyKey` | 幂等占位（`reserved`/`committed`），只有确认未执行的残留才可释放 |
| `active_runs` | `runId` | 并发名额索引，按会话/任务计数，结束即释放 |
| `run_index` | `taskId/startedAt/runId` | 按任务与开始时间的键集索引，供历史分页 |
| `schedule_ops` | `operationId` | 定时操作台账：pending/processing/succeeded/failed/reconciling + `lastError` |
| `schedule_tests` | `testId` | 定时试触发、回执及执行关联 |
| `board_run_requests` | 会话与请求 ID | 排队创建、投递尝试及同一运行的回执 |
| `engine_instances` | `instanceId` | 引擎实例存活记录与启动信息 |
| `meta` | `global` | `schemaVersion`、迁移台账、恢复/清理/对账时间戳 |

状态机：

```text
Task     active → paused → active          active/paused → archived（终态）
TaskRun  queued → running → succeeded | failed | blocked | interrupted
         queued → skipped
         blocked → failed | interrupted   （绝不回到 running）
```

`failed`、`succeeded`、`interrupted`、`skipped` 均为终态。恢复总是创建**新的**运行并写入
`resumesRunId`；已完成步骤会被结转，从第一个未完成步骤继续；若失败步骤可能已产生副作用，
必须提供显式的 `confirmation`。

进度按「已完成必需步骤 ÷ 必需步骤总数」以 floor 计算，失败与跳过不计为完成；
`task_runs` 上缓存的 `progress`/`currentStepId` 由步骤状态重算，漂移时 `task_run_begin` 或
`task_engine_status` 之后的重算会修回（`reconcileRun`），因此步骤表始终是事实来源。

启动时最多清理 200 条过期终态运行，`historyRetentionDays` 默认 90 天。受管定时的触发时间与结束时间都过期，才可推进规则保护下界并清理。缩短保留期会立即收紧新投递的接受范围。调大天数无法撤销已写入的下界。首次升级按当前配置为已有规则建立基线，升级前请确认保留期。旧的不透明触发标识可以按原值去重。无法核实触发时刻的历史记录保留供核对。手动幂等键不得使用 `schedule:` 前缀。一个 profile 仅支持单实例写入。手动恢复仍需核查外部副作用。

### 心跳、租约与失联

新建运行启动或认领时返回 `executionToken` 与 `executionGeneration`，上报步骤、心跳和最终状态时必须携带本次凭证。重复启动响应不返回凭证。升级前已经开始的运行沿用兼容规则。`task_run_heartbeat`、
`task_run_begin` 与 `task_step_report` 都会刷新 `lastHeartbeatAt` 并顺延 `leaseExpiresAt`：

- 超过 `defaultTimeoutMinutes` 只标记 **超时**，不等于失败；
- 阻塞后原执行方不能继续上报步骤或心跳。恢复任务会启动一条独立运行。执行方主动上报中断后，恢复前须核对未完成步骤的外部副作用。
- 长时间无心跳或租约过期时显示**疑似失联**。重启和热重载后也保留原执行权，直到可信宿主确认执行方终止，或用户在运行详情明确核验。
- 在「核验执行状态」选择「仍在运行」会续租并清除疑似失联标记。原心跳时间和开始时间保留，超时窗口从这次核验重新计算。
- 确认停止后保存中断并撤销插件凭证，保留完成的步骤，未确认结果的执行中步骤标为需核对。使用恢复计划前请核对已产生的外部副作用。
- 恢复会生成新的 `executionToken`，旧凭证不能再修改新运行（`TASK_RUN_INTERRUPTED`）。

## 配置

配置项可在「**设置 → 插件 → dsh-background-task-engine**」的配置卡片里改，**保存后立即生效，无需重启**。
也可以直接写 profile 的 `cordis.patch.yml`；两条路径写的是同一份配置。

以 `Config`（Schemastery）导出，并在加载时二次校验；越界值会让加载失败，而不是被静默截断。

> **为什么保存能立即生效**：每个字段都声明为 volatile，宿主因此把配置作为可原地更新的引用交给插件，
> 插件每次使用都读当前值。volatile 也是配置卡片存在的前提——`dsh-settings` 只服务至少含一个
> volatile 字段的命名空间，全是普通字段的 schema 在插件页里根本画不出表单。

| 配置项 | 默认 | 范围 | 含义 |
|---|---|---|---|
| `maxTasksPerOwner` | 100 | 1–1000 | 每个会话的未归档模板上限 |
| `maxStepsPerTask` | 10 | 1–10 | 单任务步骤上限（V1.0 为线性） |
| `maxActiveRunsPerOwner` | 3 | 1–20 | 每个会话并发 queued/running 上限 |
| `maxParallelRunsPerTask` | 1 | 1 | 同一任务的并行运行数（V1.0 固定） |
| `defaultTimeoutMinutes` | 60 | 1–1440 | 单次运行的最长时间，超时只做标记，不判失败 |
| `staleRunAfterMinutes` | 30 | 1–1440 | 无心跳多久算失联（心跳间隔的基准），与超时是两个独立阈值 |
| `historyRetentionDays` | 90 | 1–3650 | 终态运行保留天数 |
| `maxSummaryChars` | 2000 | 100–10000 | 摘要截断上限 |
| `healthScanIntervalSeconds` | 30 | 15–300 | 发起或认领时按需健康扫描的最小间隔（秒） |
| `boardRefreshSeconds` | 5 | 3–60 | 活跃看板刷新间隔，单位秒 |
| `autoDispatchEnabled` | false | true / false | 在宿主提供已验证适配时允许自动投递 |
| `enableBoardNotifications` | true | true / false | 启用看板内结果和异常提醒 |

## 错误码

| 错误码 | 含义 | 可重试 |
|---|---|---|
| `TASK_NOT_FOUND` | 任务不存在，或不属于当前会话 | 否 |
| `TASK_ALREADY_RUNNING` | 该任务已有活动运行 | 运行结束后 |
| `TASK_REVISION_CONFLICT` | `expectedRevision` 已过期 | 重新读取后重试 |
| `TASK_INVALID_STEPS` | 步骤定义或数量非法 | 修正参数 |
| `TASK_RUN_NOT_FOUND` | 运行不存在，或不属于当前会话 | 否 |
| `TASK_RUN_ALREADY_FINISHED` | 运行已进入终态 | 创建新运行 |
| `TASK_STEP_ORDER_INVALID` | 步骤顺序错误、未知步骤或重复上报 | 修正执行顺序 |
| `TASK_PERMISSION_DENIED` | 任务已归档/暂停，或缺少恢复确认 | 否 |
| `TASK_SCHEDULE_UNAVAILABLE` | 未挂载 Schedule | 宿主提供后 |
| `TASK_SCHEDULE_FAILED` | 宿主定时操作失败 | 核对宿主状态 |
| `TASK_STORAGE_ERROR` | StorageDomain 缺失、失败或不兼容 | 宿主修复后 |
| `TASK_RUN_INTERRUPTED` | 执行丢失，已标记中断 | 用 `task_resume` |
| `TASK_MAX_CONCURRENCY` | 达到该会话的活动运行上限 | 运行结束后 |
| `TASK_INVALID_ARGUMENTS` | 参数校验失败 | 修正参数 |
| `TASK_INTERNAL_ERROR` | 未预期的运行时错误 | 否 |

前 13 个是 PRD 规定的稳定错误码；后两个为补充码，用来确保意外失败不会被误报成 PRD 错误码。

失败结果还会带结构化字段，便于 Agent 与界面直接展示，而不必解析文案：

```json
{
  "success": false,
  "error": {
    "code": "TASK_STEP_ORDER_INVALID",
    "message": "步骤 3 还不能开始，先完成步骤 2。",
    "retryable": false,
    "failedStepId": "stp_3",
    "failedAt": "2026-11-26T09:12:00.000Z",
    "failureCategory": "agent_error",
    "needsUserConfirmation": false
  }
}
```

## 安全

任务看板仅在 DSH Web 绑定回环地址时提供读写服务。局域网绑定和转发连接会被拒绝。看板适用于本机单用户，Session ID 用于选择数据。

- **会话隔离。** 每个工具入口都从 `exec.agent.session.id` 解析调用方会话并与记录归属比对。
  属于其他会话的记录一律报 `TASK_NOT_FOUND`，因此该错误无法被用来探测他人的数据。
- **不提升权限。** 引擎不新增 Shell、文件、浏览器或网络能力；所有动作都走 Agent 已授权的
  工具与既有审批流程。
- **模板只是数据。** 步骤的 `instruction` 是用户内容，不具更高权限；模板无法改变系统提示、
  权限或工具可用性。外部文本按不可信单行文本渲染。
- **不泄露。** 错误信息经过净化：丢弃堆栈、把绝对路径替换为 `<path>`、脱敏疑似凭据的赋值。
- **不可注入代码。** 任务参数无法携带 JavaScript、动态 import 或脚本；插件内不存在任何求值器。
- 定时任务绑定创建时的会话，因此到期执行发生在拥有该任务的会话内。

### 部署模型与访问边界

**本插件按「本机单用户」设计。** 任务看板的数据来自宿主 `ctx.webServer` 的本地 HTTP 路由。

宿主不会把插件注册的路由纳入它的 RPC 准入层（`connection.admit` / `requestRejection`），
所以这些路由**不会**获得 DSH 的对等认证。插件自己加了一道同源拦截，在每个处理器之前执行：

- `Sec-Fetch-Site: cross-site` 一律拒绝 —— 这个头由浏览器写入，页面无法伪造，挡的是
  「你打开着某个网页，它偷偷 POST 到本机插件」这类 CSRF。
- 带 `Origin` 时必须与本监听的 `Host` 一致；`Host` 必须是回环地址，
  这样 DNS rebinding 也进不来。
- 放行后仍然没有身份概念：**会话标识是数据选择器，不是已验证的身份**。看板把当前页面所属
  会话传给服务端，服务端据此过滤；任何本机进程（curl、脚本）都能构造同样的请求。

因此边界是：

| 场景 | 结果 |
|---|---|
| 浏览器里别的网站尝试调用看板路由 | 拒绝（同源拦截 + 跨站头） |
| 本机 curl / 本地脚本构造请求 | **放行**（无身份校验） |
| 另一个会话的 taskId | 404 `TASK_NOT_FOUND`，与不存在同形 |
| 局域网绑定、转发连接及公网访问 | 拒绝看板请求 |

`/status` 会返回 `boardFence: 'same-origin'`、`boardAuthenticated: false`、
`deploymentModel: 'local-single-user'`，把这三件事写明，而不是留给人猜。看板面板底部也有同样提示。

工具层不受上述限制：`task_*` 的会话来自 `exec.agent.session.id`（宿主注入），无法被模型伪造。

若宿主将来为静态路由提供可信 Peer 身份，看板应改为从 Peer 推导会话，而不是采信 query。

### 清理行为

V1.2.3 的清理是**插件启动时执行的分批清理**（每批 200 条，只删超出 `historyRetentionDays`
的终态运行及其步骤），不是常驻定时器，也不是周期性后台任务：宿主没有提供无副作用的后台
定时原语，插件不自行造一个常驻 Worker。因此长时间不重启的进程里，过期记录会保留到下次启动。

## 升级

排队运行按会话单独限流，每个任务仍保留自身的并发约束。Agent 认领前可在看板放弃，超过认领期限后由插件回收。

1. 升级 bundle；插件行会保留其配置。
2. 下次启动时，引擎打开 domain、比对已存 `meta.schemaVersion`，并逐条执行尚未应用的迁移，
   **只有迁移成功后**才写入台账标记。
3. 若已存版本**高于**插件支持的版本，直接以 `TASK_STORAGE_ERROR` 拒绝——不允许静默降级。

> **升级前请备份** `~/.dsh/storages/dsh_background_task_engine.json`（或你 profile 对应的
> storage root 下的同名文件）。schema v2 的数据**不能**交给 1.1.x 读取：旧代码声明的单元版本
> 是 1，打开 v2 文件会 `version-mismatch` 而拒绝启动。回退请用备份文件，不要手工改版本号。
> 1.2.0/1.2.1 曾因为漏声明 `compatibleVersions: [1]` 而无法打开 1.1.x 的既有数据，
> 1.2.2 起已修；从 1.1.x 直接升到当前版本是安全的。

迁移都是可重复执行的（以 `meta.appliedMigrations` 为台账），V1.2.0 带来三条：

| 迁移 | 作用 |
|---|---|
| `v2-run-liveness-defaults` | 旧运行补 `schemaVersion=2`、`executionGeneration=1`、`lastHeartbeatAt=原 updatedAt`；**不设租约、不改状态** |
| `v2-build-indexes` | 从运行表重建幂等表、活动索引与按任务索引 |
| `v2-step-retry-policy` | 旧步骤补默认恢复策略 `verify_before_retry` |

旧数据不会被误标为中断或失败：缺心跳字段只意味着「未知」，不意味着「已失效」。

## 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| 所有工具都报 `TASK_STORAGE_ERROR` 并提到 `ctx.storageDomain` | Host 未挂载 StorageDomain | 在 profile 中启用 `storage` + `storage-json` + `storage-domain` |
| `invalid unit name '…'` | domain/表名里含连字符 | 单元名必须匹配 `/^[a-z][a-z0-9_]*$/`（本插件用 `dsh_background_task_engine`） |
| `TASK_SCHEDULE_UNAVAILABLE` | 未挂载 `ctx.schedule` | 定时是可选能力，手动执行不受影响 |
| 插件行未激活：*cannot get property "…" without inject* | 以属性方式读取了可选服务 | 可选服务应通过 `ctx.get` 解析 |
| `TASK_REVISION_CONFLICT` | 两次修改竞争 | 先 `task_get`，再用最新 `revision` 重试 |
| 重启后运行变成 `interrupted` | 宿主中途停止，且不会自动重启 | 在原运行核验是否停止，再查看恢复计划并核对副作用 |
| 安装被拒：*dsh.bundle.patch must be a file path* | 清单用了扁平写法 | 改用 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` |
| 运行被标记「疑似失联」但进程还在 | 长步骤没有上报心跳 | 在步骤之间调用 `task_run_heartbeat`，或把 `staleRunAfterMinutes` 调大 |
| 定时任务在跨日时早/晚一天触发 | 旧版本用 UTC 日期拼墙上时间 | 1.2.0 已改为按目标时区的本地日期生成 DTSTART；确认 `timeZone` 是合法 IANA 名 |
| 任务看板显示「无法自动识别当前会话」 | 宿主插槽没有传会话 | 粘贴一次 Session ID（只需一次，之后记在本地） |

## 开发

```sh
npm install
npm run build      # tsc -> dist/
npm run typecheck
npm test
```

目录结构：

```text
src/
  index.ts              插件入口：name / inject / Config / apply
  host.ts               结构化宿主契约（不 import 宿主包）
  config.ts             Schemastery Config + resolveConfig
  errors.ts             稳定错误码、错误载荷、消息净化
  domain/records.ts     zod 记录 schema
  domain/state.ts       TaskRun/StepRun 状态机、进度、顺序守卫
  storage/spec.ts       domain 声明、迁移、完整性校验
  storage/repository.ts 唯一读写 domain 表的地方
  services/             审计、任务、运行、定时适配、引擎
  tools/                14 个工具定义与共用管道
  prompt/guidance.ts    执行协议与投递解析
tests/                  domain、storage、渲染、集成（含假件）
docs/                   宿主能力审计、测试报告、详情页
```

验证记录：`docs/API-COMPATIBILITY-AUDIT.md`（宿主能力审计，含真实宿主栈运行）与
`docs/TEST-REPORT.md`（历史验证记录）。

## 许可证

MIT，见 [LICENSE](LICENSE)。
