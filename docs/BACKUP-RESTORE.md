# 离线备份与恢复

升级前完整退出 DSH 和使用同一存储的 CLI 进程，等写入结束。确认使用的是要备份或恢复的隔离目录。使用 Node.js 与当前版本的工具，从插件安装目录运行以下命令。默认 DSH 主目录下的任务引擎存储为 `storages/dsh_background_task_engine.json`，隔离环境使用其自己的 DSH 主目录。

```sh
node scripts/backup-verify.mjs backup --offline \
  --storage /path/to/dsh-home/storages/dsh_background_task_engine.json \
  --backup /path/to/backup/task-engine.json \
  --dsh-version 0.2.2-rc.5
node scripts/backup-verify.mjs verify --backup /path/to/backup/task-engine.json
```

如正在用新版工具为旧版插件备份，通过 `--plugin-version` 记录实际来源版本。工具会保存原始存储内容、版本、时间和 SHA-256。如果指定的备份路径已存在，工具会保留原文件并退出。备份保留任务指令、结果以及可能仍有效的执行凭证，请将文件留在只有自己可读的目录。恢复产生的回滚副本需要同样保护。此命令只处理任务插件的存储。宿主定时规则需要按 DSH 的流程单独保护。

## 恢复演练

先恢复到独立的 DSH 主目录。保持目标宿主离线，执行预览并核对源与目标的记录数量及完整性提示。

```sh
node scripts/backup-verify.mjs restore \
  --backup /path/to/backup/task-engine.json \
  --storage /path/to/dsh-home/storages/dsh_background_task_engine.json
```

预览输出 `sha256` 与 `targetSha256`，目标文件还不存在时后者为 `missing`。确认后，用同一命令加上以下参数。若目标仍存在排队或执行中的运行，先完成这些运行或按正常流程处理，再退出 DSH 并重新预览。

```sh
node scripts/backup-verify.mjs restore --apply --offline \
  --backup /path/to/backup/task-engine.json \
  --storage /path/to/dsh-home/storages/dsh_background_task_engine.json \
  --confirm <sha256> --confirm-target <targetSha256>
```

将命令中的尖括号与内容替换为预览输出的值。恢复时若目标已变化，工具会终止。恢复成功后，`rollbackFile` 指向原文件的独立副本（原先无目标文件时为空）。目标文件结构已损坏时，恢复到新的隔离目录以便完整保留故障现场。若进程中断留下 `.restore.lock`，先确认所有恢复进程均已结束，核对目标及暂存目录，再移除残留锁文件并重新执行预览。

| 场景 | 演练方法 |
| --- | --- |
| 1.1.x → schema v2 | 在新版隔离目录恢复升级前的备份。启动匹配的宿主和新版插件，让存储完成迁移，再核对完整性和计数。 |
| schema v2 重装 | 用相同或支持 schema v2 的插件启动已恢复的隔离目录，核对任务、运行、步骤、幂等索引和调度台账。 |
| 回到 1.1.x | 使用升级前备份，以 `--engine 1` 预览和恢复到隔离目录，启动旧版插件。此选项拒绝 schema v2 的快照，不做反向迁移。 |

启动后核对看板诊断的完整性状态与待处理项，比较恢复前后的任务、运行及步骤数量。宿主可能在首启时按保留策略清理历史，演练需单独记录这一差异。逐项核对任务的定时引用与宿主 Schedule 规则后，再恢复定时投递。存在缺失或待核对项时，保留副本并按清单处理。
