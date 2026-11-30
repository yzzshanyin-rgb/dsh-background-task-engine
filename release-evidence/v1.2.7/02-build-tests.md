# 02 Build & Tests

```console
$ npx tsc --noEmit          → 0
$ npm run build             → tsc -p tsconfig.json，退出码 0
$ npx vitest run
 Test Files  9 passed (9)
      Tests  173 passed (173)
```

`npm pack`：74 文件，必含项齐全，无 `src/`、`tests/`、`scripts/`、`release-evidence/` 泄漏。

## 真实浏览器验证（关键）

单测用假 DOM，验证不了 Popover 的真实行为，所以本轮另做了一次 **在真实 Chromium 中跑真实 DOM**
的验证：用 Chrome DevTools Protocol 驱动无头 Chrome 158，加载与 client bundle 完全相同的
DOM 结构与 CSS，然后点击 chip、调用 `hidePopover()`，逐项测量。

```console
$ node /tmp/pv/drive.cjs

PASS popover 属性绑定        popovertarget="panel" 已落为 DOM 属性
PASS hidePopover 存在
PASS 点击打开                :popover-open = true
PASS 打开时可见              display: block
PASS hidePopover 关闭
PASS 关闭时隐藏              display: none
PASS composer 高度不变       120px → 120px → 120px
PASS dock 高度不变           32px → 32px
PASS chip 位置不变           bottom 589px → 589px
PASS 无页面增高              scrollHeight 657 = innerHeight 657（打开前后一致）
PASS 支持 anchor 定位        position-area: top span-all
failed: 0
```

宿主 Chromium 为 152（Popover API 自 114 起可用），`CSS.supports('position-area: top span-all')`
为真，因此锚定分支生效。
