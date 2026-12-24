# Changelog

All notable changes to `dsh-background-task-engine` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.0] - 2026-12-24

- **入口徽标后台感知（REQ-01）**：新增 `/overview?summary=1` 轻量汇总接口；看板关闭且页面可见时后台低频探测待处理与运行中数量，移除 60 秒自动清零，无待处理但有活跃运行时展示运行中圆点，切会话立即清空并取消请求。
- **单次运行参数（REQ-02）**：任务模板支持可选 `inputs` 定义（最多 5 项，保持 schema v2 兼容）；运行记录支持 `runtimeInputs` 校验、脱敏、幂等冲突校验与定时默认值守卫；看板支持参数编辑器、启动参数确认框与运行详情展示，对话工具与提示词同步支持。
- **内置模板库与 JSON 导入导出（REQ-03）**：内置 5 个中英文场景模板（空态与新建页可直接填入草稿）；支持脱敏单条/批量 JSON 导出（不含会话/任务/定时 ID）及 `POST /task-import` 预览校验导入（≤ 20 条、≤ 256KB、重建步骤 ID）。
- **运行详情闭环（REQ-04）**：新增「查看任务」「复制报告 (Markdown)」「再次运行」按钮，明确区分完整重跑与恢复续跑。
- **效率与体验升级（REQ-05–REQ-11）**：快捷筛选胶囊与非嵌套可点击 `#tag` 标签；批量操作支持 `add-tags` / `remove-tags` / `set-tags` 与导出 JSON；`localStorage` 记忆宽/紧凑模式、上次视图与最多 10 条本地手动会话书签；运行历史与待处理列表卡片化并支持原因分类筛选；配置卡支持「撤销修改」与「全部恢复默认」；编辑页支持「另存为新任务」与 `retryPolicy` 场景说明；任务详情新增最近 20 次运行健康摘要（成功率、平均耗时、连续失败告警）。

## [1.2.17] - 2026-12-21

- 看板与插件配置卡升级为双外观语义色 Token 与 WCAG AA 对比度规范，仅对浮动功能栏使用半透明玻璃材质，内容行保持分组底布与抬升卡片层次。
- 补充 `prefers-reduced-motion`、`prefers-reduced-transparency`、`prefers-contrast: more` 三类系统无障碍响应，并移除外部字体或样式依赖。
- 配置卡布尔项升级为带 `role="switch"` 的胶囊开关；概览指标改为结构化卡片并保留原有可访问文本；运行进度条补齐 `role="progressbar"` 与 `aria-value*` 语义。

## [1.2.16] - 2026-12-16

- 分离定时预览和写入限流。大批量冲突可逐项核对重试，重复核对不会重新授予已用额度。
- 修正定时预览的缺省值、暂停提示、空时区、精确间隔换算和未填时间校验。修复定时空态与排序重置。
- 修复标签查询误用写入配额、中文标签输入重复查询、步骤重排丢失展开状态、设置分组缺失和英文错误括号。
- 离线恢复区分损坏的活动索引和可识别的运行记录。仍需停机、确认双份摘要并明确允许恢复受损目标。

- 看板显示目标会话和排队认领指引。取消排队、删除非空步骤和跨筛选批量操作增加确认。复制产出和诊断信息后显示各自的结果。
- 支持展开面板、折叠步骤、窄屏历史换行、输入法友好的搜索、批量已读和分组设置。改进中英文错误提示与键盘定位。
- 看板和对话工具可在保存前只读预览定时。区分预计触发、宿主投递和实际执行。明确有歧义的本地时间及固定间隔估算方式。
- 对话工具支持标签、收藏及组合筛选。创建时可用请求 ID 安全重试，更新仍核对版本。保留既有存储格式和工具名称。

## [1.2.15] - 2026-12-15

- 候选版。修复旧定时标识误报、损坏的保护时间影响其他会话、空写入失败导致无法重试等问题。中断清理优先续做，离线恢复支持预览受损目标文件。
- 批量核对独立限流，标签按大小写无关的规则去重。试触发保留宿主已知结果，可单独关闭本次提醒。修正已过去的夏令时警告、待处理列表变更提示与英文文案。

