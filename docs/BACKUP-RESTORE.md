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

## 从旧版升级和回退

1. 暂停规则和新任务，等当前执行结束。先备份并校验，在副本中统计现有规则和历史记录，核对未决占位、同一时刻的重复原始运行和待处理试触发。保留有冲突的快照作证据。校验报告含人工核对项时先解决归属问题，禁止覆盖在线数据。
2. 核实 `historyRetentionDays` 后再启动新引擎。schema 2 新增可选的 `scheduleRef.replayFloorAt` 和运行清理标记 `pruneCutoff`。首次启动记录受影响规则数和固定的 UTC 下界，在迁移记录保存 `floor-v1-anchor`，全部完成后写入 `floor-v1-complete`。中断重启继续使用原锚点。调大保留天数不会撤销已写入的下界。
3. 新规则单独建立保护。首次升级前已清除且落在当前接受窗口内的触发无法追溯。外部未关联规则没有跨保留期保证。恢复后先核对宿主定时关联、运行、步骤和待处理项。
4. 若发现重复授权、跨会话展示、下界回退或误删，立即暂停规则和新执行，另存当前快照。**禁止让旧版直接读取升级后的数据继续跑定时。** 在隔离目录还原升级前副本，逐条核对升级后新增执行及外部副作用，人工确认后再恢复服务。回退不自动重放。

合法中断清理须有终态、相同归属、截止时间早于保护下界或与其相同（已退役规则需有退役证据），且触发与结束时间均早于截止时间。此时缺少已清理的步骤可以备份，启动后优先续删。其他缺步骤记录仍须核查。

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

将命令中的尖括号与内容替换为预览输出的值。恢复时若目标已变化，工具会终止。恢复成功后，`rollbackFile` 指向原文件的独立副本（原先无目标文件时为空）。如预览显示 `targetCorrupted: true`，工具无法完整确认活动状态。优先恢复到新的隔离目录。确需原位恢复时，先停止所有写入进程，核对文件路径和两份摘要，再给上面的应用命令追加 `--allow-corrupted-target`。工具会先保存损坏文件的原始字节。已识别的其他存储单元、不兼容的版本、可见的活动运行和重复 JSON 键仍不能用此参数绕过。若进程中断留下 `.restore.lock`，先确认所有恢复进程均已结束，核对目标及暂存目录，再移除残留锁文件并重新执行预览。

| 场景 | 演练方法 |
| --- | --- |
| 1.1.x → schema v2 | 在新版隔离目录恢复升级前的备份。启动匹配的宿主和新版插件，让存储完成迁移，再核对完整性和计数。 |
| schema v2 重装 | 用相同或支持 schema v2 的插件启动已恢复的隔离目录，核对任务、运行、步骤、幂等索引和调度台账。 |
| 回到 1.1.x | 使用升级前备份，以 `--engine 1` 预览和恢复到隔离目录，启动旧版插件。此选项拒绝 schema v2 的快照，不做反向迁移。 |

启动后核对看板诊断的完整性状态与待处理项，比较恢复前后的任务、运行及步骤数量。宿主可能在首启时按保留策略清理历史，演练需单独记录这一差异。逐项核对任务的定时引用与宿主 Schedule 规则后，再恢复定时投递。存在缺失或待核对项时，保留副本并按清单处理。
