# 00 Baseline — 1.2.6

| 项 | 值 |
|---|---|
| 日期 | 2026-11-30 |
| commit | `cbda9c82ca49969e03e7f7170c58c44522271fa1` |
| Tag | v1.2.6 |
| Node / DSH | v24.13.0 / 0.2.2-rc.3 (Desktop) |
| tarball | 74 个文件 |
| SHA256 | `591a01aa5576c8ef67029629f6916b07c8021e367216305fd1842f98674a8f9d` |

## 触发来源

DSHMarket 维护者 fkysly 在合并 PR #19207 时评论指出：插件通过 `webServer.register` 注册路由，
但未接入 DSH 准入检查（`connection.requestRejection` / `connection.admit` /
`connection.fetch.register`），并在上游条目里补了一句「Its HTTP routes have no DSH access check,
so a web page open in your browser could call them」。

## 复现（修复前）

```console
$ U="http://127.0.0.1:62070/dsh-background-task/api/status?session=<uuid>"
$ curl -o /dev/null -w '%{http_code}\n' ""                                   # 200
$ curl -o /dev/null -w '%{http_code}\n' -H 'Origin: https://evil.example' ""  # 200  ← 漏洞
$ curl -o /dev/null -w '%{http_code}\n' -H 'Sec-Fetch-Site: cross-site' ""    # 200  ← 漏洞
$ curl -o /dev/null -w '%{http_code}\n' -H 'Host: evil.example' ""            # 200  ← 漏洞
```

结论：不只是「缺少身份校验」，而是**任意网页可借用户浏览器写入**（CSRF）。
`/action` 支持 pause / resume / archive / resume-run，均可被跨站触发。
