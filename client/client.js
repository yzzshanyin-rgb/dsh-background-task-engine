/**
 * dsh-background-task-engine — 浏览器半（配置卡片）
 *
 * 在「插件」页面给本插件挂一张可编辑的配置卡片，读写 8 个数值设置：
 * 任务上限、步骤上限、并发上限、超时、心跳判定、历史保留、摘要长度。
 *
 * ## 为什么配置能「立即生效」
 *
 * 服务端 `Config` 的每个字段都声明为 volatile（见 src/config.ts）。宿主因此
 * 把配置作为可原地更新的引用交给插件，保存后不需要重启或重新加载插件；这张
 * 卡片只是把用户输入写回 profile 的那一层。
 *
 * ## 契约
 *
 * `{ inject: ['slots'], apply(ctx) }`。工厂函数无副作用，样式在 apply 内通过
 * `ctx.effect` 安装，插件卸载时一并移除。React 来自宿主的模块表，不引入其它
 * Harness 客户端包。
 *
 * ## 命名空间为什么有两个常量
 *
 * 插槽 key 用**包名**（插件管理器按 `pkg.name` 给 `plugins.bundle.config` 分
 * 组）；配置表单的 namespace 用 **profile 行 id**（dsh-settings 的 describe()
 * 以 `entry.options.id` 作为 ns）。本插件的行 id 来自自己的 cordis.patch.yml，
 * 是 `background-task-engine`，与包名不同，两者不能混用。
 */
