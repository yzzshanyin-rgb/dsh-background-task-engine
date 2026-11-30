# 09 Post-publish verification

## Registry

```console
$ npm view dsh-background-task-engine version
1.2.7        # dist-tags.latest，发布后约 2.5 分钟收敛
publish: 74 files
```

## Profile install

```console
remove_bundle dsh-background-task-engine        → applied（移除 1.2.6）
install_bundle dsh-background-task-engine@1.2.7 → applied, warnings: []
profile node_modules → 1.2.7
```

装进去的浏览器半确实是新版：

```console
client has popover: true | popoverTarget: true | hidePopover: true
```

## Live host

引擎随安装重新初始化（`lastRecoveryScanAt` → `2026-11-30T07:21:11Z`）：

```json
{"storageAvailable":true,"scheduleAvailable":true,"integrityStatus":"ok",
 "unsettledScheduleOps":0,"deploymentModel":"local-single-user",
 "boardFence":"same-origin","boardAuthenticated":false}
```

1.2.6 的同源拦截未被本轮改动破坏：

```console
恶意 Origin:      403
跨站 Sec-Fetch:   403
同源请求:         200
```

数据完整（`unit 2` / 8 表 / tasks 1 / runs 4 / steps 12 / 迁移台账 3 条未重复）。
