# 03 Host install & smoke

## 真实宿主包（构建产物）

```console
$ ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness" /tmp/host-smoke.mjs
tools: 14 | task_archive,task_create,task_engine_status,...
create: true tsk_35645p9tex3c8hkvn3jp revision 1
run: true running | token exec_run_pt0… | gen 1
heartbeat: true accepted true | lease 2026-11-30T02:11:14
idempotent replay: true same run true | deduplicated true
  step 1: completed progress=33%
  step 2: completed progress=66%
  step 3: completed progress=100%
finish: true succeeded 100% required 3/3
status: storage true | schedule false | integrity ok | schema 2 | tasks 1 runs 1
history: true 1 rows | succeeded
schedule without host service: false TASK_SCHEDULE_UNAVAILABLE
```

## 定时链路（宿主形状的 service）

真实 `ScheduleService` 依赖 `agents` + `sessions` + `sessionPersistence`，本机一次性 cordis 上下文
无法完整组装（`sessionPersistence` 未挂载，`schedule` 因此不激活）。本轮改用与宿主同形的替身
（方法名、入参、返回形状、`everySeconds<60` 拒绝规则均按 asar 内实现核对）驱动全链路：

```console
$ ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness" /tmp/host-schedule2.mjs
create: true schedule-0001 | host rows 1
status: true | live active | next 2026-11-30T01:55:24.026Z
pause: true | host status paused
resume: true | host status active
update: true | host everySeconds 1800
reject 30s: false TASK_INVALID_ARGUMENTS
double-create guarded: false TASK_SCHEDULE_FAILED
delete: true | host rows 0
task after delete: scheduleRef present = false
unsettled ops: 0
```

**这不是真实投递证据**：真实到期投递仍未验证（见 `08-signoff.md` 第 4 项）。
