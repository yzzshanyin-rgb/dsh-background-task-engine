# 01 改动审阅

来源：工作区未提交的 `client/client.js`（+65/−12 → 审阅后 +80/−15）与 commit
`afe2b0c` 的 `.github/workflows/npm-publish-v1.2.7.yml`。

## 接受了什么

| 改动 | 判断 |
|---|---|
| 面板拆成 `header` + `body`，body 独立滚动 | 采纳。长列表原本会把标题和关闭按钮一起滚走 |
| 任务行由 `div[onClick]` 改为 `button` | 采纳。键盘可达，是真实缺陷修复 |
| 工具栏统一网格、窄视口重排 | 采纳 |
| `light-dark()` / `color-mix()` 取色 | 采纳。原有固定色值在暗色主题下对比度不足 |
| 访问说明收进 `<details>` 页脚 | 采纳 |
| 配置卡选择器限定 `.dbte-card` | 采纳。此前 `.dbte-row`/`.dbte-title` 等在看板与表单间共用同名类 |
| 列表空态区分「无任务」与「无匹配」 | 采纳 |

## 补了什么

- 详情页/运行页的 `dbte-empty` / `dbte-error` 补 `role="status"` / `role="alert"`，
  与列表页口径一致。
- 3 项结构测试：标题栏不在滚动区内且 × 能关、任务行是 `button` 且带名称/来源/两个标签、
  页脚是 `details`。测试夹具新增 `hidePopover()`（此前 `fakePopover` 只有 `toggle()`，
  真实代码调用 `hidePopover()` 时会抛错）。
- 删除一次性工作流 `npm-publish-v1.2.7.yml`（写死版本与 SHA，发布后必然失败），
  换成按 tag 手动触发的 `npm-publish.yml`。