- E01–E02 统一定时投递的纳秒级身份，升级时记录保护下界，清理可从中断处继续。启动、诊断和离线还原共用冲突检查。升级前请先核对保留期并备份。
- E03–E04 分开显示投递和运行结果，新增试触发核对与单次确认。整次运行收尾只接受 `succeeded`、`failed`、`blocked` 和 `interrupted`。
- E05–E06 保留批量未完成项，支持按 ID 核对和逐项确认，翻页仅读取下一页，详情返回保留位置与选择。
- E07 新增未来三次的双时区预览、夏令时提示和键盘打开看板后的焦点管理。

## [1.2.14] - 2026-12-14

- 看板支持编辑步骤恢复策略、查看已有恢复运行和复制过期定时草稿。宿主切换会话后优先显示当前会话的任务。
- 对账保留后续的独立定时变更，兼容多行提醒和大小写不同的规则。保留旧任务的规则删除凭据，防止迟到的投递重新触发执行。
- 改进错误信息脱敏和批量写入的重试提示。离线还原遇到文件系统不支持目录同步时给出明确提示。

- 排队认领期限与执行超时分开计算。已认领运行从认领或较晚的人工存活确认开始计时；未认领的排队不会被误判为执行方失联。
- 停用已关联的定时规则后，未见过的迟到投递不启动新运行。恢复后拒绝早于恢复请求的投递；删除记录不随普通台账清理而失效。既有 occurrence 重送仍去重。

- 保留恢复链路的已认领后继标记，即使普通运行被保留期清理也不允许旧预览再次产生执行权。
- 看板编辑锁定草稿版本，提示外部更新并保留输入；保护未保存的定时草稿，并区分运行发起日期与完成日期。
- 阻塞运行拒绝继续上报和重复终结。中断撤销旧凭证，收尾未确认步骤，并在存储写入恢复后自动补齐。人工确认执行方仍在运行会重新计算超时窗口。
- 每日和每周规则保留本地钟点，跳过夏令时缺失时段，重复时段取第一次。补齐 UTC、多工作日规则的下次时间估算。
- 已确认的定时对账只修正本地关联。较新的同类操作可结束旧提醒。定期清理已结案且无需保留的定时操作记录。
- 看板增加会话切换与诊断详情，恢复每日和每周表单的回显。多页列表保留手动刷新，写请求按批量条数限流。
- 对齐工具摘要上限、看板权限状态、任务列表和错误码，改进离线恢复清理、日志脱敏及大数据量读取。

## [1.2.13] - 2026-12-10

- 缺少运行快照中的必需步骤记录时拒绝标记成功，进度按完整快照计算。必需步骤无法完成时应报告失败。
- 人工确认执行方仍在运行会续租并清除疑似失联标记。健康扫描按会话分批推进，诊断明确显示人工核验路径。
- 统一概况、通知、待处理和运行历史的活动运行判定，并对看板写请求限制突发频率。

- 任务管理中心加入概览、可视化创建编辑、复制收藏、标签筛选、批量管理、原生定时配置、可分页历史与脱敏诊断。
- 编辑保留原步骤 ID、恢复策略和历史快照，部分批量失败逐项显示。看板结果脱敏，按会话展示待处理。

- 引擎记录运行所属实例。无心跳、租约过期及重启只进入核验；确认执行方停止后撤销凭证并释放并发名额。
- 运行详情支持人工核验及版本复核。部分写入失效后可修复，中断保留已完成步骤及未知副作用，恢复仍创建独立运行。

- 看板可立即创建排队运行、冻结任务模板、复制原会话认领指令和取消排队。网络重试复用同一运行。
- 投递前保存意图，投递结果未知时保留运行供核验。原生定时投递回执和 Agent 执行结果分别展示。
- 活跃看板默认每 5 秒刷新，展示运行进度、等待时间、执行耗时、产出引用和结果提醒。旧数据继续使用存储 schema 2。

## [1.2.12] - 2026-12-09

- 确认对账后可重新关联编辑前已创建的宿主定时规则，保留之后的模板修改。
- 看板新增人工对账入口，统一活动运行统计，并单列需要人工对账的操作。
- 按版本记录发布日期与实机验收证据，发布标签必须携带可核验的宿主报告。

## [1.2.11] - 2026-12-07

### Fixed

