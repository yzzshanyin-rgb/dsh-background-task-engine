# 00 Baseline — 1.2.7

| 项 | 值 |
|---|---|
| 日期 | 2026-11-30 |
| commit | `18c38b54d8926d1726ec1222efb92f98a7e79b46` |
| Tag | v1.2.7 |
| Node / DSH | v24.21.0 / 0.2.2-rc.3 (Desktop, Chromium 152) |
| tarball | 74 个文件 |
| SHA256 | `da1f018d498f7bfbc7c255fac85329c6c7fae24fadb6c6d75ff9154e7285938b` |

## 本轮改动

看板从「面板挤在输入框下方、撑高 composer」改为**原生 Popover**：
`popover="auto"` + `popovertarget`，用 `:popover-open` 控制显隐，用 `hidePopover()` 关闭，
并在支持 CSS anchor positioning 的浏览器上锚定到 chip 上方。

未改存储、工具契约与错误码；schema 仍为 v2。
