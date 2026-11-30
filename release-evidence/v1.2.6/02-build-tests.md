# 02 Build & Tests

```console
$ npx tsc --noEmit          → 退出码 0
$ npm run build             → tsc -p tsconfig.json，退出码 0
$ npx vitest run
 Test Files  9 passed (9)
      Tests  173 passed (173)
```

套件：state 22 / repository 18 / config 7 / schedule-time 14 / render 13 / tools 35 /
reliability 31 / http-routes 16 / client-bundle 17。

`dist/` 由 `tsc` 从 `src/` 重建。`npm pack` 自检：74 文件，必含项齐全，无 `src/`、`tests/`、
`scripts/`、`release-evidence/` 泄漏。