- 定时规则进入人工核对后，可通过 `task_schedule` 的 `reconcile` 操作重新验证本地关联和宿主规则。
- 比对 Cron 时兼容宿主返回的含秒表达式，并区分秒字段不同的规则。
- 看板读取只显示排队认领期限，过期状态由实际认领或维护流程写入。
- 发布核对标签指向的提交与版本化证据目录，归档通过核验的宿主验收报告。
- DSH 原生工具结果向首次认领的 Agent 提供步骤 ID 和执行凭证，失败回执可直接展示错误原因。

### Added

- 核对包版本、Git 标签和双语文档。GitHub CI 上传当次测试明细及按层级统计的报告。
- 增加离线备份、校验和恢复预览。应用恢复时校验源文件、目标文件及运行状态，并保留回退副本。
- 发布工作流接受经人工核准且与标签提交对应的真实宿主证据。
- 完善同源请求检查和看板网络绑定诊断。

## [1.2.10] - 2026-12-04

### Added

- 看板支持定时试触发验收、最近成功产出和会话级待处理运行。
- 推送和 Pull Request 自动执行类型检查、测试、构建和构建产物一致性检查。

### Fixed

- 新建运行必须凭执行凭证上报。重复启动响应不返回执行凭证。升级前已开始的运行沿用旧兼容规则。
- 排队与执行分别限流。等待认领的运行可从看板放弃，过期时释放占位。
- 定时对账可识别规范化后的等价规则，连续五次无法确认时提示人工核对。Cron 与带时间锚点的间隔规则可展示预计执行时间。
- 看板限制为本机直接访问，状态更新和归档校验任务版本。刷新失败会退避，历史总数独立于分页。
- 减少看板重复扫描与步骤全表读取，扩展错误内容脱敏，升级运行时和测试依赖。

## [1.2.9] - 2026-12-02

### Added

- 空看板提供可复制的两步任务示例，剪贴板不可用时可手动选中复制；筛选无结果时可一键清除筛选。
- 恢复前可预览保留步骤、待执行步骤和风险步骤。确认后生成一条等待 Agent 认领的新运行，重复提交与并发认领受到保护。

### Changed

- 看板按运行状态分组，显示进度与当前步骤。活动运行会在看板可见时刷新，刷新失败保留已有内容，并保留滚动位置和键盘焦点。

## [1.2.8] - 2026-11-30

### Changed

- 看板重新排布：标题栏固定在顶部、带独立的关闭按钮，任务列表与详情在单独的滚动区里，
  超长列表不会把标题栏滚走。面板最高 56dvh，超出部分在面板内滚动。
- 任务列表每行改为按钮（可用 Tab 到达、回车打开），一行显示名称、来源（手动/定时）、
  更新时间与两个状态标签；空列表区分「还没有任务」与「没有匹配的任务」。
- 工具栏改为同一网格：搜索框、状态筛选、刷新按钮对齐在同一行，窄视口（≤390px）下
  搜索框独占一行。
- 颜色改用 `light-dark()` 与 `color-mix()`，标签底色在明暗主题下各自取值，不再用固定
  色值硬抗两套主题。
- 「本机访问范围」说明从常驻文字改为页脚折叠项（`<details>`），不再占列表空间。
- 配置表单的样式选择器限定在 `.dbte-card` 内，避免与看板里同名的 `.dbte-row`、
  `.dbte-title` 等互相污染。

### Fixed

- 详情页与运行页的加载、错误、空态补上 `role="status"` / `role="alert"`，错误不再
  只有颜色区别。

### Removed

- `.github/workflows/npm-publish-v1.2.7.yml`：一次性工作流把版本号与提交 SHA 写死，
  1.2.7 发布后必然失败。换成可按 tag 触发的 `npm-publish.yml`，发布前校验 tag 与
  `package.json` 版本一致。

## [1.2.7] - 2026-11-30

### Fixed

- 点击输入框下方的「任务」后，看板在按钮上方作为独立浮层打开。长列表在浮层内滚动，打开或收起看板时输入框保持原有尺寸。

## [1.2.6] - 2026-11-30

安全修复：看板路由可被任意网页调用。此问题由 DSHMarket 维护者在合并投稿时指出
（PR #19207 评论），本轮在合并该反馈后发布新版。

### Security

