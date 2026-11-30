# 02 Build & Tests

```console
$ npx tsc --noEmit
(退出码 0)

$ npm run build
> tsc -p tsconfig.json
(退出码 0)

$ npx vitest run
 ✓ tests/domain/state.test.ts (22 tests)
 ✓ tests/integration/client-bundle.test.ts (17 tests)
 ✓ tests/storage/repository.test.ts (18 tests)
 ✓ tests/services/schedule-time.test.ts (14 tests)
 ✓ tests/integration/http-routes.test.ts (10 tests)
 ✓ tests/tools/render.test.ts (13 tests)
 ✓ tests/integration/reliability.test.ts (31 tests)
 ✓ tests/integration/tools.test.ts (35 tests)
 ✓ tests/domain/config.test.ts (7 tests)

 Test Files  9 passed (9)
      Tests  167 passed (167)
```

`dist/` 由 `tsc` 从 `src/` 重新生成，未手改。

## 本轮新增用例

| 用例 | 断言 |
|---|---|
| 被拒 create 收敛 | 适配器预检失败 → 台账 `failed` + `reconciledAt`，`listUnsettledScheduleOps()` 归零；再对账 `checked: 0` |
| 模糊命中保留待核验 | `findByTaskId` 为空但 `hasTaskHint` 为真 → `reconciling`，不判失败 |
| 预检失败不碰宿主 | 非法 `at` 使 `scheduleUpdate` 抛 `TASK_INVALID_ARGUMENTS`，宿主调用次数不变，本地 `scheduleRef` 不变 |
| everySeconds 下限 | 1/30/59 秒被拒，60 秒通过，与宿主 `decodeEveryRecord` 的 `< 60` 规则一致 |

## 历史查询基准（`npm run bench`）

macOS arm64 / Node v24.13.0，P50 / P95，毫秒：

| 运行 / 步骤 | 堆增量 MiB | 任务列表 | 筛选历史第一页 | 筛选历史第二页 |
| --- | ---: | ---: | ---: | ---: |
| 200 / 600 | 0.24 | 0.020 / 0.054 | 0.221 / 0.259 | 0.212 / 0.239 |
| 2,000 / 6,000 | 2.04 | 0.137 / 0.245 | 2.169 / 2.237 | 2.210 / 2.269 |
| 10,000 / 30,000 | 10.77 | 0.595 / 0.907 | 11.680 / 12.695 | 11.720 / 12.152 |

优化前 10,000 行为 14.327 / 19.489 与 14.588 / 22.522。
