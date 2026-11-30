# 02 Build, tests, and browser verification

```console
$ npx tsc --noEmit  → 0
$ npm run build     → 0
$ npx vitest run
 Test Files  9 passed (9)
      Tests  176 passed (176)      # 1.2.7 是 173，本轮 +3
```

`npm pack`：74 文件，必含项齐全，无 `src/`、`tests/`、`scripts/`、`release-evidence/`。

## 真实 Chromium 测量（production CSS）

测试用假 DOM，量不出排布，所以把 **client.js 里的 `BOARD_CSS` 原样抽出来**
（`eval` 出真实字符串，6738 字节，不是手抄副本）注入真实 Chrome，按新结构渲染
30 行任务后测量：

```console
PASS 面板在 chip 上方          top 184 / bottom 552 < chip 590
PASS 高度不超 56dvh            368px = 56% × 657
PASS 头部固定不滚动            body 滚到 1615 时 header 仍在 top+1
PASS 正文独立滚动              scrollHeight 1926 / clientHeight 311
PASS × 能关闭                  :popover-open → false
PASS composer 不被撑高         120px → 120px → 120px
PASS 无页面增高                scrollHeight 657 = innerHeight
PASS 无横向溢出                doc 与单行任务均无 overflow
PASS light-dark 生效           亮色 #206347/#e7f5ed，暗色 #93dfba/#243f34
```

窄视口（380px，桌面 UA）另测：面板宽 356 未溢出，工具栏降为两列、搜索框独占一行
（高度 34 → 76），无横向滚动。

宿主 Chromium 152：`light-dark()`、`color-mix()`、`position-area` 三项 `CSS.supports` 均为真。