- **看板 HTTP 路由缺少同源拦截（CSRF）**。宿主不会把插件注册的 `webServer` 路由纳入它的
  RPC 准入层，而插件此前只校验了 `session` 查询参数，因此浏览器里打开的任意网页都能向
  `http://127.0.0.1:<port>/dsh-background-task/api/action` 发起请求，用用户的浏览器暂停、
  恢复或归档任务。已复现：带 `Origin: https://evil.example`、`Sec-Fetch-Site: cross-site`、
  伪造 `Host` 的请求此前全部返回 200。
- 现在每个处理器之前执行 `admissionVerdict()`：`Sec-Fetch-Site: cross-site` 一律拒绝；
  带 `Origin` 时必须与本监听 `Host` 同源；`Host` 必须是回环地址或宿主配置的绑定地址
  （挡 DNS rebinding）。拒绝时返回 403 `TASK_PERMISSION_DENIED`。
- `/status` 与 `task_engine_status` 增加 `boardFence` / `boardAuthenticated` 字段，
  如实说明「有同源拦截、但没有 DSH 对等认证」。

### Changed

- `engines.dsh` 收紧为 `>=0.2.2-rc.3`（宿主基线未变，但去掉了此前 README 里「更高版本理论兼容」的模糊表述）。

### Tests

- 173 项（+6）：跨站 `Sec-Fetch-Site` 被拒、异源 `Origin` 被拒、同源请求放行、
  非回环 `Host` 被拒、跨站写操作被拒且任务未被改动，以及 `admissionVerdict` 的边界矩阵。

## [1.2.5] - 2026-11-30

恢复、对账与历史查询的加固版。接口、存储 schema 与错误码均未变，可安全替换 1.2.4。

### Fixed

- **宿主拒绝的定时创建会永久悬空**：`task_schedule(create)` 在宿主报错后把台账写成 `reconciling`，
  而对账永远找不到规则、无法收敛，`unsettledScheduleOps` 只增不减。现在区分两类失败：
  适配器预检失败（`TASK_INVALID_ARGUMENTS` / `TASK_SCHEDULE_UNAVAILABLE` / `TASK_PERMISSION_DENIED`）
  与对账时证明「宿主确实没有这条规则」的情况直接落 `failed` 并写 `reconciledAt`；
  只有存在模糊匹配证据时才保留 `reconciling` 交人工判断。
- **模糊匹配可能误判为「未生效」**：新增 `ScheduleAdapter.hasTaskHint()`，在宣布创建未生效前
  再做一次宽松匹配（宿主改写 prompt 时仍能认出规则），避免把已存在的规则判成失败后重复创建。
- **`everySeconds` 下限与宿主不符**：宿主记录解码器拒绝 `< 60` 秒，插件此前按 30 秒放行，
  失败被包装成 `TASK_SCHEDULE_FAILED` 而不是参数错误。现在下限改为 60 并返回
  `TASK_INVALID_ARGUMENTS`。
- **定时对账与实时操作竞争**：`reconcile()` 现在逐条在 owner 锁内重读并复核
  `taskRevision` / `taskStatus` 证据，只对证据一致的操作做自动修复。
- **历史翻页成本**：`listRunIndexByTask` 改为单趟游标过滤后排序，未按状态筛选时只解析到
  窗口内的运行。10,000 次运行时第一页 P50 由 14.3ms 降到 11.7ms，P95 由 19.5ms 降到 12.7ms。

### Added

- `scripts/benchmark-history.mjs` 与 `npm run bench`：固定规模的内存基准，输出任务列表、
  筛选历史两页与步骤读取的 P50/P95 及堆增量。
- `docs/RECOVERY-VERIFICATION.md`：运行恢复的启动修复、定时待核验的人工处理流程、
  真实投递验收步骤与历史基准数据。

### Tests

- 167 项（新增 4 项）：被拒创建收敛为 `failed` 且不再出现在待核验集合、模糊命中时保持
  `reconciling`、适配器预检失败立即落 `failed` 且未触碰宿主、`everySeconds` 下限与宿主一致。

## [1.2.4] - 2026-11-27

并发与定时一致性的加固补丁：把「检查 → 占位 → 落库」真正收进同一临界区，
并让定时操作只有在宿主规则与本地关联都被核验后才算成功。

### Fixed

- **跨任务并发上限可被绕过**：`task_run` 原先只在 `start:<owner>:<task>` 上加锁，
  同一会话对**不同任务**并发发起时，各自持有不同的锁，都能通过 `maxActiveRunsPerOwner`
  检查。改为每个 owner 一把共享锁，`TaskService` 与 `RunService` 复用同一实例，
  任务创建、更新、归档与定时变更也不再与运行创建交错。
