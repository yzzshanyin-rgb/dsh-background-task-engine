# 03 Host smoke

真实宿主包 + 本轮构建：

```console
tools: 14
create → run（token exec_…, gen 1）→ heartbeat → 3 步 completed 33/66/100% → finish succeeded 100% (3/3)
status: storage true | schedule false | integrity ok | schema 2 | tasks 1 runs 1
history: 1 行 succeeded
schedule without host service: TASK_SCHEDULE_UNAVAILABLE
```

工具层与 1.2.6 一致，本轮只改浏览器半。
