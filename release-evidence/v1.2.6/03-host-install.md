# 03 Host install & smoke

真实宿主包（asar 内 cordis + storage-json + storage-domain + system-prompt + tools）挂载本轮构建：

```console
tools: 14 | task_archive,task_create,task_engine_status,...
create: true tsk_... revision 1
run: true running | token exec_run_... | gen 1
heartbeat: true accepted true
idempotent replay: true same run true | deduplicated true
  step 1..3: completed 33% → 66% → 100%
finish: true succeeded 100% required 3/3
status: storage true | schedule false | integrity ok | schema 2
history: true 1 rows | succeeded
schedule without host service: false TASK_SCHEDULE_UNAVAILABLE
```

同源拦截不影响工具层，冒烟闭环与 1.2.5 一致。
