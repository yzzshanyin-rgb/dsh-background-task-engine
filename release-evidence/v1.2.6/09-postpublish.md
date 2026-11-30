# 09 Post-publish verification

## Registry

```console
$ npm view dsh-background-task-engine version
1.2.6        # dist-tags.latest，发布后约 80 秒收敛
publish: 74 files
```

## Profile install

```console
remove_bundle dsh-background-task-engine        → applied（移除 1.2.5）
install_bundle dsh-background-task-engine@1.2.6 → applied, warnings: []
profile node_modules → 1.2.6
```

## Live fence verification（真实宿主，修复后）

```console
$ U="http://127.0.0.1:62070/dsh-background-task/api/status?session=<uuid>"

1) 正常（无 Origin）      : 200
2) 恶意 Origin            : 403  {"code":"TASK_PERMISSION_DENIED","message":"Origin 与 Host 不一致"}
3) Sec-Fetch-Site 跨站    : 403
4) 伪造 Host              : 403
5) 同源 Origin            : 200
```

对比修复前（同一条命令，同一端口）：

```
1) 200   2) 200 ← 漏洞   3) 200 ← 漏洞   4) 200 ← 漏洞   5) 200
```

## /status 自述

```json
{"storageAvailable":true,"scheduleAvailable":true,"integrityStatus":"ok",
 "deploymentModel":"local-single-user","sessionVerified":false,
 "boardFence":"same-origin","boardAuthenticated":false}
```

`boardFence: same-origin` 表示同源拦截已就位；`boardAuthenticated: false` 表示仍无 DSH 对等认证。
这两个字段是本轮新增的，目的就是不让读者从「有 403」推断出「有身份校验」。
