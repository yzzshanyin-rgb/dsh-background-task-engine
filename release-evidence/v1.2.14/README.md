# v1.2.14 发行记录

2026-12-14 发布，标签指向 `add51e71e257ea380cd6e7a6622b4ce119bc2695`。本地 277 项测试通过，已核对构建、类型、依赖审计、文档、发布包和 GitHub CI。沿用存储 schema 2，覆盖旧任务有 500 和 501 条规则删除记录的情况。

DSH 0.3.0-rc.1、Node 24.22.3 隔离环境完成手动执行和 22 次自然定时触发。每次重放均返回原运行，未新增步骤或运行。暂停跨过应触发时刻后未投递。Agent 不可用时没有成功终态。重启恢复和洛杉矶时区的定时任务均完成。

另在独立的 DSH 测试进程模拟短时断网。宿主收到一次投递，连接失败期间未创建运行。恢复连接后显式重放原投递，任务只成功一次。自动补跑不在这项验证的结论范围内。

通过本机 npm CLI 发布，核对 latest 与本地包的 SHA-512 一致。使用全新目录安装 npm 固定版本，通过 DSH Web 检查存储、看板任务创建、请求去重、跨会话访问和跨来源拒绝。

核查市场目录时（2026-12-14T02:42:17.401Z），已有条目指向同名 npm 包，目录版本为 `1.2.13`。等待上游目录同步。

首次标签 CI 在检出时将附注标签改写为指向提交的轻量标签，报告校验失败。远端标签未改动。修复工作流后由主分支 CI 重新检出并验证同一标签，另从 GitHub 全新克隆该标签复跑 277 项测试和构建，包摘要与发布包一致。

- [审计修复说明](../../docs/AUDIT-1.2.14.md)
- [真实宿主验收](host-e2e-report.json)
- [断网与恢复](network-recovery.json)
- [npm 注册表和安装验收](registry-verification.json)
- [修复后 CI 和标签复核](https://github.com/yzzshanyin-rgb/dsh-background-task-engine/actions/runs/49199812943)
- [首次标签检查记录](https://github.com/yzzshanyin-rgb/dsh-background-task-engine/actions/runs/49199451562)
- [GitHub 标签](https://github.com/yzzshanyin-rgb/dsh-background-task-engine/tree/v1.2.14)
- [npm 版本](https://www.npmjs.com/package/dsh-background-task-engine/v/1.2.14)
- [市场同步规则](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/.github/workflows/build-site.yml)