- **定时操作与本地写入不是原子的**：`task_schedule` 先在宿主建规则、再改本地任务，
  本地写失败时会留下「宿主有规则、本地无引用」的孤儿。现在本地写入被移进
  `ScheduleLedger.run()` 的临界区，失败即整体标记为 `failed` 并由对账认领。
- **对账过于乐观**：`update` / `pause` / `resume` 原先只要宿主规则存在就判 `succeeded`，
  即使本地 `scheduleRef` 从未更新、或宿主上的实际时间规则与请求不符。现在要求
  宿主 timing、本地 timing 与操作意图三者一致才算成功，否则留 `reconciling` 交人工判断；
  宿主读取抛错也不再被当成「规则不存在」。
- **回滚不完整**：创建失败时漏删 `run_index` 与 `active_runs` 占位，可能让并发计数久占不减；
  现在按索引 → 占位 → 运行 → 步骤 → 幂等占位的顺序清理。
- **状态索引陈旧**：`begin` / `reportStep` 在状态变化后未刷新 `run_index` 与租约，
  历史查询会按旧状态过滤；`listRunIndexByTask` 现在以运行记录本身的状态为准，
  索引只用于分页键。
- **任务列表的最近运行**：同一毫秒内启动的运行按 `runId` 兜底比较，不再依赖插入顺序的偶然结果。
- **损坏的游标**：任务列表改走统一的 `decodeCursor`，畸形游标按第一页处理而不是抛错。
- `KeyedMutex` 在无等待者时删除 `tails` 条目（长跑进程里的 key 泄漏）。

### Tests

- 6 项新用例（155 项全绿）：跨任务并发上限、重叠请求只建一条宿主规则、
  本地写失败后的对账认领、删除操作需两侧都落地才结算、历史按真实运行状态过滤、
  最近五次运行排序与畸形游标。

## [1.2.3] - 2026-11-26

发布就绪补丁（按《插件市场发布执行手册》逐项核对后的修复，无业务行为变更）。

### Added

- `assets/preview-1280.png` 与 `screenshots.json`：市场详情页截图（1280×600 PNG）。
- README 新增「支持范围」表（DSH / Node / 存储 / 调度 / 平台，声明值与实测值分列）、
  「部署模型与已知边界」（本机单用户、看板路由无逐请求认证、会话标识不是身份）、
  「清理行为」（启动时分批清理，非常驻定时器）、升级前备份与 schema v2 不可回退说明。
- 看板面板底部显示部署模型提示；`/status` 返回 `deploymentModel: 'local-single-user'` 与
  `sessionVerified: false`，把安全边界显式化而不是留给读者猜。

### Fixed

- `package-lock.json` 根包版本停留在 1.0.3 → 同步到 1.2.3。
- `files` 白名单缺少 `assets`，导致 `assets/icon-180.png` 与预览图不进 tarball；
  市场条目的图标指向该文件，缺它会让详情页图标 404。
- `files` 声明了 `screenshots.json` 但仓库没有该文件。
- `engines` 缺 `dsh`，且 `node` 写 `>=20` 与 README 的「Node 22+」不一致。

### Security

- 看板路由的 `session` 参数改为强校验（长度、字符集、前缀），畸形值返回
  `TASK_INVALID_ARGUMENTS`（400）而不是退化成宽松查询。
- 明确记录：宿主对静态路由不做认证，因此本插件不宣称支持多人共享或公网部署。

## [1.2.2] — 2026-11-26

修一个会让升级后插件直接起不来的问题。

### Fixed

- 存储单元声明的 `compatibleVersions: [1]`。宿主的 JSON 后端在加载时把文件头里的
  `unit.version` 与声明版本比对，不一致且不在 `compatibleVersions` 里就抛 `version-mismatch`；
  1.1.x 的数据文件是版本 1，而 1.2.x 声明版本 2 —— 结果 `ctx.storageDomain.open()` 失败，
  引擎停在“存储未初始化”，工具全部不可用（真实 profile 上就是这样）。
  现在 1.1.x 的文件可以正常打开，三条 v2 迁移就地升级，写回后版本自然变成 2。

