# 08 Go / No-Go

| # | 门槛 | 结论 | 证据 |
|---|---|---|---|
| 1 | npm 包完整、版本一致 | GO | `00-baseline.md`（74 文件，禁项无泄漏） |
| 2 | 目标 DSH 真实安装、14 工具注册 | GO | `03-host-install.md` |
| 3 | StorageDomain 与旧数据迁移 | GO（schema 未变，1.2.4 已验证，本轮未改存储） | `release-evidence/v1.2.4/06-migration.md` |
| 4 | Schedule 真实投递端到端 | **NO-GO** | 见下 |
| 5 | HTTP 认证与 Session 边界 | GO（含限定说明） | 1.2.3 的 SEC 矩阵仍适用 |
| 6 | 心跳 / 恢复 / 幂等 / 并发回归 | GO | `02-build-tests.md`（167 项） |
| 7 | 中英文档与市场资料一致 | GO | README 双语 + PR #19207 正文 |
| 8 | 固定 Commit + Tag + Release + npm 包 | 部分 | commit/tag/npm 就位；GitHub Release 需人工点击 |

## 第 4 项为什么仍是 NO-GO

真实 `ctx.schedule` 需要 `agents` + `sessions` + `sessionPersistence` 才能激活。本机一次性
cordis 上下文里 `sessionPersistence` 未挂载，`schedule` 始终为 `undefined`，因此拿不到
「宿主到期 → 投递到会话 → Agent 认领」的证据。

本轮用与宿主同形的替身覆盖了插件侧的完整链路（创建/查询/暂停/恢复/更新/删除/拒绝越界/防重复），
但**替身不能替代真实投递**，按发布手册口径仍记为未验证。README 与市场文案因此只写
「定时依赖 DSH 原生 Schedule，规则与投递由宿主负责」。

## 本次修复的性质

1.2.5 不改对外契约（14 个工具、参数、返回字段、错误码），只修正台账收敛与查询成本；
存储 schema 未变，可安全替换 1.2.4。
