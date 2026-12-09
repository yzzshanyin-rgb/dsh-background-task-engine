# 真实 DSH 验收与证据

各版本的签收状态见 [发行证据目录](../release-evidence/)。发布前，为候选标签的实际提交重新采集和人工核对证据。CI 的单元和集成报告、宿主启动冒烟、脚本直接调用工具分别记录。

## 验收环境与步骤

1. 在独立的 DSH 主目录安装待验收 commit 对应的构建，使用回环监听并配置隔离的真实模型会话。记录包版本、完整 commit SHA、DSH 版本及 Node 版本。
2. 创建一个无外部副作用的短任务。让模型使用真实工具执行一次手动运行，并保留认领、每步开始/完成、运行终态的时间证据。
3. 在同一模型会话建立每 60 秒自然到期的定时规则，收集至少 20 个唯一的 `scheduleId + occurrenceKey`。保留每次宿主实际投递、Agent 收到消息、认领、步骤回执与终态。通过独立测试消息向同一会话重放原 occurrence，核对 `deduplicated` 返回原 `runId`，且步骤未重复产生结果。看板的试触发可用于调试，20 个样本只统计自然到期。
4. 暂停规则跨过一个应触发时刻，观察没有投递。用缺少可用 Agent 的隔离会话记录一次待认领或未知，核对没有成功终态。覆盖宿主冷/热重启与短时断网，重启后的自然投递应继续走完一轮。使用带日界变化或夏令时的 IANA 时区核对计划和实际触发时刻。保存失败样本与解释。
5. 验收人核对脱敏宿主日志、会话中实际模型的工具回执以及最终看板状态。缺失的证据记为未知或失败，保留原始证据供复核。对外报告使用测试 ID 和时间戳，不附模型提示词、会话凭证、工具返回中的执行凭证、路径或用户数据。

本机只读观测命令，用于保存脱敏的状态和步骤投影。可省略 `--task` 和 `--run` 获取宿主健康状态。

```sh
node scripts/host-e2e/observe.mjs --url http://127.0.0.1:62070 \
  --session session-e2e --task TASK_ID --run RUN_ID
```

## 发布核验

将人工审核后的报告交给 `scripts/host-e2e/verify-report.mjs`。以下字段位置和类型与门禁一致，时间使用带时区的 ISO 8601，证据中的 ID 来自隔离 profile。验收人保留对应的脱敏原日志。

| JSON 字段 | 内容 |
| --- | --- |
| `version`、`commit`、`dshVersion`、`nodeVersion`、`verifiedAt` | 候选构建、宿主版本和审核时间 |
| `profile`、`execution` | `isolated`、`model-agent` |
| `manual` | `runId`、`claimedAt`、`finishedAt`、`status: "succeeded"`、`steps`（每步含 `stepId`、`startedAt`、`finishedAt`、`status: "completed"`） |
| `occurrences[]` | 手动运行格式，加上 `scheduleId`、`occurrenceKey`、`deliveredAt`、`receivedAt`、`replayRunId`、`deduplicated: true`、`extraExecutions: 0` |
| `paused` | `scheduleId`、`expectedAt`、`checkedAt`、`deliveries: 0` |
| `agentUnavailable` | `scheduleId`、`checkedAt`、`stage: "unknown"` 或 `"unclaimed"`、`finishedAt: null` |
| `restart` | `stoppedAt`、`restartedAt`、重启后样本的 `runId` |
| `timeZone` | IANA 时区 `name`、`expectedAt`、对应样本的 `runId` |

```sh
node scripts/host-e2e/verify-report.mjs /path/to/reviewed-host-report.json "$(git rev-parse HEAD)"
```

通过后，手动 npm 工作流使用候选 tag 和同一份审核后的报告（`host_e2e_report` 文本输入）。工作流校验报告结构、时间和去重一致性，并比对版本、commit 和 tag。审核通过的报告保存为工作流的 `host-e2e-<tag>` 附件；对应版本的仓库发行记录在 `release-evidence/<tag>/README.md`。真实模型的执行由人工对照日志核准；报告的结构校验无法代替签收。

自 v1.2.12 起，附注标签归档脱敏报告 JSON 与 SHA-256。发布校验同时核对标签、提交与报告摘要。发布后回填发行记录并将同一份报告归档到版本目录。
