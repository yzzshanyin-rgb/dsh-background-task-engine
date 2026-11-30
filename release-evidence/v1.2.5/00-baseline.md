# 00 Baseline

| 项 | 值 |
|---|---|
| 日期 | 2026-11-30 |
| 分支 | main |
| 版本基线 | 1.2.4（codex 改动 + 本轮收敛修复后升 1.2.5） |
| 本次 commit | `0dcd6c206b904efde1fab740c105d389900f0e57` |
| Tag | v1.2.5 |
| Node | v24.13.0 |
| DSH | 0.2.2-rc.3（Desktop） |
| tarball | 74 个文件，179999 字节 |
| 包 SHA256 | `94a86a178dc146729f5170456b89dd6fdf969a782c421eafc590f0b5da39316b` |

改动范围：定时台账收敛（拒绝的 create、模糊二次确认）、everySeconds 下限对齐宿主 60 秒、
对账加锁与证据门槛、历史翻页单趟优化。存储 schema 未变（仍为 v2），无需迁移。