### Tests

- 新增 1 项：声明版本与 `compatibleVersions` 的契约断言。
- 真实宿主回归：把 1.1.1 留下的真实数据文件复制一份，用 1.2.x 打开 —— 1 个任务、2 次运行
  全部保留，状态不变，`retryPolicy`/`executionGeneration` 回填，8 张表，完整性 ok。

## [1.2.1] — 2026-11-26

让执行凭证真的可用。

### Fixed

- `task_run` / `task_run_begin` / `task_run_history` 的返回里补上 `executionToken` 与
  `executionGeneration`。1.2.0 虽然在服务端生成了凭证并逐次校验，却没有把凭证交给 Agent，
  导致心跳与步骤汇报只能走「缺凭证放行并给 warning」的兼容分支。

### Tests

- 新增 2 项：启动运行时返回可用的 `exec_` 凭证与代际 1；心跳接受真实凭证、拒绝伪造凭证
  （`TASK_RUN_INTERRUPTED`）。合计 146 项。

## [1.2.0] — 2026-11-26

可靠性加固与任务管理界面。此版本不改变既有工具的参数语义，也不重建数据模型，
只增加必要字段与索引；1.1.x 的数据在首次启动时自动迁移。

### Added

- **`task_run_heartbeat`**：上报心跳并续租；可带 `executionToken`，旧凭证不能修改已恢复的运行。
- **`task_engine_status`**：存储/定时可用性、活动/待处理/中断运行数、完整性状态、最近恢复扫描与
  对账时间、未完成定时操作数，以及最近 5 次运行的健康度。
- **任务看板**（浏览器半）：输入框下方的「📋 任务」入口，含任务列表（筛选/搜索/排序）、任务详情
  （步骤、定时状态与下次执行时间、定时操作台账、最近运行）与运行详情（步骤时间线、失败原因、
  心跳与租约、是否需要人工确认），并可暂停/恢复/归档/恢复运行。
- 宿主路由 `/dsh-background-task/api/{status,tasks,task,run,action}`：按会话过滤，不提供会话枚举，
  写操作复用服务层的权限与状态校验。
- 幂等占位表、活动运行索引表、按任务索引表、定时操作台账表；历史分页改用键集游标。
- `executionToken` / `executionGeneration`：运行执行凭证与代际。
- 步骤级 `retryPolicy`（`safe_retry` / `verify_before_retry` / `manual_only`）与 `failureCategory`。

### Fixed

- **时区日期偏移**：`daily`/`weekly` 改用目标时区的本地日期生成 `DTSTART`，不再用 UTC 日期拼墙上时间；
  跨日与夏令时都按 IANA 规则折算，非法时区名返回明确错误（旧实现在上海时间 23:30 之后会错一天）。
- **幂等竞态**：查询、并发额度校验、占位与写入现在位于同一个按键串行的临界区，20 个并发请求只产生 1 次运行。
- **并发额度**：改为按持久化索引计数，重启后按状态重建，结束即释放，清理与恢复不会误释放仍在执行的运行。
- **步骤状态**：转移校验移入存储写入的 mutator 内，并发上报不再依赖锁外快照，非法转移不会覆盖已完成步骤。
- **运行汇总漂移**：`progress`/`currentStepId` 由步骤状态重算，写入失败后可由 `reconcileRun` 修复。
- **失联判定**：超时与失联分开；运行中只标记「疑似失联」，仅启动扫描确认后置为 `interrupted`，
  且一定会标记 `needsUserConfirmation`——失联不代表可以重跑可能已产生副作用的步骤。
- **`blocked` 语义**：不再写入 `finishedAt`，因为它不是终态；恢复时旧凭证失效、代际递增。
- **失败证据**：`task_run_finish(status:"failed")` 未带 `error` 时会从失败步骤派生摘要与类别，
  不会只留下一个没有原因的 `failed`。
- **定时操作台账**：创建/修改/暂停/恢复/删除先记 `pending`，成功记 `succeeded`，失败记 `failed`
  并保留脱敏后的 `lastError`；启动时对账，只在能唯一确认时自动修复，有歧义保留 `reconciling`。
- **完整性诊断**：8 类问题（孤立步骤、缺失任务、快照缺步骤、索引漂移、并发占位漂移、幂等漂移、
  进度漂移、过期占位），并区分可自动修复与需人工介入。
