# v1.2.13 发行记录

2026-12-10 发布，标签指向 `6341f7f00492d30059fc46da34dace4b6aafb23d`。232 项测试通过，已验证类型、构建、发布包及 GitHub CI。DSH 0.2.2-rc.5 实机覆盖手动运行、22 次自然定时触发和同键重复、暂停、执行方缺失、重启和时区。工作流触发因 GitHub 凭据权限被拒，改用本机已认证的 npm CLI 发布与标签一致的包。

npm `latest` 和包完整性摘要已核对。在新隔离配置中安装 npm 固定版本，真实 Web 宿主完成存储初始化和看板任务创建。2026-12-10 16:43（北京时间）核对 DSH 插件市场目录，已有条目指向同一 npm 包，目录版本当时为 `1.2.12`。目录版本由上游定期同步。

- [审计修复说明](../../docs/AUDIT-1.2.13.md)
- [真实宿主验收](host-e2e-report.json)
- [npm 注册表和安装验收](registry-verification.json)
- [GitHub CI](https://github.com/yzzshanyin-rgb/dsh-background-task-engine/actions/runs/48496691197/job/148980608504)
- [GitHub 标签](https://github.com/yzzshanyin-rgb/dsh-background-task-engine/tree/v1.2.13)
- [npm 版本](https://www.npmjs.com/package/dsh-background-task-engine/v/1.2.13)