window.__ModuleLoader__.load({
  id: 'dsh-background-task-engine',
  factory(require) {
    var React = require('react')
    var h = React.createElement

    /** 插件管理器为 bundle 配置区使用的 key：必须是包名。 */
    var PACKAGE_NAME = 'dsh-background-task-engine'
    /** dsh-settings 的表单 namespace：profile 行 id，与 cordis.patch.yml 一致。 */
    var ROW_IDS = ['background-task-engine', PACKAGE_NAME]

    /** 字段元数据，与服务端 src/config.ts 的 CONFIG_LIMITS 一一对应。 */
    var FIELDS = [
      {
        key: 'maxTasksPerOwner',
        label: '会话任务上限',
        hint: '每个会话可保留的未归档任务数',
        min: 1,
        max: 1000,
        fallback: 100
      },
      {
        key: 'maxStepsPerTask',
        label: '单任务步骤上限',
        hint: 'V1.0 为线性任务，固定 1–10',
        min: 1,
        max: 10,
        fallback: 10
      },
      {
        key: 'maxActiveRunsPerOwner',
        label: '会话并发运行上限',
        hint: '同时排队/运行的执行数',
        min: 1,
        max: 20,
        fallback: 3
      },
      {
        key: 'maxParallelRunsPerTask',
        label: '单任务并行上限',
        hint: 'V1.0 固定为 1，避免重复副作用',
        min: 1,
        max: 1,
        fallback: 1
      },
      {
        key: 'defaultTimeoutMinutes',
        label: '运行默认超时（分钟）',
        hint: '超时只标记待核验，不自动重启',
        min: 1,
        max: 1440,
        fallback: 60
      },
      {
        key: 'staleRunAfterMinutes',
        label: '心跳失效判定（分钟）',
        hint: '启动扫描超过此时长的运行标为中断',
        min: 1,
        max: 1440,
        fallback: 30
      },
      {
        key: 'historyRetentionDays',
        label: '历史保留（天）',
        hint: '只清理终态运行，不删模板与活动运行',
        min: 1,
        max: 3650,
        fallback: 90
      },
      {
        key: 'maxSummaryChars',
        label: '摘要长度上限',
        hint: '超长截断，保留文件与 Session 引用',
        min: 100,
        max: 10000,
        fallback: 2000
      },
      { key: 'healthScanIntervalSeconds', label: '健康扫描间隔（秒）', hint: '发起或认领时按需检查',
        min: 15, max: 300, fallback: 30, optional: true },
      { key: 'boardRefreshSeconds', label: '看板刷新间隔（秒）', hint: '仅活跃运行自动刷新',
        min: 3, max: 60, fallback: 5, optional: true },
      { key: 'autoDispatchEnabled', label: '自动投递', hint: '需要宿主提供经验证的会话投递能力',
        fallback: false, boolean: true, optional: true },
      { key: 'enableBoardNotifications', label: '看板提醒', hint: '查看结果与待核验异常',
        fallback: true, boolean: true, optional: true }
    ]

    var CSS = [
      '.dbte-card{display:flex;flex-direction:column;gap:14px;color:inherit;font-size:13px;line-height:1.5}',
      '.dbte-card .dbte-head{display:flex;flex-direction:column;gap:2px}',
      '.dbte-card .dbte-title{font-size:14px;font-weight:600;letter-spacing:.01em}',
      '.dbte-sub{opacity:.62;font-size:12px}',
      '.dbte-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 16px}',
      '@media (max-width:720px){.dbte-grid{grid-template-columns:minmax(0,1fr)}}',
      '.dbte-field{display:flex;flex-direction:column;gap:5px;min-width:0}',
      '.dbte-label{font-weight:500}',
      '.dbte-card .dbte-hint{opacity:.6;font-size:11.5px}',
      '.dbte-card .dbte-row{display:flex;align-items:center;gap:8px}',
      '.dbte-card .dbte-input{width:100%;min-width:0;box-sizing:border-box;padding:6px 9px;border-radius:8px;border:1px solid rgba(127,127,127,.34);background:rgba(127,127,127,.07);color:inherit;font:inherit;font-variant-numeric:tabular-nums}',
      '.dbte-card .dbte-input:focus{outline:2px solid rgba(84,150,255,.45);outline-offset:1px;border-color:rgba(84,150,255,.55)}',
      '.dbte-card .dbte-input:disabled{opacity:.5;cursor:not-allowed}',
      '.dbte-reset{flex:none;padding:5px 9px;border-radius:8px;border:1px solid rgba(127,127,127,.3);background:transparent;color:inherit;font:inherit;font-size:12px;opacity:.72;cursor:pointer}',
      '.dbte-reset:hover:not(:disabled){opacity:1;border-color:rgba(127,127,127,.5)}',
      '.dbte-reset:disabled{opacity:.35;cursor:not-allowed}',
      '.dbte-foot{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding-top:2px}',
      '.dbte-save{padding:6px 16px;border-radius:8px;border:1px solid transparent;background:rgba(84,150,255,.16);color:inherit;font:inherit;font-weight:500;cursor:pointer}',
      '.dbte-save:hover:not(:disabled){background:rgba(84,150,255,.26)}',
      '.dbte-save:disabled{opacity:.45;cursor:not-allowed}',
      '.dbte-card .dbte-note{font-size:12px;opacity:.7}',
      '.dbte-card .dbte-note[data-kind="error"]{color:#d9534f;opacity:.95}',
      '.dbte-card .dbte-note[data-kind="ok"]{color:#2e9e5b;opacity:.95}',
      '.dbte-banner{padding:10px 12px;border-radius:9px;border:1px solid rgba(217,83,79,.35);background:rgba(217,83,79,.08);font-size:12.5px}'
    ].join('')

    /** 订阅表单控制器（ConfigFormController），返回最新快照。 */
    function useFormState(form) {
      var pair = React.useState(function () {
        return form.getSnapshot()
      })
      var state = pair[0]
      var setState = pair[1]
      React.useEffect(
        function () {
          setState(form.getSnapshot())
          var unsubscribe = form.subscribe(function () {
            setState(form.getSnapshot())
          })
          return unsubscribe
        },
        [form],
      )
      return state
    }

    /** 用快照里的值重建草稿，草稿只存字符串，便于输入框直接编辑。 */
    function draftOf(value) {
      var draft = {}
      for (var i = 0; i < FIELDS.length; i++) {
        var field = FIELDS[i]
        var current = value !== null && typeof value === 'object' ? value[field.key] : undefined
        if (field.optional && current === undefined) continue
        var usable = field.boolean ? (typeof current === 'boolean' ? current : field.fallback)
          : (typeof current === 'number' && isFinite(current) ? current : field.fallback)
        draft[field.key] = String(usable)
      }
      return draft
    }

    /** 校验一行输入，返回错误文本或 null。 */
    function checkField(field, raw) {
      var text = String(raw === undefined ? '' : raw).trim()
      if (field.boolean) return text === 'true' || text === 'false' ? null : field.label + ' 必须开启或关闭'
      if (text === '') return field.label + ' 不能为空'
      var value = Number(text)
      if (!isFinite(value) || Math.floor(value) !== value) return field.label + ' 必须是整数'
      if (value < field.min || value > field.max) {
        return field.label + ' 需在 ' + field.min + '–' + field.max + ' 之间'
      }
      return null
    }

    /**
     * 配置卡片的挂载点。
     *
     * `view` 的判定必须在这一层做：卡片本体一进来就调用 hooks，若在 hooks 之前
     * 提前 return，插槽从 page 切到 summary 时 hook 顺序会变，React 会报错。
     */
    function ConfigCard(props) {
      if (props !== undefined && props !== null && props.view === 'summary') return null
      return h(ConfigCardForm, props)
    }

    /** 配置卡片本体：字段输入 + 保存 / 逐项恢复默认。 */
    function ConfigCardForm(props) {
      var form = props.form
      var snapshot = useFormState(form)

      var draftPair = React.useState(null)
      var draft = draftPair[0]
      var setDraft = draftPair[1]

      var busyPair = React.useState(false)
      var busy = busyPair[0]
      var setBusy = busyPair[1]

      var noticePair = React.useState(null)
      var notice = noticePair[0]
      var setNotice = noticePair[1]

      var ready = snapshot.status === 'ready'
      var writable = ready && snapshot.writable !== false

      React.useEffect(
        function () {
          if (!ready) return
          setDraft(draftOf(snapshot.value))
          setNotice(null)
        },
        [ready, snapshot.revision],
      )

      function onChange(key, next) {
        setDraft(function (previous) {
          var merged = {}
          for (var name in previous) merged[name] = previous[name]
          merged[key] = next
          return merged
        })
        setNotice(null)
      }

      function save() {
        if (busy || !writable || draft === null) return
        var ops = []
        for (var i = 0; i < FIELDS.length; i++) {
          var field = FIELDS[i]
          if (field.optional && draft[field.key] === undefined) continue
          var problem = checkField(field, draft[field.key])
          if (problem !== null) {
            setNotice({ kind: 'error', text: problem })
            return
          }
          var next = field.boolean ? draft[field.key] === 'true' : Number(String(draft[field.key]).trim())
          var current = snapshot.value !== null && typeof snapshot.value === 'object' ? snapshot.value[field.key] : undefined
          if ((field.boolean ? current : Number(current)) !== next) ops.push({ op: 'set', path: [field.key], value: next })
        }
        if (ops.length === 0) {
          setNotice({ kind: 'info', text: '没有需要保存的修改' })
          return
        }
        setBusy(true)
        setNotice(null)
        Promise.resolve(form.mutate(ops, snapshot.revision)).then(
          function (saved) {
            setBusy(false)
            setNotice(
              saved
                ? { kind: 'ok', text: '已保存并立即生效' }
                : { kind: 'error', text: '保存失败：配置已在别处变更，已重新读取，请重试' },
            )
          },
          function (error) {
            setBusy(false)
            setNotice({
              kind: 'error',
              text: '保存失败：' + (error && error.message ? error.message : String(error)),
            })
          },
        )
      }

      function reset(key) {
        if (busy || !writable) return
        setBusy(true)
        setNotice(null)
        Promise.resolve(form.unset(key)).then(
          function (saved) {
            setBusy(false)
            setNotice(saved ? { kind: 'ok', text: '已恢复默认值' } : { kind: 'error', text: '恢复失败，请重试' })
          },
          function (error) {
            setBusy(false)
            setNotice({
              kind: 'error',
              text: '恢复失败：' + (error && error.message ? error.message : String(error)),
            })
          },
        )
      }

      var children = []

      children.push(
        h(
          'div',
          { className: 'dbte-head', key: 'head' },
          h('div', { className: 'dbte-title' }, '后台任务引擎配置'),
          h(
            'div',
            { className: 'dbte-sub' },
            '数值保存后立即生效，无需重启；越界值会被拒绝，不会被悄悄截断。',
          ),
        ),
      )

      if (snapshot.status === 'loading') {
        children.push(h('div', { className: 'dbte-note', key: 'loading' }, '正在读取配置…'))
      } else if (snapshot.status === 'unavailable') {
        children.push(
          h(
            'div',
            { className: 'dbte-banner', key: 'unavailable' },
            '宿主尚未提供本插件的配置项。请确认插件已启用并完成加载；若刚安装，切换到其他页面再回来即可。',
          ),
        )
      }

      if (ready && draft !== null) {
        var cells = []
        for (var i = 0; i < FIELDS.length; i++) {
          var field = FIELDS[i]
          var value = draft[field.key]
          if (field.optional && value === undefined) continue
          var disabled = !writable || busy
          cells.push(
            h(
              'label',
              { className: 'dbte-field', key: field.key },
              h('span', { className: 'dbte-label' }, field.label),
              h('span', { className: 'dbte-hint' }, field.boolean ? field.hint : field.hint + '（' + field.min + '–' + field.max + '）'),
              h(
                'span',
                { className: 'dbte-row' },
                field.boolean ? h('select', { className: 'dbte-select', value: value, disabled: disabled,
                  onChange: function (currentField) { return function (event) { onChange(currentField.key, event.target.value) } }(field),
                }, h('option', { value: 'true' }, '开启'), h('option', { value: 'false' }, '关闭')) : h('input', {
                  className: 'dbte-input',
                  type: 'number',
                  inputMode: 'numeric',
                  min: field.min,
                  max: field.max,
                  step: 1,
                  value: value,
                  disabled: disabled,
                  onChange: function (field) {
                    return function (event) {
                      onChange(field.key, event.target.value)
                    }
                  }(field),
                }),
                h(
                  'button',
                  {
                    className: 'dbte-reset',
                    type: 'button',
                    disabled: disabled,
                    title: '恢复默认值',
                    onClick: function (field) {
                      return function () {
                        reset(field.key)
                      }
                    }(field),
                  },
                  '默认',
                ),
              ),
            ),
          )
        }
        children.push(h('div', { className: 'dbte-grid', key: 'grid' }, cells))

        var foot = [
          h(
            'button',
            { className: 'dbte-save', type: 'button', key: 'save', disabled: !writable || busy, onClick: save },
            busy ? '保存中…' : '保存',
          ),
        ]
        if (notice !== null) {
          foot.push(
            h('span', { className: 'dbte-note', key: 'note', 'data-kind': notice.kind, role: 'status' }, notice.text),
          )
        } else if (!writable) {
          foot.push(h('span', { className: 'dbte-note', key: 'ro' }, '当前为只读（宿主未开放写入）。'))
        }
        children.push(h('div', { className: 'dbte-foot', key: 'foot' }, foot))
      }

      return h('div', { className: 'dbte-card', 'data-dsh-background-task-engine': '' }, children)
    }


    // ======================================================================
    // 任务看板（PRD §6）
    //
    // 在输入框下方挂一个「任务」入口，展开后是本 Session 的任务列表、任务
    // 详情与运行时间线，并提供暂停/恢复/归档/恢复运行。
    //
    // 数据一律来自宿主路由（src/services/http-routes.ts），页面不做本地计算，
    // 也不缓存状态——服务端返回什么就显示什么。写操作同样回到服务端，遵循
    // 与工具完全一致的权限与状态校验。
    // ======================================================================

    /** 看板路由前缀，与服务端 ROUTE_PREFIX 保持一致。 */
    var API_PREFIX = '/dsh-background-task/api'
    /** 手动填写的会话 id 存在这里，用于宿主插槽拿不到会话时兜底。 */
    var SESSION_STORAGE_KEY = 'dsh-background-task-engine:session'

    var BOARD_CSS = [
      '.dbte-board{font-family:inherit;font-size:13px;line-height:1.5;text-align:left}',
      '.dbte-chip{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;',
      'border:1px solid rgba(127,127,127,.35);background:transparent;color:inherit;font:inherit;cursor:pointer}',
      '.dbte-chip:hover,.dbte-chip[data-active="true"]{background:rgba(127,127,127,.12)}',
      '.dbte-panel[popover]{display:none;position:fixed;inset:auto 12px 12px 12px;margin:0 auto;box-sizing:border-box;',
      'width:min(38rem,calc(100vw - 24px));max-height:56dvh;overflow:hidden;padding:0;',
      '--dbte-line:color-mix(in srgb,CanvasText 13%,Canvas);--dbte-soft:color-mix(in srgb,CanvasText 4%,Canvas);',
      '--dbte-muted:color-mix(in srgb,CanvasText 65%,Canvas);--dbte-accent:light-dark(#2e51a2,#b6c7ff);',
      'border:1px solid var(--dbte-line);border-radius:16px;',
      'background:Canvas;color:CanvasText;box-shadow:0 16px 48px rgba(0,0,0,.19),0 2px 8px rgba(0,0,0,.06)}',
      '.dbte-panel:popover-open{display:flex;flex-direction:column}',
      '@supports (position-area:top span-all) and (left:anchor(left)){',
      '.dbte-panel[popover]{position-area:top span-all;inset:auto;',
      'left:clamp(12px,anchor(left),max(12px,calc(100% - 38rem - 12px)));',
      'margin:0 0 8px;align-self:end;max-height:min(56dvh,calc(100% - 20px))}}',
      '.dbte-panel .dbte-board-header{flex:none;display:flex;align-items:center;justify-content:space-between;',
      'gap:12px;padding:12px 16px;border-bottom:1px solid var(--dbte-line)}',
      '.dbte-board-header h2{margin:0;color:inherit;font-size:16px;line-height:1.35;font-weight:650}',
      '.dbte-board-body{min-height:0;overflow:auto;overscroll-behavior:contain;padding:14px 16px 12px}',
      '.dbte-panel .dbte-head{display:flex;flex-direction:row;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}',
      '.dbte-panel .dbte-head h4{margin:0;font-size:13px;font-weight:650;overflow-wrap:anywhere}',
      '.dbte-panel .dbte-spacer{flex:1 1 auto}',
      '.dbte-panel .dbte-btn{border:1px solid var(--dbte-line);background:Canvas;color:inherit;font:inherit;',
      'cursor:pointer;padding:5px 10px;min-height:30px;border-radius:8px;white-space:nowrap}',
      '.dbte-panel .dbte-btn:hover:not(:disabled){background:var(--dbte-soft)}',
      '.dbte-panel .dbte-btn:disabled{opacity:.45;cursor:not-allowed}',
      '.dbte-panel .dbte-close{display:grid;place-items:center;width:30px;padding:0;border-color:transparent;',
      'color:var(--dbte-muted);font-size:21px;line-height:1}',
      '.dbte-panel :is(button,input,select,summary):focus-visible{outline:2px solid var(--dbte-accent);outline-offset:2px}',
      '.dbte-panel .dbte-input,.dbte-panel .dbte-select{box-sizing:border-box;min-height:34px;min-width:0;',
      'border:1px solid var(--dbte-line);background:var(--dbte-soft);color:inherit;font:inherit;',
      'padding:5px 10px;border-radius:8px}',
      '.dbte-panel .dbte-input::placeholder{color:var(--dbte-muted);opacity:1}',
      '.dbte-panel .dbte-select{padding-right:20px}',
      '.dbte-panel .dbte-toolbar{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;',
      'gap:8px;margin-bottom:12px}',
      '.dbte-panel .dbte-toolbar .dbte-btn{min-height:34px}',
      '@media (max-width:390px){.dbte-panel .dbte-toolbar{grid-template-columns:minmax(0,1fr) auto}',
      '.dbte-panel .dbte-toolbar .dbte-input{grid-column:1/-1}}',
      '.dbte-panel .dbte-row{display:flex;align-items:center;gap:8px;padding:7px 6px;border-top:1px solid var(--dbte-line)}',
      '.dbte-panel .dbte-row:first-child{border-top:0}',
      '.dbte-panel .dbte-row[data-clickable="true"]{cursor:pointer;border-radius:8px}',
      '.dbte-panel .dbte-row[data-clickable="true"]:hover{background:var(--dbte-soft)}',
      '.dbte-panel .dbte-title{font-weight:650;flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dbte-panel .dbte-task-list{display:grid;gap:6px}',
      '.dbte-panel .dbte-task-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 10px;align-items:center;',
      'width:100%;min-width:0;padding:9px 10px;border:1px solid var(--dbte-line);border-radius:10px;',
      'background:Canvas;color:inherit;text-align:left;font:inherit;cursor:pointer}',
      '.dbte-panel .dbte-task-row:hover{background:var(--dbte-soft);border-color:color-mix(in srgb,var(--dbte-accent) 27%,Canvas)}',
      '.dbte-task-name{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:650}',
      '.dbte-task-meta{display:block;color:var(--dbte-muted);font-size:11px;overflow-wrap:anywhere}',
      '.dbte-panel .dbte-prompt{box-sizing:border-box;width:100%;min-height:84px;resize:vertical;',
      'padding:8px;border:1px solid var(--dbte-line);border-radius:8px;font:inherit;background:Canvas;color:inherit}',
      '.dbte-panel .dbte-list-group{margin:8px 0 0;color:var(--dbte-muted);font-size:12px;font-weight:650}',
      '.dbte-panel .dbte-recovery-plan{display:grid;gap:10px}',
      '.dbte-panel .dbte-recovery-plan p{margin:0}',
      '.dbte-panel .dbte-recovery-check{display:flex;align-items:flex-start;gap:6px}',
      '.dbte-panel .dbte-recovery-steps{margin:0;padding-left:1.5em}',
      '.dbte-panel .dbte-task-name,.dbte-panel .dbte-recovery-steps{overflow-wrap:anywhere}',
      '.dbte-task-status{display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:4px}',
      '.dbte-panel .dbte-list-message{display:grid;gap:4px;padding:20px 14px;border:1px dashed var(--dbte-line);',
      'border-radius:10px;background:var(--dbte-soft);color:var(--dbte-muted);text-align:center}',
      '.dbte-list-message strong{color:CanvasText;font-weight:650}',
      '.dbte-panel .dbte-board-footer{margin-top:12px;padding-top:9px;border-top:1px solid var(--dbte-line);',
      'color:var(--dbte-muted);font-size:11px}',
      '.dbte-board-footer summary{width:fit-content;cursor:pointer}',
      '.dbte-board-footer p{margin:5px 0 0}',
      '.dbte-panel .dbte-session-form{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;margin:10px 0}',
      '.dbte-meta{color:var(--dbte-muted);overflow-wrap:anywhere}',
      '.dbte-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;opacity:.6;font-size:11px}',
      '.dbte-tag{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;border:1px solid transparent;white-space:nowrap}',
      '.dbte-tag[data-tone="ok"]{color:light-dark(#206347,#93dfba);background:light-dark(#e7f5ed,#243f34)}',
      '.dbte-tag[data-tone="run"]{color:light-dark(#2e51a2,#b6c7ff);background:light-dark(#e9efff,#273457)}',
      '.dbte-tag[data-tone="warn"]{color:light-dark(#785017,#f0ce91);background:light-dark(#fcf2de,#423721)}',
      '.dbte-tag[data-tone="bad"]{color:light-dark(#9e343b,#ffb4ba);background:light-dark(#fcebec,#482e33)}',
      '.dbte-tag[data-tone="mute"]{color:var(--dbte-muted);background:var(--dbte-soft)}',
      '.dbte-panel .dbte-note{opacity:.75}',
      '.dbte-panel .dbte-note[data-kind="error"]{color:#d05252;opacity:1}',
      '.dbte-panel .dbte-note[data-kind="ok"]{color:#2f9e6b;opacity:1}',
      '.dbte-bar{height:4px;border-radius:999px;background:rgba(127,127,127,.25);overflow:hidden;margin-top:6px}',
      '.dbte-bar > i{display:block;height:100%;background:currentColor;opacity:.65}',
      '.dbte-steps{margin:8px 0 0;padding:0;list-style:none}',
      '.dbte-steps li{display:flex;gap:8px;padding:4px 0;align-items:flex-start}',
      '.dbte-dot{width:7px;height:7px;border-radius:50%;margin-top:5px;flex:0 0 auto;background:currentColor;opacity:.4}',
      '.dbte-dot[data-s="completed"]{color:#2f9e6b;opacity:1}',
      '.dbte-dot[data-s="running"]{color:#3b82f6;opacity:1}',
      '.dbte-dot[data-s="failed"]{color:#d05252;opacity:1}',
      '.dbte-dot[data-s="skipped"]{color:#999;opacity:.7}',
      '.dbte-kv{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;margin:6px 0 0}',
      '.dbte-kv dt{opacity:.65}',
      '.dbte-kv dd{margin:0;word-break:break-word}',
      '.dbte-empty{padding:14px 4px;opacity:.75;text-align:center}',
      '.dbte-error{padding:8px 10px;border-radius:8px;border:1px solid rgba(208,82,82,.45);color:#d05252;margin:6px 0}',
    ].join('')

    /** 拼接看板 API 的绝对地址：同源相对路径，桌面与 Web 两种形态都成立。 */
    function apiUrl(path, params) {
      var base = typeof document === 'undefined' || !document.baseURI ? 'http://localhost/' : document.baseURI
      var url = new URL(API_PREFIX + path, base)
      if (params) {
        for (var key in params) {
          if (!Object.prototype.hasOwnProperty.call(params, key)) continue
          var value = params[key]
          if (value === undefined || value === null || value === '') continue
          url.searchParams.set(key, String(value))
        }
      }
      return url.pathname + url.search
    }

    /** 统一的请求封装：非 2xx 与 {error} 都抛 Error，调用方只处理一种失败。 */
    function requestJson(path, params, body, signal) {
      var init = { headers: { accept: 'application/json' }, signal: signal }
      if (body !== undefined) {
        init.method = 'POST'
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      return fetch(apiUrl(path, params), init).then(function (response) {
        return response.text().then(function (text) {
          var payload
          try {
            payload = JSON.parse(text)
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid response')
          } catch (error) {
            throw new Error('宿主返回了无法读取的响应（' + response.status + '）')
          }
          if (!response.ok || (payload && payload.error)) {
            var message = payload && payload.error && payload.error.message ? payload.error.message : '请求失败（' + response.status + '）'
            var failure = new Error(message)
            failure.code = payload && payload.error ? payload.error.code : undefined
            throw failure
          }
          return payload
        })
      })
    }

    function storedSession() {
      try {
        return window.localStorage ? window.localStorage.getItem(SESSION_STORAGE_KEY) || '' : ''
      } catch (error) {
        return ''
      }
    }

    function rememberSession(sessionId) {
      try {
        if (window.localStorage) window.localStorage.setItem(SESSION_STORAGE_KEY, sessionId)
      } catch (error) {
        /* 隐私模式下写不了就算了，人工输入每次都可用 */
      }
    }

    /**
     * 认出「当前对话的会话 id」。
     *
     * 宿主把插槽参数留空（renderSlot 传 {}），所以依次尝试：插槽 props、
     * 启动清单、地址栏、上次手工输入。全都取不到时返回空串，由面板提示用户
     * 粘贴会话 id——宁可显示空态，也不猜一个别人的会话去查数据。
     */
    function detectSessionId(props) {
      var candidates = []
      if (props) {
        candidates.push(props.sessionId, props.session && props.session.id, props.ctx && props.ctx.session && props.ctx.session.id)
      }
      var boot = typeof window === 'undefined' ? undefined : window.__DSH_BOOT__
      if (boot && typeof boot === 'object') {
        candidates.push(boot.sessionId, boot.activeSessionId, boot.session && boot.session.id)
      }
      if (typeof window !== 'undefined' && window.location) {
        try {
          var search = new URLSearchParams(window.location.search)
          candidates.push(search.get('session'), search.get('sessionId'), search.get('s'))
          if (window.location.hash) {
            var hash = new URLSearchParams(window.location.hash.replace(/^#/, ''))
            candidates.push(hash.get('session'), hash.get('sessionId'))
          }
        } catch (error) {
          /* 地址栏不可解析时继续用后面的来源 */
        }
      }
      candidates.push(storedSession())
      for (var i = 0; i < candidates.length; i++) {
        var value = candidates[i]
        if (typeof value === 'string' && value.length >= 4) return value
      }
      return ''
    }

    var TASK_STATUS_LABELS = { active: '活动中', paused: '已暂停', archived: '已归档' }
    var RUN_STATUS_LABELS = {
      queued: '排队中',
      running: '执行中',
      blocked: '待处理',
      succeeded: '已完成',
      failed: '失败',
      interrupted: '已中断',
      skipped: '已跳过',
    }
    var STEP_STATUS_LABELS = {
      pending: '等待执行',
      running: '正在执行',
      completed: '已完成',
      failed: '失败',
      skipped: '已跳过',
    }

    function statusTone(status) {
      if (status === 'succeeded' || status === 'active') return 'ok'
      if (status === 'failed') return 'bad'
      if (status === 'interrupted') return 'bad'
      if (status === 'blocked') return 'warn'
      if (status === 'running') return 'run'
      if (status === 'paused') return 'warn'
      return 'mute'
    }

    function healthTone(health) {
      if (health === 'finished') return 'ok'
      if (health === 'normal') return 'run'
      if (health === 'timeout' || health === 'suspected_stale') return 'warn'
      if (health === 'interrupted' || health === 'awaiting_confirmation') return 'bad'
      if (health === 'blocked') return 'warn'
      return 'mute'
    }

    function labelOf(map, value) {
      return map[value] === undefined ? String(value) : map[value]
    }

    function shortTime(value) {
      var instant = value ? new Date(value) : null
      return instant && !isNaN(instant.getTime()) ? instant.toLocaleString(undefined, {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      }) : '未记录'
    }

    function timeView(value) {
      return h('time', { dateTime: value || undefined, title: value || undefined }, shortTime(value))
    }

    function activeRun(run) {
      return !!run && !run.queueExpired && (run.status === 'queued' || run.status === 'running')
    }

    function runLabel(run) {
      if (run.queueExpired) return '认领期限已过'
      if (run.awaitingAgent && run.health !== 'timeout' && run.health !== 'suspected_stale') return '等待 Agent 认领'
      if (run.health === 'suspected_stale') return '疑似失联'
      if (run.health === 'timeout') return '已超时'
      if (run.health === 'awaiting_confirmation') return '等待确认'
      return labelOf(RUN_STATUS_LABELS, run.status)
    }

    function pageVisible() {
      return document.visibilityState !== 'hidden'
    }

    /** One request per visible query, with polling driven by its last successful result. */
    function useSnapshot(load, deps, hasActiveRun, reloadToken, beforeUpdate) {
      var scope = JSON.stringify(deps)
      var state = React.useState({ scope: '', phase: 'loading' })
      var snapshot = state[0]
      var setSnapshot = state[1]
      var refresh = React.useRef(null)
      var last = React.useRef(null)

      React.useEffect(function () {
        var cancelled = false
        var inFlight = null
        var timer
        var failures = 0
        var data = last.current?.scope === scope ? last.current.data : undefined
        function schedule() {
          clearTimeout(timer)
          if (!cancelled && pageVisible() && data && hasActiveRun && hasActiveRun(data)) {
            timer = setTimeout(update, Math.min(60000, (data.boardRefreshSeconds ?? 5) * 1000 * Math.pow(2, failures)))
          }
        }
        function update() {
          clearTimeout(timer)
          if (cancelled || inFlight || !pageVisible()) return
          inFlight = new AbortController()
          setSnapshot(function (previous) {
            return { scope: scope, phase: 'loading', data: previous.scope === scope ? previous.data : undefined }
          })
          load(inFlight.signal).then(function (result) {
            if (cancelled) return
            if (beforeUpdate && data) beforeUpdate()
            failures = 0
            data = result
            last.current = { scope: scope, data: result }
            setSnapshot({ scope: scope, phase: 'ready', data: result })
          }).catch(function (error) {
            if (cancelled) return
            failures += 1
            setSnapshot({ scope: scope, phase: 'error', data: data, error: error })
          }).finally(function () {
            inFlight = null
            schedule()
          })
        }
        function visibility() {
          if (pageVisible()) update()
          else clearTimeout(timer)
        }
        refresh.current = update
        window.addEventListener?.('focus', update)
        document.addEventListener?.('visibilitychange', visibility)
        update()
        return function () {
          cancelled = true
          clearTimeout(timer)
          if (inFlight) inFlight.abort()
          refresh.current = null
          window.removeEventListener?.('focus', update)
          document.removeEventListener?.('visibilitychange', visibility)
        }
      }, [scope, reloadToken])

      return [
        snapshot.scope === scope ? snapshot : { phase: 'loading' },
        function () { if (refresh.current) refresh.current() },
      ]
    }

    function readError(snapshot, retry) {
      if (snapshot.phase !== 'error') return null
      return h('div', { className: 'dbte-error', role: 'alert' },
        (snapshot.data ? '更新失败，当前为上次数据。' : '') + snapshot.error.message,
        ' ',
        h('button', { type: 'button', className: 'dbte-btn', onClick: retry }, '重试'))
    }

    function useRunAnnouncements(runs, scope) {
      var previous = React.useRef(null)
      var state = React.useState('')
      React.useEffect(function () {
        if (!runs) return
        var current = Object.fromEntries(runs.map(function (item) {
          return [item.runId, runLabel(item)]
        }))
        var before = previous.current
        previous.current = { scope: scope, values: current }
        if (!before || before.scope !== scope) {
          state[1]('')
          return
        }
        var changes = runs.filter(function (item) {
          return before.values[item.runId] && before.values[item.runId] !== current[item.runId]
        })
        if (changes.length) state[1](changes.map(function (item) {
          return item.title + '：' + current[item.runId]
        }).join('，'))
      }, [scope, runs])
      return state[0]
    }

    var EXAMPLE_TASK = '请在当前会话创建并手动执行一次名为「整理示例待办」的后台测试任务。' +
      '示例输入是「周三前整理会议纪要」和「下周补读一篇资料」。第一步提取两条待办，第二步将待办整理为包含事项与期限的表格。' +
      '两步都必需，请分别上报执行状态和结果，最后提交运行终态并告诉我任务名称。只处理这段文字，输出留在当前对话和任务记录中。'

    function CopyPrompt(props) {
      var result = React.useState('')
      function copy() {
        Promise.resolve().then(function () {
          if (!window.navigator?.clipboard?.writeText) throw new Error('clipboard unavailable')
          return window.navigator.clipboard.writeText(props.text)
        }).then(function () {
          result[1]('copied')
        }).catch(function () {
          result[1]('manual')
        })
      }
      return h('div', null,
        h('button', { type: 'button', className: 'dbte-btn', onClick: copy }, props.label),
        result[0] === 'copied'
          ? h('div', { role: 'status' }, '已复制。粘贴到当前对话并发送，完成后回来看板。')
          : null,
        result[0] === 'manual'
          ? h('textarea', { className: 'dbte-prompt', readOnly: true, 'aria-label': '手动复制指令', value: props.text })
          : null)
    }

    function Bar(props) {
      var percent = typeof props.percent === 'number' ? Math.max(0, Math.min(100, props.percent)) : 0
      return h('div', { className: 'dbte-bar' }, h('i', { style: { width: percent + '%' } }))
    }

    function StepList(props) {
      var steps = props.steps || []
      if (steps.length === 0) return h('div', { className: 'dbte-empty', role: 'status' }, '没有步骤记录。')
      return h(
        'ul',
        { className: 'dbte-steps' },
        steps.map(function (step) {
          var children = [
            h('span', { className: 'dbte-dot', 'data-s': step.status, key: 'dot' }),
            h(
              'div',
              { key: 'body', style: { minWidth: 0 } },
              h(
                'div',
                null,
                step.order + '. ' + step.title,
                h('span', { className: 'dbte-meta' }, ' · ' + labelOf(STEP_STATUS_LABELS, step.status)),
                step.required === false ? h('span', { className: 'dbte-meta' }, ' · 可选') : null,
              ),
              step.startedAt || step.finishedAt
                ? h('div', { className: 'dbte-meta' }, shortTime(step.startedAt) + ' → ' + shortTime(step.finishedAt))
                : null,
              step.summary ? h('div', { className: 'dbte-note' }, step.summary) : null,
              step.error && step.error.message
                ? h('div', { className: 'dbte-note', 'data-kind': 'error' }, '失败原因：' + step.error.message)
                : null,
              step.failureCategory ? h('div', { className: 'dbte-meta' }, '类别：' + step.failureCategory) : null,
              step.carryOverFromRunId
                ? h('div', { className: 'dbte-meta' }, '结转自 ' + step.carryOverFromRunId)
                : null,
            ),
          ]
          return h('li', { key: step.stepId }, children)
        }),
      )
    }

    function dispatchLabel(status) {
      return ({
        accepted: '已投递，等待 Agent 认领',
        pending: '已创建，等待投递',
        rejected: '宿主拒绝投递，运行已保留',
        unknown: '投递结果待核验。请先检查原对话，再决定是否人工继续。',
        unavailable: '请复制指令，回到原对话继续执行',
      })[status] || ''
    }

    function elapsedMs(ms) {
      return typeof ms === 'number' ? Math.floor(ms / 1000) + ' 秒' : '未知'
    }

    function LivenessReview(props) {
      var confirmation = React.useState(false)
      var selected = React.useState('unconfirmed')
      var busy = React.useState(false)
      var feedback = React.useState('')
      var busyRef = React.useRef(false)
      var request = React.useRef(null)
      var run = props.run
      var preview = props.preview

      function submit(event) {
        event.preventDefault()
        if (busyRef.current || (selected[0] === 'executor_stopped' && !confirmation[0])) return
        if (request.current?.decision !== selected[0]) request.current = { decision: selected[0], id: newRecoveryRequestId() }
        busyRef.current = true
        busy[1](true)
        feedback[1]('')
        requestJson('/action', undefined, {
          action: 'verify-run-liveness', session: props.session, taskId: run.taskId, runId: run.runId,
          decision: selected[0], confirmed: confirmation[0], requestId: request.current.id,
          expectedGeneration: preview.expectedGeneration, previewVersion: preview.previewVersion,
        }).then(function (result) {
          props.onResult(result.requiresRecoveryReview ? '已中断。请查看恢复计划并核对步骤副作用。' : '已记录核验结果。')
        }).catch(function (error) {
          feedback[1](error.message)
          if (error.code === 'TASK_LIVENESS_CHANGED') props.onResult(error.message)
        }).finally(function () { busyRef.current = false; busy[1](false) })
      }

      return h('form', { onSubmit: submit, 'aria-label': '核验执行状态', className: 'dbte-recovery-plan' },
        h('h4', null, '核验执行状态'),
        h('p', null, run.title, ' · ', run.runId, ' · 最后活动 ', timeView(run.lastHeartbeatAt ?? run.updatedAt)),
        props.step ? h('p', null, '当前步骤：', props.step.title) : null,
        h('p', null, (run.healthReasons ?? []).join(' ')),
        h('label', null, '核验结果 ', h('select', { value: selected[0], disabled: busy[0],
          onChange: function (event) { selected[1](event.target.value); confirmation[1](false) } },
          h('option', { value: 'unconfirmed' }, '无法确认'),
          h('option', { value: 'executor_running' }, '仍在运行'),
          h('option', { value: 'executor_stopped' }, '已确认停止'))),
        selected[0] === 'executor_stopped' ? h('label', null,
          h('input', { type: 'checkbox', checked: confirmation[0], disabled: busy[0],
            onChange: function (event) { confirmation[1](event.target.checked) } }),
          '我已确认执行方停止，并了解已执行的步骤可能产生副作用。') : null,
        feedback[0] ? h('p', { role: 'alert' }, feedback[0]) : null,
        h('div', { className: 'dbte-head' },
          h('button', { type: 'button', className: 'dbte-btn', onClick: props.onClose }, '返回运行详情'),
          h('button', { type: 'submit', className: 'dbte-btn',
            disabled: busy[0] || (selected[0] === 'executor_stopped' && !confirmation[0]) }, '保存核验'))
      )
    }

    function RunView(props) {
      var session = props.session
      var runId = props.runId
      var loaded = useSnapshot(
        function (signal) {
          return requestJson('/run', { session: session, runId: runId }, undefined, signal)
        },
        [session, runId],
        function (data) { return activeRun(data.run) },
        props.reloadToken,
      )
      var snapshot = loaded[0]
      var data = snapshot.data
      var reviewing = React.useState(false)
      var reviewingDelivery = React.useState(false)
      var verifying = React.useState(false)
      var verificationResult = React.useState('')
      var announcement = useRunAnnouncements(data && [data.run], session + '/' + runId)
      var error = readError(snapshot, loaded[1])
      if (!data) return h('div', null,
        h('button', { type: 'button', className: 'dbte-btn', onClick: props.onBack }, '返回'),
        error || h('div', { className: 'dbte-empty', role: 'status' }, '读取运行详情…'))
      var run = data.run
      var preview = data.resumePreview
      var step = data.steps.find(function (item) { return item.stepId === run.currentStepId })
      if (verifying[0] && data.livenessPreview) {
        return h(LivenessReview, { key: data.livenessPreview.previewVersion, run: run, step: step, session: session,
          preview: data.livenessPreview, onClose: function () { verifying[1](false) },
          onResult: function (message) { verificationResult[1](message); verifying[1](false); loaded[1]() } })
      }
      if (reviewing[0] && preview) {
        return h('div', null, error, h(RecoveryPlan, {
          key: preview.previewVersion,
          session: session,
          preview: preview,
          run: run,
          busy: props.busy,
          onBack: function () { reviewing[1](false) },
          onSubmit: props.onResumeRun,
        }))
      }

      return h(
        'div',
        null,
        error,
        h('div', { role: 'status' }, verificationResult[0] || announcement),
        h(
          'div',
          { className: 'dbte-head' },
          h('button', { className: 'dbte-btn', onClick: props.onBack }, '返回'),
          h('h4', null, '运行详情'),
          h('span', { className: 'dbte-tag', 'data-tone': healthTone(run.health) }, runLabel(run)),
          h('span', { className: 'dbte-spacer' }),
          h('button', { type: 'button', className: 'dbte-btn', onClick: loaded[1] }, '刷新'),
          preview
            ? h(
                'button',
                {
                  className: 'dbte-btn',
                  disabled: props.busy,
                  onClick: function () {
                    reviewing[1](true)
                  },
                },
                '查看恢复计划',
              )
            : null,
        ),
        data.livenessPreview ? h('button', { type: 'button', className: 'dbte-btn',
          onClick: function () { verifying[1](true) } }, '核验执行状态') : null,
        run.interruptionRepairPending ? h('p', { role: 'status' }, '中断已保存，步骤与索引待修复。') : null,
        props.attention?.canAcknowledge ? h('button', {
          type: 'button', className: 'dbte-btn', disabled: props.busy,
          onClick: function () { props.onAcknowledge(props.attention) },
        }, '标记已处理') : null,
        h('div', { className: 'dbte-id' }, run.runId),
        h(
          'div',
          { className: 'dbte-meta' },
          runLabel(run) +
            ' · ' +
            run.requiredCompleted +
            '/' +
            run.requiredTotal +
            ' 必需步骤 · 触发：' +
            (run.triggerType === 'schedule' ? '定时' : '手动'),
        ),
        h(Bar, { percent: run.progress }),
        step ? h('div', { className: 'dbte-meta' }, '当前步骤：' + step.order + ' · ' + step.title) : null,
        run.healthReasons && run.healthReasons[0] ? h('div', { className: 'dbte-note' }, run.healthReasons[0]) : null,
        run.awaitingAgent && run.dispatch ? h('div', { className: 'dbte-note' }, dispatchLabel(run.dispatch.status)) : null,
        run.awaitingAgent && run.dispatch?.manualPrompt ? h(CopyPrompt, {
          label: '复制继续执行指令',
          text: run.dispatch.manualPrompt,
        }) : null,
        run.awaitingAgent && run.dispatch?.canRetry ? (reviewingDelivery[0]
          ? h('div', null, h('span', null, '确认继续投递这条运行。'),
            h('button', { type: 'button', className: 'dbte-btn', disabled: props.busy, onClick: function () {
              reviewingDelivery[1](false)
              props.onDispatch(run)
            } }, '确认继续投递'))
          : h('button', { type: 'button', className: 'dbte-btn', disabled: props.busy,
            onClick: function () { reviewingDelivery[1](true) } }, '继续投递')) : null,
        run.awaitingAgent ? h('button', { type: 'button', className: 'dbte-btn', disabled: props.busy,
          onClick: function () { props.onCancelQueued(run) } }, '放弃待认领运行') : null,
        run.needsUserConfirmation
          ? h(
              'div',
              { className: 'dbte-note', 'data-kind': 'error' },
              '恢复会重跑可能已产生外部副作用的步骤，需要人工确认后才会执行。',
            )
          : null,
        run.failureCategory || (run.error && run.error.message)
          ? h(
              'div',
              { className: 'dbte-note', 'data-kind': 'error' },
              (run.failureCategory ? '失败类别：' + run.failureCategory + '；' : '') +
                (run.error && run.error.message ? run.error.message : ''),
            )
          : null,
        h(
          'dl',
          { className: 'dbte-kv' },
          h('dt', null, '创建'),
          h('dd', null, timeView(run.startedAt)),
          h('dt', null, '认领'),
          h('dd', null, run.claimedAt ? timeView(run.claimedAt) : '未知'),
          h('dt', null, '等待时间'),
          h('dd', null, elapsedMs(run.queueWaitMs)),
          h('dt', null, '执行耗时'),
          h('dd', null, elapsedMs(run.executionMs)),
          h('dt', null, '最近心跳'),
          h('dd', null, timeView(run.lastHeartbeatAt)),
          h('dt', null, '状态更新'),
          h('dd', null, timeView(run.updatedAt)),
          h('dt', null, '租约到期'),
          h('dd', null, timeView(run.leaseExpiresAt)),
          h('dt', null, '结束'),
          h('dd', null, timeView(run.finishedAt)),
          data.recovery
            ? h('dt', null, '恢复确认')
            : null,
          data.recovery
            ? h(
                'dd',
                null,
                '来自 ' + data.recovery.sourceRunId + '，确认于 ' + shortTime(data.recovery.confirmedAt),
              )
            : null,
          run.resumesRunId ? h('dt', null, '恢复自') : null,
          run.resumesRunId ? h('dd', null, h('button', {
            type: 'button', className: 'dbte-btn',
            onClick: function () { props.onOpenRun(run.resumesRunId) },
          }, '查看原运行 ' + run.resumesRunId)) : null,
        ),
        run.summary ? h('div', { className: 'dbte-note' }, '结果摘要：' + run.summary) : null,
        h(RunArtifacts, { items: data.artifacts }),
        h('div', { className: 'dbte-head', style: { marginTop: '10px' } }, h('h4', null, '步骤时间线')),
        h(StepList, { steps: data.steps }),
      )
    }

    function RunArtifacts(props) {
      var items = Array.isArray(props.items) ? props.items : []
      return h('section', { 'aria-label': '产出' },
        h('h4', null, '产出'),
        items.length === 0 ? h('p', { className: 'dbte-meta' }, '本次未记录产出。')
          : h('ul', { className: 'dbte-steps' }, items.map(function (item, index) {
            var link = item.kind === 'https_url' && /^https:\/\//i.test(item.ref)
            return h('li', { key: item.kind + ':' + index }, h('div', null,
              link ? h('a', { href: item.ref, target: '_blank', rel: 'noopener noreferrer', referrerPolicy: 'no-referrer' }, item.label)
                : h('strong', null, item.label),
              h('span', { className: 'dbte-meta' }, link ? ' · 链接' : ' · 宿主文件'),
              h(CopyPrompt, { label: '复制引用', text: item.ref })))
          })))
    }

    function ScheduleDetails(props) {
      var schedule = props.schedule
      var confirmation = React.useState(false)
      var submitting = React.useRef(false)
      var request = React.useRef(null)
      var busy = React.useState(false)
      var error = React.useState('')
      var test = schedule.latestTest
      var tracking = test && Date.parse(test.trackUntil) > Date.now()
      var active = test && (test.requestStatus === 'requesting' || activeRun(test.run))
      var needsReview = test && !test.run && test.requestStatus !== 'rejected' && !tracking
      var canStart = schedule.canTest && !active && (!tracking || test.requestStatus === 'rejected' || test.run)
      var previousId = needsReview ? test.testId : undefined
      var key = ['dbte-schedule-test', props.session, props.task.taskId, schedule.scheduleId, previousId || ''].join(':')
      var labels = {
        requesting: '正在请求宿主', accepted: '已请求宿主试触发', pending: '宿主已有投递等待处理',
        rejected: '宿主拒绝试触发', uncertain: '请求结果待核验',
      }

      function submit() {
        if (submitting.current || !canStart) return
        var requestId = savedRecoveryRequest(key) || (request.current?.key === key ? request.current.id : newRecoveryRequestId())
        request.current = { key: key, id: requestId }
        saveRecoveryRequest(key, requestId)
        submitting.current = true
        busy[1](true)
        error[1]('')
        requestJson('/action', undefined, {
          action: 'schedule-test', session: props.session, taskId: props.task.taskId,
          scheduleId: schedule.scheduleId, expectedRevision: props.task.revision,
          requestId: requestId, previousTestId: previousId, confirmed: true,
        }).then(function (result) {
          if (result.requestStatus !== 'requesting') {
            saveRecoveryRequest(key, undefined)
            request.current = null
          }
          confirmation[1](false)
          props.refresh()
        }).catch(function (failure) {
          error[1](failure.message)
          if (failure.code === 'TASK_REVISION_CONFLICT') {
            saveRecoveryRequest(key, undefined)
            request.current = null
            confirmation[1](false)
            props.refresh()
          }
        }).finally(function () { submitting.current = false; busy[1](false) })
      }

      var nextLabel = schedule.state === 'paused' || schedule.hostStatus === 'paused' ? '已暂停'
        : schedule.pastDue ? '计划时间已过'
        : schedule.nextRunAt ? (schedule.nextRunSource === 'host' ? '宿主计划时间 ' : '预计时间 ') + shortTime(schedule.nextRunAt)
        : '暂无法取得下次时间'
      return h('section', { 'aria-label': '定时' },
        h('div', { className: 'dbte-head' }, h('h4', null, '定时'), h('span', { className: 'dbte-spacer' }),
          h('button', { type: 'button', className: 'dbte-btn', disabled: !canStart || busy[0],
            onClick: function () { confirmation[1](true) } }, '试触发一次')),
        h('p', null, '规则' + labelOf({ active: '已启用', paused: '已暂停', unlinked: '已解除' }, schedule.state) + ' · ' + nextLabel),
        !schedule.canTest ? h('p', { className: 'dbte-meta' }, schedule.hostStatus === 'unavailable'
          ? '宿主未提供 Schedule 服务' : schedule.hostStatus === 'unverified' ? '无法核验宿主规则'
            : '请在 DSH 原生定时中核对启用状态和目标会话。') : null,
        schedule.latestDelivery ? h('p', null,
          '最近投递 · ' + shortTime(schedule.latestDelivery.deliveredAt) + ' · ',
          schedule.latestDelivery.run ? h('button', { type: 'button', className: 'dbte-btn',
            onClick: function () { props.onOpenRun(schedule.latestDelivery.run.runId) } }, runLabel(schedule.latestDelivery.run))
            : '已投递，尚未观察到认领')
          : h('p', { className: 'dbte-meta' }, '最近投递未核验'),
        schedule.latestScheduledRun ? h('div', null,
          '最近定时运行 · ' + runLabel(schedule.latestScheduledRun) + ' · ' + shortTime(schedule.latestScheduledRun.startedAt),
          !schedule.latestScheduledRun.occurrenceVerified ? ' · 触发未核验' : '',
          h('button', { type: 'button', className: 'dbte-btn',
            onClick: function () { props.onOpenRun(schedule.latestScheduledRun.runId) } }, '查看定时运行')) : '尚无定时运行记录',
        test ? h('p', { role: 'status' }, labels[test.requestStatus],
          test.deliveredAt ? ' · 宿主已投递' : '',
          test.run ? h('button', { type: 'button', className: 'dbte-btn',
            onClick: function () { props.onOpenRun(test.run.runId) } }, '本次运行 · ' + runLabel(test.run))
            : !tracking ? ' · 暂未观察到运行，可刷新或核对 DSH 原生定时' : '',
          test.requestStatus === 'accepted' && !test.canCorrelate ? ' · 当前宿主无法关联本次请求' : '') : null,
        error[0] ? h('p', { role: 'alert' }, error[0]) : null,
        confirmation[0] ? h('div', { className: 'dbte-note' },
          h('p', null, '将在会话 ' + props.session + ' 实际执行「' + props.task.title + '」的步骤（版本 ' + props.task.revision + '）。'),
          needsReview ? h('p', null, '请先在原生定时中核对前次请求，前次可能仍会运行。') : null,
          h('button', { type: 'button', className: 'dbte-btn', disabled: busy[0], onClick: function () { confirmation[1](false) } }, '返回'),
          h('button', { type: 'button', className: 'dbte-btn', disabled: !canStart || busy[0], onClick: submit },
            needsReview ? '已核对，确认试触发' : '确认试触发')) : null)
    }

    function ScheduleReconcile(props) {
      var confirming = React.useState(false)
      var busy = React.useState(false)
      var message = React.useState('')
      var submitting = React.useRef(false)
      async function submit() {
        if (submitting.current) return
        submitting.current = true
        busy[1](true)
        message[1]('')
        try {
          var result = await requestJson('/action', undefined, {
            action: 'reconcile-schedule-op', session: props.session, taskId: props.task.taskId,
            operationId: props.operationId, expectedRevision: props.task.revision, confirmed: true,
          })
          message[1](result.note || '对账已完成')
          confirming[1](false)
          props.refresh()
        } catch (error) {
          message[1](error.message)
        } finally {
          submitting.current = false
          busy[1](false)
        }
      }
      return h('div', null,
        confirming[0] ? h('div', null,
          h('span', null, '请先在 DSH 原生定时中核对任务、会话与规则时间。'),
          h('button', { type: 'button', className: 'dbte-btn', disabled: busy[0], onClick: submit }, '确认对账'),
          h('button', { type: 'button', className: 'dbte-btn', disabled: busy[0], onClick: function () { confirming[1](false) } }, '取消'))
          : h('button', { type: 'button', className: 'dbte-btn', disabled: props.busy,
            onClick: function () { confirming[1](true) } }, '重新对账'),
        message[0] ? h('span', { role: 'status' }, message[0]) : null)
    }

    function TaskDetail(props) {
      var session = props.session
      var taskId = props.taskId
      var loaded = useSnapshot(
        function (signal) {
          return requestJson('/task', { session: session, taskId: taskId }, undefined, signal)
        },
        [session, taskId],
        function (data) {
          var test = data.schedule?.latestTest
          return data.runs.some(activeRun) || Boolean(test && !test.run && test.requestStatus !== 'rejected'
            && Date.parse(test.trackUntil) > Date.now())
        },
        props.reloadToken,
      )
      var snapshot = loaded[0]
      var error = readError(snapshot, loaded[1])
      var data = snapshot.data
      if (!data) return h('div', null,
        h('button', { type: 'button', className: 'dbte-btn', onClick: props.onBack }, '返回'),
        error || h('div', { className: 'dbte-empty', role: 'status' }, '读取任务详情…'))

      var task = data.task
      var latest = data.runs && data.runs.length > 0 ? data.runs[0] : null

      var actions = []
      if (task.status === 'active') {
        actions.push(h('button', { type: 'button', key: 'execute', className: 'dbte-btn',
          disabled: props.busy, onClick: function () { props.onStartRun(task) } }, '立即执行'))
      }
      if (task.status !== 'archived') {
        actions.push(
          h(
            'button',
            {
              key: 'toggle',
              className: 'dbte-btn',
              disabled: props.busy,
              onClick: function () {
                props.onAction(task, task.status === 'active' ? 'pause' : 'resume')
              },
            },
            task.status === 'active' ? '暂停' : '恢复',
          ),
        )
        actions.push(
          h(
            'button',
            {
              key: 'archive',
              className: 'dbte-btn',
              disabled: props.busy,
              onClick: function () {
                props.onAction(task, 'archive')
              },
            },
            '归档',
          ),
        )
      }

      return h(
        'div',
        null,
        error,
        h(
          'div',
          { className: 'dbte-head' },
          h('button', { className: 'dbte-btn', onClick: props.onBack }, '返回'),
          h('h4', null, task.title),
          h(
            'span',
            { className: 'dbte-tag', 'data-tone': statusTone(task.status) },
            labelOf(TASK_STATUS_LABELS, task.status),
          ),
          h('span', { className: 'dbte-spacer' }),
          h('button', { type: 'button', className: 'dbte-btn', onClick: loaded[1] }, '刷新'),
          actions,
        ),
        h('div', { className: 'dbte-id' }, task.taskId + ' · revision ' + task.revision),
        task.description ? h('div', { className: 'dbte-note' }, task.description) : null,
        h(
          'dl',
          { className: 'dbte-kv' },
          h('dt', null, '更新于'),
          h('dd', null, shortTime(task.updatedAt)),
          h('dt', null, '步骤'),
          h('dd', null, String(task.steps.length)),
        ),
        data.latestSuccessfulRun ? h('section', { 'aria-label': '最近一次成功' },
          h('div', { className: 'dbte-head' }, h('h4', null, '最近一次成功'), timeView(data.latestSuccessfulRun.finishedAt),
            h('button', { type: 'button', className: 'dbte-btn',
              onClick: function () { props.onOpenRun(data.latestSuccessfulRun.runId) } }, '查看成功运行')),
          data.latestSuccessfulRun.summary ? h('p', null, data.latestSuccessfulRun.summary) : null,
          h(RunArtifacts, { items: data.latestSuccessfulRun.artifacts })) : null,
        data.schedule ? h(ScheduleDetails, { key: data.schedule.scheduleId, schedule: data.schedule,
          task: task, session: session, refresh: props.onChanged, onOpenRun: props.onOpenRun }) : h('p', null, '未关联定时'),
        h(
          'ul',
          { className: 'dbte-steps' },
          task.steps.map(function (step) {
            return h(
              'li',
              { key: step.stepId },
              h('span', { className: 'dbte-dot' }),
              h(
                'div',
                null,
                step.order + '. ' + step.title,
                step.required === false ? h('span', { className: 'dbte-meta' }, ' · 可选') : null,
                step.retryPolicy ? h('span', { className: 'dbte-meta' }, ' · 恢复策略 ' + step.retryPolicy) : null,
              ),
            )
          }),
        ),
        data.operations && data.operations.length > 0
          ? h(
              'div',
              null,
              h('div', { className: 'dbte-head', style: { marginTop: '10px' } }, h('h4', null, '定时操作记录')),
              data.operations.map(function (op) {
                return h(
                  'div',
                  { className: 'dbte-row', key: op.operationId },
                  h('span', { className: 'dbte-tag', 'data-tone': op.status === 'succeeded' ? 'ok' : op.status === 'failed' ? 'bad' : 'warn' }, op.status),
                  h('span', null, op.action),
                  op.lastError
                    ? h('span', { className: 'dbte-meta', title: [op.operationId, op.scheduleId].filter(Boolean).join(' · ') }, op.lastError)
                    : null,
                  h('span', { className: 'dbte-spacer' }),
                  h('span', { className: 'dbte-meta' }, shortTime(op.updatedAt)),
                  op.status === 'failed_needs_user' || op.status === 'reconciling'
                    ? h(ScheduleReconcile, { session: session, task: task, operationId: op.operationId,
                      busy: props.busy, refresh: props.onChanged })
                    : null,
                )
              }),
            )
          : null,
        h('div', { className: 'dbte-head', style: { marginTop: '10px' } }, h('h4', null, '最近运行')),
        data.runs.length === 0
          ? h('div', { className: 'dbte-empty', role: 'status' }, '还没有运行记录。')
          : data.runs.map(function (run) {
              return h(
                'div',
                {
                  className: 'dbte-row',
                  key: run.runId,
                  'data-clickable': 'true',
                  onClick: function () {
                    props.onOpenRun(run.runId)
                  },
                },
                h('span', { className: 'dbte-tag', 'data-tone': statusTone(run.status) }, labelOf(RUN_STATUS_LABELS, run.status)),
                h('span', { className: 'dbte-title' }, run.runId),
                h('span', { className: 'dbte-meta' }, shortTime(run.startedAt)),
                h('span', { className: 'dbte-meta' }, run.requiredCompleted + '/' + run.requiredTotal),
              )
            }),
        latest && latest.needsUserConfirmation
          ? h('div', { className: 'dbte-note', 'data-kind': 'error' }, '最近一次运行需要人工确认才能恢复。')
          : null,
      )
    }

    function taskGroup(row) {
      var run = row.lastRun
      if (!run) return 'rest'
      if (['failed', 'interrupted', 'blocked'].includes(run.status)
        || ['awaiting_confirmation', 'timeout', 'suspected_stale'].includes(run.health)) return 'attention'
      return activeRun(run) ? 'active' : 'rest'
    }

    async function loadTaskPages(session, status, query, count, signal) {
      var rows = new Map()
      var cursor
      for (var i = 0; i < count; i++) {
        var page = await requestJson('/tasks', {
          session: session, status: status, query: query, limit: 50, cursor: cursor,
        }, undefined, signal)
        page.items.forEach(function (row) { if (!rows.has(row.taskId)) rows.set(row.taskId, row) })
        cursor = page.nextCursor
        if (!cursor) break
      }
      return { items: Array.from(rows.values()), nextCursor: cursor, boardRefreshSeconds: page?.boardRefreshSeconds }
    }

    function AttentionList(props) {
      var pages = props.pages[0]
      var list = React.useRef(null)
      var restore = React.useRef(null)
      var loaded = useSnapshot(async function (signal) {
        var cursor
        var data
        var items = new Map()
        for (var page = 0; page < pages; page += 1) {
          data = await requestJson('/attention', { session: props.session, cursor: cursor }, undefined, signal)
          data.items.forEach(function (item) { items.set(item.runId, item) })
          cursor = data.nextCursor
          if (!cursor) break
        }
        return { ...data, items: Array.from(items.values()) }
      }, [props.session, 'attention'], function (data) { return data.hasActiveRuns },
      props.reloadToken + '/' + pages, function () {
        var node = list.current
        var body = node?.closest('.dbte-board-body')
        restore.current = { body: body, top: body?.scrollTop, focus: node?.contains(document.activeElement)
          ? document.activeElement.dataset.attentionId : undefined }
      })
      var snapshot = loaded[0]
      var data = snapshot.data
      React.useEffect(function () {
        var saved = restore.current
        restore.current = null
        if (!saved) return
        if (saved.body && saved.top !== undefined) saved.body.scrollTop = saved.top
        if (saved.focus) {
          var item = Array.from(list.current?.querySelectorAll('[data-attention-id]') ?? [])
            .find(function (button) { return button.dataset.attentionId === saved.focus })
          item?.focus({ preventScroll: true })
        }
      }, [data])
      var reason = { blocked: '等待输入', confirmation: '需要人工确认', timeout: '已超时',
        suspected_stale: '疑似失联', failed: '失败', interrupted: '已中断' }
      var action = { 'view-recovery': '查看等待认领的恢复运行', 'review-recovery': '查看等待事项或恢复计划', 'view-run': '查看运行' }
      return h('section', { ref: list, 'aria-label': '待处理运行' },
        h('div', { className: 'dbte-head' }, h('h4', null, '待处理运行' + (data ? '（' + data.total + '）' : '')),
          h('button', { type: 'button', className: 'dbte-btn', onClick: loaded[1] }, '刷新')),
        readError(snapshot, loaded[1]),
        data ? data.items.length ? h('ul', { className: 'dbte-steps' }, data.items.map(function (item) {
          return h('li', { key: item.runId }, h('div', null,
            h('strong', null, item.title), ' · ' + reason[item.reason] + ' · ', timeView(item.enteredAt),
            item.detail ? h('p', { className: 'dbte-meta' }, item.detail) : null,
            h('button', { type: 'button', className: 'dbte-btn', 'data-attention-id': item.runId,
              onClick: function () { props.onOpenRun(item, item.recoveryRunId || item.runId) } }, action[item.primaryAction]),
            item.recoveryRunId ? h('button', { type: 'button', className: 'dbte-btn',
              onClick: function () { props.onOpenRun(item, item.runId) } }, '查看原运行') : null))
        })) : h('p', { role: 'status' }, '当前会话没有待处理运行。')
          : snapshot.phase === 'loading' ? h('p', { role: 'status' }, '读取待处理运行…') : null,
        data?.nextCursor ? h('button', { type: 'button', className: 'dbte-btn', disabled: snapshot.phase === 'loading',
          onClick: function () { props.pages[1](pages + 1) } }, '加载更多') : null)
    }

    function TaskList(props) {
      var session = props.session
      var filter = props.filter
      var current = filter[0]
      var setFilter = filter[1]
      var listRef = React.useRef(null)
      var restore = React.useRef(null)
      var loaded = useSnapshot(
        function (signal) {
          return loadTaskPages(session, current.status, current.query.trim(), current.pages, signal)
        },
        [session, current.status, current.query.trim()],
        function (data) { return data.items.some(function (row) { return activeRun(row.lastRun) }) },
        props.reloadToken + '/' + current.pages,
        function () {
          var list = listRef.current
          if (!list) return
          var body = list.closest('.dbte-board-body')
          var focused = document.activeElement
          restore.current = {
            body: body,
            scrollTop: body?.scrollTop,
            taskId: list.contains(focused) ? focused.dataset.taskId : undefined,
          }
        },
      )
      var snapshot = loaded[0]
      var data = snapshot.data
      var error = readError(snapshot, loaded[1])
      var announcement = useRunAnnouncements(data && data.items.filter(function (row) { return row.lastRun }).map(function (row) {
        return { ...row.lastRun, title: row.title }
      }), session + '/' + current.status + '/' + current.query.trim())

      React.useEffect(function () {
        var saved = restore.current
        restore.current = null
        if (!saved) return
        if (saved.body) saved.body.scrollTop = saved.scrollTop
        if (saved.taskId && document.activeElement === document.body) {
          var row = Array.from(listRef.current?.querySelectorAll('[data-task-id]') || []).find(function (candidate) {
            return candidate.dataset.taskId === saved.taskId
          })
          row?.focus({ preventScroll: true })
        }
      }, [data])

      function clearFilter() { setFilter({ status: '', query: '', pages: 1 }) }

      function taskRow(row) {
        var run = row.lastRun
        var time = run?.updatedAt || row.updatedAt
        var meta = [row.trigger === 'schedule' ? '定时' : '手动']
        if (row.schedule?.nextRunAt) meta.push('预计 ' + shortTime(row.schedule.nextRunAt))
        if (row.schedule?.latestScheduledRun) meta.push('上次定时 ' + runLabel(row.schedule.latestScheduledRun))
        if (row.latestSuccessfulRun?.finishedAt) meta.push('最近成功 ' + shortTime(row.latestSuccessfulRun.finishedAt)
          + ' · ' + row.latestSuccessfulRun.artifactCount + ' 项产出')
        if (activeRun(run) && run.currentStepTitle) meta.push(run.currentStepTitle)
        if (activeRun(run) && typeof run.requiredTotal === 'number') {
          meta.push(run.requiredCompleted + '/' + run.requiredTotal + ' 必需步骤')
        }
        var open = h('button', {
          type: 'button', className: 'dbte-task-row', key: row.taskId, 'data-clickable': 'true', 'data-task-id': row.taskId,
          onClick: function () { props.onOpenTask(row.taskId) },
        },
        h('span', null,
          h('span', { className: 'dbte-task-name', title: row.title }, row.title),
          h('span', { className: 'dbte-task-meta' }, meta.join(' · ') + ' · ', timeView(time))),
        h('span', { className: 'dbte-task-status' },
          h('span', { className: 'dbte-tag', 'data-tone': statusTone(row.status), title: '任务模板状态' },
            labelOf(TASK_STATUS_LABELS, row.status)),
          h('span', { className: 'dbte-tag', title: '最近运行状态',
            'data-tone': !run ? 'mute' : taskGroup(row) === 'attention' ? 'warn' : statusTone(run.status),
          }, run ? runLabel(run) : '未运行')))
        return h('div', { key: row.taskId, style: { display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto', alignItems: 'center', gap: '8px' } }, open,
          row.status === 'active' ? h('button', { type: 'button', className: 'dbte-btn',
            disabled: props.busy, 'aria-label': '立即执行 ' + row.title,
            onClick: function () { props.onStartRun(row) } }, '立即执行') : null)
      }

      var rows
      if (!data) {
        rows = error ? null : h('div', { className: 'dbte-list-message', role: 'status' }, '读取任务列表…')
      } else if (data.items.length === 0 && !error) {
        var filtered = Boolean(current.status || current.query.trim())
        rows = h('div', { className: 'dbte-list-message' },
          h('strong', null, filtered ? '没有匹配的任务' : '还没有任务'),
          filtered
            ? h('div', null, h('button', { type: 'button', className: 'dbte-btn', onClick: clearFilter }, '清除筛选'))
            : h(CopyPrompt, { label: '复制示例指令', text: EXAMPLE_TASK }))
      } else {
        var grouped = { attention: [], active: [], rest: [] }
        data.items.forEach(function (row) { grouped[taskGroup(row)].push(taskRow(row)) })
        var groups = []
        ;[['attention', '最近运行异常'], ['active', '执行中'], ['rest', '其他任务']].forEach(function (group) {
          if (grouped[group[0]].length === 0) return
          groups.push(h('h3', { className: 'dbte-list-group', key: group[0] }, group[1]))
          groups.push.apply(groups, grouped[group[0]])
        })
        rows = h('div', { className: 'dbte-task-list', ref: listRef }, groups)
      }

      return h('div', null,
        h('div', { className: 'dbte-toolbar' },
          h('input', {
            type: 'search', className: 'dbte-input', 'aria-label': '按名称搜索任务', placeholder: '按名称搜索',
            value: current.query,
            onChange: function (event) {
              setFilter({ status: current.status, query: event.target.value, pages: 1 })
            },
          }),
          h('select', {
            className: 'dbte-select', 'aria-label': '按任务状态筛选', value: current.status,
            onChange: function (event) {
              setFilter({ status: event.target.value, query: current.query, pages: 1 })
            },
          },
          h('option', { value: '' }, '全部状态'),
          h('option', { value: 'active' }, '活动中'),
          h('option', { value: 'paused' }, '已暂停'),
          h('option', { value: 'archived' }, '已归档')),
          h('button', { type: 'button', className: 'dbte-btn', onClick: loaded[1] }, '刷新')),
        error,
        h('div', { role: 'status' }, announcement),
        rows,
        data?.nextCursor ? h('button', {
          type: 'button',
          className: 'dbte-btn',
          disabled: snapshot.phase === 'loading',
          onClick: function () { setFilter({ status: current.status, query: current.query, pages: current.pages + 1 }) },
        }, '加载更多') : null)
    }

    /** 拿不到会话时的人工入口：粘贴一次，之后记在本地。 */
    function SessionPrompt(props) {
      var draft = React.useState('')
      var onChange = draft[1]
      return h(
        'div',
        null,
        h('div', { className: 'dbte-list-message' }, '无法自动识别当前会话。请粘贴会话 ID 后继续。'),
        h(
          'div',
          { className: 'dbte-session-form' },
          h('input', {
            className: 'dbte-input',
            'aria-label': '会话 ID',
            placeholder: 'sess_…',
            value: draft[0],
            onChange: function (event) {
              onChange(event.target.value)
            },
          }),
          h(
            'button',
            {
              className: 'dbte-btn',
              disabled: draft[0].trim().length < 4,
              onClick: function () {
                props.onSession(draft[0].trim())
              },
            },
            '使用',
          ),
        ),
        h('div', { className: 'dbte-note' }, '只会读取该会话自己的任务；看板不提供会话列表。'),
      )
    }

    function recoveryRequestKey(session, run, preview) {
      return SESSION_STORAGE_KEY + ':resume:' + session + ':' + run.runId + ':' + preview.previewVersion
    }

    function savedRecoveryRequest(key) {
      try { return window.sessionStorage?.getItem(key) } catch (error) { return undefined }
    }

    function saveRecoveryRequest(key, requestId) {
      try {
        if (requestId) window.sessionStorage?.setItem(key, requestId)
        else window.sessionStorage?.removeItem(key)
      } catch (error) { /* storage is optional */ }
    }

    function newRecoveryRequestId() {
      return Array.from(window.crypto.getRandomValues(new Uint8Array(16)), function (byte) {
        return byte.toString(16).padStart(2, '0')
      }).join('')
    }

    function RecoveryPlan(props) {
      var confirmed = React.useState(false)
      var plan = props.preview
      var run = props.run
      var carried = new Set(plan.carriedSteps.map(function (step) { return step.stepId }))
      var risky = new Set(plan.riskyStepIds)
      var pending = plan.pendingSteps[0]
      var steps = plan.carriedSteps.concat(plan.pendingSteps).sort(function (a, b) { return a.order - b.order })
      var previousRequest = savedRecoveryRequest(recoveryRequestKey(props.session, run, plan))

      return h('div', { className: 'dbte-recovery-plan' },
        h('div', { className: 'dbte-head' },
          h('button', { type: 'button', className: 'dbte-btn', disabled: props.busy, onClick: props.onBack }, '返回'),
          h('h4', null, '恢复计划')),
        h('p', { className: 'dbte-id' }, '原运行 ' + run.runId + ' · 模板版本 ' + (plan.taskRevision ?? run.taskRevision ?? '未知')),
        h('p', null, run.error?.message || run.summary || run.healthReasons?.[0] || runLabel(run)),
        h('ol', { className: 'dbte-recovery-steps' }, steps.map(function (step) {
          var label = carried.has(step.stepId)
            ? step.status === 'completed' ? '保留已完成结果' : '保留跳过状态'
            : risky.has(step.stepId) ? '待执行，可能重复产生外部影响' : '待执行'
          return h('li', { key: step.stepId }, step.title + ' · ' + label)
        })),
        pending ? h('p', null, '从步骤 ' + pending.order + '「' + pending.title + '」继续。') : null,
        plan.reason ? h('p', { className: 'dbte-note', 'data-kind': 'error' }, plan.reason) : null,
        plan.needsConfirmation ? h('label', { className: 'dbte-recovery-check' },
          h('input', { type: 'checkbox', checked: confirmed[0], disabled: props.busy,
            onChange: function (event) { confirmed[1](event.target.checked) } }),
          '我已核对可能重复执行的步骤') : null,
        h('div', null, h('button', {
          type: 'button', className: 'dbte-btn',
          disabled: props.busy || (!plan.canResume && !previousRequest) || (plan.needsConfirmation && !confirmed[0]),
          onClick: function () { props.onSubmit(run, plan, confirmed[0]) },
        }, '创建恢复运行')))
    }

    function NotificationsView(props) {
      var loaded = useSnapshot(function (signal) {
        return requestJson('/notifications', { session: props.session }, undefined, signal)
      }, [props.session], function (data) { return data.enabled && data.hasActiveRuns }, props.reloadToken)
      var data = loaded[0].data
      var error = readError(loaded[0], loaded[1])
      var labels = {
        succeeded: '执行成功', failed: '执行失败', blocked: '执行阻塞', interrupted: '执行已中断',
        claim_expired: '认领超时', suspected_stale: '疑似失联', timeout: '执行超时',
        dispatch_unknown: '投递待核验', dispatch_rejected: '投递被拒绝', schedule_review: '定时待对账',
      }
      if (!data) return error || h('div', { role: 'status' }, '读取结果与提醒…')
      if (!data.enabled) return h('p', null, '看板提醒已关闭。')
      return h('section', { 'aria-label': '结果与提醒' }, error,
        h('button', { type: 'button', className: 'dbte-btn', onClick: loaded[1] }, '刷新'),
        data.items.length === 0 ? h('p', null, '暂无结果与提醒。') : null,
        data.items.map(function (item) {
          var key = 'dbte-notice:' + JSON.stringify([props.session, item.id])
          var read = savedRecoveryRequest(key) === 'read'
          return h('button', { type: 'button', className: 'dbte-task-row', key: item.id, onClick: function () {
            saveRecoveryRequest(key, 'read')
            props.onOpen(item)
          } }, h('span', null, item.title, ' · ', labels[item.kind] || item.kind),
          h('span', { className: 'dbte-meta' }, timeView(item.at), read ? ' · 已读' : ' · 未读'))
        }))
    }

    function BoardPanel(props) {
      var stack = React.useState({ view: 'list', taskId: undefined, runId: undefined })
      var route = stack[0]
      var setRoute = stack[1]
      var listFilter = React.useState({ status: '', query: '', pages: 1 })
      var attentionPages = React.useState(1)
      var revision = React.useState(0)
      var reloadToken = revision[0]
      var setReloadToken = revision[1]
      var busy = React.useState(false)
      var setBusy = busy[1]
      var notice = React.useState(undefined)
      var setNotice = notice[1]

      function refresh() {
        setReloadToken(function (previous) {
          return previous + 1
        })
      }

      function cancelQueued(run) {
        if (busy[0]) return
        setBusy(true)
        setNotice(undefined)
        requestJson('/action', undefined, {
          action: 'cancel-queued-run', session: props.session, taskId: run.taskId, runId: run.runId,
        }).then(function () {
          setNotice({ kind: 'ok', text: '已放弃待认领运行。' })
        }).catch(function (error) {
          setNotice({ kind: 'error', text: error.message })
        }).finally(function () { setBusy(false); refresh() })
      }

      function acknowledge(item) {
        if (busy[0]) return
        setBusy(true)
        requestJson('/action', undefined, {
          action: 'acknowledge-run-attention', session: props.session,
          taskId: item.taskId, runId: item.runId, reason: item.reason,
        }).then(function () {
          setRoute({ view: 'attention' })
          refresh()
        }).catch(function (error) {
          setNotice({ kind: 'error', text: error.message })
          refresh()
        }).finally(function () { setBusy(false) })
      }

      function runAction(task, action) {
        setBusy(true)
        setNotice(undefined)
        requestJson('/action', undefined, {
          session: props.session,
          taskId: task.taskId,
          action: action,
          expectedRevision: task.revision,
        })
          .then(function (result) {
            setNotice({ kind: 'ok', text: '已' + (action === 'pause' ? '暂停' : action === 'resume' ? '恢复' : '归档') + '，revision ' + result.revision })
            refresh()
          })
          .catch(function (error) {
            setNotice({ kind: 'error', text: error.message })
          })
          .then(function () {
            setBusy(false)
          })
      }

      var submitting = React.useRef(false)
      var recoveryRequest = React.useRef(null)
      var startRequest = React.useRef(null)
      function queueAction(action, subject) {
        if (submitting.current || busy[0]) return
        var key = 'dbte-execution:' + JSON.stringify([props.session, action, subject.taskId, subject.runId, subject.revision])
        var requestId = savedRecoveryRequest(key)
          || (startRequest.current?.key === key ? startRequest.current.id : newRecoveryRequestId())
        startRequest.current = { key: key, id: requestId }
        saveRecoveryRequest(key, requestId)
        submitting.current = true
        setBusy(true)
        setNotice(undefined)
        requestJson('/action', undefined, {
          action: action, session: props.session, taskId: subject.taskId, runId: subject.runId,
          expectedRevision: subject.revision, requestId: requestId, confirmed: action === 'dispatch-run',
        }).then(function (result) {
          saveRecoveryRequest(key, undefined)
          startRequest.current = null
          setNotice({ kind: 'ok', text: result.status === 'queued' ? dispatchLabel(result.dispatch?.status) : '已找到原运行。' })
          setRoute({ view: 'run', taskId: result.taskId, runId: result.runId })
          refresh()
        }).catch(function (error) {
          if (error.code && error.code !== 'TASK_STORAGE_ERROR' && error.code !== 'TASK_INTERNAL_ERROR') {
            saveRecoveryRequest(key, undefined)
            startRequest.current = null
          }
          setNotice({ kind: 'error', text: error.message })
          if (error.code === 'TASK_REVISION_CONFLICT') refresh()
        }).finally(function () { submitting.current = false; setBusy(false) })
      }

      function resumeRun(run, preview, confirmed) {
        if (submitting.current || (preview.needsConfirmation && !confirmed)) return
        var key = recoveryRequestKey(props.session, run, preview)
        var requestId = savedRecoveryRequest(key)
          || (recoveryRequest.current?.key === key ? recoveryRequest.current.id : newRecoveryRequestId())
        recoveryRequest.current = { key: key, id: requestId }
        saveRecoveryRequest(key, requestId)
        submitting.current = true
        setBusy(true)
        setNotice(undefined)
        requestJson('/action', undefined, {
          session: props.session,
          taskId: run.taskId,
          runId: run.runId,
          action: 'resume-run',
          previewVersion: preview.previewVersion,
          requestId: requestId,
          confirmation: preview.needsConfirmation
            ? '已核对恢复运行 ' + run.runId + ' 可能重跑的步骤：' +
              (preview.pendingSteps.filter(function (step) { return preview.riskyStepIds.includes(step.stepId) })
                .map(function (step) { return step.title }).join('、') || '已核对运行级风险。')
            : undefined,
        }).then(function (result) {
          saveRecoveryRequest(key, undefined)
          recoveryRequest.current = null
          setNotice({ kind: 'ok', text: result.status === 'queued' ? '恢复运行已创建，等待 Agent 认领。' : '已找到此前创建的恢复运行。' })
          setRoute({ view: 'run', taskId: run.taskId, runId: result.runId })
        }).catch(function (error) {
          if (error.code && error.code !== 'TASK_STORAGE_ERROR') {
            saveRecoveryRequest(key, undefined)
            recoveryRequest.current = null
          }
          setNotice({ kind: 'error', text: error.message })
          if (error.code === 'TASK_REVISION_CONFLICT') refresh()
        }).finally(function () {
          submitting.current = false
          setBusy(false)
        })
      }

      var body
      if (route.view === 'run' && route.runId) {
        body = h(RunView, {
          key: route.runId,
          session: props.session,
          runId: route.runId,
          busy: busy[0],
          reloadToken: reloadToken,
          attention: route.attention,
          onAcknowledge: acknowledge,
          onCancelQueued: cancelQueued,
          onDispatch: function (run) { queueAction('dispatch-run', run) },
          onBack: function () {
            setRoute(route.attention ? { view: 'attention' } : { view: 'detail', taskId: route.taskId, runId: undefined })
          },
          onResumeRun: resumeRun,
          onOpenRun: function (runId) {
            setRoute({ view: 'run', taskId: route.taskId, runId: runId })
          },
        })
      } else if (route.view === 'detail' && route.taskId) {
        body = h(TaskDetail, {
          session: props.session,
          taskId: route.taskId,
          busy: busy[0],
          reloadToken: reloadToken,
          onBack: function () {
            setRoute({ view: 'list', taskId: undefined, runId: undefined })
          },
          onAction: runAction,
          onStartRun: function (task) { queueAction('start-run', task) },
          onChanged: refresh,
          onOpenRun: function (runId) {
            setRoute({ view: 'run', taskId: route.taskId, runId: runId })
          },
        })
      } else if (route.view === 'notifications') {
        body = h(NotificationsView, { session: props.session, reloadToken: reloadToken, onOpen: function (item) {
          setRoute({ view: item.runId ? 'run' : 'detail', taskId: item.taskId, runId: item.runId })
        } })
      } else if (route.view === 'attention') {
        body = h(AttentionList, {
          session: props.session, pages: attentionPages, reloadToken: reloadToken,
          onOpenRun: function (item, runId) {
            setRoute({ view: 'run', taskId: item.taskId, runId: runId, attention: runId === item.runId ? item : { canAcknowledge: false } })
          },
        })
      } else {
        body = h(TaskList, {
          filter: listFilter,
          busy: busy[0],
          onStartRun: function (task) { queueAction('start-run', task) },
          session: props.session,
          reloadToken: reloadToken,
          onOpenTask: function (taskId) {
            setRoute({ view: 'detail', taskId: taskId, runId: undefined })
          },
        })
      }

      return h(
        'div',
        { className: 'dbte-board' },
        notice[0]
          ? h('div', { className: 'dbte-note', 'data-kind': notice[0].kind, role: notice[0].kind === 'error' ? 'alert' : 'status' }, notice[0].text)
          : null,
        ['list', 'attention', 'notifications'].includes(route.view)
          ? h('nav', { className: 'dbte-head', 'aria-label': '任务看板视图' },
            h('button', { type: 'button', className: 'dbte-btn', 'aria-pressed': route.view === 'list',
              onClick: function () { setRoute({ view: 'list' }) } }, '任务列表'),
            h('button', { type: 'button', className: 'dbte-btn', 'aria-pressed': route.view === 'attention',
              onClick: function () { setRoute({ view: 'attention' }) } }, '待处理'),
            h('button', { type: 'button', className: 'dbte-btn', 'aria-pressed': route.view === 'notifications',
              onClick: function () { setRoute({ view: 'notifications' }) } }, '结果与提醒'))
          : null,
        body,
        h(
          'details',
          { className: 'dbte-board-footer' },
          h('summary', null, '本机访问范围'),
          h('p', null, '任务看板仅用于本机单用户。会话 ID 用于选择数据，不能验证访问者身份。'),
        ),
      )
    }

    function BoardDock(props) {
      var panelId = React.useId()
      var panelRef = React.useRef(null)
      var open = React.useState(false)
      var isOpen = open[0]
      var setOpen = open[1]
      var session = React.useState('')
      var sessionId = detectSessionId(props) || session[0]
      var setSessionId = session[1]

      React.useEffect(function () {
        var panel = panelRef.current
        function syncOpen() {
          setOpen(panel.matches(':popover-open'))
        }
        panel.addEventListener('toggle', syncOpen)
        return function () {
          panel.removeEventListener('toggle', syncOpen)
        }
      }, [])

      function adopt(value) {
        rememberSession(value)
        setSessionId(value)
      }

      var content = null
      if (isOpen) {
        content = sessionId === ''
          ? h(SessionPrompt, { onSession: adopt })
          : h(BoardPanel, { key: sessionId, session: sessionId })
      }

      return h(
        'div',
        { className: 'dbte-board' },
        h(
          'button',
          {
            type: 'button',
            className: 'dbte-chip',
            popoverTarget: panelId,
            'aria-expanded': isOpen,
            'data-active': isOpen ? 'true' : 'false',
          },
          '📋 任务',
        ),
        h(
          'div',
          {
            id: panelId,
            ref: panelRef,
            className: 'dbte-panel dbte-board',
            popover: 'auto',
            role: 'dialog',
            'aria-label': '任务看板',
          },
          isOpen
            ? [
                h(
                  'header',
                  { className: 'dbte-board-header', key: 'header' },
                  h('h2', null, '任务看板'),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dbte-btn dbte-close',
                      'aria-label': '收起任务看板',
                      title: '收起任务看板',
                      onClick: function () {
                        panelRef.current.hidePopover()
                      },
                    },
                    '×',
                  ),
                ),
                h('div', { className: 'dbte-board-body', key: 'body' }, content),
              ]
            : null,
        ),
      )
    }

    /** 看板入口的插槽契约与配置卡片一致：只在宿主提供 slots 时注册。 */
    function registerBoard(ctx) {
      ctx.inject(['slots'], function (scoped) {
        if (!scoped.slots || typeof scoped.slots.register !== 'function') return
        scoped.effect(
          function () {
            return scoped.slots.inject('conversation.composer.dock', function () {
              return scoped.slots.register(
                {
                  name: 'conversation.composer.dock',
                  id: 'background-task-board',
                  order: 20,
                },
                BoardDock,
              )
            })
          },
          'dsh-background-task-engine: board dock',
        )
      })
    }

    return {
      name: PACKAGE_NAME,
      inject: ['slots'],
      apply: function apply(ctx) {
        var install = function () {
          if (typeof document === 'undefined') return function () {}
          var el = document.createElement('style')
          el.setAttribute('data-dsh-background-task-engine', '')
          el.textContent = CSS + BOARD_CSS
          document.head.appendChild(el)
          return function () {
            el.remove()
          }
        }
        if (typeof ctx.effect === 'function') ctx.effect(install)
        else install()

        // 配置表单服务由 dsh-client-ui-settings 提供；缺失时整张卡片不注册，
        // 而不是渲染一个点不动的表单。
        ctx.inject(['configForms'], function (scoped) {
          var forms = scoped.configForms
          if (!forms || typeof forms.get !== 'function') return

          var registeredFor = null
          var disposeSlot = null

          /** 从 dsh-settings 的 describe 镜像里挑出本插件自己的命名空间。 */
          function detectNamespace() {
            var mirror = typeof forms.describe === 'function' ? forms.describe() : undefined
            var snapshot = mirror && typeof mirror.getSnapshot === 'function' ? mirror.getSnapshot() : undefined
            var view = snapshot && snapshot.view
            var rows = view && Array.isArray(view.namespaces) ? view.namespaces : []

            var names = []
            for (var i = 0; i < rows.length; i++) {
              if (rows[i] && rows[i].ns !== undefined) names.push(rows[i].ns)
            }
            // 首选 profile 行 id：与 cordis.patch.yml 的 id 一致。
            for (var j = 0; j < ROW_IDS.length; j++) {
              if (names.indexOf(ROW_IDS[j]) >= 0) return ROW_IDS[j]
            }
            // 兜底：按 schema 特征认领。行 id 被用户覆盖（或宿主换了 id 规则）时，
            // 仍能认出属于本插件的配置项，而不是干脆没有卡片。
            for (var k = 0; k < rows.length; k++) {
              var row = rows[k]
              if (!row || row.ns === undefined) continue
              var probe = ''
              try {
                probe = JSON.stringify(row.schema === undefined ? {} : row.schema)
              } catch (error) {
                probe = ''
              }
              if (probe.indexOf('maxTasksPerOwner') >= 0) return row.ns
            }
            return undefined
          }

          function registerOnce() {
            if (registeredFor !== null) return
            var namespace = detectNamespace()
            if (namespace === undefined) return
            registeredFor = namespace
            var form = forms.get(namespace)
            disposeSlot = scoped.slots.inject('plugins.bundle.config', function () {
              return scoped.slots.register(
                {
                  name: 'plugins.bundle.config',
                  key: PACKAGE_NAME,
                  inject: function () {
                    return { form: form }
                  },
                },
                ConfigCard,
              )
            })
          }

          scoped.effect(
            function () {
              var mirror = typeof forms.describe === 'function' ? forms.describe() : undefined
              if (mirror && typeof mirror.ensure === 'function') mirror.ensure()
              var unsubscribe =
                mirror && typeof mirror.subscribe === 'function'
                  ? mirror.subscribe(registerOnce)
                  : function () {}
              registerOnce()
              return function () {
                unsubscribe()
                if (typeof disposeSlot === 'function') disposeSlot()
                disposeSlot = null
                registeredFor = null
              }
            },
            'dsh-background-task-engine: configuration card',
          )
        })

        registerBoard(ctx)
      },
    }
  },
})