- **历史分页**：`task_run_history` 默认 20、上限 50，基于 `taskId/startedAt/runId` 的键集游标，
  同一时间戳的多条运行翻页不重复、不遗漏。
- **清理**：分批（每批 200）清理过期终态运行，保护活动运行，记录处理数量与时间，失败不影响执行。

### Changed

- `task_run_finish` 的 `failed` 可省略 `error`（会从失败步骤派生）；`blocked` 仍是可恢复状态。
- 归档任务不再允许恢复运行（`TASK_PERMISSION_DENIED`），与启动运行的规则一致。
- 并发超限的错误会带上 `relatedRunId`，Agent 可以直接知道在等哪一次运行。
- 历史行新增 `resumesRunId`、`needsUserConfirmation` 与步骤摘要。

### Migration

- `v2-run-liveness-defaults` / `v2-build-indexes` / `v2-step-retry-policy`，均幂等，
  以 `meta.appliedMigrations` 为台账；旧运行不会被改成中断或失败。

## [1.1.1] — 2026-11-26

配置卡片的命名空间发现改为按事实判断，而不是假设行 id。

### Changed

- 卡片注册前的命名空间解析改为订阅 `configForms.describe()` 镜像：优先用 profile 行 id
  （`background-task-engine` / 包名），找不到时按 schema 特征（八个配置字段名）认领。
  行 id 被改写、或宿主调整 id 规则时，配置卡片仍然出现；完全不相关的命名空间不会被误认。

### Tests

- 新增两项：行 id 无关但 schema 匹配时认领成功；服务中的命名空间与本插件无关时不注册卡片（100 项全通过）。

## [1.1.0] — 2026-11-26

配置页面。此前八个配置项只能写进 profile 的 `cordis.patch.yml`，插件页里没有入口。

### Added

- 浏览器半 `client/client.js`：在插件详情页注册 `plugins.bundle.config` 卡片（key 为包名），
  八个字段可编辑、可逐项恢复默认、可查看取值范围与含义。
- `dsh.client` 与 `exports["./client"]`：声明并暴露浏览器半，`files` 同步收录 `client/`。

### Changed

- **配置字段全部改为 volatile**。宿主因此可以在不重新加载插件的前提下更新配置值，
  这也是 `dsh-settings` 服务该命名空间的必要条件（只含普通字段的 schema 不会出现在配置页）。
- 服务层由「构造时读一次数字」改为「每次使用读 `ConfigRef.get()`」，所以配置卡片保存后立即生效。
  `resolveConfig()` 现在返回引用包，另提供 `configRefs()` / `configValues()` 供默认值与诊断使用。
- 加载期校验保持严格：越界值仍让插件加载失败；运行期读到漂移的手改值则回退默认，不在工具调用里抛错。

## [1.0.3] — 2026-11-26

Packaging fixes required for plugin-market listing.

### Changed

- `@deepseek-ai/schemastery` moved from `dependencies` to `peerDependencies`
  (also kept in `devDependencies` for local builds). It is a host-provided
  `@deepseek-ai/*` package, so declaring it as a peer avoids shipping a second
  copy and follows the market guidance. `zod` stays a regular dependency because
  record schemas are validated in-process regardless of the host.
- Added `assets/icon-180.png`: the market accepts raster icons only
  (`png`/`jpg`/`jpeg`/`webp`) and refuses SVG, so a 180×180 PNG is now shipped
  alongside `icon.svg` (which the DSH plugin list still uses).

## [1.0.2] — 2026-11-26

Documentation release: the default README is now Chinese.

### Changed

- `README.md` is now the Chinese document, so the npm package page and the GitHub
  repository home both render in Chinese by default.
- The previous English README moved to `README.en.md`; both files carry a
  language switch at the top. `README.zh.md` was removed (it is now `README.md`).
- `package.json` `description` is now Chinese, so the npm listing summary matches
  the README.
- `files` updated from `README.zh.md` to `README.en.md`.

## [1.0.1] — 2026-11-26

Documentation-only release.

### Fixed

- README install instructions now put the npm spec first and explain that a
  directory install needs `npm install` run first, because the plugin imports
  `@deepseek-ai/schemastery`. Without it the loader fails with
  `ERR_MODULE_NOT_FOUND` — observed and recorded while installing 1.0.0.
