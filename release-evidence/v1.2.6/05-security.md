# 05 Security — same-origin fence

## 修复内容

`src/services/http-routes.ts` 新增 `admissionVerdict()`，在每个 handler 之前执行：

| 检查 | 拒绝码 | 防御目标 |
|---|---|---|
| `Sec-Fetch-Site: cross-site` | 403 | 跨站页面的 CSRF（该头由浏览器写入，页面无法伪造） |
| 存在 `Origin` 时其 host 必须等于 `Host` | 403 | 跨源写入 |
| 无 `Host` | 400 | 畸形请求 |
| `Host` 不是回环地址，也不等于宿主绑定地址 | 403 | DNS rebinding |

放行之后仍然**没有身份概念**：`session` 参数只是数据选择器。`/status` 因此返回
`boardFence: 'same-origin'`、`boardAuthenticated: false`、`deploymentModel: 'local-single-user'`。

## 与宿主准入层的关系

宿主把准入检查放在 RPC 网关（`connection.admit` / `requestRejection` / `connection.fetch.register`），
插件通过 `webServer.register` 注册的 exact 路由不经过它（`register()` 的实现只做路径去重，
不调用任何 gate）。本轮没有接 `connection.fetch.register`，因为：

1. 该 API 要求请求携带 **已认证的 live Peer**（浏览器 cookie 或 API token）。接入后，本机脚本与
   curl 将全部 401，而看板当前的会话模型本就依赖页面传入的 session；
2. 它属于宿主的浏览器信任栅栏，接入等于把插件的可用性绑定到该栅栏的演进（版本差异会让看板直接不可用）。

因此采用「自带同源拦截 + 如实声明无对等认证」的方案，并把结论写进 README 与 `/status`。

## 测试

`tests/integration/http-routes.test.ts` 新增 6 项：

- 跨站 `Sec-Fetch-Site` 被拒（403）
- 异源 `Origin` 被拒（403）
- 同源 `Origin` + `Host` 放行（200）
- 非回环 `Host` 被拒（403）
- 跨站写操作被拒且任务状态未被改动
- `admissionVerdict` 边界矩阵（含 `[::1]`、`localhost`、配置绑定地址）

## 未覆盖

- 本机脚本仍可直接调用（无身份校验）。这是设计边界，已在文档与 `/status` 声明。
- 真实浏览器跨站复现未在 GUI 中执行；验证基于 HTTP 头语义与该头不能由页面伪造这一事实。
