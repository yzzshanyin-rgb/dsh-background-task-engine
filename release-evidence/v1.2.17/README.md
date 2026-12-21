# v1.2.17 验证记录

2026-12-21 · 看板与插件配置卡 UI 优化（Apple HIG 语义色、材质分层与无障碍增强）

- 基于提交 `3167be9`，更新 `client/client.js` 与 `tests/integration/client-bundle.test.ts`，未改动服务端运行依赖、配置键或存储结构。
- Node 24.13.0 下 13 个测试文件、366 项测试通过；客户端语法、TypeScript 类型检查、构建产物一致性、文档与版本元数据检查及依赖审计均通过。
- 通过本机 npm CLI 发布 `1.2.17` 至 `latest`；DSH 插件市场（`awesome-dsh-plugin.com`）已收录 `dsh-background-task-engine`，将由上游每日定时任务（UTC `02:23`）自动同步版本。

## 真实模型及长稳验收 · 待补充

本次变更仅涉及前端样式与无障碍语义，未重新执行 20+ 次真实模型定时投递与 72 小时实机观测。如需走附注标签与 `npm-publish.yml` 正式签收流，可按[真实 DSH 验收流程](../../docs/HOST-E2E-REPORT.md)补齐对应提交的实机报告。