- Added the npm version badge.

## [1.0.0] — 2026-11-26

First release. Verified against DeepSeek Harness `0.2.2-rc.3`
(see `docs/API-COMPATIBILITY-AUDIT.md` and `docs/TEST-REPORT.md`).

### Added

- **Task templates**: create / list / get / update / archive, copy-from-template,
  1–10 ordered steps, `revision` optimistic locking with `TASK_REVISION_CONFLICT`
  on a stale `expectedRevision`, and soft archive that keeps all run history.
- **Runs**: one TaskRun per execution with a frozen template snapshot, so later
  template edits cannot change an in-flight run. Manual start, an explicit
  `queued → running` two-phase start, and delivery-driven start.
- **Steps**: strictly linear progression by `order`; `started` / `completed` /
  `failed` / `skipped` reports; progress always recomputed from persisted step
  rows as `floor(completed required / required total × 100)`.
- **Recovery**: `blocked` runs are recoverable; `task_resume` creates a new run
  with `resumesRunId`, carries completed steps over, and resumes at the first
  unfinished step. A resume over a failed step (which may have had side effects)
  requires an explicit `confirmation`.
- **Startup scan**: `queued`/`running` runs untouched for
  `staleRunAfterMinutes` become `interrupted` with their running step marked
  failed-and-unverified; nothing is restarted automatically.
- **Idempotency**: `manualRunId` for manual runs;
  `schedule:<scheduleId>:<occurrenceKey>` for deliveries, so a duplicated
  delivery returns the existing run instead of starting a second execution.
- **Concurrency limits**: `maxParallelRunsPerTask` (fixed at 1) and
  `maxActiveRunsPerOwner`, both checked before a run is created.
- **Session isolation**: every entry point compares the caller's Session with the
  record owner; another Session's record reports `TASK_NOT_FOUND`.
- **Persistence**: StorageDomain unit `dsh_background_task_engine` (schema v1)
  with `tasks`, `task_runs`, `task_run_steps` and a `meta` ledger; idempotent
  migration runner, startup integrity verification, and a 90-day retention prune
  that never touches active runs or templates.
- **Schedule integration**: optional native linkage through `ctx.schedule`
  (`create` / `update` / `pause` / `resume` / `delete` / `run_now` / `status`).
  Host failures map to `TASK_SCHEDULE_FAILED` and are never reported as success;
  a missing Schedule yields `TASK_SCHEDULE_UNAVAILABLE` while manual runs keep
  working. `daily`/`weekly` inputs are expressed as an equivalent `RRULE`.
- **12 tools**: `task_create`, `task_list`, `task_get`, `task_update`,
  `task_archive`, `task_schedule`, `task_run`, `task_run_begin`,
  `task_step_report`, `task_run_finish`, `task_run_history`, `task_resume` —
  each with an input schema, a canonical output schema and a renderer.
- **Uniform error envelope** with the 13 PRD codes plus
  `TASK_INVALID_ARGUMENTS` and `TASK_INTERNAL_ERROR`; all messages sanitised
  (no stacks, host paths or credentials).
- **Display resources**: localized `meta.title` / `meta.description`
  (en + zh), a detail document, and an original SVG icon.
- **Docs**: README (en + zh) covering install, tools, protocol, model, config,
  errors, security, upgrade and troubleshooting; API compatibility audit; test
  report.

### Verification

- Published as `dsh-background-task-engine@1.0.0` on npm; the registry copy was
  installed into a real profile and reports `application: applied`.
- 81 tests across domain, storage, rendering and integration suites.
- Real-host runs against the installed DSH `0.2.2-rc.3` packages: mount, full
  manual loop, restart persistence, stale-run recovery, resume.
- The published artifact was re-verified from a fresh clone: rebuild is
  byte-identical, tests pass, and the npm tarball installs and registers all 12
  tools.

### Known limitations

- Schedule delivery could not be exercised end-to-end in-process: the real
  `ScheduleService` needs `agents`, `sessions`, `sessionPersistence` and a
  session controller that only the full application composes. The adapter is
  covered against a double implementing the documented contract.
- The `json` backend stores the whole domain as one document, so write cost grows
  with retained runs; the 90-day prune bounds it.
- `domain/changed` is an in-process event; a second host process observes writes
  after reopening the domain, not live.
