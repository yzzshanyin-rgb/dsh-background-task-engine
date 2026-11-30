# 09 Post-publish verification

## Registry

```console
$ npm view dsh-background-task-engine version
1.2.8        # dist-tags.latest，发布后约 3.5 分钟收敛
```

## Profile install

```console
remove_bundle dsh-background-task-engine        → applied（移除 1.2.7）
install_bundle dsh-background-task-engine@1.2.8 → applied, warnings: []
profile node_modules/dsh-background-task-engine → 1.2.8
```

装进去的浏览器半确为新版：

```console
header/body split: true      dbte-board-header + dbte-board-body
rows are buttons: true       dbte-task-row
light-dark: true
details footer: true
card scoping: true           .dbte-card .dbte-input
role alert: 3
```

## Live host

引擎随安装重新初始化（`lastRecoveryScanAt` → `2026-11-30T07:48:36Z`）：

```json
{"storageAvailable":true,"scheduleAvailable":true,"integrityStatus":"ok",
 "unsettledScheduleOps":0,"deploymentModel":"local-single-user",
 "boardFence":"same-origin","boardAuthenticated":false}
```

1.2.6 的同源拦截未被本轮改动破坏：

```console
恶意 Origin:     403
跨站 Sec-Fetch:  403
同源请求:        200
伪造 session:    400 TASK_INVALID_ARGUMENTS
```

看板路由取数正常（用任务真正的 ownerSessionId 查询）：

```console
GET /tasks?session=session-bc90f29f-…  → 1 条任务，trigger=schedule，scheduleId 在
GET /task?…&taskId=tsk_hgmjc3vzch3jyxqh03y → 3 步、4 次运行
```

数据完整：unit 2 / 8 表 / tasks 1 / runs 4 / steps 12 / 迁移台账仍 3 条。
