# v1.3.0 验证记录

2026-12-24 · P0+P1 功能与体验升级（REQ-01 至 REQ-11）

- 基于提交 `7222c08`，保持 `SCHEMA_VERSION = 2` 向后兼容，新增字段均为可选。
- 新增 `POST /dsh-background-task/api/task-import`、`/overview?summary=1`、运行参数 `inputs`/`runtimeInputs` 校验与幂等冲突保护、批量 `add-tags`/`remove-tags`、任务健康摘要（最近 20 次运行），以及看板多项 P0+P1 交互升级。
- Node 24.13.0 下 13 个测试文件、377 项测试全部通过；客户端语法、TypeScript 类型检查、构建产物一致性、文档与版本元数据检查及 `npm audit --audit-level=high` 均通过（存在 1 项既有的 `cron-parser` moderate 提示）。
- 通过本机 npm CLI 发布 `1.3.0` 至 `latest`；DSH 插件市场（`awesome-dsh-plugin.com`）已收录 `dsh-background-task-engine`，将由上游每日定时任务（UTC `02:23`）自动同步版本。

## 真实模型及长稳验收 · 待补充

本轮未重新执行 20+ 次真实模型定时投递与 72 小时实机观测。如需走附注标签与 `npm-publish.yml` 正式签收流，可按[真实 DSH 验收流程](../../docs/HOST-E2E-REPORT.md)补齐对应提交的实机报告。
