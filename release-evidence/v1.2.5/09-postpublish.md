# 09 Post-publish verification

## Registry

```console
$ npm view dsh-background-task-engine version
1.2.5

publish: 74 files, shasum 94a86a17…（见 00-baseline 的 SHA256）
dist-tags.latest = 1.2.5（发布后约 6 分钟收敛）
```

## Clean install

```console
$ npm install dsh-background-task-engine@1.2.5   # 空目录
added 5 packages

version: 1.2.5 | engines: {"node":">=22","dsh":">=0.2.2-rc.3"}
dist/index.js true
client/client.js true
assets/icon-180.png true
screenshots.json true
docs/RECOVERY-VERIFICATION.md true
cordis.patch.yml true
loads: dsh-background-task-engine | inject: tools,storageDomain
```

## Profile install

```console
remove_bundle dsh-background-task-engine        → applied（移除 1.2.4）
install_bundle dsh-background-task-engine@1.2.5 → applied, warnings: []
profile node_modules/dsh-background-task-engine  → 1.2.5
```

## Live host

引擎随安装重新初始化（`lastRecoveryScanAt` 刷新到 `2026-11-30T02:08:24Z`）。

```console
GET /dsh-background-task/api/status?session=<uuid>      → 200
{"storageAvailable":true,"scheduleAvailable":true,
 "activeRunCount":0,"blockedRunCount":0,"interruptedRunCount":0,
 "integrityStatus":"ok","unsettledScheduleOps":0,
 "deploymentModel":"local-single-user","sessionVerified":false}

GET /dsh-background-task/api/tasks?session=a            → 400 TASK_INVALID_ARGUMENTS
```

数据文件 `~/.dsh/storages/dsh_background_task_engine.json`：

```text
unit version: 2 | tables: 8
  tasks 1 · task_runs 4 · task_run_steps 12 · idempotency 2 · run_index 4 · schedule_ops 0
meta.appliedMigrations: 三条 v2 迁移（时间戳仍为 2026-11-26，未重复执行）
```

升级未改动任何运行状态，迁移台账未新增条目；`schedule_ops` 为 0，说明本轮之后没有遗留待核验的定时操作。
