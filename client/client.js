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
    function configFields() { return [
      {
        key: 'maxTasksPerOwner',
        label: tr('会话任务上限', "Tasks per session"),
        hint: tr('每个会话可保留的未归档任务数', "Maximum unarchived tasks per session"),
        min: 1,
        max: 1000,
        fallback: 100
      },
      {
        key: 'maxStepsPerTask',
        label: tr('单任务步骤上限', "Steps per task"),
        hint: tr('V1.0 为线性任务，固定 1–10', "Sequential steps, from 1 to 10"),
        min: 1,
        max: 10,
        fallback: 10
      },
      {
        key: 'maxActiveRunsPerOwner',
        label: tr('会话并发运行上限', "Concurrent runs per session"),
        hint: tr('排队与执行各自的数量上限', "Separate limits for queued and running tasks"),
        min: 1,
        max: 20,
        fallback: 3
      },
      {
        key: 'maxParallelRunsPerTask',
        label: tr('单任务并行上限', "Concurrent runs per task"),
        hint: tr('V1.0 固定为 1，避免重复副作用', "Fixed at 1 to prevent duplicate effects"),
        min: 1,
        max: 1,
        fallback: 1
      },
      {
        key: 'defaultTimeoutMinutes',
        label: tr('运行默认超时（分钟）', "Default timeout (minutes)"),
        hint: tr('超时只标记待核验，不自动重启', "Flags overdue runs for review without restarting them"),
        min: 1,
        max: 1440,
        fallback: 60
      },
      {
        key: 'staleRunAfterMinutes',
        label: tr('心跳失效判定（分钟）', "Heartbeat timeout (minutes)"),
        hint: tr('执行中超过此时长没有活动时等待失联核验', "Check the executor after this much inactivity"),
        min: 1,
        max: 1440,
        fallback: 30
      },
      {
        key: 'historyRetentionDays',
        label: tr('历史保留（天）', "History retention (days)"),
        hint: tr('只清理终态运行，不删模板与活动运行', "Only finished runs are removed"),
        min: 1,
        max: 3650,
        fallback: 90
      },
      {
        key: 'maxSummaryChars',
        label: tr('摘要长度上限', "Summary length"),
        hint: tr('超长截断，保留文件与 Session 引用', "Longer text is truncated. File and session references are kept"),
        min: 100,
        max: 10000,
        fallback: 2000
      },
      { key: 'healthScanIntervalSeconds', label: tr('健康扫描间隔（秒）', "Health scan interval (seconds)"), hint: tr('发起或认领时按需检查', "Checked on start or claim"),
        min: 15, max: 300, fallback: 30, optional: true },
      { key: 'boardRefreshSeconds', label: tr('看板刷新间隔（秒）', "Board refresh interval (seconds)"), hint: tr('仅活跃运行自动刷新', "Only active runs refresh automatically"),
        min: 3, max: 60, fallback: 5, optional: true },
      { key: 'autoDispatchEnabled', label: tr('自动投递', "Automatic delivery"), hint: tr('需要宿主提供经验证的会话投递能力', "Requires verified host support"),
        fallback: false, boolean: true, optional: true },
      { key: 'enableBoardNotifications', label: tr('看板提醒', "Board notifications"), hint: tr('查看结果与待核验异常', "Show results and requests for review"),
        fallback: true, boolean: true, optional: true }
    ] }

    var CSS = [
      '.dbte-card{color-scheme:light dark;',
      '--dbte-bg-grouped:light-dark(#f5f5f7,#1c1c1e);--dbte-bg-cell:light-dark(#ffffff,#2c2c2e);',
      '--dbte-label:light-dark(#1d1d1f,#f5f5f7);--dbte-label-2:light-dark(#5b5b60,#aeaeb2);',
      '--dbte-sep:light-dark(rgba(60,60,67,.18),rgba(84,84,88,.56));',
      '--dbte-fill:light-dark(rgba(120,120,128,.12),rgba(120,120,128,.28));',
      '--dbte-fill-2:light-dark(#ededf0,#3a3a3c);',
      '--dbte-accent-fill:#006ee6;--dbte-accent-hover:#005ec5;--dbte-accent-text:light-dark(#0066cc,#66b2ff);',
      '--dbte-accent-tint:light-dark(#e5f1ff,#243f5c);',
      '--dbte-ok:light-dark(#146c43,#6bd99a);--dbte-bad:light-dark(#b41d2d,#ff8a93);',
      '--dbte-bad-bg:light-dark(#fce8ea,#452227);',
      'display:flex;flex-direction:column;gap:14px;padding:16px;border-radius:16px;',
      'background:var(--dbte-bg-grouped);border:1px solid var(--dbte-sep);color:var(--dbte-label);',
      'font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","PingFang SC","Helvetica Neue",system-ui,sans-serif;',
      '-webkit-font-smoothing:antialiased;font-size:13px;line-height:1.5;box-sizing:border-box}',
      '.dbte-card .dbte-head{display:flex;flex-direction:column;gap:3px}',
      '.dbte-card .dbte-title{font-size:15px;font-weight:650;letter-spacing:-.015em;color:var(--dbte-label)}',
      '.dbte-sub{color:var(--dbte-label-2);font-size:12px;line-height:1.45}',
      '.dbte-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 12px}',
      '@media (max-width:720px){.dbte-grid{grid-template-columns:minmax(0,1fr)}}',
      '.dbte-group-heading{grid-column:1 / -1;font-size:11.5px;font-weight:600;letter-spacing:.02em;',
      'color:var(--dbte-label-2);margin-top:6px;padding:0 2px}',
      '.dbte-card .dbte-field{display:flex;flex-direction:column;gap:6px;min-width:0;padding:12px 14px;',
      'border-radius:12px;background:var(--dbte-bg-cell);border:1px solid var(--dbte-sep);',
      'transition:border-color .16s ease,box-shadow .16s ease}',
      '.dbte-card .dbte-field:focus-within{border-color:color-mix(in srgb,var(--dbte-accent-fill) 62%,var(--dbte-sep));',
      'box-shadow:0 0 0 3px color-mix(in srgb,var(--dbte-accent-fill) 18%,transparent)}',
      '.dbte-label{font-weight:600;color:var(--dbte-label)}',
      '.dbte-card .dbte-hint{color:var(--dbte-label-2);font-size:11.5px;line-height:1.4}',
      '.dbte-card .dbte-row{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:2px}',
      '.dbte-card .dbte-input,.dbte-card .dbte-select{width:100%;min-width:0;min-height:32px;box-sizing:border-box;',
      'padding:6px 10px;border-radius:9px;border:1px solid var(--dbte-sep);',
      'background:var(--dbte-fill-2);color:var(--dbte-label);font:inherit;font-variant-numeric:tabular-nums;',
      'transition:border-color .15s ease,box-shadow .15s ease,background .15s ease}',
      '.dbte-card .dbte-input:focus,.dbte-card .dbte-select:focus{outline:none;border-color:var(--dbte-accent-fill);',
      'box-shadow:0 0 0 3px color-mix(in srgb,var(--dbte-accent-fill) 28%,transparent);background:var(--dbte-bg-cell)}',
      '.dbte-card .dbte-input:disabled,.dbte-card .dbte-select:disabled{opacity:.55;cursor:not-allowed}',
      '.dbte-switch{appearance:none;-webkit-appearance:none;position:relative;flex:none;margin:0;',
      'width:42px;height:24px;border-radius:999px;border:1px solid var(--dbte-sep);',
      'background:var(--dbte-fill);cursor:pointer;',
      'transition:background .22s cubic-bezier(.32,.72,0,1),border-color .22s cubic-bezier(.32,.72,0,1)}',
      '.dbte-switch::after{content:"";position:absolute;top:1px;left:1px;width:20px;height:20px;border-radius:50%;',
      'background:#ffffff;box-shadow:0 1px 3px rgba(0,0,0,.22),0 0 1px rgba(0,0,0,.1);',
      'transition:transform .22s cubic-bezier(.32,.72,0,1)}',
      '.dbte-switch:checked{background:light-dark(#248a3d,#30d158);border-color:transparent}',
      '.dbte-switch:checked::after{transform:translateX(18px)}',
      '.dbte-switch:focus-visible{outline:2px solid var(--dbte-accent-fill);outline-offset:2px}',
      '.dbte-switch:disabled{opacity:.48;cursor:not-allowed}',
      '.dbte-reset{flex:none;min-height:30px;padding:4px 10px;border-radius:8px;border:1px solid var(--dbte-sep);',
      'background:transparent;color:var(--dbte-label-2);font:inherit;font-size:12px;font-weight:500;cursor:pointer;',
      'transition:background .15s ease,color .15s ease,border-color .15s ease,transform .12s ease}',
      '.dbte-reset:hover:not(:disabled){background:var(--dbte-fill);color:var(--dbte-label)}',
      '.dbte-reset:active:not(:disabled){transform:scale(.98)}',
      '.dbte-reset:focus-visible{outline:2px solid var(--dbte-accent-fill);outline-offset:2px}',
      '.dbte-reset:disabled{opacity:.42;cursor:not-allowed}',
      '.dbte-foot{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding-top:12px;border-top:1px solid var(--dbte-sep)}',
      '.dbte-save{min-height:32px;padding:7px 18px;border-radius:999px;border:1px solid transparent;',
      'background:var(--dbte-accent-fill);color:#ffffff;font:inherit;font-weight:600;cursor:pointer;',
      'transition:background .15s ease,transform .12s ease}',
      '.dbte-save:hover:not(:disabled){background:var(--dbte-accent-hover)}',
      '.dbte-save:active:not(:disabled){transform:scale(.98)}',
      '.dbte-save:focus-visible{outline:2px solid var(--dbte-accent-fill);outline-offset:2px}',
      '.dbte-save:disabled{opacity:.48;cursor:not-allowed}',
      '.dbte-card .dbte-note{font-size:12px;color:var(--dbte-label-2)}',
      '.dbte-card .dbte-note[data-kind="error"]{color:var(--dbte-bad);font-weight:500}',
      '.dbte-card .dbte-note[data-kind="ok"]{color:var(--dbte-ok);font-weight:500}',
      '.dbte-banner{padding:11px 14px;border-radius:12px;border:1px solid color-mix(in srgb,var(--dbte-bad) 32%,transparent);',
      'background:var(--dbte-bad-bg);color:var(--dbte-bad);font-size:12.5px}',
      '@media (prefers-reduced-motion:reduce){.dbte-card .dbte-field,.dbte-card .dbte-input,.dbte-card .dbte-select,',
      '.dbte-switch,.dbte-switch::after,.dbte-reset,.dbte-save{transition:none}',
      '.dbte-reset:active:not(:disabled),.dbte-save:active:not(:disabled){transform:none}}',
      '@media (prefers-contrast:more){.dbte-card{--dbte-sep:light-dark(rgba(0,0,0,.42),rgba(255,255,255,.45));',
      '--dbte-label-2:light-dark(#2c2c2e,#e5e5ea)}}'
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
      var FIELDS = configFields()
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
      if (field.boolean) return text === 'true' || text === 'false' ? null : field.label + tr(' 必须开启或关闭', " must be on or off")
      if (text === '') return field.label + tr(' 不能为空', " is required")
      var value = Number(text)
      if (!isFinite(value) || Math.floor(value) !== value) return field.label + tr(' 必须是整数', " must be an integer")
      if (value < field.min || value > field.max) {
        return field.label + tr(' 需在 ', " must be in range ") + field.min + '–' + field.max + tr(' 之间', "")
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
      var FIELDS = configFields()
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
          if (field.key === 'maxParallelRunsPerTask' || (field.optional && draft[field.key] === undefined)) continue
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
          setNotice({ kind: 'info', text: tr('没有需要保存的修改', "No changes to save") })
          return
        }
        if (ops.some(function(op){return op.path[0]==='historyRetentionDays' && op.value < (snapshot.value?.historyRetentionDays??90)})
          && !window.confirm(tr('缩短保留期将立即收紧新投递的接受范围。下次清理会按批删除旧记录；已写入的保护下界不会因调大天数而回退。',
            'Shorter retention immediately limits new deliveries. Cleanup removes old records in batches. Increasing retention cannot undo a saved replay floor.')))return
        setBusy(true)
        setNotice(null)
        Promise.resolve(form.mutate(ops, snapshot.revision)).then(
          function (saved) {
            setBusy(false)
            setNotice(
              saved
                ? { kind: 'ok', text: tr('已保存并立即生效', "Saved. Changes are now active.") }
                : { kind: 'error', text: tr('保存失败：配置已在别处变更，已重新读取，请重试', "Settings changed elsewhere. Check the refreshed values and try again.") },
            )
          },
          function (error) {
            setBusy(false)
            setNotice({
              kind: 'error',
              text: tr('保存失败：', "Could not save. ") + (error && error.message ? error.message : String(error)),
            })
          },
        )
      }

      function reset(key) {
        if (busy || !writable) return
        setBusy(true)
        setNotice(null)
        if(key==='historyRetentionDays' && snapshot.value?.historyRetentionDays>90 && !window.confirm(tr(
          '恢复默认保留期会立即收紧接受范围，已写入的保护下界不会回退。','Restoring the default shortens retention. Saved replay floors cannot be undone.'))){setBusy(false);return}
        Promise.resolve(form.unset(key)).then(
          function (saved) {
            setBusy(false)
            setNotice(saved ? { kind: 'ok', text: tr('已恢复默认值', "Default restored") } : { kind: 'error', text: tr('恢复失败，请重试', "Could not restore. Try again.") })
          },
          function (error) {
            setBusy(false)
            setNotice({
              kind: 'error',
              text: tr('恢复失败：', "Could not restore. ") + (error && error.message ? error.message : String(error)),
            })
          },
        )
      }

      var children = []

      children.push(
        h(
          'div',
          { className: 'dbte-head', key: 'head' },
          h('div', { className: 'dbte-title' }, tr('后台任务引擎配置', "Background task settings")),
          h(
            'div',
            { className: 'dbte-sub' },
            tr('数值保存后立即生效，无需重启；越界值会被拒绝，不会被悄悄截断。', "Changes take effect immediately. Out-of-range values will be rejected."),
          ),
        ),
      )

      if (snapshot.status === 'loading') {
        children.push(h('div', { className: 'dbte-note', key: 'loading' }, tr('正在读取配置…', "Loading settings…")))
      } else if (snapshot.status === 'unavailable') {
        children.push(
          h(
            'div',
            { className: 'dbte-banner', key: 'unavailable' },
            tr('宿主尚未提供本插件的配置项。请确认插件已启用并完成加载；若刚安装，切换到其他页面再回来即可。', "Settings unavailable. Check that the plugin is enabled and reopen this page."),
          ),
        )
      }

      if (ready && draft !== null) {
        var cells = []
        var original = draftOf(snapshot.value)
        var changed = Object.keys(draft).some(function (key) { return draft[key] !== original[key] })
        var pendingGroup
        for (var i = 0; i < FIELDS.length; i++) {
          var field = FIELDS[i]
          var value = draft[field.key]
          if (field.key === 'maxTasksPerOwner') pendingGroup = tr('任务与并发','Tasks and concurrency')
          if (field.key === 'defaultTimeoutMinutes') pendingGroup = tr('超时与记录','Timeouts and history')
          if (field.key === 'boardRefreshSeconds') pendingGroup = tr('看板与提醒','Board and notifications')
          if (field.optional && value === undefined) continue
          var fixed = !field.boolean && field.min === field.max
          var disabled = !writable || busy || fixed
          if (pendingGroup) {
            cells.push(h('strong', { className: 'dbte-group-heading', key: field.key + '-heading', style: { gridColumn: '1 / -1' } }, pendingGroup))
            pendingGroup = undefined
          }
          cells.push(
            h(
              'label',
              { className: 'dbte-field', key: field.key },
              h('span', { className: 'dbte-label' }, field.label),
              h('span', { className: 'dbte-hint' }, field.key==='historyRetentionDays' ? tr('首次升级将按当前天数为已有规则建立保护下界，请先确认保留期。','Confirm retention before upgrading. Existing rules receive an initial replay floor.') : field.boolean ? field.hint : field.hint + '（' + field.min + '–' + field.max + '）'),
              h(
                'span',
                { className: 'dbte-row' },
                field.boolean ? h('input', { type: 'checkbox', role: 'switch', className: 'dbte-switch', checked: value === 'true', disabled: disabled,
                  onChange: function (currentField) { return function (event) { onChange(currentField.key, String(event.target.checked)) } }(field),
                }) : h('input', {
                  className: 'dbte-input',
                  type: 'number',
                  inputMode: 'numeric', readOnly: fixed,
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
                    className: 'dbte-reset', hidden: fixed,
                    type: 'button',
                    disabled: disabled,
                    title: tr('恢复默认值', "Restore default"),
                    onClick: function (field) {
                      return function () {
                        reset(field.key)
                      }
                    }(field),
                  },
                  tr('默认', "Default"),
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
            busy ? tr('保存中…', "Saving…") : tr('保存', "Save"),
          ),
        ]
        if (changed) {
          foot.push(h('button', {
            className: 'dbte-reset', type: 'button', key: 'undo', disabled: !writable || busy,
            onClick: function () { setDraft(draftOf(snapshot.value)); setNotice(null) },
          }, tr('撤销修改', 'Revert changes')))
          foot.push(h('span', { key: 'dirty', className: 'dbte-note', role: 'status' }, tr('有未保存的修改', 'Unsaved changes')))
        }
        foot.push(h('button', {
          className: 'dbte-reset', type: 'button', key: 'reset-all', style: { marginInlineStart: 'auto' },
          disabled: !writable || busy,
          onClick: function () {
            if (busy || !writable) return
            var msg = snapshot.value && snapshot.value.historyRetentionDays > 90
              ? tr('确认将全部配置恢复默认值？缩短历史保留期会立即收紧接受范围，已写入的保护下界不会回退。',
                'Restore all settings to defaults? Shortening retention immediately limits new deliveries and cannot undo saved replay floors.')
              : tr('确认将全部配置恢复为默认值？', 'Restore all settings to defaults?')
            if (!window.confirm(msg)) return
            var ops = []
            for (var fi = 0; fi < FIELDS.length; fi++) {
              var f = FIELDS[fi]
              if (f.optional && snapshot.value && snapshot.value[f.key] === undefined) continue
              if (!f.boolean && f.min === f.max) continue
              var cur = snapshot.value && snapshot.value[f.key]
              if (cur !== undefined && cur !== f.fallback) ops.push({ op: 'set', path: [f.key], value: f.fallback })
            }
            if (ops.length === 0) {
              setNotice({ kind: 'info', text: tr('当前已是默认值', 'Already at defaults') })
              return
            }
            setBusy(true)
            setNotice(null)
            Promise.resolve(form.mutate(ops, snapshot.revision)).then(
              function (saved) {
                setBusy(false)
                setNotice(saved ? { kind: 'ok', text: tr('已恢复全部默认值', 'All defaults restored') } : { kind: 'error', text: tr('恢复失败，配置已在别处变更', 'Settings changed elsewhere. Refresh and retry.') })
              },
              function (error) {
                setBusy(false)
                setNotice({ kind: 'error', text: tr('恢复失败：', 'Could not restore. ') + (error && error.message ? error.message : String(error)) })
              },
            )
          },
        }, tr('全部恢复默认', 'Restore all defaults')))
        if (notice !== null) {
          foot.push(
            h('span', { className: 'dbte-note', key: 'note', 'data-kind': notice.kind, role: 'status' }, notice.text),
          )
        } else if (!writable) {
          foot.push(h('span', { className: 'dbte-note', key: 'ro' }, tr('当前为只读（宿主未开放写入）。', "Read only. The host has not enabled editing.")))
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
    /** 看板偏好设置（展开状态、上次视图、本地手动会话书签）。 */
    var PREFS_STORAGE_KEY = 'dsh-background-task-engine:prefs'

    function readBoardPrefs() {
      var fallback = { wide: false, lastView: 'list', bookmarks: [] }
      try {
        var raw = window.localStorage ? window.localStorage.getItem(PREFS_STORAGE_KEY) : null
        if (!raw) return fallback
        var parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') return fallback
        var allowedViews = ['overview', 'list', 'schedules', 'history', 'attention', 'notifications', 'diagnostics']
        var bookmarks = Array.isArray(parsed.bookmarks)
          ? parsed.bookmarks.filter(function (b) { return b && validSessionId(b.sessionId) }).slice(0, 10)
              .map(function (b) { return { sessionId: b.sessionId, label: typeof b.label === 'string' ? b.label.slice(0, 40) : '' } })
          : []
        return {
          wide: parsed.wide === true,
          lastView: allowedViews.includes(parsed.lastView) ? parsed.lastView : 'list',
          bookmarks: bookmarks,
        }
      } catch (error) {
        return fallback
      }
    }

    function writeBoardPrefs(patch) {
      try {
        if (!window.localStorage) return readBoardPrefs()
        var current = readBoardPrefs()
        var next = { ...current, ...patch }
        window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next))
        return next
      } catch (error) {
        return readBoardPrefs()
      }
    }

    function builtinTemplates() {
      return [
        {
          id: 'git-audit',
          title: tr('Git 仓库巡检', 'Git Repository Check'),
          description: tr('检查工作区状态、未提交改动与近期提交风险。', 'Check working tree status, uncommitted changes, and recent commit risks.'),
          tags: [tr('巡检', 'audit'), 'git'],
          steps: [
            { title: tr('检查工作区状态', 'Check working tree'), instruction: tr('查看 git status、当前分支及与远端的差异。', 'Inspect git status, active branch, and remote divergence.'), required: true, retryPolicy: 'safe_retry' },
            { title: tr('梳理未提交改动', 'Review diffs'), instruction: tr('总结已暂存和未暂存改动的主要模块与潜在风险。', 'Summarize staged and unstaged diffs by module and flag risks.'), required: true, retryPolicy: 'safe_retry' },
            { title: tr('输出巡检摘要', 'Write summary'), instruction: tr('给出可直接执行的后续建议（提交、拆分或回滚）。', 'Provide actionable next steps (commit, split, or revert).'), required: true, retryPolicy: 'safe_retry' },
          ],
        },
        {
          id: 'pr-review',
          title: tr('PR 代码审查清单', 'PR Code Review'),
          description: tr('围绕变更范围、安全边界与测试覆盖执行结构化审查。', 'Structured code review covering scope, safety boundaries, and test coverage.'),
          tags: [tr('审查', 'review'), tr('代码', 'code')],
          inputs: [{ key: 'target', label: tr('目标分支或 PR', 'Target branch or PR'), description: tr('例如 main 或 #42', 'e.g. main or #42'), defaultValue: 'main', required: true }],
          steps: [
            { title: tr('确认变更范围', 'Inspect scope'), instruction: tr('对比 {{target}} 查看修改文件列表与主要逻辑变动。', 'Compare against {{target}} and list changed files and key behavior edits.'), required: true, retryPolicy: 'safe_retry' },
            { title: tr('检查边界与安全', 'Check edge cases and security'), instruction: tr('检查权限校验、输入验证、并发竞态与错误处理。', 'Audit permission checks, input validation, races, and error handling.'), required: true, retryPolicy: 'safe_retry' },
            { title: tr('核对测试覆盖', 'Verify test coverage'), instruction: tr('确认新增逻辑是否有对应测试并列出遗漏场景。', 'Confirm tests cover new behavior and note missing scenarios.'), required: true, retryPolicy: 'safe_retry' },
            { title: tr('生成审查结论', 'Draft review feedback'), instruction: tr('按严重度输出审查意见（阻断/建议/可选）。', 'Write prioritized review comments (blocker/suggestion/nit).'), required: true, retryPolicy: 'safe_retry' },
          ],
        },
        {
          id: 'work-review',
          title: tr('每日/每周工作复盘', 'Work Progress Review'),
          description: tr('汇总进展、阻塞事项并生成下一步待办清单。', 'Summarize progress, blockers, and next-step action items.'),
          tags: [tr('复盘', 'review'), tr('待办', 'todo')],
          steps: [
            { title: tr('收集近期进展', 'Collect recent updates'), instruction: tr('整理指定时间范围内已完成的重要事项与产出。', 'Gather completed milestones and deliverables for the period.'), required: true, retryPolicy: 'safe_retry' },
            { title: tr('识别阻塞与风险', 'Identify blockers'), instruction: tr('列出未完成项、等待确认的事项及潜在延期风险。', 'List open items, pending approvals, and schedule risks.'), required: true, retryPolicy: 'safe_retry' },
            { title: tr('输出复盘与待办', 'Draft action plan'), instruction: tr('输出简洁的复盘摘要及按优先级排序的下一步待办表。', 'Produce a concise summary and prioritized action table.'), required: true, retryPolicy: 'safe_retry' },
          ],
        },
        {
          id: 'docs-check',
          title: tr('文档一致性核对', 'Docs Consistency Check'),
          description: tr('对照代码核查 README、配置项和命令说明是否过期。', 'Verify README, config tables, and CLI instructions against code.'),
          tags: [tr('文档', 'docs'), tr('巡检', 'audit')],
          steps: [
            { title: tr('对比配置与命令', 'Compare config and scripts'), instruction: tr('核对文档里的配置项默认值、范围及 npm 命令是否与源码一致。', 'Check documented defaults, ranges, and scripts against source files.'), required: true, retryPolicy: 'safe_retry' },
            { title: tr('输出修订清单', 'Produce edit checklist'), instruction: tr('列出文件路径、过期内容与建议更新文本。', 'List file paths, stale text, and recommended replacements.'), required: true, retryPolicy: 'safe_retry' },
          ],
        },
        {
          id: 'issue-triage',
          title: tr('报错与根因排查', 'Issue & Root-Cause Triage'),
          description: tr('从报错现象出发定位根因并给出最小修复方案。', 'Trace error symptoms to root cause and propose minimal fixes.'),
          tags: [tr('排障', 'debug')],
          inputs: [{ key: 'symptom', label: tr('报错现象或关键词', 'Error symptom or keyword'), description: tr('粘贴关键报错信息', 'Paste the key error message'), required: false }],
          steps: [
            { title: tr('收集报错上下文', 'Gather context'), instruction: tr('围绕「{{symptom}}」梳理触发路径、相关日志与涉及模块。', 'Collect trigger path, logs, and affected modules for "{{symptom}}".'), required: true, retryPolicy: 'safe_retry' },
            { title: tr('定位根因', 'Identify root cause'), instruction: tr('核实根本原因，区分表面报错与真实缺陷。', 'Pinpoint root cause and separate symptoms from defects.'), required: true, retryPolicy: 'safe_retry' },
            { title: tr('给出修复与验证步骤', 'Propose fix & verification'), instruction: tr('提出最小改动方案及对应的回归验证步骤。', 'Outline the minimal fix and regression test steps.'), required: true, retryPolicy: 'verify_before_retry' },
          ],
        },
      ]
    }

    function exportableTaskTemplate(task) {
      var out = {
        title: task.title,
        ...(task.description ? { description: task.description } : {}),
        ...(task.tags?.length ? { tags: task.tags } : {}),
        ...(task.inputs?.length ? { inputs: task.inputs.map(function (inp) {
          return {
            key: inp.key,
            label: inp.label,
            required: inp.required !== false,
            ...(inp.description ? { description: inp.description } : {}),
            ...(inp.defaultValue !== undefined && inp.defaultValue !== '' ? { defaultValue: inp.defaultValue } : {}),
          }
        }) } : {}),
        steps: (task.steps || []).map(function (step) {
          return {
            title: step.title,
            instruction: step.instruction,
            required: step.required !== false,
            ...(step.completionCriteria ? { completionCriteria: step.completionCriteria } : {}),
            ...(step.retryPolicy ? { retryPolicy: step.retryPolicy } : {}),
          }
        }),
      }
      return out
    }

    function exportTasksPayload(tasks) {
      return JSON.stringify({
        format: 'dsh-task-template/v1',
        exportedAt: new Date().toISOString(),
        tasks: tasks.map(exportableTaskTemplate),
      }, null, 2)
    }

    function triggerJsonDownload(filename, content) {
      try {
        if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof document.createElement !== 'function') return false
        var blob = new Blob([content], { type: 'application/json;charset=utf-8' })
        var url = URL.createObjectURL(blob)
        var link = document.createElement('a')
        link.href = url
        link.download = filename
        document.body?.appendChild?.(link)
        link.click?.()
        link.remove?.()
        setTimeout(function () { URL.revokeObjectURL?.(url) }, 1000)
        return true
      } catch (error) {
        return false
      }
    }

    function buildRunMarkdownReport(data) {
      var run = data.run
      var steps = Array.isArray(data.steps) ? data.steps : []
      var artifacts = Array.isArray(data.artifacts) ? data.artifacts : []
      var lines = [
        '# ' + (run.title || run.taskId),
        '',
        '- **Run ID**: `' + run.runId + '`',
        '- **Status**: ' + runLabel(run),
        '- **Trigger**: ' + (run.triggerType === 'schedule' ? tr('定时', 'Schedule') : tr('手动', 'Manual')),
        '- **Started**: ' + shortTime(run.startedAt),
        run.finishedAt ? '- **Finished**: ' + shortTime(run.finishedAt) : null,
        run.executionMs != null ? '- **Duration**: ' + elapsedMs(run.executionMs) : null,
        '- **Progress**: ' + run.progress + '% (' + run.requiredCompleted + '/' + run.requiredTotal + ')',
      ].filter(Boolean)
      if (run.runtimeInputs && Object.keys(run.runtimeInputs).length > 0) {
        lines.push('', '## ' + tr('运行参数', 'Runtime inputs'))
        Object.entries(run.runtimeInputs).forEach(function (pair) {
          lines.push('- `' + pair[0] + '`: ' + pair[1])
        })
      }
      if (run.summary) {
        lines.push('', '## ' + tr('结果摘要', 'Summary'), '', run.summary)
      }
      if (run.error?.message) {
        lines.push('', '## ' + tr('错误信息', 'Error'), '', run.error.message)
      }
      if (steps.length > 0) {
        lines.push('', '## ' + tr('步骤结果', 'Steps'), '')
        steps.forEach(function (step) {
          var status = labelOf(STEP_STATUS_LABELS, step.status)
          lines.push('- ' + step.order + '. **' + step.title + '** — ' + status + (step.summary ? '：' + step.summary : ''))
          if (step.error?.message) lines.push('  - ' + tr('失败原因', 'Failure') + ': ' + step.error.message)
        })
      }
      if (artifacts.length > 0) {
        lines.push('', '## ' + tr('产出引用', 'Outputs'), '')
        artifacts.forEach(function (item) {
          lines.push('- ' + item.label + ': `' + item.ref + '`')
        })
      }
      return lines.join('\n')
    }

    function retryPolicyHelp(policy) {
      if (policy === 'safe_retry') return tr('幂等只读操作（查状态、读文档、做汇总），失败后可放心重试。', 'Idempotent read-only step; safe to retry after failure.')
      if (policy === 'manual_only') return tr('高风险动作（发消息、部署、删除），严禁自动重试，须人工决定。', 'High-risk action; never retry automatically without human approval.')
      return tr('可能写入文件或外部系统，重试前需核对上一次是否已生效（默认）。', 'May modify files or external state; verify previous effects before retrying.')
    }

    function RuntimeInputsPrompt(props) {
      var specs = props.task.inputs || []
      var initial = {}
      specs.forEach(function (spec) {
        initial[spec.key] = (props.initialValues && props.initialValues[spec.key] !== undefined)
          ? String(props.initialValues[spec.key])
          : (spec.defaultValue ?? '')
      })
      var values = React.useState(initial)
      var error = React.useState('')
      function submit(event) {
        event.preventDefault()
        for (var i = 0; i < specs.length; i++) {
          var spec = specs[i]
          var v = values[0][spec.key] ?? ''
          if (spec.required && !v.trim()) {
            error[1](tr('请填写必填参数：', 'Fill required input: ') + spec.label)
            return
          }
          if (v.length > 1000) {
            error[1](spec.label + tr(' 最多 1000 字。', ' must be at most 1000 chars.'))
            return
          }
        }
        error[1]('')
        var cleaned = {}
        Object.keys(values[0]).forEach(function (k) {
          if (values[0][k] !== '') cleaned[k] = values[0][k]
        })
        props.onSubmit(cleaned)
      }
      return h('form', { className: 'dbte-form-block', onSubmit: submit, 'aria-label': tr('填写本次运行参数', 'Runtime inputs') },
        h('div', { className: 'dbte-head' },
          h('h4', null, tr('运行参数 · ', 'Run inputs · ') + props.task.title),
          h('span', { className: 'dbte-spacer' }),
          button(tr('取消', 'Cancel'), props.onCancel)),
        h('p', { className: 'dbte-meta' }, tr('参数仅用于本次运行，不会修改原任务模板。', 'Values apply to this run only and will not edit the template.')),
        error[0] ? h('p', { className: 'dbte-note', 'data-kind': 'error', role: 'alert' }, error[0]) : null,
        specs.map(function (spec) {
          return h('label', { className: 'dbte-field', key: spec.key },
            h('span', null, spec.label, spec.required ? ' *' : '', ' ', h('code', { className: 'dbte-id' }, '{{' + spec.key + '}}')),
            spec.description ? h('span', { className: 'dbte-meta' }, spec.description) : null,
            h('input', {
              className: 'dbte-input',
              value: values[0][spec.key] ?? '',
              maxLength: 1000,
              required: spec.required,
              onChange: function (event) {
                var nextVal = event.target.value
                values[1](function (prev) { return { ...prev, [spec.key]: nextVal } })
                error[1]('')
              },
            }))
        }),
        h('div', { className: 'dbte-head' },
          h('button', { type: 'submit', className: 'dbte-btn', 'data-variant': 'primary', disabled: props.busy },
            tr('确认并排队运行', 'Queue run with inputs'))))
    }

    function ImportTasksPanel(props) {
      var raw = React.useState('')
      var parsed = React.useState(null)
      var error = React.useState('')
      var busy = React.useState(false)
      var result = React.useState(null)
      function inspect(text) {
        error[1]('')
        result[1](null)
        if (!text.trim()) { parsed[1](null); return }
        if (text.length > 262144) {
          error[1](tr('JSON 内容超过 256KB 限制。', 'JSON exceeds the 256KB limit.'))
          parsed[1](null)
          return
        }
        try {
          var data = JSON.parse(text)
          var list = Array.isArray(data) ? data : (data && Array.isArray(data.tasks) ? data.tasks : (data && data.title && Array.isArray(data.steps) ? [data] : null))
          if (!list || list.length === 0) {
            error[1](tr('未识别到任务数组或 dsh-task-template/v1 格式。', 'Expected a task list or dsh-task-template/v1 payload.'))
            parsed[1](null)
            return
          }
          if (list.length > 20) {
            error[1](tr('单次最多导入 20 条任务模板。', 'You can import up to 20 templates at a time.'))
            parsed[1](null)
            return
          }
          var rows = list.map(function (item, idx) {
            var issues = []
            if (!item || typeof item !== 'object') issues.push(tr('不是对象', 'Not an object'))
            else {
              if (typeof item.title !== 'string' || item.title.trim().length < 2) issues.push(tr('标题至少 2 字', 'Title min 2 chars'))
              if (!Array.isArray(item.steps) || item.steps.length === 0 || item.steps.length > 10) issues.push(tr('步骤需 1–10 个', 'Steps must be 1–10'))
              else if (item.steps.some(function (s) { return !s || typeof s.title !== 'string' || !s.title.trim() || typeof s.instruction !== 'string' || !s.instruction.trim() })) {
                issues.push(tr('存在缺少标题或指令的步骤', 'Step missing title or instruction'))
              }
            }
            return { index: idx, raw: item, title: item && typeof item.title === 'string' ? item.title : ('#' + (idx + 1)), stepCount: Array.isArray(item?.steps) ? item.steps.length : 0, issues: issues }
          })
          parsed[1](rows)
        } catch (err) {
          error[1](tr('JSON 解析失败：', 'Invalid JSON: ') + (err && err.message ? err.message : String(err)))
          parsed[1](null)
        }
      }
      function pickFile(event) {
        var file = event.target.files && event.target.files[0]
        if (!file) return
        if (file.size > 262144) { error[1](tr('文件超过 256KB 限制。', 'File exceeds the 256KB limit.')); return }
        var reader = new FileReader()
        reader.onload = function () {
          var content = String(reader.result || '')
          raw[1](content)
          inspect(content)
        }
        reader.readAsText(file)
      }
      function doImport() {
        var valid = (parsed[0] || []).filter(function (row) { return row.issues.length === 0 }).map(function (row) { return row.raw })
        if (valid.length === 0 || busy[0]) return
        busy[1](true)
        error[1]('')
        requestJson('/task-import', undefined, { session: props.session, tasks: valid }).then(function (res) {
          result[1](res.items || [])
          props.onImported?.()
        }).catch(function (err) {
          error[1](errorText(err))
        }).finally(function () { busy[1](false) })
      }
      var validCount = (parsed[0] || []).filter(function (r) { return r.issues.length === 0 }).length
      return h('section', { className: 'dbte-form-block', 'aria-label': tr('导入任务模板 JSON', 'Import task template JSON') },
        h('div', { className: 'dbte-head' },
          h('h4', null, tr('导入任务模板 JSON', 'Import templates (JSON)')),
          h('span', { className: 'dbte-spacer' }),
          button(tr('关闭', 'Close'), props.onClose)),
        h('p', { className: 'dbte-meta' }, tr('仅导入标题、描述、标签、参数和步骤；不会导入定时规则或历史记录。单次 ≤ 20 条、≤ 256KB。',
          'Imports template fields only (no schedules or history). Max 20 items, 256KB.')),
        h('input', { type: 'file', accept: '.json,application/json', onChange: pickFile, 'aria-label': tr('选择 JSON 文件', 'Choose JSON file') }),
        h('textarea', {
          className: 'dbte-prompt', value: raw[0], placeholder: '{"format":"dsh-task-template/v1","tasks":[...]}',
          'aria-label': tr('粘贴任务模板 JSON', 'Paste template JSON'),
          onChange: function (event) { raw[1](event.target.value); inspect(event.target.value) },
        }),
        error[0] ? h('p', { className: 'dbte-note', 'data-kind': 'error', role: 'alert' }, error[0]) : null,
        parsed[0] ? h('ul', { className: 'dbte-steps' }, parsed[0].map(function (row) {
          return h('li', { key: row.index },
            h('span', { className: 'dbte-tag', 'data-tone': row.issues.length ? 'bad' : 'ok' },
              row.issues.length ? tr('无效', 'Invalid') : tr('可导入', 'Ready')),
            h('div', null, h('strong', null, row.title), ' · ' + row.stepCount + tr(' 步', ' steps'),
              row.issues.length ? h('div', { className: 'dbte-note', 'data-kind': 'error' }, row.issues.join('；')) : null))
        })) : null,
        parsed[0] && validCount > 0 ? button(tr('导入合法项（', 'Import valid (') + validCount + tr('）', ')'), doImport,
          { 'data-variant': 'primary', disabled: busy[0] }) : null,
        result[0] ? h('div', { role: 'status', className: 'dbte-note', 'data-kind': 'ok' },
          tr('导入完成：成功 ', 'Imported: ') + result[0].filter(function (i) { return i.success }).length +
          tr(' / 失败 ', ' succeeded, ') + result[0].filter(function (i) { return !i.success }).length + tr('', ' failed')) : null)
    }

    var BOARD_CSS = [
      '.dbte-board,.dbte-panel[popover]{color-scheme:light dark;',
      '--dbte-bg-grouped:light-dark(#f5f5f7,#1c1c1e);--dbte-bg-cell:light-dark(#ffffff,#2c2c2e);',
      '--dbte-label:light-dark(#1d1d1f,#f5f5f7);--dbte-label-2:light-dark(#5b5b60,#aeaeb2);',
      '--dbte-sep:light-dark(rgba(60,60,67,.18),rgba(84,84,88,.56));',
      '--dbte-fill:light-dark(rgba(120,120,128,.12),rgba(120,120,128,.28));',
      '--dbte-fill-2:light-dark(#ededf0,#3a3a3c);',
      '--dbte-accent-fill:#006ee6;--dbte-accent-hover:#005ec5;--dbte-accent-text:light-dark(#0066cc,#66b2ff);',
      '--dbte-accent-tint:light-dark(#e5f1ff,#243f5c);',
      '--dbte-glass-bg:light-dark(rgba(250,250,252,.78),rgba(38,38,42,.78));',
      '--dbte-glass-border:light-dark(rgba(255,255,255,.72),rgba(255,255,255,.14));',
      '--dbte-ok:light-dark(#146c43,#8be0b0);--dbte-ok-bg:light-dark(#e6f5ec,#1b3a2b);--dbte-ok-dot:light-dark(#146c43,#6bd99a);',
      '--dbte-run:light-dark(#0055b3,#9ec5ff);--dbte-run-bg:light-dark(#e6f0ff,#1c2e4a);',
      '--dbte-warn:light-dark(#854d00,#f5cb7d);--dbte-warn-bg:light-dark(#fdf1da,#3d3018);--dbte-warn-dot:light-dark(#a65f00,#f5cb7d);',
      '--dbte-bad:light-dark(#a61b29,#ff9ea6);--dbte-bad-bg:light-dark(#fce8ea,#452227);--dbte-bad-dot:light-dark(#b41d2d,#ff8a93);',
      '--dbte-count:light-dark(#9a2700,#ffd8c7);--dbte-count-bg:light-dark(#fbe3da,#5c2419);',
      '--dbte-manual:light-dark(#71490b,#ffdf94);--dbte-manual-bg:light-dark(#fff2cd,#4a3310);',
      '--dbte-star-active:light-dark(#8f5400,#ffd166);',
      '--dbte-line:var(--dbte-sep);--dbte-soft:var(--dbte-fill);',
      '--dbte-muted:var(--dbte-label-2);--dbte-accent:var(--dbte-accent-text);',
      'font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","PingFang SC","Helvetica Neue",system-ui,sans-serif;',
      '-webkit-font-smoothing:antialiased;font-size:13px;line-height:1.5;text-align:left}',
      '.dbte-chip{display:inline-flex;align-items:center;gap:6px;min-height:30px;padding:5px 12px;border-radius:999px;',
      'border:1px solid var(--dbte-sep);background:var(--dbte-glass-bg);',
      'backdrop-filter:blur(16px) saturate(160%);-webkit-backdrop-filter:blur(16px) saturate(160%);',
      'color:var(--dbte-label);font:inherit;font-weight:500;cursor:pointer;',
      'box-shadow:0 1px 3px rgba(0,0,0,.08),inset 0 .5px 0 var(--dbte-glass-border);',
      'transition:background .15s ease,border-color .15s ease,color .15s ease,transform .12s ease}',
      '.dbte-chip:hover{background:var(--dbte-bg-cell);border-color:color-mix(in srgb,var(--dbte-accent-fill) 36%,var(--dbte-sep))}',
      '.dbte-chip[data-active="true"]{background:var(--dbte-accent-tint);color:var(--dbte-accent-text);',
      'border-color:color-mix(in srgb,var(--dbte-accent-fill) 42%,transparent);font-weight:600}',
      '.dbte-chip:active{transform:scale(.98)}',
      '.dbte-chip:focus-visible{outline:2px solid var(--dbte-accent-fill);outline-offset:2px}',
      '.dbte-panel[popover]{display:none;position:fixed;inset:auto 12px 12px 12px;margin:0 auto;box-sizing:border-box;',
      'width:min(42rem,calc(100vw - 24px));max-height:min(72dvh,680px);overflow:hidden;padding:0;',
      'border:1px solid var(--dbte-sep);border-radius:18px;',
      'background:var(--dbte-bg-grouped);color:var(--dbte-label);',
      'box-shadow:0 22px 54px rgba(0,0,0,.20),0 4px 14px rgba(0,0,0,.08),inset 0 .5px 0 var(--dbte-glass-border);',
      'transition:width .3s cubic-bezier(.32,.72,0,1),height .3s cubic-bezier(.32,.72,0,1),max-height .3s cubic-bezier(.32,.72,0,1)}',
      '.dbte-panel:popover-open{display:flex;flex-direction:column}',
      '@supports (position-area:top span-all) and (left:anchor(left)){',
      '.dbte-panel[popover]{position-area:top span-all;inset:auto;',
      'left:clamp(12px,anchor(left),max(12px,calc(100% - 42rem - 12px)));',
      'margin:0 0 8px;align-self:end;max-height:min(72dvh,680px,calc(100% - 20px))}}',
      '.dbte-panel[popover][data-wide=true]{position-area:none;inset:0;margin:auto;width:min(62rem,calc(100vw - 24px));height:86dvh;max-height:86dvh}',
      '.dbte-panel .dbte-filters{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;margin:0 0 10px}',
      '.dbte-panel .dbte-filters details.dbte-form-block{border:0;background:transparent;box-shadow:none;padding:4px 0;gap:0;color:var(--dbte-label-2)}',
      '.dbte-panel .dbte-filters details[open]{width:100%;padding:10px 12px;border:1px solid var(--dbte-sep);border-radius:14px;background:var(--dbte-bg-cell);color:var(--dbte-label)}',
      '.dbte-filters summary{font-weight:600;color:var(--dbte-label-2)}',
      '.dbte-filters .dbte-field-row{padding-block:8px}',
      '.dbte-panel .dbte-board-body .dbte-toolbar{margin-bottom:8px}',
      '.dbte-panel .dbte-management-row{border:1px solid var(--dbte-sep);border-radius:14px;padding:10px 12px;',
      'background:var(--dbte-bg-cell);box-shadow:0 1px 2px rgba(0,0,0,.03);box-sizing:border-box;',
      'transition:border-color .16s ease,box-shadow .16s ease}',
      '.dbte-panel .dbte-management-row:focus-within,.dbte-panel .dbte-management-row:hover{',
      'border-color:color-mix(in srgb,var(--dbte-accent-fill) 48%,var(--dbte-sep));box-shadow:0 3px 10px rgba(0,0,0,.06)}',
      '.dbte-panel .dbte-management-row .dbte-task-row{border:none;padding:2px 0;background:transparent;box-shadow:none}',
      '.dbte-panel .dbte-management-row .dbte-task-row:hover{background:transparent;border-color:transparent;box-shadow:none}',
      '.dbte-panel .dbte-management-row .dbte-btn[data-variant=primary]{background:var(--dbte-accent-tint);color:var(--dbte-accent-text);border-color:transparent;font-weight:600}',
      '.dbte-panel .dbte-management-row .dbte-btn[data-variant=primary]:hover:not(:disabled){background:var(--dbte-accent-fill);color:#ffffff}',
      '.dbte-panel .dbte-board-body{overflow-wrap:anywhere;scroll-padding-top:64px;background:var(--dbte-bg-grouped)}',
      '.dbte-panel .dbte-board-header{max-height:35dvh;overflow:auto;background:var(--dbte-glass-bg);',
      'backdrop-filter:blur(24px) saturate(180%);-webkit-backdrop-filter:blur(24px) saturate(180%)}',
      '.dbte-panel .dbte-board-header .dbte-btn:not(.dbte-close){border:1px solid transparent;background:transparent;padding:5px 9px;color:var(--dbte-label)}',
      '.dbte-panel .dbte-board-header .dbte-btn:not(.dbte-close):hover:not(:disabled){background:var(--dbte-fill)}',
      '.dbte-panel .dbte-board-header .dbte-btn[aria-pressed=true]{background:var(--dbte-accent-tint);color:var(--dbte-accent-text);font-weight:600}',
      '.dbte-panel .dbte-center-nav{display:flex;align-items:center;gap:3px;flex-wrap:wrap;padding:3px;margin:0 0 12px;',
      'border:0;border-bottom:0;border-radius:11px;background:var(--dbte-fill)}',
      '.dbte-panel .dbte-center-nav .dbte-btn{border:0;background:transparent;padding:5px 10px;min-height:30px;',
      'border-radius:8px;color:var(--dbte-label-2);font-weight:500;transition:background .16s ease,color .16s ease,box-shadow .16s ease}',
      '.dbte-panel .dbte-center-nav .dbte-btn:hover:not(:disabled):not([aria-pressed=true]){background:color-mix(in srgb,var(--dbte-bg-cell) 55%,transparent);color:var(--dbte-label)}',
      '.dbte-panel .dbte-center-nav .dbte-btn[aria-pressed=true]{background:var(--dbte-bg-cell);color:var(--dbte-label);font-weight:600;',
      'box-shadow:0 1px 3px rgba(0,0,0,.12),0 0 0 .5px var(--dbte-sep)}',
      '.dbte-board [data-count]::after{content:attr(data-count);margin-inline-start:5px;padding:1px 6px;border-radius:999px;',
      'font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;background:var(--dbte-count-bg);color:var(--dbte-count)}',
      '.dbte-panel .dbte-btn:is([data-variant=primary],[type=submit]){background:var(--dbte-accent-fill);color:#ffffff;border-color:transparent;font-weight:600}',
      '.dbte-panel .dbte-btn:is([data-variant=primary],[type=submit]):hover:not(:disabled){background:var(--dbte-accent-hover)}',
      '.dbte-panel .dbte-btn:is([data-variant=ghost],[data-variant=star]){background:transparent;border-color:transparent;color:var(--dbte-accent-text);padding-inline:5px}',
      '.dbte-panel .dbte-btn:is([data-variant=ghost],[data-variant=star]):hover:not(:disabled){background:var(--dbte-fill)}',
      '.dbte-panel .dbte-btn[data-variant=star]{font-size:18px;line-height:1}',
      '.dbte-panel .dbte-btn[data-variant=star][aria-pressed=true]{color:var(--dbte-star-active)}',
      '.dbte-panel summary{cursor:pointer}',
      '.dbte-panel .dbte-schedule{border-block:1px solid var(--dbte-sep);padding-block:12px;margin-block:12px}',
      '.dbte-flow,.dbte-tags{display:flex;gap:5px;flex-wrap:wrap;font-size:12px}',
      '.dbte-flow span,.dbte-tags span{border-radius:7px;padding:2px 7px;background:var(--dbte-fill);color:var(--dbte-label);overflow-wrap:anywhere}',
      '.dbte-panel .dbte-task-content{display:grid;min-width:0;gap:4px}',
      '.dbte-panel .dbte-task-content .dbte-task-meta{font-size:12px;line-height:1.4;color:var(--dbte-label-2);font-variant-numeric:tabular-nums}',
      '.dbte-panel .dbte-task-content .dbte-task-name{font-size:13.5px;color:var(--dbte-label)}',
      '.dbte-panel .dbte-btn{max-width:100%;white-space:normal;overflow-wrap:anywhere}',
      '.dbte-panel .dbte-row,.dbte-panel .dbte-head{flex-wrap:wrap}',
      '.dbte-panel .dbte-kv{grid-template-columns:minmax(0,auto) minmax(0,1fr)}',
      '.dbte-panel .dbte-board-header .dbte-session{max-width:100%}',
      '.dbte-panel .dbte-board-body .dbte-notice{margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.dbte-panel .dbte-session{font-size:12px;min-width:0;overflow-wrap:anywhere;cursor:pointer;color:var(--dbte-label-2)}',
      '.dbte-session[data-manual]{background:var(--dbte-manual-bg);color:var(--dbte-manual);padding:4px 9px;border-radius:9px;font-weight:500}',
      '.dbte-panel .dbte-callout{padding:10px 12px;margin:8px 0;border-radius:10px;background:var(--dbte-accent-tint);color:var(--dbte-label);border-inline-start:3px solid var(--dbte-accent-fill);overflow-wrap:anywhere}',
      '.dbte-panel .dbte-btn[data-variant=danger]{color:var(--dbte-bad);background:var(--dbte-bad-bg);border-color:color-mix(in srgb,var(--dbte-bad) 32%,transparent);font-weight:500}',
      '.dbte-panel .dbte-btn[data-variant=danger]:hover:not(:disabled){background:color-mix(in srgb,var(--dbte-bad) 16%,var(--dbte-bad-bg))}',
      '.dbte-panel .dbte-run-hint{font-size:12px;color:var(--dbte-label-2);margin-bottom:8px}',
      '.dbte-panel [aria-invalid=true]{outline:2px solid var(--dbte-bad-dot);outline-offset:1px}',
      '.dbte-sticky{position:sticky;top:0;z-index:2;background:var(--dbte-glass-bg);',
      'backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%);',
      'border:1px solid var(--dbte-sep);border-radius:12px;padding:8px 12px;box-shadow:0 4px 14px rgba(0,0,0,.08)}',
      '.dbte-panel .dbte-history li{display:grid;grid-template-columns:minmax(0,1fr);gap:4px}',
      '.dbte-panel .dbte-history .dbte-btn{white-space:normal;overflow-wrap:anywhere;text-align:start;width:100%}',
      '.dbte-history p{margin:0}',
      '.dbte-panel .dbte-board-header{flex-wrap:wrap;flex:none;display:flex;align-items:center;justify-content:space-between;',
      'gap:10px;padding:12px 16px;border-bottom:1px solid var(--dbte-sep)}',
      '.dbte-board-header h2{margin:0;color:var(--dbte-label);font-size:15px;line-height:1.35;font-weight:650;letter-spacing:-.015em}',
      '.dbte-board-body{min-height:0;overflow:auto;overscroll-behavior:contain;padding:14px 16px 14px}',
      '.dbte-panel .dbte-head{display:flex;flex-direction:row;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px}',
      '.dbte-panel .dbte-head h3{margin:0;font-size:15px;font-weight:650;letter-spacing:-.015em;color:var(--dbte-label)}',
      '.dbte-panel .dbte-head h4{margin:0;font-size:13px;font-weight:650;color:var(--dbte-label);overflow-wrap:anywhere}',
      '.dbte-panel .dbte-spacer{flex:1 1 auto}',
      '.dbte-panel .dbte-btn{border:1px solid var(--dbte-sep);background:var(--dbte-bg-cell);color:var(--dbte-label);font:inherit;',
      'cursor:pointer;padding:5px 11px;min-height:30px;border-radius:9px;white-space:normal;',
      'transition:background .15s ease,border-color .15s ease,color .15s ease,transform .12s ease}',
      '.dbte-panel .dbte-btn:hover:not(:disabled){background:var(--dbte-fill)}',
      '.dbte-panel .dbte-btn:active:not(:disabled){transform:scale(.98)}',
      '.dbte-panel .dbte-btn:disabled{opacity:.46;cursor:not-allowed}',
      '.dbte-panel .dbte-close{display:grid;place-items:center;width:30px;height:30px;padding:0;border-radius:999px;',
      'border-color:transparent;background:transparent;color:var(--dbte-label-2);font-size:20px;line-height:1}',
      '.dbte-panel .dbte-close:hover:not(:disabled){background:var(--dbte-fill);color:var(--dbte-label)}',
      '.dbte-panel :is(button,input,select,textarea,summary):focus-visible{outline:2px solid var(--dbte-accent-fill);outline-offset:2px}',
      '.dbte-panel .dbte-input,.dbte-panel .dbte-select{box-sizing:border-box;min-height:34px;min-width:0;',
      'border:1px solid var(--dbte-sep);background:var(--dbte-fill-2);color:var(--dbte-label);font:inherit;',
      'padding:5px 10px;border-radius:9px;transition:border-color .15s ease,box-shadow .15s ease,background .15s ease}',
      '.dbte-panel .dbte-input:focus,.dbte-panel .dbte-select:focus{outline:none;border-color:var(--dbte-accent-fill);',
      'box-shadow:0 0 0 3px color-mix(in srgb,var(--dbte-accent-fill) 26%,transparent);background:var(--dbte-bg-cell)}',
      '.dbte-panel .dbte-input::placeholder{color:var(--dbte-label-2);opacity:1}',
      '.dbte-panel .dbte-select{padding-right:20px}',
      '.dbte-panel .dbte-toolbar{display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;align-items:center;',
      'gap:8px;margin-bottom:10px}',
      '.dbte-panel .dbte-toolbar .dbte-btn{min-height:34px}',
      '@media (max-width:600px){.dbte-panel .dbte-toolbar{grid-template-columns:minmax(0,1fr) auto}',
      '.dbte-panel .dbte-toolbar .dbte-input{grid-column:1/-1}}',
      '.dbte-panel .dbte-row{display:flex;align-items:center;gap:8px;padding:8px 8px;border-top:1px solid var(--dbte-sep)}',
      '.dbte-panel button.dbte-row{width:100%;font:inherit;color:var(--dbte-label);background:transparent;border:0;text-align:left}',
      '.dbte-panel .dbte-row:first-child{border-top:0}',
      '.dbte-panel .dbte-row[data-clickable="true"]{cursor:pointer;border-radius:10px;transition:background .15s ease}',
      '.dbte-panel .dbte-row[data-clickable="true"]:hover{background:var(--dbte-fill)}',
      '.dbte-panel .dbte-title{font-weight:650;flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dbte-label)}',
      '.dbte-panel .dbte-task-list{display:grid;gap:8px}',
      '.dbte-panel .dbte-task-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 10px;align-items:center;',
      'width:100%;min-width:0;padding:10px 12px;border:1px solid var(--dbte-sep);border-radius:14px;',
      'background:var(--dbte-bg-cell);color:var(--dbte-label);text-align:left;font:inherit;cursor:pointer;',
      'box-shadow:0 1px 2px rgba(0,0,0,.03);transition:border-color .16s ease,box-shadow .16s ease,background .16s ease}',
      '.dbte-panel .dbte-task-row:hover{background:var(--dbte-bg-cell);border-color:color-mix(in srgb,var(--dbte-accent-fill) 48%,var(--dbte-sep));box-shadow:0 3px 10px rgba(0,0,0,.06)}',
      '.dbte-task-name{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:var(--dbte-label)}',
      '.dbte-task-meta{display:block;color:var(--dbte-label-2);font-size:11.5px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}',
      '.dbte-panel .dbte-prompt{box-sizing:border-box;width:100%;min-height:84px;resize:vertical;',
      'padding:9px 10px;border:1px solid var(--dbte-sep);border-radius:10px;font:inherit;background:var(--dbte-fill-2);color:var(--dbte-label)}',
      '.dbte-panel .dbte-list-group{margin:10px 0 2px;color:var(--dbte-label-2);font-size:11.5px;font-weight:600;letter-spacing:.02em;padding-inline:2px}',
      '.dbte-panel .dbte-recovery-plan{display:grid;gap:10px}',
      '.dbte-panel .dbte-recovery-plan p{margin:0}',
      '.dbte-panel .dbte-recovery-check{display:flex;align-items:flex-start;gap:6px}',
      '.dbte-panel .dbte-recovery-steps{margin:0;padding-left:1.5em}',
      '.dbte-panel .dbte-task-name,.dbte-panel .dbte-recovery-steps{overflow-wrap:anywhere}',
      '.dbte-task-status{display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:5px}',
      '.dbte-panel .dbte-list-message{display:grid;gap:5px;padding:22px 16px;border:1px solid var(--dbte-sep);',
      'border-radius:14px;background:var(--dbte-bg-cell);color:var(--dbte-label-2);text-align:center}',
      '.dbte-list-message strong{color:var(--dbte-label);font-weight:650}',
      '.dbte-panel .dbte-board-footer{margin-top:14px;padding-top:10px;border-top:1px solid var(--dbte-sep);',
      'color:var(--dbte-label-2);font-size:11.5px}',
      '.dbte-board-footer summary{width:fit-content;cursor:pointer;font-weight:500}',
      '.dbte-board-footer p{margin:6px 0 0}',
      '.dbte-panel .dbte-session-form{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;margin:10px 0}',
      '.dbte-meta{color:var(--dbte-label-2);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}',
      '.dbte-id{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dbte-label-2);font-size:11.5px;font-variant-numeric:tabular-nums}',
      '.dbte-tag{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;',
      'font-size:11.5px;font-weight:550;border:1px solid transparent;white-space:nowrap}',
      '.dbte-tag::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}',
      '.dbte-tag[data-tone="ok"]{color:var(--dbte-ok);background:var(--dbte-ok-bg)}',
      '.dbte-tag[data-tone="run"]{color:var(--dbte-run);background:var(--dbte-run-bg)}',
      '.dbte-tag[data-tone="warn"]{color:var(--dbte-warn);background:var(--dbte-warn-bg)}',
      '.dbte-tag[data-tone="warn"]::before{border-radius:1px;transform:rotate(45deg)}',
      '.dbte-tag[data-tone="bad"]{color:var(--dbte-bad);background:var(--dbte-bad-bg)}',
      '.dbte-tag[data-tone="bad"]::before{border-radius:2px}',
      '.dbte-tag[data-tone="mute"]{color:var(--dbte-label-2);background:var(--dbte-fill)}',
      '.dbte-panel .dbte-note{color:var(--dbte-label-2)}',
      '.dbte-panel .dbte-form,.dbte-panel .dbte-form-block{display:grid;gap:10px;min-width:0}',
      '.dbte-panel .dbte-form-block{margin:0;padding:12px 14px;border:1px solid var(--dbte-sep);border-radius:14px;background:var(--dbte-bg-cell)}',
      '.dbte-panel details.dbte-form-block>summary{cursor:pointer;font-weight:600}',
      '.dbte-panel .dbte-times{display:grid;gap:8px;min-width:0;overflow-wrap:anywhere}',
      '.dbte-panel .dbte-times li{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,205px),1fr));gap:6px;border-top:1px solid var(--dbte-sep);padding-block:8px}',
      '.dbte-panel .dbte-times ol{padding:0;margin:0}',
      '.dbte-panel .dbte-field{display:grid;align-content:start;gap:4px;min-width:0}',
      '.dbte-panel .dbte-field :is(input:not([type=checkbox]),select,textarea){width:100%;max-width:100%;box-sizing:border-box}',
      '.dbte-panel .dbte-field-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,145px),1fr));gap:8px}',
      '.dbte-panel .dbte-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,136px),1fr));gap:10px}',
      '.dbte-panel .dbte-metrics .dbte-btn{display:flex;flex-direction:column;align-items:flex-start;gap:4px;',
      'padding:12px 14px;border-radius:14px;background:var(--dbte-bg-cell);border:1px solid var(--dbte-sep);',
      'text-align:left;box-shadow:0 1px 2px rgba(0,0,0,.04)}',
      '.dbte-panel .dbte-metrics .dbte-btn:hover:not(:disabled){border-color:color-mix(in srgb,var(--dbte-accent-fill) 48%,var(--dbte-sep));',
      'background:var(--dbte-bg-cell);box-shadow:0 4px 12px rgba(0,0,0,.07)}',
      '.dbte-metric-label{font-size:12px;font-weight:500;color:var(--dbte-label-2);line-height:1.35}',
      '.dbte-metric-sep{display:none}',
      '.dbte-metric-value{font-size:22px;line-height:1.2;font-weight:650;letter-spacing:-.02em;font-variant-numeric:tabular-nums;color:var(--dbte-label)}',
      '.dbte-panel .dbte-metrics .dbte-btn[data-metric="attention"][data-positive="true"]{background:var(--dbte-warn-bg);border-color:color-mix(in srgb,var(--dbte-warn) 28%,transparent)}',
      '.dbte-panel .dbte-metrics .dbte-btn[data-metric="attention"][data-positive="true"] .dbte-metric-value{color:var(--dbte-warn)}',
      '.dbte-panel .dbte-metrics .dbte-btn[data-metric="failed"][data-positive="true"]{background:var(--dbte-bad-bg);border-color:color-mix(in srgb,var(--dbte-bad) 28%,transparent)}',
      '.dbte-panel .dbte-metrics .dbte-btn[data-metric="failed"][data-positive="true"] .dbte-metric-value{color:var(--dbte-bad)}',
      '.dbte-panel .dbte-metrics .dbte-btn[data-metric="running"][data-positive="true"]{background:var(--dbte-run-bg);border-color:color-mix(in srgb,var(--dbte-run) 24%,transparent)}',
      '.dbte-panel .dbte-metrics .dbte-btn[data-metric="running"][data-positive="true"] .dbte-metric-value{color:var(--dbte-run)}',
      '.dbte-panel .dbte-task-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px}',
      '.dbte-panel .dbte-management-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px}',
      '.dbte-panel .dbte-note[data-kind="error"]{color:var(--dbte-bad-dot);font-weight:500}',
      '.dbte-panel .dbte-note[data-kind="ok"]{color:var(--dbte-ok-dot);font-weight:500}',
      '.dbte-bar{height:6px;border-radius:999px;background:var(--dbte-fill);overflow:hidden;margin-top:8px}',
      '.dbte-bar > i{display:block;height:100%;border-radius:999px;background:var(--dbte-accent-fill);transition:width .3s cubic-bezier(.32,.72,0,1)}',
      '.dbte-steps{margin:8px 0 0;padding:0;list-style:none}',
      '.dbte-steps li{display:flex;gap:9px;padding:6px 0;align-items:flex-start;border-top:1px solid var(--dbte-sep)}',
      '.dbte-steps li:first-child{border-top:0}',
      '.dbte-dot{width:8px;height:8px;border-radius:50%;margin-top:5px;flex:0 0 auto;background:var(--dbte-label-2)}',
      '.dbte-dot[data-s="completed"]{background:var(--dbte-ok-dot)}',
      '.dbte-dot[data-s="running"]{background:var(--dbte-accent-fill)}',
      '.dbte-dot[data-s="failed"]{background:var(--dbte-bad-dot);border-radius:2px}',
      '.dbte-dot[data-s="skipped"]{background:var(--dbte-label-2);opacity:.7}',
      '.dbte-kv{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:8px 0 0}',
      '.dbte-kv dt{color:var(--dbte-label-2);font-weight:500}',
      '.dbte-kv dd{margin:0;word-break:break-word;font-variant-numeric:tabular-nums}',
      '.dbte-empty{padding:18px 8px;color:var(--dbte-label-2);text-align:center}',
      '.dbte-error{padding:10px 12px;border-radius:12px;border:1px solid color-mix(in srgb,var(--dbte-bad) 32%,transparent);',
      'background:var(--dbte-bad-bg);color:var(--dbte-bad);margin:6px 0}',
      '.dbte-chip[data-running="true"]::after{content:"";width:7px;height:7px;border-radius:50%;background:var(--dbte-accent-fill);margin-inline-start:3px;flex:none}',
      '.dbte-quick-filters{display:flex;align-items:center;gap:6px;overflow-x:auto;padding-block:2px 6px;margin-bottom:4px;scrollbar-width:thin}',
      '.dbte-pill-filter{flex:none;display:inline-flex;align-items:center;gap:4px;min-height:26px;padding:3px 10px;border-radius:999px;',
      'border:1px solid var(--dbte-sep);background:var(--dbte-bg-cell);color:var(--dbte-label-2);font:inherit;font-size:12px;font-weight:500;cursor:pointer;',
      'transition:background .15s ease,color .15s ease,border-color .15s ease}',
      '.dbte-pill-filter:hover{color:var(--dbte-label);background:var(--dbte-fill)}',
      '.dbte-pill-filter[aria-pressed="true"]{background:var(--dbte-accent-tint);color:var(--dbte-accent-text);border-color:color-mix(in srgb,var(--dbte-accent-fill) 42%,transparent);font-weight:600}',
      '.dbte-tag-btn{border:1px solid transparent;border-radius:7px;padding:2px 7px;background:var(--dbte-fill);color:var(--dbte-label);',
      'font:inherit;font-size:11.5px;cursor:pointer;overflow-wrap:anywhere;transition:background .15s ease,color .15s ease,border-color .15s ease}',
      '.dbte-tag-btn:hover{background:var(--dbte-accent-tint);color:var(--dbte-accent-text);border-color:color-mix(in srgb,var(--dbte-accent-fill) 35%,transparent)}',
      '.dbte-row-tags{grid-column:1 / -1;display:flex;gap:5px;flex-wrap:wrap;align-items:center;padding-top:2px}',
      '.dbte-health-bar{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:10px 0}',
      '.dbte-health-tile{display:flex;flex-direction:column;gap:2px;padding:9px 11px;border-radius:12px;background:var(--dbte-bg-cell);border:1px solid var(--dbte-sep)}',
      '.dbte-health-tile[data-alert="true"]{background:var(--dbte-bad-bg);border-color:color-mix(in srgb,var(--dbte-bad) 28%,transparent)}',
      '.dbte-health-tile[data-alert="true"] .dbte-health-value{color:var(--dbte-bad)}',
      '.dbte-health-label{font-size:11.5px;color:var(--dbte-label-2);font-weight:500}',
      '.dbte-health-value{font-size:16px;font-weight:650;color:var(--dbte-label);font-variant-numeric:tabular-nums}',
      '.dbte-history-card,.dbte-attention-card{display:grid;gap:6px;padding:11px 13px;border-radius:14px;background:var(--dbte-bg-cell);border:1px solid var(--dbte-sep);box-shadow:0 1px 2px rgba(0,0,0,.03);min-width:0}',
      '.dbte-history-card:hover,.dbte-attention-card:hover{border-color:color-mix(in srgb,var(--dbte-accent-fill) 42%,var(--dbte-sep))}',
      '.dbte-card-list{display:grid;gap:8px;margin:8px 0 0;padding:0;list-style:none}',
      '.dbte-template-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:8px;margin-top:8px}',
      '.dbte-template-card{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:10px 12px;border-radius:12px;',
      'background:var(--dbte-bg-cell);border:1px solid var(--dbte-sep);color:var(--dbte-label);font:inherit;text-align:left;cursor:pointer}',
      '.dbte-template-card:hover{border-color:color-mix(in srgb,var(--dbte-accent-fill) 48%,var(--dbte-sep));background:var(--dbte-accent-tint)}',
      '.dbte-bookmarks{display:grid;gap:6px;margin-top:10px}',
      '.dbte-bookmark-row{display:flex;align-items:center;gap:6px;padding:6px 10px;border-radius:10px;background:var(--dbte-bg-cell);border:1px solid var(--dbte-sep)}',
      '.dbte-input-spec{display:grid;gap:6px;padding:10px;border-radius:10px;border:1px solid var(--dbte-sep);background:var(--dbte-bg-grouped)}',
      '.dbte-panel .dbte-attention-card .dbte-head{margin-bottom:0}',
      '.dbte-panel .dbte-history-card .dbte-head{margin-bottom:0}',
      '.dbte-policy-hint{font-size:11.5px;color:var(--dbte-label-2);margin:0}',
      '@media (max-width:640px){.dbte-health-bar{grid-template-columns:minmax(0,1fr)}}',
      '@media (max-width:640px){.dbte-panel .dbte-board-header{gap:4px;padding:8px 10px}.dbte-board-body{padding:10px}',
      '.dbte-panel .dbte-board-body .dbte-toolbar{grid-template-columns:minmax(0,1fr) auto auto;gap:6px}',
      '.dbte-panel .dbte-board-body .dbte-task-row{grid-template-columns:minmax(0,1fr)}.dbte-panel .dbte-task-status{justify-content:start}',
      '.dbte-panel .dbte-board-body .dbte-management-row{grid-template-columns:1fr;gap:6px}',
      '.dbte-panel .dbte-board-body .dbte-task-actions{display:grid;grid-template-columns:auto auto;justify-items:center;gap:4px}',
      '.dbte-panel .dbte-task-actions [data-variant=primary]{grid-column:1 / -1}',
      '.dbte-panel .dbte-board-body .dbte-center-nav{gap:2px;margin:0 0 8px;padding:3px}',
      '.dbte-panel .dbte-board-body .dbte-center-nav .dbte-btn{font-size:12px;padding:5px 8px;min-height:36px}',
      '.dbte-panel .dbte-btn{min-height:36px}}',
      '@media (prefers-reduced-motion:reduce){.dbte-chip,.dbte-panel[popover],.dbte-panel .dbte-btn,',
      '.dbte-panel .dbte-center-nav .dbte-btn,.dbte-panel .dbte-row[data-clickable="true"],.dbte-panel .dbte-management-row,.dbte-panel .dbte-task-row,',
      '.dbte-panel .dbte-input,.dbte-panel .dbte-select,.dbte-bar > i{transition:none}',
      '.dbte-chip:active,.dbte-panel .dbte-btn:active:not(:disabled){transform:none}}',
      '@media (prefers-reduced-transparency:reduce){.dbte-board,.dbte-panel[popover]{--dbte-glass-bg:light-dark(#f5f5f7,#1c1c1e)}',
      '.dbte-chip,.dbte-panel .dbte-board-header,.dbte-sticky{backdrop-filter:none;-webkit-backdrop-filter:none}}',
      '@media (prefers-contrast:more){.dbte-board,.dbte-panel[popover]{--dbte-sep:light-dark(rgba(0,0,0,.42),rgba(255,255,255,.45));',
      '--dbte-label-2:light-dark(#2c2c2e,#e5e5ea)}.dbte-panel .dbte-btn{border-width:1.5px}}'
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
    function retrySeconds(response) {
      var raw = response.headers?.get('retry-after')?.trim() || ''
      if (/^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) return Number(raw)
      if (/^[a-z]{3}, \d\d [a-z]{3} \d{4} \d\d:\d\d:\d\d GMT$/i.test(raw) && Number.isFinite(Date.parse(raw))) {
        return Math.max(0, Math.ceil((Date.parse(raw) - Date.now()) / 1000))
      }
      return 3
    }

    function errorText(error) {
      var english = {
        TASK_NOT_FOUND: 'Task not found. Check the session and refresh.',
        TASK_ALREADY_RUNNING: 'A run is already active. Check its status.',
        TASK_REVISION_CONFLICT: 'The record changed. Refresh and check before retrying.',
        TASK_REQUEST_CONFLICT: 'Request reused with different inputs. Review the original operation.',
        TASK_RATE_LIMITED: 'Too many requests. Wait before retrying.',
        TASK_LIVENESS_CHANGED: 'Run status changed. Check the executor again.',
        TASK_LIVENESS_UNVERIFIED: 'Check the executor before continuing.',
        TASK_INVALID_STEPS: 'Check step titles, instructions and order.',
        TASK_RUN_NOT_FOUND: 'Check the session and refresh to find the run.',
        TASK_RUN_ALREADY_FINISHED: 'Run already finished. Refresh to see the result.',
        TASK_STEP_ORDER_INVALID: 'Check the current step before continuing.',
        TASK_PERMISSION_DENIED: 'Check permissions, limits and the selected session.',
        TASK_SCHEDULE_UNAVAILABLE: 'Check whether DSH Schedule is enabled.',
        TASK_SCHEDULE_FAILED: 'Check the schedule journal before retrying.',
        TASK_STORAGE_ERROR: 'Storage error. Check diagnostics before retrying.',
        TASK_RUN_INTERRUPTED: 'Run interrupted. Review the recovery plan.',
        TASK_MAX_CONCURRENCY: 'Run limit reached. Wait for another run to finish.',
        TASK_INVALID_ARGUMENTS: 'Check the submitted fields, including dates, rules and time zones.',
        TASK_INTERNAL_ERROR: 'Check diagnostics and the operation status before retrying.'
      }
      var hint = Object.hasOwn(english, error.code) ? english[error.code] + ' (' + error.code + ')' :
        error.status ? 'Request failed (HTTP ' + error.status + '). Check the current status.' :
        'Check the connection and refresh before retrying.'
      var chinese = {
        TASK_REVISION_CONFLICT: '请刷新并核对改动，再决定是否重试。',
        TASK_INVALID_ARGUMENTS: '请检查填写内容，尤其是日期、规则和时区。',
        TASK_PERMISSION_DENIED: '请核对权限、限制和所选会话。',
        TASK_SCHEDULE_UNAVAILABLE: '请确认 DSH 已启用定时服务。',
        TASK_SCHEDULE_FAILED: '请先核对定时操作记录，再决定是否重试。'
      }
      var action = Object.hasOwn(chinese, error.code) ? chinese[error.code] :
        !error.status && !error.code ? '请检查连接，刷新后核对操作结果。' : ''
      return tr([error.message, action].filter(Boolean).join(' '),
        hint + (error.status && error.message ? ' · ' + error.message : ''))
    }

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
            throw Object.assign(new Error(tr('无法读取宿主响应','Unreadable host response') + ' (' + response.status + ')'),
              {status:response.status,retryAfter:retrySeconds(response)})
          }
          if (!response.ok || (payload && payload.error)) {
            var message = payload && payload.error && payload.error.message ? payload.error.message : tr('请求失败（' + response.status + '）', 'Request failed (' + response.status + ')')
            var failure = new Error(message)
            failure.code = payload && payload.error ? payload.error.code : undefined
            failure.status=response.status
            failure.retryAfter=retrySeconds(response)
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
     * 启动清单和地址栏。全都取不到时返回空串，由面板提示用户
     * 粘贴会话 id——宁可显示空态，也不猜一个别人的会话去查数据。
     */
    function validSessionId(value) {
      return typeof value === 'string' && /^[A-Za-z0-9_-]{6,128}$/.test(value)
    }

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
          candidates.push(search.get('session'), search.get('sessionId'))
          if (window.location.hash) {
            var hash = new URLSearchParams(window.location.hash.replace(/^#/, ''))
            candidates.push(hash.get('session'), hash.get('sessionId'))
          }
        } catch (error) {
          /* 地址栏不可解析时继续用后面的来源 */
        }
      }
      for (var i = 0; i < candidates.length; i++) {
        var value = candidates[i]
        if (validSessionId(value)) return value
      }
      return ''
    }

    var TASK_STATUS_LABELS = { get active() { return tr('活动中', "Active") }, get paused() { return tr('已暂停', "Paused") }, get archived() { return tr('已归档', "Archived") } }
    var RUN_STATUS_LABELS = {
      get queued() { return tr('排队中', "Queued") },
      get running() { return tr('执行中', "Running") },
      get blocked() { return tr('待处理', "Needs attention") },
      get succeeded() { return tr('已完成', "Completed") },
      get failed() { return tr('失败', "Failed") },
      get interrupted() { return tr('已中断', "Interrupted") },
      get skipped() { return tr('已跳过', "Skipped") },
    }
    var STEP_STATUS_LABELS = {
      get pending() { return tr('等待执行', "Pending") },
      get running() { return tr('正在执行', "Running") },
      get completed() { return tr('已完成', "Completed") },
      get failed() { return tr('失败', "Failed") },
      get skipped() { return tr('已跳过', "Skipped") },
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
      }) : tr('未记录', "Unavailable")
    }

    function timeView(value) {
      return h('time', { dateTime: value || undefined, title: value || undefined }, shortTime(value))
    }

    function activeRun(run) {
      return !!run && !run.queueExpired && (run.status === 'queued' || run.status === 'running')
    }

    function runLabel(run) {
      if (run.queueExpired) return tr('认领期限已过', "Claim expired")
      if (run.awaitingAgent && run.health !== 'timeout' && run.health !== 'suspected_stale') return tr('等待 Agent 认领', "Awaiting Agent claim")
      if (run.health === 'suspected_stale') return tr('疑似失联', "Possibly disconnected")
      if (run.health === 'timeout') return tr('已超时', "Timed out")
      if (run.health === 'awaiting_confirmation') return tr('等待确认', "Awaiting verification")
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
        (snapshot.data ? tr('更新失败，当前为上次数据。','Refresh failed. Showing previous data. ') : '') +
          errorText(snapshot.error),
        ' ',
        h('button', { type: 'button', className: 'dbte-btn', onClick: retry }, tr('重试','Retry')))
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

    function exampleTask() { return tr('请在当前会话创建并手动执行一次名为「整理示例待办」的后台测试任务。', "Create and run a test task called “Organize sample to-dos” in this conversation. ") +
      tr('示例输入是「周三前整理会议纪要」和「下周补读一篇资料」。第一步提取两条待办，第二步将待办整理为包含事项与期限的表格。', "Extract two items from “Write meeting notes by Wednesday” and “Read an article next week”, then put the items and deadlines in a table. ") +
      tr('两步都必需，请分别上报执行状态和结果，最后提交运行终态并告诉我任务名称。只处理这段文字，输出留在当前对话和任务记录中。', "Both steps are required. Report progress, results and final status. Use only this text and keep output in this conversation and the task record.")

    }

    function CopyPrompt(props) {
      var result = React.useState('')
      React.useEffect(function () {
        if (result[0] !== 'copied') return
        var timer = setTimeout(function () { result[1]('') }, 4000)
        return function () { clearTimeout(timer) }
      }, [result[0]])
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
          ? h('div', { role: 'status' }, props.copied ?? tr('已复制。', "Copied."),
              props.onClose ? button(tr('收起并返回对话','Close and return to chat'), props.onClose) : null)
          : null,
        result[0] === 'manual'
          ? h('textarea', { className: 'dbte-prompt', readOnly: true, 'aria-label': props.manualLabel ?? tr('手动复制指令', "Copy manually"), value: props.text })
          : null)
    }

    function Bar(props) {
      var percent = typeof props.percent === 'number' ? Math.max(0, Math.min(100, props.percent)) : 0
      return h('div', { className: 'dbte-bar', role: 'progressbar', 'aria-label': tr('运行进度', 'Run progress'),
        'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100 },
        h('i', { style: { width: percent + '%' } }))
    }

    function StepList(props) {
      var steps = props.steps || []
      if (steps.length === 0) return h('div', { className: 'dbte-empty', role: 'status' }, tr('没有步骤记录。', "No steps recorded."))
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
                step.required === false ? h('span', { className: 'dbte-meta' }, tr(' · 可选', " · Optional")) : null,
              ),
              step.startedAt || step.finishedAt
                ? h('div', { className: 'dbte-meta' }, shortTime(step.startedAt) + ' → ' + shortTime(step.finishedAt))
                : null,
              step.summary ? h('div', { className: 'dbte-note' }, step.summary) : null,
              step.error && step.error.message
                ? h('div', { className: 'dbte-note', 'data-kind': 'error' }, tr('失败原因：', "Failure reason · ") + step.error.message)
                : null,
              step.failureCategory ? h('div', { className: 'dbte-meta' }, tr('类别：', "Category · ") + step.failureCategory) : null,
              step.carryOverFromRunId
                ? h('div', { className: 'dbte-meta' }, tr('结转自 ', "Carried over from ") + step.carryOverFromRunId)
                : null,
            ),
          ]
          return h('li', { key: step.stepId }, children)
        }),
      )
    }

    function dispatchLabel(status) {
      return ({
        accepted: tr('已投递，等待 Agent 认领', "Delivered. Awaiting Agent claim"),
        pending: tr('已创建，等待投递', "Created. Awaiting delivery"),
        rejected: tr('宿主拒绝投递，运行已保留', "The host rejected delivery. The run is retained."),
        unknown: tr('投递结果待核验。请先检查原对话，再决定是否人工继续。', "Delivery is unverified. Check the original conversation before continuing."),
        unavailable: tr('请复制指令，回到原对话继续执行', "Copy the instruction into the original conversation to continue"),
      })[status] || ''
    }

    function elapsedMs(ms) {
      if (!Number.isFinite(ms)) return tr('未知', 'Unknown')
      var seconds = Math.max(0, Math.floor(ms / 1000))
      var minutes = Math.floor(seconds / 60)
      return (minutes >= 60 ? Math.floor(minutes / 60) + tr(' 小时 ', 'h ') : '') +
        (minutes ? minutes % 60 + tr(' 分 ', 'm ') : '') + seconds % 60 + tr(' 秒', 's')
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
          props.onResult(result.requiresRecoveryReview ? tr('已中断。请查看恢复计划并核对步骤副作用。', "Interrupted. Check recovery and step side effects.") : tr('已记录核验结果。', "Verification recorded."))
        }).catch(function (error) {
          feedback[1](errorText(error))
          if (error.code === 'TASK_LIVENESS_CHANGED') props.onResult(errorText(error))
        }).finally(function () { busyRef.current = false; busy[1](false) })
      }

      return h('form', { onSubmit: submit, 'aria-label': tr('核验执行状态', "Verify executor status"), className: 'dbte-recovery-plan' },
        h('h4', null, tr('核验执行状态', "Verify executor status")),
        h('p', null, run.title, ' · ', run.runId, tr(' · 最后活动 ', " · Last activity "), timeView(run.lastHeartbeatAt ?? run.updatedAt)),
        props.step ? h('p', null, tr('当前步骤：', "Current step · "), props.step.title) : null,
        h('p', null, (run.healthReasons ?? []).join(' ')),
        h('label', null, tr('核验结果 ', "Verification result "), h('select', { value: selected[0], disabled: busy[0],
          onChange: function (event) { selected[1](event.target.value); confirmation[1](false) } },
          h('option', { value: 'unconfirmed' }, tr('无法确认', "Unconfirmed")),
          h('option', { value: 'executor_running' }, tr('仍在运行', "Still running")),
          h('option', { value: 'executor_stopped' }, tr('已确认停止', "Confirmed stopped")))),
        selected[0] === 'executor_stopped' ? h('label', null,
          h('input', { type: 'checkbox', checked: confirmation[0], disabled: busy[0],
            onChange: function (event) { confirmation[1](event.target.checked) } }),
          tr('我已确认执行方停止，并了解已执行的步骤可能产生副作用。', "I verified the executor stopped and understand that completed work may have had external effects.")) : null,
        feedback[0] ? h('p', { role: 'alert' }, feedback[0]) : null,
        h('div', { className: 'dbte-head' },
          h('button', { type: 'button', className: 'dbte-btn', onClick: props.onClose }, tr('返回运行详情', "Back to run details")),
          h('button', { type: 'submit', className: 'dbte-btn',
            disabled: busy[0] || (selected[0] === 'executor_stopped' && !confirmation[0]) }, tr('保存核验', "Save decision")))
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
      var cancelling = React.useState(false)
      var reviewingDelivery = React.useState(false)
      var verifying = React.useState(false)
      var verificationResult = React.useState('')
      var announcement = useRunAnnouncements(data && [data.run], session + '/' + runId)
      var error = readError(snapshot, loaded[1])
      if (!data) return h('div', null,
        h('button', { type: 'button', className: 'dbte-btn', onClick: props.onBack }, tr('返回', "Back")),
        error || h('div', { className: 'dbte-empty', role: 'status' }, tr('读取运行详情…', "Loading run details\u2026")))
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
          onOpenRun: props.onOpenRun,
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
          h('button', { className: 'dbte-btn', onClick: props.onBack }, tr('返回', "Back")),
          h('h4', null, tr('运行详情', "Run details")),
          h('span', { className: 'dbte-tag', 'data-tone': healthTone(run.health) }, runLabel(run)),
          h('span', { className: 'dbte-spacer' }),
          props.onOpenTask ? button(tr('查看任务', 'View task'), function () { props.onOpenTask(run.taskId) }) : null,
          h('button', { type: 'button', className: 'dbte-btn', onClick: loaded[1] }, tr('刷新', "Refresh")),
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
                tr('查看恢复计划', "View recovery plan"),
              )
            : null,
        ),
        data.livenessPreview ? h('button', { type: 'button', className: 'dbte-btn',
          onClick: function () { verifying[1](true) } }, tr('核验执行状态', "Verify executor status")) : null,
        run.interruptionRepairPending ? h('p', { role: 'status' }, tr('中断已保存，步骤与索引待修复。', "Interruption recorded. Step and index repair is pending.")) : null,
        props.attention?.canAcknowledge ? h('button', {
          type: 'button', className: 'dbte-btn', disabled: props.busy,
          onClick: function () { props.onAcknowledge(props.attention) },
        }, tr('标记已处理', "Mark resolved")) : null,
        h('div', { className: 'dbte-id' }, run.runId),
        h(
          'div',
          { className: 'dbte-meta' },
          runLabel(run) +
            ' · ' +
            run.requiredCompleted +
            '/' +
            run.requiredTotal +
            tr(' 必需步骤 · 触发：',' required steps · Trigger ') +
            (run.triggerType === 'schedule' ? tr('定时', "Schedule") : tr('手动','Manual')),
        ),
        data.templateSnapshot ? h('details', { className: 'dbte-form-block' },
          h('summary', null, tr('模板快照 · 版本 ','Template snapshot · revision ') + data.templateSnapshot.revision),
          h('p', null, data.templateSnapshot.title),
          h('ol', null, data.templateSnapshot.steps.map(function (definition) {
            return h('li', { key: definition.stepId }, h('strong', null, definition.title),
              h('p', null, definition.instruction), definition.completionCriteria ? h('p', null, definition.completionCriteria) : null)
          }))) : null,
        data.relatedRuns?.length ? h('div', { className: 'dbte-head' }, h('span', null, tr('后续恢复','Later recoveries')),
          data.relatedRuns.map(function (related) { return button(related.runId + ' · ' + runLabel(related),
            function () { props.onOpenRun(related.runId) }, { key: related.runId }) })) : null,
        h(Bar, { percent: run.progress }),
        step ? h('div', { className: 'dbte-meta' }, tr('当前步骤：', "Current step · ") + step.order + ' · ' + step.title) : null,
        run.healthReasons && run.healthReasons[0] ? h('div', { className: 'dbte-note' }, run.healthReasons[0]) : null,
        run.awaitingAgent && run.dispatch ? h('div', { className: 'dbte-callout' },
          h('strong', null, dispatchLabel(run.dispatch.status)),
          h('div', null, tr('运行所属会话 ', 'Run session ') + session),
          !props.sameSession ? h('div', null, tr('请切到上面的会话核对后再发送。','Switch to the session above and verify it before sending.')) : null) : null,
        run.awaitingAgent && run.dispatch?.manualPrompt ? h(CopyPrompt, {
          label: tr('复制继续执行指令', "Copy execution instruction"),
          text: run.dispatch.manualPrompt,
          copied: tr('已复制。请核对原会话后发送。','Copied. Verify the original session before sending.'),
          onClose: props.sameSession ? props.onClose : undefined,
        }) : null,
        run.awaitingAgent && run.dispatch?.canRetry ? (reviewingDelivery[0]
          ? h('div', null, h('span', null, tr('确认继续投递这条运行。', "Confirm delivery retry for this run.")),
            h('button', { type: 'button', className: 'dbte-btn', disabled: props.busy, onClick: function () {
              reviewingDelivery[1](false)
              props.onDispatch(run)
            } }, tr('确认继续投递', "Confirm delivery retry")))
          : h('button', { type: 'button', className: 'dbte-btn', disabled: props.busy,
            onClick: function () { reviewingDelivery[1](true) } }, tr('继续投递', "Try delivery again"))) : null,
        run.awaitingAgent ? (cancelling[0]
          ? h('div', { className: 'dbte-callout', role: 'group' },
              h('p', null, tr('放弃后本次运行将标记为跳过。','Cancelling marks this run as skipped. '),
                run.title || run.taskId, ' · ', run.runId),
              button(tr('保留运行','Keep run'), function () { cancelling[1](false) }),
              button(tr('确认放弃','Confirm cancellation'), function () {
                cancelling[1](false)
                props.onCancelQueued(run)
              }, { disabled: props.busy, 'data-variant': 'danger' }))
          : button(tr('放弃待认领运行', 'Cancel queued run'), function () { cancelling[1](true) },
              { disabled: props.busy, 'data-variant': 'danger' })) : null,
        run.needsUserConfirmation
          ? h(
              'div',
              { className: 'dbte-note', 'data-kind': 'error' },
              tr('恢复会重跑可能已产生外部副作用的步骤，需要人工确认后才会执行。', "Recovery may repeat steps with external effects. Review and confirm before continuing."),
            )
          : null,
        run.failureCategory || (run.error && run.error.message)
          ? h(
              'div',
              { className: 'dbte-note', 'data-kind': 'error' },
              (run.failureCategory ? tr('失败类别：', "Failure category · ") + run.failureCategory + '；' : '') +
                (run.error && run.error.message ? run.error.message : ''),
            )
          : null,
        h(
          'dl',
          { className: 'dbte-kv' },
          h('dt', null, tr('创建', "Created")),
          h('dd', null, timeView(run.startedAt)),
          h('dt', null, tr('认领', "Claimed")),
          h('dd', null, run.claimedAt ? timeView(run.claimedAt) : tr('未知', "Unknown")),
          h('dt', null, tr('等待时间', "Queue time")),
          h('dd', null, elapsedMs(run.queueWaitMs)),
          h('dt', null, tr('执行耗时', "Execution time")),
          h('dd', null, elapsedMs(run.executionMs)),
          h('dt', null, tr('最近心跳', "Last heartbeat")),
          h('dd', null, timeView(run.lastHeartbeatAt)),
          h('dt', null, tr('状态更新', "Last update")),
          h('dd', null, timeView(run.updatedAt)),
          h('dt', null, tr('租约到期', "Lease expires")),
          h('dd', null, timeView(run.leaseExpiresAt)),
          h('dt', null, tr('结束', "Finished")),
          h('dd', null, timeView(run.finishedAt)),
          data.recovery
            ? h('dt', null, tr('恢复确认', "Recovery confirmation"))
            : null,
          data.recovery
            ? h(
                'dd',
                null,
                tr('来自 ', "From ") + data.recovery.sourceRunId + tr('，确认于 ', ", confirmed at ") + shortTime(data.recovery.confirmedAt),
              )
            : null,
          run.resumesRunId ? h('dt', null, tr('恢复自', "Resumed from")) : null,
          run.resumesRunId ? h('dd', null, h('button', {
            type: 'button', className: 'dbte-btn',
            onClick: function () { props.onOpenRun(run.resumesRunId) },
          }, tr('查看原运行 ','View original run ') + run.resumesRunId)) : null,
        ),
        run.summary ? h('div', { className: 'dbte-note' }, tr('结果摘要：', "Summary · ") + run.summary) : null,
        run.runtimeInputs && Object.keys(run.runtimeInputs).length > 0 ? h('dl', { className: 'dbte-kv' },
          h('dt', null, tr('运行参数', 'Runtime inputs')),
          h('dd', null, Object.entries(run.runtimeInputs).map(function (pair) { return pair[0] + '=' + pair[1] }).join(' · '))) : null,
        h('div', { className: 'dbte-head', style: { marginTop: '8px' } },
          h(CopyPrompt, {
            label: tr('复制报告 (Markdown)', 'Copy report (Markdown)'),
            text: buildRunMarkdownReport(data),
            copied: tr('已复制运行报告。', 'Run report copied.'),
            manualLabel: tr('手动复制运行报告', 'Copy run report manually'),
          }),
          props.onRerun && ['succeeded', 'failed', 'interrupted', 'skipped'].includes(run.status)
            ? button(tr('再次运行', 'Run again'), function () { props.onRerun(run) }, { disabled: props.busy, 'data-variant': 'primary' })
            : null),
        h(RunArtifacts, { items: data.artifacts }),
        h('div', { className: 'dbte-head', style: { marginTop: '10px' } }, h('h4', null, tr('步骤时间线', "Step timeline"))),
        h(StepList, { steps: data.steps }),
      )
    }

    function RunArtifacts(props) {
      var items = Array.isArray(props.items) ? props.items : []
      return h('section', { 'aria-label': tr('产出', "Outputs") },
        h('h4', null, tr('产出', "Outputs")),
        items.length === 0 ? h('p', { className: 'dbte-meta' }, tr('本次未记录产出。', "No outputs recorded."))
          : h('ul', { className: 'dbte-steps' }, items.map(function (item, index) {
            var link = item.kind === 'https_url' && /^https:\/\//i.test(item.ref)
            return h('li', { key: item.kind + ':' + index }, h('div', null,
              link ? h('a', { href: item.ref, target: '_blank', rel: 'noopener noreferrer', referrerPolicy: 'no-referrer' }, item.label)
                : h('strong', null, item.label),
              h('span', { className: 'dbte-meta' }, link ? tr(' · 链接', " · Link") : tr(' · 宿主文件', " · Host file")),
              h(CopyPrompt, { label: tr('复制引用', "Copy reference"), text: item.ref,
                copied: tr('已复制产出引用。','Output reference copied.'),
                manualLabel: tr('手动复制产出引用','Copy the output reference manually') })))
          })))
    }

    function Observation(props) {
      var now = React.useState(Date.now)
      var deadline = Date.parse(props.until)
      React.useEffect(function () {
        if (!Number.isFinite(deadline)) return
        var timer
        function tick() {
          var current = Date.now()
          now[1](current)
          if (current < deadline) timer = setTimeout(tick, Math.min(1000, deadline - current))
          else props.refresh()
        }
        tick()
        return function () { clearTimeout(timer) }
      }, [deadline])
      var left = Math.ceil((deadline - now[0]) / 1000)
      return h('p', { className:'dbte-meta', role:'timer' }, left > 0 ?
        tr('正在观察投递与认领，约剩 ', 'Watching delivery and claim for about ') + left + tr(' 秒','s') :
        tr('等待服务端核对，请勿重发。','Awaiting server verification. Do not resend.'))
    }

    function ScheduleDetails(props) {
      var schedule = props.schedule
      var confirmation = React.useState(false)
      var submitting = React.useRef(false)
      var request = React.useRef(null)
      var busy = React.useState(false)
      var error = React.useState('')
      var test = schedule.latestTest
      var tracking = test && ['tracking','in_flight'].includes(test.reviewState)
      var review = React.useState(null)
      var needsReview = test && !test.run && test.requestStatus !== 'rejected'
      var previousId = needsReview ? test.testId : undefined
      var key = JSON.stringify(['dbte-schedule-test', props.session, props.task.taskId, schedule.scheduleId, test?.testId])
      var confirmationKey = JSON.stringify([key, props.task.revision, schedule.state, schedule.timing])
      var token = review[0]?.key === confirmationKey && review[0].expires > Date.now() ? review[0].token : null
      React.useEffect(function () {
        if (!token) return
        var timer = setTimeout(function () {
          review[1](null)
          confirmation[1](false)
        }, Math.max(0, review[0].expires - Date.now()))
        return function () { clearTimeout(timer) }
      }, [token])
      var canReview = needsReview && test.reviewState === 'review'
      var active = test && (activeRun(test.run) || test.run?.status === 'blocked' || test.correlation === 'conflict')
      var canStart = Boolean(schedule.canTest && !props.scheduleDirty && !active && (!needsReview || (canReview && token)))
      var labels = {
        requesting: tr('正在请求宿主','Requesting delivery'), accepted: tr('已请求宿主试触发','Test requested'),
        pending: tr('宿主已有投递等待处理','Delivery pending'), rejected: tr('宿主拒绝试触发，请核对规则','Test rejected. Check the rule.'),
        uncertain: tr('请求结果待核验','Request outcome unknown'),
      }
      function verifyDelivery(dismiss) {
        if (submitting.current || !canReview) return
        submitting.current = true
        busy[1](true)
        error[1]('')
        confirmation[1](false)
        requestJson('/action', undefined, {action:dismiss ? 'dismiss-schedule-test' : 'review-schedule-test', session:props.session, taskId:props.task.taskId,
          expectedRevision:props.task.revision, scheduleId:schedule.scheduleId, previousTestId:previousId, confirmed:true})
          .then(function (result) {
            review[1](result.reviewToken ? {key:confirmationKey, token:result.reviewToken, expires:Date.now()+300000} : null)
            props.refresh()
          }).catch(function () { error[1](tr('核对未完成，请刷新定时详情。','Review incomplete. Refresh the schedule.')) })
          .finally(function () { submitting.current=false; busy[1](false) })
      }

      function submit() {
        if (submitting.current || !canStart || confirmation[0] !== confirmationKey) return
        var requestId = savedRecoveryRequest(key) || (request.current?.key === key ? request.current.id : newRecoveryRequestId())
        request.current = { key: key, id: requestId }
        saveRecoveryRequest(key, requestId)
        submitting.current = true
        busy[1](true)
        error[1]('')
        requestJson('/action', undefined, {
          action: 'schedule-test', session: props.session, taskId: props.task.taskId,
          scheduleId: schedule.scheduleId, expectedRevision: props.task.revision,
          requestId: requestId, previousTestId: previousId, reviewToken: token, confirmed: true,
        }).then(function (result) {
          if (result.requestStatus !== 'requesting') {
            saveRecoveryRequest(key, undefined)
            request.current = null
          }
          confirmation[1](false)
          props.refresh()
        }).catch(function (failure) {
          error[1](errorText(failure))
          if (failure.code === 'TASK_REVISION_CONFLICT') {
            review[1](null)
            saveRecoveryRequest(key, undefined)
            request.current = null
            confirmation[1](false)
            props.refresh()
          }
        }).finally(function () { submitting.current = false; busy[1](false) })
      }

      var nextLabel = schedule.state === 'paused' || schedule.hostStatus === 'paused' ? tr('已暂停', "Paused")
        : schedule.pastDue ? tr('计划时间已过','Scheduled time has passed')
        : schedule.nextRunAt ? (schedule.nextRunSource === 'host' ? tr('宿主计划时间 ','Host schedule ') : tr('预计时间 ','Estimated ')) + shortTime(schedule.nextRunAt)
        : tr('暂无法取得下次时间', "Next occurrence unavailable")
      return h('section', { 'aria-label': tr('定时', "Schedule") },
        h('div', { className: 'dbte-head' }, h('h4', null, tr('定时', "Schedule")), h('span', { className: 'dbte-spacer' }),
          h('button', { type: 'button', className: 'dbte-btn', disabled: !canStart || busy[0],
            onClick: function () { confirmation[1](confirmationKey) } }, needsReview && token ? tr('另发一次试触发','Send another test') : tr('试触发一次', "Test schedule once"))),
        schedule.timing ? h('strong', null, ruleText(schedule)) : null,
        h('p', null, tr('规则','Rule ') + labelOf({ active: tr('已启用','Active'), paused: tr('已暂停', "Paused"), unlinked: tr('已解除','Unlinked') }, schedule.state) + ' · ' + nextLabel),
        !schedule.canTest ? h('p', { className: 'dbte-meta' }, schedule.hostStatus === 'unavailable'
          ? tr('宿主未提供 Schedule 服务','Schedule service unavailable') : schedule.hostStatus === 'unverified'
            ? tr('无法核验宿主规则','Could not verify the host rule') : schedule.hostStatus === 'missing'
            ? tr('宿主中没有该规则，请核对定时计划。','Rule missing on the host. Check the schedule.')
            : tr('请在 DSH 原生定时中核对启用状态和目标会话。','Check the status and target session in DSH Schedule.')) : null,
        h('div', { className:'dbte-flow' },
          h('span', null, tr('宿主投递','Host delivery'), ' · ', schedule.latestDelivery?.deliveredAt
            ? shortTime(schedule.latestDelivery.deliveredAt) : tr('待核验','Unverified')),
          h('span', null, tr('匹配运行','Matching run'), ' · ', schedule.latestDelivery?.run
            ? runLabel(schedule.latestDelivery.run) : tr('未匹配','Not matched'))),
        schedule.latestDelivery ? h('p', null,
          tr('最近投递 · ', "Latest delivery \u00b7 ") + shortTime(schedule.latestDelivery.deliveredAt) + ' · ',
          schedule.latestDelivery.run ? h('button', { type: 'button', className: 'dbte-btn',
            onClick: function () { props.onOpenRun(schedule.latestDelivery.run.runId) } }, runLabel(schedule.latestDelivery.run))
            : schedule.latestDelivery.correlation === 'conflict' ? tr('投递证据冲突，请核对原会话','Delivery evidence conflicts. Check the original session.')
              : schedule.latestDelivery.reviewState === 'review' ? tr('未见运行，请核对原会话','No matching run. Check the original session.')
              : tr('已投递，尚未找到匹配运行', 'Delivered. No matching run yet.'),
          !schedule.latestDelivery.run ? h('button',{type:'button',className:'dbte-btn',onClick:props.refresh},tr('核对投递','Check delivery')) : null)
          : h('p', { className: 'dbte-meta' }, tr('最近投递未核验', "Latest delivery is unverified")),
        schedule.latestScheduledRun ? h('div', null,
          tr('最近定时运行 · ', "Latest scheduled run \u00b7 ") + runLabel(schedule.latestScheduledRun) + ' · ' + shortTime(schedule.latestScheduledRun.startedAt),
          schedule.latestScheduledRun.occurrenceVerified ? tr(' · 已有触发标识',' · Trigger ID recorded') : tr(' · 触发未核验',' · Unverified trigger'),
          h('button', { type: 'button', className: 'dbte-btn',
            onClick: function () { props.onOpenRun(schedule.latestScheduledRun.runId) } }, tr('查看定时运行', "View scheduled run"))) : tr('尚无定时运行记录', "No scheduled runs yet"),
        tracking && !test.run ? h(Observation, { key:test.testId, until:test.reviewAfter || test.trackUntil, refresh:props.refresh }) : null,
        test ? h('p', { role: 'status' }, test.run ? null : test.reviewState === 'still_processing'
          ? tr('仍在处理，请勿重发','Still processing. Do not resend.') : test.correlation === 'conflict'
            ? tr('证据冲突，请核对原会话','Conflicting records. Check the original session.') : labels[test.requestStatus],
          canReview ? h('button',{type:'button',className:'dbte-btn',disabled:busy[0],onClick:function(){verifyDelivery(false)}},tr('核对试触发','Review test')) : null,
          canReview && !test.dismissedAt && test.requestStatus !== 'requesting'
            ? button(tr('已核对，关闭本次提醒','Reviewed, dismiss this alert'),function(){verifyDelivery(true)},{disabled:busy[0]}) : null,
          canReview && test.dismissedAt ? tr(' · 已关闭提醒，原请求仍可能生效',' · Alert dismissed. The original request may still run.') : null,
          test.deliveredAt && !test.run ? tr(' · 宿主已投递',' · Delivered by host') : '',
          test.run ? h('button', { type: 'button', className: 'dbte-btn',
            onClick: function () { props.onOpenRun(test.run.runId) } }, tr('本次运行 · ','Run · ') + runLabel(test.run))
            : !tracking && test.reviewState==='review' ? tr(' · 暂未观察到运行，可刷新或核对 DSH 原生定时',' · No run yet. Refresh or check DSH Schedule.') : '',
          test.requestStatus === 'accepted' && !test.canCorrelate ? tr(' · 当前宿主无法关联本次请求',' · Host cannot correlate this request') : '') : null,
        error[0] ? h('p', { role: 'alert' }, error[0]) : null,
        confirmation[0] === confirmationKey ? h('div', { className: 'dbte-note' },
          h('p', null, tr('将在会话 ' + props.session + ' 实际执行「' + props.task.title + '」的步骤（版本 ' + props.task.revision + '）。',
            'Run “' + props.task.title + '” (v' + props.task.revision + ') in session ' + props.session + '.')),
          needsReview ? h('p', null, tr('原请求可能仍生效，另发可能再次执行。','The original request may still run. Sending again could execute twice.')) : null,
          h('button', { type: 'button', className: 'dbte-btn', disabled: busy[0], onClick: function () { confirmation[1](false) } }, tr('返回', "Back")),
          h('button', { type: 'button', className: 'dbte-btn', disabled: !canStart || busy[0], onClick: submit },
            needsReview ? tr('已核对，确认试触发','Confirm another test') : tr('确认试触发', "Confirm schedule test"))) : null)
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
          message[1](result.note || tr('对账已完成', "Reconciliation completed"))
          confirming[1](false)
          props.refresh()
        } catch (error) {
          message[1](errorText(error))
        } finally {
          submitting.current = false
          busy[1](false)
        }
      }
      return h('div', null,
        confirming[0] ? h('div', null,
          h('span', null, tr('请先在 DSH 原生定时中核对任务、会话与规则时间。', "First check the task, session and rule time in DSH Schedule.")),
          h('button', { type: 'button', className: 'dbte-btn', disabled: busy[0], onClick: submit }, tr('确认对账', "Confirm reconciliation")),
          h('button', { type: 'button', className: 'dbte-btn', disabled: busy[0], onClick: function () { confirming[1](false) } }, tr('取消', "Cancel")))
          : h('button', { type: 'button', className: 'dbte-btn', disabled: props.busy,
            onClick: function () { confirming[1](true) } }, tr('重新对账', "Reconcile again")),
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
            && (test.reviewState ? ['tracking','in_flight'].includes(test.reviewState) : Date.parse(test.trackUntil) > Date.now()))
        },
        props.reloadToken,
      )
      var snapshot = loaded[0]
      var error = readError(snapshot, loaded[1])
      var data = snapshot.data
      if (!data) return h('div', null,
        h('button', { type: 'button', className: 'dbte-btn', onClick: props.onBack }, tr('返回', "Back")),
        error || h('div', { className: 'dbte-empty', role: 'status' }, tr('读取任务详情…', "Loading task details\u2026")))

      var task = data.task
      var latest = data.runs && data.runs.length > 0 ? data.runs[0] : null

      var actions = [button(tr('复制','Copy'), function () { props.onCopy(task) }, { key: 'copy', disabled: props.busy }),
        button(tr('历史','History'), function () { props.onHistory(task.taskId) }, { key: 'history' }),
        button(tr('导出 JSON','Export JSON'), function () {
          var payload = exportTasksPayload([task])
          var ok = triggerJsonDownload((task.taskId || 'task') + '.json', payload)
          if (!ok && window.navigator?.clipboard?.writeText) {
            window.navigator.clipboard.writeText(payload).catch(function () {})
          }
          props.onNotice?.(ok ? tr('已导出模板 JSON', 'Exported template JSON') : tr('已尝试复制模板 JSON', 'Tried copying template JSON'))
        }, { key: 'export' })]
      if (task.status !== 'archived') {
        actions.push(button(tr('编辑','Edit'), function () { props.onEdit(task) }, { key: 'edit', disabled: props.busy }),
          button(task.favorite ? tr('取消收藏','Unfavorite') : tr('收藏','Favorite'), function () { props.onFavorite(task) },
            { key: 'favorite', disabled: props.busy }))
      }
      if (task.status === 'active') {
        actions.push(h('button', { type: 'button', key: 'execute', className: 'dbte-btn',
          'data-variant':'primary', disabled: props.busy, onClick: function () { props.onStartRun(task) } }, tr('立即执行', "Run now")))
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
            task.status === 'active' ? tr('暂停', "Pause") : tr('恢复', "Resume"),
          ),
        )
        actions.push(
          h(
            'button',
            {
              key: 'archive', 'data-variant':'danger',
              className: 'dbte-btn',
              disabled: props.busy,
              onClick: function () {
                props.onAction(task, 'archive')
              },
            },
            tr('归档', "Archive"),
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
          h('button', { className: 'dbte-btn', onClick: props.onBack }, tr('返回', "Back")),
          h('h4', null, task.title),
          h(
            'span',
            { className: 'dbte-tag', 'data-tone': statusTone(task.status) },
            labelOf(TASK_STATUS_LABELS, task.status),
          ),
          h('span', { className: 'dbte-spacer' }),
          h('button', { type: 'button', className: 'dbte-btn', onClick: loaded[1] }, tr('刷新', "Refresh")),
          actions.filter(function (a) { return ['execute','edit','favorite'].includes(a.key ?? a.props.key) }),
          h('details', null, h('summary', null, tr('更多操作','More actions')),
            h('div', { className:'dbte-head' }, actions.filter(function (a) {
              return !['execute','edit','favorite'].includes(a.key ?? a.props.key)
            }))),
        ),
        task.status === 'active' ? runHint() : null,
        h('div', { className: 'dbte-id' }, task.taskId + ' · revision ' + task.revision),
        task.description ? h('div', { className: 'dbte-note' }, task.description) : null,
        h(
          'dl',
          { className: 'dbte-kv' },
          h('dt', null, tr('更新于', "Updated")),
          h('dd', null, shortTime(task.updatedAt)),
          h('dt', null, tr('步骤', "Steps")),
          h('dd', null, String(task.steps.length)),
        ),
        data.health ? h('div', { className: 'dbte-health-bar', 'aria-label': tr('最近 20 次运行健康摘要', 'Health summary (last 20 runs)') },
          h('div', { className: 'dbte-health-tile' },
            h('span', { className: 'dbte-health-label' }, tr('成功率', 'Success rate')),
            h('span', { className: 'dbte-health-value' }, data.health.successRate !== null ? data.health.successRate + '%' : '—')),
          h('div', { className: 'dbte-health-tile' },
            h('span', { className: 'dbte-health-label' }, tr('平均耗时', 'Avg duration')),
            h('span', { className: 'dbte-health-value' }, data.health.avgExecutionMs !== null ? elapsedMs(data.health.avgExecutionMs) : '—')),
          h('div', { className: 'dbte-health-tile', 'data-alert': data.health.consecutiveFailures >= 2 ? 'true' : 'false' },
            h('span', { className: 'dbte-health-label' }, tr('连续失败', 'Consecutive failures')),
            h('span', { className: 'dbte-health-value' }, String(data.health.consecutiveFailures)))) : null,
        data.latestSuccessfulRun ? h('section', { 'aria-label': tr('最近一次成功', "Latest success") },
          h('div', { className: 'dbte-head' }, h('h4', null, tr('最近一次成功', "Latest success")), timeView(data.latestSuccessfulRun.finishedAt),
            h('button', { type: 'button', className: 'dbte-btn',
              onClick: function () { props.onOpenRun(data.latestSuccessfulRun.runId) } }, tr('查看成功运行', "View successful run"))),
          data.latestSuccessfulRun.summary ? h('p', null, data.latestSuccessfulRun.summary) : null,
          h(RunArtifacts, { items: data.latestSuccessfulRun.artifacts })) : null,
        task.tags?.length ? h('p', { className: 'dbte-meta' }, tr('标签 ','Tags ') + task.tags.join('、')) : null,
        h('section', { className:'dbte-schedule' },
          data.schedule ? h(ScheduleDetails, { key: data.schedule.scheduleId, schedule: data.schedule,
          task: task, session: session, scheduleDirty: props.scheduleDirty, refresh: props.onChanged, onOpenRun: props.onOpenRun }) : null,
          h(ScheduleEditor, { key:task.taskId, setDirty:props.setScheduleDirty, session:session, task:task,
            schedule:data.schedule, available:data.scheduleAvailable, refresh:props.onChanged })),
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
                step.required === false ? h('span', { className: 'dbte-meta' }, tr(' · 可选', " · Optional")) : null,
                step.retryPolicy ? h('details', { className:'dbte-meta' },
                  h('summary', null, operationLabel(step.retryPolicy)),
                  h('code', null, tr('恢复策略 ', 'Retry policy · ') + step.retryPolicy)) : null,
              ),
            )
          }),
        ),
        data.operations && data.operations.length > 0
          ? h(
              'div',
              null,
              h('div', { className: 'dbte-head', style: { marginTop: '10px' } }, h('h4', null, tr('定时操作记录', "Schedule journal"))),
              data.operations.map(function (op) {
                return h(
                  'div',
                  { className: 'dbte-row', key: op.operationId },
                  h('span', { className: 'dbte-tag', 'data-tone': op.status === 'succeeded' ? 'ok' : op.status === 'failed' ? 'bad' : 'warn' }, operationLabel(op.status)),
                  h('span', null, operationLabel(op.action)),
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
        h('div', { className: 'dbte-head', style: { marginTop: '10px' } }, h('h4', null, tr('最近运行', "Recent runs"))),
        data.runs.length === 0
          ? h('div', { className: 'dbte-empty', role: 'status' }, tr('还没有运行记录。', "No runs yet."))
          : data.runs.map(function (run) {
              return h(
                'button',
                {
                  type: 'button',
                  className: 'dbte-row',
                  key: run.runId,
                  'data-clickable': 'true',
                  onClick: function () {
                    props.onOpenRun(run.runId)
                  },
                },
                h('span', { className: 'dbte-tag', 'data-tone': statusTone(run.status) }, labelOf(RUN_STATUS_LABELS, run.status)),
                h('span', { className:'dbte-title' }, shortTime(run.startedAt)),
                h('code', { className:'dbte-id' }, run.runId),
                h('span', { className: 'dbte-meta' }, run.requiredCompleted + '/' + run.requiredTotal),
              )
            }),
        latest && latest.needsUserConfirmation
          ? h('div', { className: 'dbte-note', 'data-kind': 'error' }, tr('最近一次运行需要人工确认才能恢复。', "The latest run needs confirmation before recovery."))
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

    // One controller per panel view. Unmounting a detail keeps rows in memory only.
    function usePageStore() {
      return { cache: React.useRef({}), selection: React.useState([]) }
    }

    function usePages(props, endpoint, filters, list) {
      var store = props.store
      var scope = JSON.stringify([props.session, endpoint, filters])
      var attention = endpoint === 'attention'
      var state = React.useState(null)
      var cache = store.cache.current
      var cached = cache.scope === scope ? cache.data : undefined
      var snapshot = state[0]?.scope === scope ? state[0] : { phase: cached ? 'ready' : 'loading', data: cached }
      var commands = React.useRef({})
      var attribute = attention ? 'data-attention-id' : 'data-task-id'
      function anchor(id) {
        var node = list.current
        var active = document.activeElement
        var body = node?.closest('.dbte-board-body')
        store.cache.current.anchor = {
          top: body?.scrollTop,
          id: id || (node?.contains(active) ? active.getAttribute?.(attribute) : null),
        }
      }
      React.useEffect(
        function () {
          var saved = store.cache.current.anchor
          if (!saved || !list.current || !snapshot.data) return
          var body = list.current.closest('.dbte-board-body')
          if (body && saved.top !== undefined) body.scrollTop = saved.top
          if (saved.id)
            Array.from(list.current.querySelectorAll('[' + attribute + ']'))
              .find(function (row) {
                return row.getAttribute(attribute) === saved.id
              })
              ?.focus({ preventScroll: true })
          store.cache.current.anchor = null
        },
        [snapshot.data],
      )
      React.useEffect(
        function () {
          if (store.cache.current.scope !== scope) {
            store.cache.current = { scope: scope, generation: 0 }
            // Each list store belongs to a single session. Keep selected revisions across filters.
          }
          var current = store.cache.current
          var generation = ++current.generation
          var controller = null
          var stopped = false
          var failures = 0
          var timer
          function valid() {
            return !stopped && current.generation === generation
          }
          function auto() {
            if (pageVisible() && (current.data?.pageCount || 1) === 1) read(false)
          }
          function schedule() {
            clearTimeout(timer)
            var data = current.data
            if (!valid() || !pageVisible() || !data || data.pageCount > 1 || current.failedAppend) return
            if (
              attention
                ? data.hasActiveRuns
                : data.items.some(function (r) {
                    return activeRun(r.lastRun)
                  })
            ) {
              timer = setTimeout(
                auto,
                Math.min(60000, (data.boardRefreshSeconds ?? 5) * 1000 * Math.pow(2, failures)),
              )
            }
          }
          async function read(append) {
            var previous = current.data
            if (!valid() || controller || !pageVisible() || (append && !previous?.nextCursor)) return
            clearTimeout(timer)
            controller = new AbortController()
            state[1]({ phase: 'loading', scope: scope, data: previous })
            var pages = append ? 1 : previous?.pageCount || 1
            var cursor = append ? previous.nextCursor : undefined
            var records = new Map()
            var seen = new Set(append ? previous.cursors : [])
            var warning = append && previous.stale
            function merge(row) {
              var id = attention ? (row.itemId ?? row.runId) : row.taskId
              var old = records.get(id)
              if (old && !attention && old.revision > row.revision) {
                warning = true
                return
              }
              if (old && (attention
                ? ['enteredAt', 'status', 'reason', 'detail'].some(function (field) { return old[field] !== row[field] })
                : old.updatedAt !== row.updatedAt)) warning = true
              records.set(id, row)
            }
            if (append) previous.items.forEach(merge)
            try {
              var count = append ? previous.pageCount : 0
              var page
              for (var i = 0; i < pages; i++) {
                if (cursor) seen.add(cursor)
                page = await requestJson(
                  '/' + endpoint,
                  { ...filters, session: props.session, limit: 20, cursor: cursor },
                  undefined,
                  controller.signal,
                )
                if (!valid()) return
                page.items.forEach(merge)
                count++
                cursor = page.nextCursor
                if (!cursor) break
                if (seen.has(cursor)) {
                  warning = true
                  cursor = null
                  break
                }
              }
              if (previous) anchor()
              failures = 0
              current.failedAppend = false
              current.token = props.reloadToken
              current.data = {
                ...page,
                items: Array.from(records.values()),
                pageCount: count,
                nextCursor: cursor,
                cursors: Array.from(seen),
                stale: warning,
              }
              state[1]({ scope: scope, phase: 'ready', data: current.data })
            } catch (error) {
              if (!valid()) return
              failures++
              current.failedAppend = append
              state[1]({ scope: scope, phase: 'error', error: error, data: previous })
            } finally {
              controller = null
              schedule()
            }
          }
          function invalidate() {
            if (!current.data || current.data.pageCount === 1) return read(false)
            current.data = { ...current.data, stale: true }
            state[1]({ scope: scope, phase: 'ready', data: current.data })
          }
          function visibility() {
            if (pageVisible()) auto()
            else clearTimeout(timer)
          }
          commands.current = { read: read, invalidate: invalidate }
          window.addEventListener?.('focus', auto)
          document.addEventListener?.('visibilitychange', visibility)
          if (!current.data || current.token !== props.reloadToken) invalidate()
          else schedule()
          return function () {
            stopped = true
            clearTimeout(timer)
            controller?.abort()
            window.removeEventListener?.('focus', auto)
            document.removeEventListener?.('visibilitychange', visibility)
          }
        },
        [scope, props.reloadToken],
      )
      return [
        snapshot,
        function () {
          commands.current.read(false)
        },
        function () {
          commands.current.read(true)
        },
        function () {
          commands.current.read(store.cache.current.failedAppend)
        },
        anchor,
        function () {
          commands.current.invalidate()
        },
      ]
    }

    function AttentionList(props) {
      var list=React.useRef(null)
      var category = React.useState('all')
      var loaded=usePages(props,'attention',{scope:'all'},list)
      var snapshot=loaded[0]
      var data=snapshot.data
      React.useEffect(function () {
        if (snapshot.phase === 'ready' && !data?.stale) props.onCount(data?.total)
      }, [data, snapshot.phase])
      var pages=data?.pageCount||1
      var reason = { schedule_test_review:tr('试触发待核对','Review test delivery'), queued: tr('等待认领','Awaiting claim'), dispatch_unknown: tr('投递待核验','Delivery unverified'),
        claim_expired: tr('认领期限已过','Claim expired'), schedule_review: tr('定时待对账','Schedule needs reconciliation'),
        integrity: tr('存储完整性异常','Storage integrity issues'), blocked: tr('等待输入','Waiting for input'), confirmation: tr('需要人工确认','Manual confirmation required'), timeout: tr('已超时', "Timed out"),
        suspected_stale: tr('疑似失联', "Possibly disconnected"), failed: tr('失败', "Failed"), interrupted: tr('已中断', "Interrupted") }
      var action = { 'diagnostics': tr('查看诊断','View diagnostics'), 'view-task': tr('查看定时计划','View schedule'), 'view-recovery': tr('查看等待认领的恢复运行','View queued recovery'), 'review-recovery': tr('查看等待事项或恢复计划','Review recovery plan'), 'view-run': tr('查看运行','View run') }
      var reasonTone = { confirmation: 'bad', blocked: 'warn', failed: 'bad', interrupted: 'bad', timeout: 'warn', suspected_stale: 'warn', schedule_review: 'warn', schedule_test_review: 'warn', dispatch_unknown: 'warn', claim_expired: 'warn', integrity: 'bad', queued: 'run' }
      var filterGroups = [
        ['all', tr('全部', 'All')],
        ['action', tr('人工确认/阻塞', 'Confirm / Blocked')],
        ['health', tr('失联/超时', 'Stale / Timeout')],
        ['fail', tr('失败/中断', 'Failed / Interrupted')],
        ['queue', tr('排队/投递', 'Queue / Delivery')],
        ['schedule', tr('定时对账', 'Schedule')],
      ]
      function matchesGroup(item) {
        if (category[0] === 'all') return true
        if (category[0] === 'action') return ['confirmation', 'blocked'].includes(item.reason)
        if (category[0] === 'health') return ['timeout', 'suspected_stale'].includes(item.reason)
        if (category[0] === 'fail') return ['failed', 'interrupted'].includes(item.reason)
        if (category[0] === 'queue') return ['queued', 'dispatch_unknown', 'claim_expired'].includes(item.reason)
        if (category[0] === 'schedule') return ['schedule_review', 'schedule_test_review'].includes(item.reason)
        return true
      }
      var visibleItems = data ? data.items.filter(matchesGroup) : []
      return h('section', { ref: list, 'aria-label': tr('待处理运行','Needs attention') },
        h('p', {className:'dbte-meta'},tr('只汇总本机已记录的异常；自然投递请在定时详情核对。','Only local issues are listed. Check natural deliveries in schedule details.')),
        h('div', { className: 'dbte-head' }, h('h4', null, tr('待处理运行','Needs attention') + (data ? '（' + data.total + '）' : '')),
          h('button', { type: 'button', className: 'dbte-btn', onClick: loaded[1] }, pages>1?tr('刷新已加载页','Refresh loaded pages'):tr('刷新', "Refresh"))),
        data && data.items.length > 0 ? h('div', { className: 'dbte-quick-filters', role: 'group', 'aria-label': tr('按原因筛选', 'Filter by reason') },
          filterGroups.map(function (g) {
            return h('button', {
              type: 'button', key: g[0], className: 'dbte-pill-filter', 'aria-pressed': category[0] === g[0],
              onClick: function () { category[1](g[0]) },
            }, g[1])
          })) : null,
        readError(snapshot, loaded[3]),
        data?.stale ? h('p',{role:'status'},tr('列表可能过期，请刷新。','List may be stale. Refresh it.')):null,
        pages > 1 && data?.hasActiveRuns ? h('p', { className: 'dbte-meta', role: 'status' },
          tr('已加载多页，自动刷新已暂停；点击「刷新」更新已加载页面。',
            'Multiple pages loaded; auto-refresh is paused. Click Refresh to update loaded pages.')) : null,
        data ? visibleItems.length ? h('ul', { className: 'dbte-card-list' }, visibleItems.map(function (item) {
          return h('li', { key: item.itemId ?? item.runId, className: 'dbte-attention-card' },
            h('div', { className: 'dbte-head' },
              h('strong', null, item.title || tr('引擎诊断', 'Engine diagnostics')),
              h('span', { className: 'dbte-tag', 'data-tone': reasonTone[item.reason] || 'warn' }, reason[item.reason] || item.reason),
              h('span', { className: 'dbte-spacer' }),
              h('span', { className: 'dbte-meta' }, timeView(item.enteredAt))),
            item.detail ? h('p', { className: 'dbte-meta', style: { margin: 0 } }, item.detail) : null,
            h('div', { className: 'dbte-head' },
              h('button', { type: 'button', className: 'dbte-btn', 'data-variant': 'primary', 'data-attention-id': item.itemId ?? item.runId,
                onClick: function () { loaded[4](item.itemId || item.runId); props.onOpenRun(item, item.recoveryRunId || item.runId) } }, action[item.primaryAction]),
              item.recoveryRunId ? h('button', { type: 'button', className: 'dbte-btn',
                onClick: function () { props.onOpenRun(item, item.runId) } }, tr('查看原运行','View original run')) : null))
        })) : h('p', { role: 'status' }, category[0] !== 'all' ? tr('该分类下没有待处理项。', 'No items in this category.') : tr('当前会话没有待处理运行。', "There are no pending runs."))
          : snapshot.phase === 'loading' ? h('p', { role: 'status' }, tr('读取待处理运行…', "Loading pending runs\u2026")) : null,
        data?.nextCursor ? h('button', { type: 'button', className: 'dbte-btn', disabled: snapshot.phase === 'loading',
          onClick: loaded[2] }, tr('加载更多', "Load more")) : null)
    }

    function useBatchState() {
      var state = {
        latest: React.useRef(null),
        feedback: React.useState(null),
        busy: React.useState(false),
        lock: React.useRef(false),
        remaining: React.useState(0),
        alive: React.useRef(true),
      }
      React.useEffect(function () {
        state.alive.current = true
        return function () {
          state.alive.current = false
        }
      }, [])
      React.useEffect(
        function () {
          if (!state.remaining[0]) return
          var timer = setTimeout(function () {
            state.remaining[1](state.remaining[0] - 1)
          }, 1000)
          return function () {
            clearTimeout(timer)
          }
        },
        [state.remaining[0]],
      )
      return state
    }

    function operationLabel(key) {
      return labelOf({
        create:tr('创建计划','Create schedule'), update:tr('更新计划','Update schedule'),
        pause:tr('暂停','Pause'), resume:tr('恢复','Resume'), archive:tr('归档','Archive'),
        delete:tr('删除计划','Delete schedule'), 'set-tags':tr('替换标签','Replace tags'),
        'add-tags':tr('追加标签','Add tags'), 'remove-tags':tr('移除标签','Remove tags'),
        pending:tr('待执行','Pending'), processing:tr('处理中','Processing'), succeeded:tr('成功','Succeeded'),
        failed:tr('失败','Failed'), reconciling:tr('核对中','Reconciling'), failed_needs_user:tr('需人工核对','Needs review'),
        safe_retry:tr('可安全重试','Safe to retry'), verify_before_retry:tr('重试前需核对','Verify before retry'),
        manual_only:tr('仅人工处理','Manual only')
      }, key)
    }

    function ruleText(schedule) {
      var timing = schedule.rule || schedule.timing
      if (!timing?.kind) return schedule.timing || ''
      var v = editableTiming({ timing:timing, timingKind:schedule.timingKind })
      if (v.kind === 'daily' || v.kind === 'weekly') {
        var day = v.kind === 'daily' ? tr('每天','Daily') :
          tr('每周' + '日一二三四五六'[v.dayOfWeek], 'Every ' + ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][v.dayOfWeek])
        return day + ' ' + v.hour.padStart(2,'0') + ':' + v.minute.padStart(2,'0') + ' · ' + v.timeZone
      }
      if (v.kind === 'every') {
        var seconds = Number(timing.every_seconds ?? timing.everySeconds)
        var unit = [[86400,tr('天','d')],[3600,tr('小时','h')],[60,tr('分钟','min')],[1,tr('秒','s')]]
          .find(function (item) { return seconds % item[0] === 0 })
        if (unit) return tr('每 ','Every ') + seconds / unit[0] + ' ' + unit[1]
      }
      if (v.kind === 'cron') return 'Cron · ' + v.expression + ' · ' + v.timeZone
      if (v.kind === 'at') return tr('单次 ','Once ') + v.at
      return v.rrule || JSON.stringify(timing)
    }

    function runHint() {
      return h('div', { className: 'dbte-meta dbte-run-hint' },
        tr('立即执行会先排队。未自动投递时，请回原对话发送认领指令。',
          'Run now queues a run. Follow the instructions in the original chat if delivery is unavailable.'))
    }

    function TaskList(props) {
      var session = props.session
      var filter = props.filter
      var current = filter[0]
      var setFilter = filter[1]
      var selected = props.store.selection
      var operation = React.useState('pause')
      var bulkTags = React.useState('')
      var batchConfirm = React.useState(null)
      var importing = React.useState(false)
      var batch = props.batch
      var batchFeedback = batch.feedback
      var batchBusy = batch.busy
      batch.latest.current=batchFeedback[0]
      var waiting = batch.remaining[0]
      var locked = batchBusy[0] || waiting > 0
      var listRef = React.useRef(null)
      var {pages:_pages,...filters}=current
      var loaded=usePages(props,'tasks',{...filters,query:current.query.trim()},listRef)
      var snapshot=loaded[0]
      var data=snapshot.data
      var error=readError(snapshot,loaded[3])
      var announcement = useRunAnnouncements(data && data.items.filter(function (row) { return row.lastRun }).map(function (row) {
        return { ...row.lastRun, title: row.title }
      }), session + '/' + current.status + '/' + current.query.trim())

      var tagSearch = React.useState(current.tag ?? '')
      var tagComposing = React.useState(false)
      var search = React.useState(current.query)
      var composing = React.useState(false)
      React.useEffect(function () {
        if (composing[0] || tagComposing[0]) return
        if (search[0] === current.query && tagSearch[0] === (current.tag ?? '')) return
        var timer = setTimeout(function () {
          setFilter(function (prev) { return { ...prev, query: search[0], tag: tagSearch[0], pages: 1 } })
          batchConfirm[1](null)
        }, 250)
        return function () { clearTimeout(timer) }
      }, [search[0], composing[0], tagSearch[0], tagComposing[0], current.query, current.tag])

      function setField(name, value) {
        setFilter({ ...current, [name]: value, pages: 1 })
        batchConfirm[1](null)
      }

      function clearFilter() {
        search[1]('')
        tagSearch[1]('')
        setFilter({ status: '', query: '', pages: 1, ...(props.schedulesOnly ? { schedule: 'any', sort: 'next' } : {}) })
        batchConfirm[1](null)
      }

      var selectable = (data?.items || []).filter(function (row) { return row.status !== 'archived' })
      var visibleIds = new Set(selectable.map(function (row) { return row.taskId }))
      var selectedIds = new Set(selected[0].map(function (row) { return row.taskId }))
      var hidden = selected[0].filter(function (row) { return !visibleIds.has(row.taskId) })
      // A refresh may hide another selection while the user is reviewing the batch.
      var reviewKey = JSON.stringify([session, operation[0], bulkTags[0],
        selected[0].map(function (row) { return [row.taskId, row.expectedRevision] }),
        hidden.map(function (row) { return row.taskId })])
      var reviewed = batchConfirm[0] === reviewKey
      var extra = selectable.filter(function (row) { return !selectedIds.has(row.taskId) })
      var room = 50 - selected[0].length
      var searchPending = composing[0] || search[0] !== current.query ||
        tagComposing[0] || tagSearch[0] !== (current.tag ?? '')
      function target(row) {
        return { taskId: row.taskId, expectedRevision: row.revision, title: row.title,
          status: row.status, tags: row.tags || [] }
      }
      function selectLoaded() {
        selected[1](selected[0].concat(extra.slice(0, room).map(target)))
        batchConfirm[1](null)
      }

      function toggle(row) {
        var next = selected[0].filter(function (item) { return item.taskId !== row.taskId })
        if (next.length === selected[0].length && next.length < 50) next.push(target(row))
        selected[1](next)
        batchConfirm[1](null)
      }

      function submitBatch() {
        if (searchPending || !data || locked || batch.lock.current || batch.latest.current?.targets.length || !selected[0].length) return
        var action = operation[0]
        var isTagOp = action === 'set-tags' || action === 'add-tags' || action === 'remove-tags'
        var tags = isTagOp ? tagsOf(bulkTags[0]) : undefined
        if ((action === 'add-tags' || action === 'remove-tags') && (!tags || tags.length === 0)) return
        if ((hidden.length || action === 'archive' || (action === 'set-tags' && tags)) && !reviewed) {
          batchConfirm[1](reviewKey)
          return
        }
        sendBatch({ session: session, action: action, tags: tags, targets: selected[0].slice() }, false)
      }

      async function sendBatch(intent, checking) {
        if (
          !batch.alive.current ||
          locked ||
          batch.lock.current ||
          intent.session !== session ||
          (checking && batch.latest.current !== intent)
        )
          return
        batch.lock.current = true
        batchBusy[1](true)
        var entries = intent.targets
        var rows = []
        var success = intent.success || []
        try {
          var response = await requestJson(
            checking ? '/batch-status' : '/batch-action',
            undefined,
            checking
              ? {
                  session: session,
                  taskIds: entries.map(function (t) {
                    return t.taskId
                  }),
                }
              : {
                  session: session,
                  action: intent.action,
                  tags: intent.tags,
                  confirmed: true,
                  items: entries.map(function (t) {
                    return { taskId: t.taskId, expectedRevision: t.expectedRevision }
                  }),
                },
          )
          if (Array.isArray(response.items)) rows = response.items
        } catch (failure) {
          if (failure.status === 429 && batch.alive.current) batch.remaining[1](failure.retryAfter)
        } finally {
          batch.lock.current = false
          if (batch.alive.current) batchBusy[1](false)
        }
        if (!batch.alive.current) return
        var unresolved = []
        entries.forEach(function (t) {
          var matches = rows.filter(function (r) {
            return r && r.taskId === t.taskId
          })
          var reply = matches.length === 1 ? matches[0] : null
          if (!checking && reply?.success === true) {
            success = success.concat(t.title)
            return
          }
          var current = reply?.current
          var known =
            checking &&
            current &&
            Number.isInteger(current.revision) &&
            Array.isArray(current.tags) &&
            typeof reply.scheduleReviewRequired === 'boolean'
          var reached =
            known &&
            (intent.action === 'set-tags'
              ? JSON.stringify(current.tags) === JSON.stringify(intent.tags)
              : intent.action === 'add-tags'
                ? (intent.tags || []).every(function (t) { return current.tags.some(function (ct) { return ct.toLowerCase() === t.toLowerCase() }) })
                : intent.action === 'remove-tags'
                  ? (intent.tags || []).every(function (t) { return !current.tags.some(function (ct) { return ct.toLowerCase() === t.toLowerCase() }) })
                  : current.status === { pause: 'paused', resume: 'active', archive: 'archived' }[intent.action])
          var applicable =
            known &&
            current.status !== 'archived' &&
            !reached &&
            !reply.scheduleReviewRequired &&
            (intent.action !== 'pause' || current.status === 'active') &&
            (intent.action !== 'resume' || current.status === 'paused')
          unresolved.push({
            ...t,
            current: current,
            verified: Boolean(known),
            reached: reached,
            applicable: applicable,
            reason: checking ? t.reason : reply?.success === false ? reply.error?.code : null,
            review: reply?.scheduleReviewRequired,
          })
        })
        batchFeedback[1]({
          ...intent,
          targets: unresolved.concat(intent.others || []),
          others: undefined,
          success: success,
        })
        if (!checking) {
          selected[1]([])
          batchConfirm[1](null)
          loaded[5]()
        }
      }

      function results(intent) {
        if (!intent) return null
        var failures = intent.targets
        var labels = {
          TASK_REVISION_CONFLICT: tr('版本已更新，核对差异', 'Version changed. Review changes.'),
          TASK_ALREADY_RUNNING: tr('有活动运行，请先核对', 'Check the active run first.'),
          TASK_NOT_FOUND: tr('不可核验', 'Unavailable'),
          TASK_SCHEDULE_FAILED: tr('请先核对定时台账', 'Review schedule history first.'),
        }
        function snapshot(t) {
          return (
            'v' +
            (t.revision ?? t.expectedRevision) +
            ' · ' +
            labelOf(TASK_STATUS_LABELS, t.status) +
            ' · ' +
            (t.tags || []).join(', ')
          )
        }
        function confirm(item) {
          if (!item.applicable || batch.latest.current !== intent || locked) return
          var other = failures.filter(function (t) {
            return t !== item
          })
          var next = {
            ...item,
            status: item.current.status,
            tags: item.current.tags,
            expectedRevision: item.current.revision,
          }
          sendBatch({ ...intent, targets: [next], others: other }, false)
        }
        return h(
          'section',
          { className: 'dbte-form-block', 'aria-label': tr('批量结果', 'Bulk results') },
          h(
            'p',
            { role: 'status' },
            tr('成功 ', 'Succeeded ') + intent.success.length + tr(' 项，需处理 ', ' · Review ') + failures.length,
          ),
          intent.success.length
            ? h('details', null, h('summary', null, tr('成功项目', 'Successful tasks')), intent.success.join(', '))
            : null,
          waiting
            ? h(
                'p',
                { role: 'status' },
                tr('请求受限，稍后手动核对 ', 'Rate limited. Check manually in ') + waiting + 's',
              )
            : null,
          failures.map(function (t) {
            return h(
              'div',
              { key: t.taskId },
              h('strong', null, t.title),
              h(
                'p',
                null,
                t.review
                  ? tr('请先核对定时台账', 'Review schedule history first.')
                  : t.reached
                    ? tr('当前已是目标状态', 'Currently at target')
                    : t.reason
                      ? labels[t.reason] || tr('操作失败，请核对', 'Failed. Check current state.') + ' ' + t.reason
                      : tr('结果未知，请先核对', 'Outcome unknown. Check first.'),
              ),
              t.current ? h('p', null, snapshot(t) + ' → ' + snapshot(t.current)) : null,
              t.applicable
                ? button(
                    (t.reason ? tr('确认重试', 'Confirm retry') : tr('确认另起操作', 'Confirm new action')) +
                      ' · ' +
                      operationLabel(intent.action) +
                      (intent.tags ? ' [' + intent.tags.join(', ') + ']' : ''),
                    function () {
                      confirm(t)
                    },
                    { disabled: locked },
                  )
                : null,
            )
          }),
          failures.length
            ? button(
                tr('核对当前状态', 'Check current status'),
                function () {
                  sendBatch(intent, true)
                },
                { disabled: locked },
              )
            : null,
          button(
            tr('关闭本批结果', 'Dismiss batch results'),
            function () {
              batchFeedback[1](null)
            },
            { disabled: locked },
          ),
        )
      }

      function taskRow(row) {
        var run = row.lastRun
        var time = run?.updatedAt || row.updatedAt
        var meta = [row.trigger === 'schedule' ? tr('定时','Schedule') : tr('手动','Manual')]
        if (row.schedule?.timing) meta.push(ruleText(row.schedule))
        if (row.schedule?.nextRunAt) meta.push(tr('预计 ', "Estimated ") + shortTime(row.schedule.nextRunAt))
        if (row.schedule?.latestScheduledRun) meta.push(tr('上次定时 ', "Last scheduled run ") + runLabel(row.schedule.latestScheduledRun))
        var activity = []
        if (row.latestSuccessfulRun?.finishedAt) activity.push(tr('最近成功 ','Last success ') + shortTime(row.latestSuccessfulRun.finishedAt)
          + ' · ' + row.latestSuccessfulRun.artifactCount + tr(' 项产出',' outputs'))
        if (activeRun(run) && run.currentStepTitle) activity.push(run.currentStepTitle)
        if (activeRun(run) && typeof run.requiredTotal === 'number') {
          activity.push(run.requiredCompleted + '/' + run.requiredTotal + tr(' 必需步骤',' required steps'))
        }
        var open = h('button', {
          type: 'button', className: 'dbte-task-row', key: row.taskId, 'data-clickable': 'true', 'data-task-id': row.taskId,
          onClick: function () { loaded[4](row.taskId); props.onOpenTask(row.taskId) },
        },
        h('span', { className:'dbte-task-content' },
          h('span', { className: 'dbte-task-name', title: row.title }, row.title),
          row.description ? h('span', { className: 'dbte-task-meta' }, row.description) : null,
          h('span', { className:'dbte-task-meta', title:row.schedule?.rule?.rrule || row.schedule?.timing },
            meta.join(' · '), activity.length ? null : ' · ', activity.length ? null : timeView(time)),
          activity.length ? h('span', { className:'dbte-task-meta' }, activity.join(' · ')) : null),
        h('span', { className: 'dbte-task-status' },
          h('span', { className: 'dbte-tag', 'data-tone': statusTone(row.status), title: tr('任务模板状态', "Task template status") },
            labelOf(TASK_STATUS_LABELS, row.status)),
          h('span', { className: 'dbte-tag', title: tr('最近运行状态', "Last run status"),
            'data-tone': !run ? 'mute' : taskGroup(row) === 'attention' ? 'warn' : statusTone(run.status),
          }, run ? runLabel(run) : tr('未运行', "Never run"))))
        return h('div', { key: row.taskId, className: 'dbte-management-row' }, open,
          h('div', { className: 'dbte-task-actions' },
            row.status !== 'archived' ? h('input', { type: 'checkbox',
              'aria-label': tr('选择 ','Select ') + row.title, disabled:locked || (selected[0].length>=50 && !selected[0].some(function(t){return t.taskId===row.taskId})),
              checked: selected[0].some(function (item) { return item.taskId === row.taskId }),
              onChange: function () { toggle(row) } }) : null,
            row.status !== 'archived' ? button(row.favorite ? '★' : '☆',
              function () { props.onFavorite(row) }, { 'aria-pressed':!!row.favorite, 'data-variant':'star', disabled: props.busy, 'aria-label': tr('收藏切换 ','Toggle favorite ') + row.title }) : null,
            row.status === 'active' ? h('button', { type: 'button', className: 'dbte-btn',
              'data-variant':'primary', disabled: props.busy, 'aria-label': tr('立即执行 ','Run now ') + row.title,
              onClick: function () { props.onStartRun(row) } }, tr('立即执行','Run now')) : null),
          row.tags?.length ? h('div', { className: 'dbte-row-tags', title: row.tags.join(', ') },
            row.tags.slice(0, 5).map(function (tag) {
              return h('button', {
                type: 'button', key: tag, className: 'dbte-tag-btn',
                title: tr('按标签筛选：', 'Filter by tag: ') + tag,
                onClick: function () { tagSearch[1](tag); setField('tag', tag) },
              }, '#' + tag)
            }),
            row.tags.length > 5 ? h('span', { className: 'dbte-meta' }, '+' + (row.tags.length - 5)) : null) : null)

      }

      var rows
      if (!data) {
        rows = error ? null : h('div', { className: 'dbte-list-message', role: 'status' }, tr('读取任务列表…', "Loading tasks\u2026"))
      } else if (data.items.length === 0 && !error) {
        var scheduleFiltered = current.schedule && !(props.schedulesOnly && current.schedule === 'any')
        var filtered = Boolean(current.status || current.query.trim() || current.favorite || current.tag || scheduleFiltered || current.runStatus)
        rows = h('div', { className: 'dbte-list-message' },
          h('strong', null, filtered ? tr('没有匹配的任务', "No matching tasks") : props.schedulesOnly
            ? tr('还没有定时计划', 'No schedules yet') : tr('还没有任务', "No tasks yet")),
          filtered
            ? h('div', null, h('button', { type: 'button', className: 'dbte-btn', onClick: clearFilter }, tr('清除筛选', "Clear filters")))
            : props.schedulesOnly ? h('p', null, tr('在任务详情中添加定时计划。','Add a schedule in task details.'))
            : h('div', null,
                h(CopyPrompt, { label: tr('复制示例指令', "Copy example prompt"), text: exampleTask() }),
                props.onCreateTemplate ? h('div', { className: 'dbte-template-grid' },
                  builtinTemplates().slice(0, 4).map(function (tpl) {
                    return h('button', {
                      type: 'button', key: tpl.id, className: 'dbte-template-card',
                      onClick: function () { props.onCreateTemplate(tpl) },
                    }, h('strong', null, tpl.title), h('span', { className: 'dbte-meta' }, tpl.description))
                  })) : null))
      } else {
        rows = h('div', { className: 'dbte-task-list', ref: listRef }, data.items.map(taskRow))
      }

      return h('div', { 'aria-busy':snapshot.phase === 'loading' || searchPending },
        data?.items.some(function (row) { return row.status === 'active' }) ? runHint() : null,
        h('div', { className: 'dbte-toolbar' },
          h('input', {
            type: 'search', className: 'dbte-input', 'aria-label': tr('按名称搜索任务', "Search tasks by name"), placeholder: tr('按名称搜索', "Search by name"),
            value: search[0],
            onCompositionStart: function () { composing[1](true) },
            onCompositionEnd: function (event) { search[1](event.currentTarget.value); composing[1](false) },
            onChange: function (event) { search[1](event.target.value); batchConfirm[1](null) },
          }),
          h('select', {
            className: 'dbte-select', 'aria-label': tr('按任务状态筛选', "Filter by task status"), value: current.status,
            onChange: function (event) {
              setField('status', event.target.value)
            },
          },
          h('option', { value: '' }, tr('全部状态', "All statuses")),
          h('option', { value: 'active' }, tr('活动中', "Active")),
          h('option', { value: 'paused' }, tr('已暂停', "Paused")),
          h('option', { value: 'archived' }, tr('已归档', "Archived"))),
          button(data?.pageCount>1?tr('刷新已加载页','Refresh loaded pages'):tr('刷新','Refresh'), loaded[1]),
          props.schedulesOnly ? null : button(tr('新建任务','New task'), props.onCreate, { 'data-variant':'primary' })),
        !props.schedulesOnly ? h('div', { className: 'dbte-quick-filters', role: 'group', 'aria-label': tr('快捷筛选', 'Quick filters') },
          [
            ['all', tr('全部', 'All'), !current.status && !current.favorite && !current.schedule && !current.runStatus && !current.tag,
              function () { clearFilter() }],
            ['fav', tr('★ 已收藏', '★ Favorites'), current.favorite === 'true',
              function () { setField('favorite', current.favorite === 'true' ? '' : 'true') }],
            ['active', tr('活动中', 'Active'), current.status === 'active',
              function () { setField('status', current.status === 'active' ? '' : 'active') }],
            ['sched', tr('有定时', 'Scheduled'), current.schedule === 'any',
              function () { setField('schedule', current.schedule === 'any' ? '' : 'any') }],
            ['run', tr('运行中', 'Running'), current.runStatus === 'running',
              function () { setField('runStatus', current.runStatus === 'running' ? '' : 'running') }],
            ['paused', tr('已暂停', 'Paused'), current.status === 'paused',
              function () { setField('status', current.status === 'paused' ? '' : 'paused') }],
          ].map(function (chip) {
            return h('button', {
              type: 'button', key: chip[0], className: 'dbte-pill-filter',
              'aria-pressed': Boolean(chip[2]), onClick: chip[3],
            }, chip[1])
          }),
          h('span', { className: 'dbte-spacer' }),
          button(importing[0] ? tr('收起导入', 'Close import') : tr('导入 JSON', 'Import JSON'),
            function () { importing[1](!importing[0]) }, { 'data-variant': 'ghost' }),
        ) : null,
        importing[0] ? h(ImportTasksPanel, {
          session: session, onClose: function () { importing[1](false) }, onImported: function () { loaded[1]() },
        }) : null,
        h('div', { className:'dbte-filters' },
        h('details', { className: 'dbte-form-block' }, h('summary', null, tr('筛选与排序','Filters and sort')),
          h('div', { className: 'dbte-field-row' },
            selectField(tr('最近运行状态','Last run status'), current.runStatus ?? '',
              [['', tr('全部','All')], ['none', tr('未运行','Never run')]].concat(Object.keys(RUN_STATUS_LABELS).map(function (key) {
                return [key, RUN_STATUS_LABELS[key]]
              })), function (value) { setField('runStatus', value) }),
            selectField(tr('定时','Schedule'), current.schedule ?? '',
              [[props.schedulesOnly ? 'any' : '', tr('全部','All')], ['active', tr('已启用','Enabled')], ['paused', tr('已暂停','Paused')]]
                .concat(props.schedulesOnly ? [] : [['any', tr('有定时','Scheduled')], ['none', tr('无定时','Unscheduled')]]),
              function (value) { setField('schedule', value) }),
            selectField(tr('收藏','Favorites'), current.favorite ?? '',
              [['', tr('全部','All')], ['true', tr('已收藏','Favorites only')], ['false', tr('未收藏','Not favorited')]],
              function (value) { setField('favorite', value) }),
            inputField(tr('标签','Tag'), tagSearch[0], function (value) {
              tagSearch[1](value)
              batchConfirm[1](null)
            }, {
              maxLength: 20,
              onCompositionStart: function () { tagComposing[1](true) },
              onCompositionEnd: function (event) { tagSearch[1](event.currentTarget.value); tagComposing[1](false) }
            }),
            selectField(tr('排序','Sort'), current.sort ?? 'updated', [
              ['updated', tr('收藏优先、最近更新','Favorites, then updated')], ['created', tr('创建时间','Created')],
              ['last-run', tr('最近运行','Last run')], ['name', tr('名称','Name')], ['next', tr('下次定时','Next occurrence')],
            ], function (value) { setField('sort', value) }))),
        extra.length && room ? button(extra.length > room
          ? tr('选择前 ', 'Select first ') + room + tr(' 条未选任务（最多 50）', ' unselected tasks (limit 50)')
          : tr('选择已加载任务（','Select loaded tasks (') + extra.length + tr('）',')'),
          selectLoaded, { disabled: locked || searchPending, 'data-variant':'ghost' }) : null),
        selected[0].length ? h('fieldset', { disabled:locked, className: 'dbte-form-block', 'aria-label': tr('批量管理','Bulk actions') },
          h('p', null, tr('已选择 ','Selected ') + selected[0].length + '/50'),
          hidden.length ? h('div', { className: 'dbte-callout' },
            h('strong', null, tr('筛选外 ','Outside current results ') + hidden.length + tr(' 项也将执行操作。',' will also be affected.')),
            hidden.map(function (item) {
              return h('div', { key: item.taskId }, button(tr('移除 · ','Remove · ') + item.title, function () { toggle(item) }),
                h('code', null, item.taskId))
            })) : null,
          selectField(tr('批量操作','Bulk action'), operation[0], [
            ['pause', tr('暂停','Pause')], ['resume', tr('恢复','Resume')], ['archive', tr('归档','Archive')],
            ['add-tags', tr('追加标签','Add tags')], ['remove-tags', tr('移除标签','Remove tags')], ['set-tags', tr('替换标签','Replace tags')],
          ], function(value){operation[1](value);batchConfirm[1](null)}),
          ['set-tags', 'add-tags', 'remove-tags'].includes(operation[0])?inputField(tr('标签（用逗号分隔）','Tags (comma separated)'),bulkTags[0],function(v){bulkTags[1](v);batchConfirm[1](null)}):null,
          reviewed?h('p',null,operation[0]==='archive'?tr('确认归档选中的任务？历史记录将保留。','Archive selected tasks and retain history?'):
            operation[0]==='set-tags' ? replacementPrompt(selected[0], tagsOf(bulkTags[0])) :
            tr('确认对全部已选任务执行此操作？','Apply to all selected tasks?')):null,
          button(reviewed?tr('确认操作','Confirm action'):tr('执行批量操作','Apply bulk action'),submitBatch,{disabled:searchPending || !data || locked || Boolean(batchFeedback[0]?.targets.length) || ((operation[0]==='add-tags'||operation[0]==='remove-tags') && !tagsOf(bulkTags[0]).length)}),
          button(tr('导出已选 JSON','Export selected JSON'), function () {
            var rowsById = new Map((data?.items || []).map(function (r) { return [r.taskId, r] }))
            var picks = selected[0].map(function (t) { return rowsById.get(t.taskId) }).filter(Boolean)
            Promise.all(picks.map(function (r) {
              return requestJson('/task-edit', { session: session, taskId: r.taskId }).then(function (d) { return d.task })
            })).then(function (tasks) {
              var payload = exportTasksPayload(tasks)
              var ok = triggerJsonDownload('dsh-tasks-export.json', payload)
              if (!ok) window.navigator?.clipboard?.writeText?.(payload).catch(function () {})
            }).catch(function () {})
          }, { disabled: locked }),
          button(tr('清除选择','Clear selection'),function(){selected[1]([]);batchConfirm[1](null)})):null,
        results(batchFeedback[0]),
        error,
        data?.stale ? h('p',{role:'status'},tr('列表可能过期，请刷新。','List may be stale. Refresh it.')):null,
        data?.pageCount > 1 && data?.items?.some(function (row) { return activeRun(row.lastRun) })
          ? h('p', { className: 'dbte-meta', role: 'status' },
            tr('已加载多页，自动刷新已暂停；点击「刷新」更新已加载页面。',
              'Multiple pages loaded; auto-refresh is paused. Click Refresh to update loaded pages.')) : null,
        h('div', { role: 'status' }, announcement),
        rows,
        data?.nextCursor ? h('button', {
          type: 'button',
          className: 'dbte-btn',
          disabled: snapshot.phase === 'loading',
          onClick: loaded[2],
        }, tr('加载更多', "Load more")) : null)
    }

    /** 拿不到会话时的人工入口：粘贴一次，之后记在本地；支持本地书签。 */
    function SessionPrompt(props) {
      var draft = React.useState('')
      var label = React.useState('')
      var bookmarks = React.useState(function () { return readBoardPrefs().bookmarks })
      var onChange = draft[1]
      function saveBookmark(id, name) {
        if (!validSessionId(id)) return
        var list = bookmarks[0].filter(function (b) { return b.sessionId !== id })
        list.unshift({ sessionId: id, label: (name || '').trim().slice(0, 40) })
        var next = list.slice(0, 10)
        writeBoardPrefs({ bookmarks: next })
        bookmarks[1](next)
      }
      function removeBookmark(id) {
        var next = bookmarks[0].filter(function (b) { return b.sessionId !== id })
        writeBoardPrefs({ bookmarks: next })
        bookmarks[1](next)
      }
      return h(
        'div',
        null,
        h('div', { className: 'dbte-list-message' }, props.switching
          ? tr('输入要切换的会话 ID：', 'Enter a session ID to switch to:')
          : tr('无法自动识别当前会话。请粘贴会话 ID 后继续。', 'Could not detect the current session. Paste a session ID to continue.')),
        h(
          'div',
          { className: 'dbte-session-form' },
          h('input', {
            className: 'dbte-input',
            'aria-label': tr('会话 ID', "Session ID"),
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
              disabled: !validSessionId(draft[0].trim()),
              onClick: function () {
                props.onSession(draft[0].trim())
              },
            },
            tr('使用', "Use"),
          ),
        ),
        validSessionId(draft[0].trim()) ? h('div', { className: 'dbte-session-form' },
          h('input', {
            className: 'dbte-input', placeholder: tr('可选备注名（仅存本机）', 'Optional alias (local only)'),
            value: label[0], maxLength: 40,
            onChange: function (event) { label[1](event.target.value) },
          }),
          button(tr('加入书签', 'Bookmark'), function () {
            saveBookmark(draft[0].trim(), label[0])
            label[1]('')
          })) : null,
        bookmarks[0].length ? h('div', { className: 'dbte-bookmarks', 'aria-label': tr('常用会话书签', 'Session bookmarks') },
          h('span', { className: 'dbte-meta' }, tr('本机书签（不枚举其他会话）：', 'Local bookmarks (no server enumeration):')),
          bookmarks[0].map(function (b) {
            return h('div', { key: b.sessionId, className: 'dbte-bookmark-row' },
              button((b.label ? b.label + ' · ' : '') + '…' + b.sessionId.slice(-8),
                function () { props.onSession(b.sessionId) }, { 'data-variant': 'ghost', title: b.sessionId }),
              h('span', { className: 'dbte-spacer' }),
              button(tr('移除', 'Remove'), function () { removeBookmark(b.sessionId) }, { 'data-variant': 'ghost' }))
          })) : null,
        h('div', { className: 'dbte-note' }, tr('可从对话链接的 session 或 sessionId 参数获取（如有）。只读取指定会话的任务。', "Look for session or sessionId in the conversation URL, if present. Only tasks in the specified session are read.")),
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
          h('button', { type: 'button', className: 'dbte-btn', disabled: props.busy, onClick: props.onBack }, tr('返回', "Back")),
          h('h4', null, tr('恢复计划', "Recovery plan"))),
        h('p', { className: 'dbte-id' }, tr('原运行 ', "Original run ") + run.runId + tr(' · 模板版本 ', " · Template version ") + (plan.taskRevision ?? run.taskRevision ?? tr('未知', "Unknown"))),
        h('p', null, run.error?.message || run.summary || run.healthReasons?.[0] || runLabel(run)),
        h('ol', { className: 'dbte-recovery-steps' }, steps.map(function (step) {
          var label = carried.has(step.stepId)
            ? step.status === 'completed' ? tr('保留已完成结果', "Keep completed result") : tr('保留跳过状态', "Keep skipped state")
            : risky.has(step.stepId) ? tr('待执行，可能重复产生外部影响', "Pending, may repeat external effects") : tr('待执行', "Pending")
          return h('li', { key: step.stepId }, step.title + ' · ' + label)
        })),
        pending ? h('p', null, tr('从步骤 ', "Resume at step ") + pending.order + tr('「',' “') + pending.title + tr('」继续。', "”.")) : null,
        plan.reason ? h('p', { className: 'dbte-note', 'data-kind': 'error' }, plan.reason) : null,
        plan.needsConfirmation ? h('label', { className: 'dbte-recovery-check' },
          h('input', { type: 'checkbox', checked: confirmed[0], disabled: props.busy,
            onChange: function (event) { confirmed[1](event.target.checked) } }),
          tr('我已核对可能重复执行的步骤', "I have reviewed the steps that may run again")) : null,
        h('div', { className: 'dbte-head' },
          plan.recoveryRunId && props.onOpenRun ? h('button', {
            type: 'button', className: 'dbte-btn', disabled: props.busy,
            onClick: function () { props.onOpenRun(plan.recoveryRunId) },
          }, tr('查看已有恢复运行', 'View existing recovery run')) : null,
          h('button', {
            type: 'button', className: 'dbte-btn',
            disabled: props.busy || (!plan.canResume && !previousRequest) || (plan.needsConfirmation && !confirmed[0]),
            onClick: function () { props.onSubmit(run, plan, confirmed[0]) },
          }, tr('创建恢复运行', "Queue recovery"))))
    }

    function NotificationsView(props) {
      var localRead = React.useState(new Set())
      function noticeKey(item) { return 'dbte-notice:' + JSON.stringify([props.session, item.id]) }
      function markDisplayed() {
        var next = new Set(localRead[0])
        data.items.forEach(function (item) {
          next.add(item.id)
          saveRecoveryRequest(noticeKey(item), 'read')
        })
        localRead[1](next)
      }
      var loaded = useSnapshot(function (signal) {
        return requestJson('/notifications', { session: props.session }, undefined, signal)
      }, [props.session], function (data) { return data.enabled && data.hasActiveRuns }, props.reloadToken)
      var data = loaded[0].data
      var error = readError(loaded[0], loaded[1])
      var labels = {
        succeeded: tr('执行成功', "Run succeeded"), failed: tr('执行失败', "Run failed"), blocked: tr('执行阻塞', "Run blocked"), interrupted: tr('执行已中断', "Run interrupted"),
        claim_expired: tr('认领超时', "Claim expired"), suspected_stale: tr('疑似失联', "Possibly disconnected"), timeout: tr('执行超时', "Run timed out"),
        dispatch_unknown: tr('投递待核验', "Delivery unverified"), dispatch_rejected: tr('投递被拒绝', "Delivery rejected"), schedule_review: tr('定时待对账', "Schedule needs reconciliation"),
      }
      if (!data) return error || h('div', { role: 'status' }, tr('读取结果与提醒…', "Loading results and notices\u2026"))
      if (!data.enabled) return h('p', null, tr('看板提醒已关闭。', "Board notifications are disabled."))
      return h('section', { 'aria-label': tr('结果与提醒', "Results and notices") }, error,
        h('button', { type: 'button', className: 'dbte-btn', onClick: loaded[1] }, tr('刷新', "Refresh")),
        data.items.length ? button(tr('将当前通知标为已读','Mark displayed notices read'), markDisplayed) : null,
        data.items.length === 0 ? h('p', null, tr('暂无结果与提醒。', "No results or notices.")) : null,
        data.items.map(function (item) {
          var key = noticeKey(item)
          var read = localRead[0].has(item.id) || savedRecoveryRequest(key) === 'read'
          return h('button', { type: 'button', className: 'dbte-task-row', key: item.id, onClick: function () {
            saveRecoveryRequest(key, 'read')
            props.onOpen(item)
          } }, h('span', null, item.title, ' · ', h('span', { className:'dbte-tag',
            'data-tone':item.kind === 'succeeded' ? 'ok' : item.kind === 'failed' ? 'bad' : 'warn' }, labels[item.kind] || item.kind)),
          h('span', { className: 'dbte-meta' }, timeView(item.at), read ? tr(' · 已读', " · Read") : tr(' · 未读', " · Unread")))
        }))
    }

    function tr(zh, en) {
      var lang = document.documentElement?.lang || window.navigator.language || 'zh'
      return lang.toLowerCase().startsWith('en') ? en : zh
    }

    function localZone() { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' }

    function field(label, control) { return h('label', { className: 'dbte-field' }, label, control) }
    function button(label, onClick, extra) {
      return h('button', { type: 'button', className: 'dbte-btn', onClick: onClick, ...extra }, label)
    }
    function selectField(label, value, options, change) {
      return field(label, h('select', { className: 'dbte-select', value: value,
        onChange: function (event) { change(event.target.value) } },
        options.map(function (option) { return h('option', { key: option[0], value: option[0] }, option[1]) })))
    }
    function inputField(label, value, change, options) {
      return field(label, h('input', { className: 'dbte-input', value: value,
        onChange: function (event) { change(event.target.value) }, ...options }))
    }
    function tagsOf(text) {
      var tags = new Map()
      text.split(/[,，\n]/).forEach(function (value) {
        var tag = value.trim()
        var key = tag.toLowerCase()
        if (tag && !tags.has(key)) tags.set(key, tag)
      })
      return Array.from(tags.values())
    }

    function replacementPrompt(selection, tags) {
      var keys = new Set(tags.map(function (tag) { return tag.toLowerCase() }))
      var removed = Array.from(new Set(selection.flatMap(function (row) { return row.tags })))
        .filter(function (tag) { return !keys.has(tag.toLowerCase()) })
      var prompt = tags.length
        ? tr('确认替换标签为 ','Replace tags with ') + tags.join(', ') + tr('？','?')
        : tr('确认清空标签？','Clear tags?')
      return removed.length ? prompt + tr(' 将移除 ',' Removing ') + removed.join(', ') : prompt
    }

    function Overview(props) {
      var zone = localZone()
      var loaded = useSnapshot(function (signal) {
        return requestJson('/overview', { session: props.session, timeZone: zone }, undefined, signal)
      }, [props.session, zone], function (data) { return data.hasActiveRuns }, props.reloadToken)
      var snapshot = loaded[0]
      var counts = snapshot.data?.counts
      React.useEffect(function () {
        if (snapshot.phase === 'ready') props.onCount(counts?.attention, counts?.running)
      }, [snapshot.data, snapshot.phase])
      var metrics = [
        ['attention', tr('待处理', 'Needs attention'), 'attention'],
        ['running', tr('运行中', 'Running'), 'history', { status: 'running' }],
        ['queued', tr('等待认领', 'Awaiting claim'), 'history', { status: 'queued', current: '1' }],
        ['succeeded', tr('今日成功', 'Succeeded today'), 'history', { status: 'succeeded', day: 'today', timeZone: zone }],
        ['failed', tr('今日失败', 'Failed today'), 'history', { status: 'failed', day: 'today', timeZone: zone }],
        ['enabledTasks', tr('启用任务', 'Active tasks'), 'list', { status: 'active' }],
        ['schedules', tr('定时计划', 'Schedules'), 'schedules'],
      ]
      return h('section', { 'aria-label': tr('任务概览', 'Task overview') },
        h('div', { className: 'dbte-head' }, h('h3', null, tr('任务概览', 'Task overview')),
          button(tr('刷新', 'Refresh'), loaded[1])),
        readError(snapshot, loaded[1]),
        snapshot.phase === 'loading' && !counts ? h('p', { role: 'status' }, tr('正在读取统计…', 'Loading counts…')) : null,
        counts && Object.values(counts).every(function (count) { return count === 0 })
          ? h('p', null, tr('当前会话还没有任务或运行。', 'This conversation has no tasks or runs.')) : null,
        h('p', { className: 'dbte-meta' }, tr('今日时区 ', 'Today in ') + zone),
        h('div', { className: 'dbte-metrics' }, metrics.map(function (metric) {
          var value = counts?.[metric[0]]
          var display = String(value ?? tr('未知', 'Unknown'))
          return button(
            [
              h('span', { className: 'dbte-metric-label', key: 'l' }, metric[1]),
              h('span', { className: 'dbte-metric-sep', 'aria-hidden': 'true', key: 's' }, '·'),
              h('span', { className: 'dbte-metric-value', key: 'v' }, display),
            ],
            function () { props.navigate(metric[2], metric[3]) },
            {
              key: metric[0],
              disabled: value === undefined,
              'data-metric': metric[0],
              'data-positive': typeof value === 'number' && value > 0 ? 'true' : 'false',
            },
          )
        })))
    }

    function blankTiming() {
      return { kind: '', at: '', hour: '9', minute: '0', dayOfWeek: '1', everySeconds: '3600',
        timeZone: localZone(), expression: '', rrule: '' }
    }
    function editableTiming(schedule) {
      var result = blankTiming()
      if (!schedule?.timing) return result
      var timing = schedule.timing
      result.kind = timing.kind
      if (timing.kind === 'rrule') {
        result.rrule = timing.rrule ?? ''
        var rule = /^DTSTART;TZID=([^:\r\n]+):(\d{8})T(\d{2})(\d{2})00\r?\nRRULE:FREQ=(DAILY|WEEKLY)(?:;BYDAY=(SU|MO|TU|WE|TH|FR|SA))?$/.exec(result.rrule)
        if (rule && (rule[5] === 'WEEKLY') === Boolean(rule[6]) && schedule.timingKind === rule[5].toLowerCase()) {
          result.kind = rule[5].toLowerCase()
          result.timeZone = rule[1]
          result.hour = String(Number(rule[3]))
          result.minute = String(Number(rule[4]))
          if (rule[6]) result.dayOfWeek = String(['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'].indexOf(rule[6]))
        }
      }
      if (timing.kind === 'at') { result.explicit = true; result.at = timing.at ?? '' }
      if (timing.kind === 'every') {
        result.everySeconds = String(timing.every_seconds ?? timing.everySeconds ?? 3600)
        result.unit = String([86400, 3600, 60, 1].find(function (unit) {
          return Number(result.everySeconds) % unit === 0
        }) || 1)
      }
      if (timing.kind === 'cron') {
        result.expression = timing.cron?.expression ?? ''
        result.timeZone = timing.cron?.time_zone?.trim() || 'Asia/Shanghai'
      }
      return result
    }
    // Sample the offsets on both sides of the requested date. A gap has no
    // round-trip match. A fold must be disambiguated with an explicit offset.
    function localInstant(value) {
      var target = Date.parse(value.localAt + 'Z')
      if (!Number.isFinite(target) || !value.timeZone.trim()) return ''
      try {
        var fmt = new Intl.DateTimeFormat('en-GB', { timeZone: value.timeZone.trim(), hourCycle:'h23',
          year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' })
        function wall(t) {
          var part = Object.fromEntries(fmt.formatToParts(t).map(function (p) { return [p.type, Number(p.value)] }))
          return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second)
        }
        var matches = new Set()
        for (var delta of [-86400000, 0, 86400000]) {
          var sample = target + delta
          var instant = target - (wall(sample) - sample)
          if (wall(instant) === target) matches.add(instant)
        }
        return matches.size === 1 ? new Date(matches.values().next().value).toISOString() : ''
      } catch (error) { return '' }
    }

    // Parse the decimal text exactly. Keep fractional seconds invalid even
    // when converting them to a binary float would silently round them.
    function intervalSeconds(input, units) {
      if (input.length > 80) return ''
      var match = /^(\d*\.?\d+)(?:e([+-]?\d+))?$/i.exec(input.trim())
      if (!match) return ''
      var parts = match[1].split('.')
      var scale = (parts[1] || '').length - Number(match[2] || 0)
      if (Math.abs(scale) > 90) return ''
      var seconds = BigInt(parts.join('')) * BigInt(units)
      var factor = 10n ** BigInt(Math.abs(scale))
      if (scale <= 0) return String(seconds * factor)
      return seconds % factor === 0n ? String(seconds / factor) : ''
    }

    function timingProblem(value) {
      function inRange(text, max) {
        return String(text ?? '').trim() && Number.isInteger(Number(text)) && Number(text) >= 0 && Number(text) <= max
      }
      if (['daily', 'weekly', 'weekdays'].includes(value.kind)) {
        if (!inRange(value.hour, 23)) return tr('小时应为 0 到 23 的整数。','Enter an hour from 0 to 23.')
        if (!inRange(value.minute, 59)) return tr('分钟应为 0 到 59 的整数。','Enter a minute from 0 to 59.')
        if (value.kind === 'weekly' && !inRange(value.dayOfWeek, 6)) return tr('请选择星期。','Select a weekday.')
      }
      if (['daily', 'weekly', 'weekdays', 'cron'].includes(value.kind) && !value.timeZone.trim())
        return tr('请填写时区。','Enter a time zone.')
      if (value.kind === 'cron' && !value.expression.trim()) return tr('请填写 Cron 表达式。','Enter a Cron expression.')
      if (value.kind === 'rrule' && !value.rrule.trim()) return tr('请填写 RRULE 规则。','Enter an RRULE.')

      if (value.kind === 'at' && !value.explicit && !localInstant(value))
        return tr('请检查时间和时区。遇到夏令时跳过或重复的钟点，请换时间或手填带偏移量的时间。',
          'Check the time and zone. For missing or repeated local times, choose another time or specify an offset.')
      if (value.kind === 'at' && value.explicit &&
          (!/(?:Z|[+-]\d\d:\d\d)$/.test(value.at.trim()) || !Number.isFinite(Date.parse(value.at))))
        return tr('请填写带时区偏移的完整时间。','Enter a timestamp including the offset.')
      if (value.kind === 'every') {
        var seconds = Number(value.everySeconds)
        if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > 2592000)
          return tr('间隔应为 60 秒至 30 天，精确到整秒。','Use whole seconds between 60 seconds and 30 days.')
      }
      return ''
    }

    function timingValue(value) {
      switch (value.kind) {
        case 'at': return { kind: 'at', at: value.explicit ? value.at.trim() : localInstant(value) }
        case 'weekdays': return { kind:'cron', expression: Number(value.minute) + ' ' + Number(value.hour) + ' * * 1-5',
          timeZone:value.timeZone.trim() }
        case 'every': return { kind: 'every', everySeconds: Number(value.everySeconds) }
        case 'cron': return { kind: 'cron', expression: value.expression.trim(), timeZone: value.timeZone.trim() }
        case 'rrule': return { kind: 'rrule', rrule: value.rrule.trim() }
        case 'daily': return { kind: 'daily', hour: Number(value.hour), minute: Number(value.minute), timeZone: value.timeZone.trim() }
        case 'weekly': return { kind: 'weekly', hour: Number(value.hour), minute: Number(value.minute),
          dayOfWeek: Number(value.dayOfWeek), timeZone: value.timeZone.trim() }
        default: return undefined
      }
    }
    function TimingFields(props) {
      var value = props.value
      function change(key) { return function (next) { props.onChange({ ...value, [key]: next }) } }
      var zoneList = React.useId()
      var units = Number(value.unit || 1)
      var options = [['', tr('不启用', 'Off')], ['at', tr('单次', 'One time')], ['every', tr('固定间隔', 'Interval')],
        ['daily', tr('每日', 'Daily')], ['weekly', tr('每周', 'Weekly')], ['weekdays', tr('周一至周五（不含调休调整）','Monday–Friday (no holiday adjustment)')], ['cron', 'Cron'], ['rrule', 'RRULE']]
      return h('fieldset', { className: 'dbte-form-block', disabled: props.disabled },
        h('legend', null, tr('定时计划', 'Schedule')),
        selectField(tr('规则类型', 'Rule type'), value.kind, options, change('kind')),
        value.kind === 'at' ? h('div', null,
          value.explicit ? inputField(tr('时间及偏移量', 'Timestamp with offset'), value.at, change('at'),
            { required: true, placeholder: '2027-01-01T09:00:00+08:00' })
            : inputField(tr('日期与时间','Date and time'), value.localAt || '', change('localAt'),
              { type:'datetime-local', step:1, required:true }),
          button(value.explicit ? tr('使用日期选择器','Use date picker') : tr('手填带偏移的时间','Specify an offset'),
            function () { change('explicit')(!value.explicit) }, { 'data-variant':'ghost' })) : null,
        value.kind === 'every' ? h('div', { className:'dbte-field-row' },
          inputField(tr('间隔数值','Interval'), value.intervalInput ?? String(Number(value.everySeconds) / units),
            function (input) {
              props.onChange({ ...value, intervalInput: input, everySeconds: intervalSeconds(input, units) })
            },
            { type:'number', step:'any', min:60 / units, max:2592000 / units, required:true }),
          selectField(tr('间隔单位','Interval unit'), String(units),
            [['1',tr('秒','Seconds')],['60',tr('分钟','Minutes')],['3600',tr('小时','Hours')],['86400',tr('天','Days')]], function (unit) {
              if (value.everySeconds === '') {
                props.onChange({ ...value, unit: unit, everySeconds: intervalSeconds(value.intervalInput ?? '', Number(unit)) })
              } else props.onChange({ ...value, unit: unit, intervalInput: undefined })
            })) : null,
        ['daily', 'weekly', 'weekdays', 'cron'].includes(value.kind) || (value.kind === 'at' && !value.explicit)
          ? h('div', null, inputField(tr('时区','Time zone'), value.timeZone, change('timeZone'),
              { required:true, list:zoneList, maxLength:64, placeholder:'Asia/Shanghai' }),
            h('datalist', { id:zoneList }, Array.from(new Set([localZone(),'Asia/Shanghai','UTC','Asia/Tokyo',
              'Europe/London','America/Los_Angeles','America/New_York'])).map(function (zone) {
                return h('option', { key:zone, value:zone })
              }))) : null,
        value.kind === 'weekly' ? selectField(tr('星期', 'Weekday'), value.dayOfWeek,
          [[0, tr('周日', 'Sun')], [1, tr('周一', 'Mon')], [2, tr('周二', 'Tue')], [3, tr('周三', 'Wed')],
            [4, tr('周四', 'Thu')], [5, tr('周五', 'Fri')], [6, tr('周六', 'Sat')]], change('dayOfWeek')) : null,
        ['daily','weekly','weekdays'].includes(value.kind) ? h('div', { className: 'dbte-field-row' },
          inputField(tr('小时', 'Hour'), value.hour, change('hour'), { type: 'number', min: 0, max: 23, required: true }),
          inputField(tr('分钟', 'Minute'), value.minute, change('minute'), { type: 'number', min: 0, max: 59, required: true })) : null,
        value.kind === 'cron' ? inputField(tr('Cron 表达式', 'Cron expression'), value.expression, change('expression'),
          { required: true, placeholder: '0 9 * * 1-5', maxLength: 200 }) : null,
        value.kind === 'rrule' ? field('RRULE', h('textarea', { value: value.rrule, className: 'dbte-input', required: true,
          maxLength: 1000, rows: 3, onChange: function (event) { change('rrule')(event.target.value) } })) : null)
    }

    // A symbol survives local object spreads but stays out of copied JSON and requests.
    var draftStepKey = Symbol('draftStep')
    function blankStep() { return { [draftStepKey]: 'draft-' + newRecoveryRequestId(), title: '', instruction: '', completionCriteria: '', required: true } }

    function taskDraft(task) {
      return { title: task?.title ?? '', description: task?.description ?? '', tags: (task?.tags ?? []).join(', '),
        inputs: Array.isArray(task?.inputs) ? task.inputs.map(function (inp) { return { ...inp } }) : [],
        steps: task?.steps?.map(function (step) { return { ...step } }) ?? [blankStep()] }
    }

    // A step reorder or removal changes the meaning of other step edits. Treat
    // all steps as one field; never infer a merge by array position.
    function compareTaskDraft(base, local, latest) {
      var original = taskDraft(base)
      var merged = taskDraft(latest)
      var labels = { title: tr('名称','Name'), description: tr('描述','Description'),
        tags: tr('标签','Tags'), inputs: tr('运行参数','Runtime inputs'), steps: tr('步骤','Steps') }
      var changed = []
      var conflicts = []
      Object.keys(labels).forEach(function (key) {
        var before = JSON.stringify(original[key])
        var mine = JSON.stringify(local[key])
        var theirs = JSON.stringify(merged[key])
        if (theirs !== before) changed.push(labels[key])
        if (mine === before) return
        if (theirs !== before && mine !== theirs) conflicts.push(labels[key])
        else merged[key] = local[key]
      })
      return { changed: changed, conflicts: conflicts, merged: merged }
    }

    function TaskForm(props) {
      // A clean form follows focus refreshes. Once edited, the full template
      // and its expectedRevision must travel together until an explicit rebase.
      var draft = React.useState(null)
      var task = draft[0]?.base ?? props.task
      var initialDraft = React.useState(function () { return taskDraft(props.initialTemplate ?? null) })
      var value = draft[0]?.value ?? (task ? taskDraft(task) : initialDraft[0])
      var openSteps = React.useState(function () { return new Map() })
      function rememberOpen(key, open) {
        openSteps[1](function (prev) {
          return prev.get(key) === open ? prev : new Map(prev).set(key, open)
        })
      }
      function revealStep(section) {
        if (!section) return
        section.open = true
        if (section.dataset?.stepKey) rememberOpen(section.dataset.stepKey, true)
      }
      var archived = props.task?.status === 'archived'
      var diff = task && task.revision !== props.task.revision ? compareTaskDraft(task, value, props.task) : null
      var timing = React.useState(blankTiming)
      var busy = React.useState(false)
      var message = React.useState('')
      var draftPreview = React.useState(null)
      var previewRequest = React.useRef(null)
      React.useEffect(function () {
        return function () { previewRequest.current?.abort() }
      }, [])
      function previewDraft() {
        var reason = timingProblem(timing[0])
        if (reason) { draftPreview[1]({ error: reason }); return }
        previewRequest.current?.abort()
        var controller = new AbortController()
        previewRequest.current = controller
        draftPreview[1]({ busy:true })
        requestJson('/action', undefined, { session:props.session, action:'preview-draft', count:3,
          timing:timingValue(timing[0]) }, controller.signal).then(function (result) {
            if (!controller.signal.aborted) draftPreview[1]({ result:result })
          }).catch(function (error) {
            if (!controller.signal.aborted) draftPreview[1]({ error:errorText(error) })
          })
      }
      var invalid = React.useState(null)
      var formRef = React.useRef(null)
      function fieldState(name) {
        return { 'data-input': name, 'aria-invalid': invalid[0] === name || undefined }
      }
      function rejectField(name, reason) {
        invalid[1](name)
        message[1](reason)
        var input = formRef.current?.querySelector('[data-input="' + name + '"]')
        if (input) {
          var section = input.closest('details')
          revealStep(section)
          input.focus()
          input.scrollIntoView?.({ block: 'center' })
        }
      }
      var conflict = React.useState(false)
      var request = React.useRef(null)
      var pending = React.useRef(false)
      var dirty = React.useRef(false)

      React.useEffect(function () { return function () { props.setDirty(false) } }, [])

      function setDraft(next) {
        invalid[1](null)
        message[1]('')
        dirty.current = true
        props.setDirty(true)
        draft[1]({ base: task, value: next })
      }
      function resolve(merge) {
        if (pending.current || (merge && (!diff || archived || diff.conflicts.length))) return
        if (!merge && dirty.current && !window.confirm(tr('放弃草稿并载入最新版本？','Discard your draft and load the latest version?'))) return
        dirty.current = merge
        props.setDirty(merge)
        draft[1](merge ? { base: props.task, value: diff.merged } : null)
        conflict[1](false)
        message[1]('')
      }
      function change(key) { return function (next) { setDraft({ ...value, [key]: next }) } }
      function changeStep(index, key, next) {
        change('steps')(value.steps.map(function (step, current) {
          return current === index ? { ...step, [key]: next } : step
        }))
      }
      function move(index, by) {
        var next = value.steps.slice()
        var step = next[index]
        next[index] = next[index + by]
        next[index + by] = step
        change('steps')(next)
      }
      function leave() {
        if (!dirty.current || window.confirm(tr('放弃未保存的修改？', 'Discard unsaved changes?'))) props.onBack()
      }
      async function submit(event) {
        event.preventDefault()
        if (pending.current || archived || diff || conflict[0]) return
        message[1]('')
        var tags = tagsOf(value.tags)
        if (value.title.trim().length < 2)
          return rejectField('name', tr('任务名至少需要两个字符。','Use at least two characters for the name.'))
        if (tags.length > 10 || tags.some(function (tag) { return tag.length > 20 }))
          return rejectField('tags', tr('标签最多 10 个，每个最多 20 字。','Use at most ten tags of up to 20 characters each.'))
        for (var index = 0; index < value.steps.length; index++) {
          var step = value.steps[index]
          if (!step.title.trim() || !step.instruction.trim())
            return rejectField((step.title.trim() ? 'instruction-' : 'title-') + index,
              tr('请填写步骤 ', 'Complete the title and instruction for step ') + (index + 1) + tr(' 的标题和指令。','.'))
        }
        if (!task && timingProblem(timing[0])) { message[1](timingProblem(timing[0])); return }
        invalid[1](null)
        var fields = { title: value.title, description: value.description, tags: tags,
          ...(value.inputs?.length || task?.inputs?.length ? { inputs: (value.inputs || []).map(function (inp) {
            return {
              key: String(inp.key || '').trim(),
              label: String(inp.label || '').trim(),
              required: inp.required !== false,
              ...(inp.description && String(inp.description).trim() ? { description: String(inp.description).trim() } : {}),
              ...(inp.defaultValue !== undefined && inp.defaultValue !== '' ? { defaultValue: String(inp.defaultValue) } : {}),
            }
          }) } : {}),
          steps: value.steps.map(function (step) {
            return { stepId: step.stepId, title: step.title, instruction: step.instruction,
              completionCriteria: step.completionCriteria ?? '', required: step.required !== false,
              ...(step.retryPolicy ? { retryPolicy: step.retryPolicy } : {}) }
          }) }
        var key = JSON.stringify(fields)
        if (request.current?.key !== key) request.current = { key: key, id: newRecoveryRequestId() }
        pending.current = true
        busy[1](true)
        try {
          var result = task
            ? await requestJson('/action', undefined, { ...fields, session: props.session, action: 'update-task',
              taskId: task.taskId, expectedRevision: task.revision })
            : await requestJson('/task-create', undefined, { ...fields, session: props.session, requestId: request.current.id })
          var scheduleError
          var target = timingValue(timing[0])
          if (!task && target) {
            try {
              await requestJson('/action', undefined, { session: props.session, taskId: result.taskId,
                action: 'configure-schedule', operation: 'create', expectedRevision: result.revision, timing: target })
            } catch (error) {
              scheduleError = tr('任务已创建，定时保存失败。请在定时计划或操作记录核对。', 'Task created. Review the schedule or its journal; the rule was not saved.') + ' ' + errorText(error)
            }
          }
          dirty.current = false
          props.setDirty(false)
          props.onSaved(result.taskId, scheduleError)
        } catch (error) {
          message[1](errorText(error))
          if (task && error.code === 'TASK_REVISION_CONFLICT') {
            if (!draft[0]) draft[1]({ base: task, value: value })
            conflict[1](true)
            props.refresh()
          }
        } finally {
          pending.current = false
          busy[1](false)
        }
      }
      return h('form', { className: 'dbte-form', ref: formRef, onSubmit: submit,
        onInvalidCapture: function (event) {
          var step = event.target.closest('details')
          revealStep(step)
        }, 'aria-label': task ? tr('编辑任务','Edit task') : tr('新建任务','New task') },
        h('div', { className: 'dbte-head' }, h('h3', null, task ? tr('编辑任务','Edit task') : tr('新建任务','New task')),
          button(tr('返回','Back'), leave, { disabled: busy[0] })),
        message[0] ? h('p', { role: 'alert', className: 'dbte-note dbte-sticky', 'data-kind': 'error' }, message[0]) : null,
        archived || diff || conflict[0] ? h('section', { role: 'alert', className: 'dbte-note' },
          h('p', null, archived ? tr('已归档任务为只读。','Archived tasks are read-only.')
            : tr('任务已在其他位置更新，草稿已保留，尚未保存。','This task changed elsewhere. Your draft is preserved and has not been saved.')),
          diff?.changed.length ? h('p', null, tr('外部修改：','Changed elsewhere: ') + diff.changed.join(tr('、',', '))) : null,
          diff?.conflicts.length ? h('p', null, tr('双方都修改了以下内容，请先复制草稿再核对：','Copy your draft before reviewing overlapping edits: ')
            + diff.conflicts.join(tr('、',', '))) : null,
          draft[0] ? h(CopyPrompt, { text: JSON.stringify(value, null, 2), label: tr('复制草稿','Copy draft'),
            manualLabel: tr('手动复制草稿','Copy draft manually'), copied: tr('已复制草稿。','Draft copied.') }) : null,
          diff && !archived && !diff.conflicts.length ? button(tr('合并修改并检查','Merge and review'),
            function () { resolve(true) }, { disabled: busy[0] }) : null,
          diff ? button(tr('载入最新版本','Load latest version'), function () { resolve(false) }, { disabled: busy[0] })
            : !archived ? button(tr('重新获取最新版本','Retry loading latest version'), props.refresh) : null) : null,
        h('fieldset', { className: 'dbte-form-block', disabled: busy[0] || archived },
          h('legend', null, tr('基本信息','Task details')),
          !task ? h('details', { style: { marginBottom: '4px' } },
            h('summary', { className: 'dbte-meta' }, tr('从内置场景模板填充', 'Fill from built-in template')),
            h('div', { className: 'dbte-template-grid' }, builtinTemplates().map(function (tpl) {
              return h('button', {
                type: 'button', key: tpl.id, className: 'dbte-template-card',
                onClick: function () { setDraft(taskDraft(tpl)) },
              }, h('strong', null, tpl.title), h('span', { className: 'dbte-meta' }, tpl.description))
            }))) : null,
          inputField(tr('名称','Name'), value.title, change('title'), { ...fieldState('name'), autoFocus: true, required: true, minLength: 2, maxLength: 80 }),
          field(tr('描述','Description'), h('textarea', { className: 'dbte-input', rows: 2, value: value.description,
            maxLength: 2000, onChange: function (event) { change('description')(event.target.value) } })),
          inputField(tr('标签（用逗号分隔）','Tags (comma separated)'), value.tags, change('tags'), { ...fieldState('tags'), maxLength: 250 })),
        h('details', { className: 'dbte-form-block', open: (value.inputs?.length ?? 0) > 0 || undefined },
          h('summary', null, tr('运行参数（可选）', 'Runtime inputs (optional)'), value.inputs?.length ? ' · ' + value.inputs.length : ''),
          h('p', { className: 'dbte-meta', style: { margin: '4px 0 8px' } }, tr('在步骤指令中用 {{key}} 引用。参数值仅作为不可信用户数据传给 Agent。', 'Reference with {{key}} in step instructions. Values are passed as untrusted user data.')),
          (value.inputs || []).map(function (inp, idx) {
            function patchInput(patch) {
              change('inputs')(value.inputs.map(function (cur, pos) { return pos === idx ? { ...cur, ...patch } : cur }))
            }
            return h('div', { key: idx, className: 'dbte-input-spec' },
              h('div', { className: 'dbte-field-row' },
                inputField(tr('键名 (key)', 'Key'), inp.key ?? '', function (v) { patchInput({ key: v }) }, { placeholder: 'target_file', maxLength: 32 }),
                inputField(tr('显示名', 'Label'), inp.label ?? '', function (v) { patchInput({ label: v }) }, { maxLength: 40 }),
                inputField(tr('默认值', 'Default value'), inp.defaultValue ?? '', function (v) { patchInput({ defaultValue: v }) }, { maxLength: 500 })),
              h('div', { className: 'dbte-head' },
                h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
                  h('input', { type: 'checkbox', checked: inp.required !== false, onChange: function (e) { patchInput({ required: e.target.checked }) } }),
                  tr('必填', 'Required')),
                h('span', { className: 'dbte-spacer' }),
                button(tr('移除参数', 'Remove input'), function () {
                  change('inputs')(value.inputs.filter(function (_, pos) { return pos !== idx }))
                }, { 'data-variant': 'ghost' })))
          }),
          button(tr('添加运行参数', 'Add runtime input'), function () {
            change('inputs')((value.inputs || []).concat({ key: 'param_' + ((value.inputs?.length || 0) + 1), label: tr('参数', 'Input'), required: false, defaultValue: '' }))
          }, { disabled: (value.inputs?.length || 0) >= 5 })),
        h('fieldset', { className: 'dbte-form-block', disabled: busy[0] || archived },
          h('legend', null, tr('步骤','Steps')),
          value.steps.map(function (step, index) {
            var prefix = tr('步骤 ','Step ') + (index + 1)
            var key = step.stepId ?? step[draftStepKey]
            var initiallyOpen = !step.stepId || task?.steps.length <= 3 || task?.steps[0]?.stepId === step.stepId
            return h('details', { className:'dbte-form-block', key: key, 'data-step-key': key,
              open: openSteps[0].get(key) ?? initiallyOpen,
              onToggle: function (event) { rememberOpen(key, event.currentTarget.open) } },
              h('summary', null, prefix, ' · ', step.title || tr('未命名','Untitled'),
                step.required === false ? tr(' · 可选',' · Optional') : tr(' · 必需',' · Required')),
              inputField(tr('标题','Title'), step.title, function (next) { changeStep(index, 'title', next) }, { ...fieldState('title-' + index), required: true, maxLength: 120 }),
              field(tr('指令','Instruction'), h('textarea', { className: 'dbte-input', rows: 3, required: true,
                ...fieldState('instruction-' + index), maxLength: 8000, value: step.instruction,
                onChange: function (event) { changeStep(index, 'instruction', event.target.value) } })),
              inputField(tr('完成条件','Completion criteria'), step.completionCriteria ?? '',
                function (next) { changeStep(index, 'completionCriteria', next) }, { maxLength: Math.max(2000, step.completionCriteria?.length ?? 0) }),
              field(tr('必需','Required'), h('input', { type: 'checkbox', checked: step.required !== false,
                onChange: function (event) { changeStep(index, 'required', event.target.checked) } })),
              selectField(tr('恢复策略','Retry policy'), step.retryPolicy ?? 'verify_before_retry', [
                ['verify_before_retry', tr('重试前核对（默认）','Verify before retry (default)')],
                ['safe_retry', tr('可安全重试（safe_retry）','Safe to retry (safe_retry)')],
                ['manual_only', tr('仅人工处理（manual_only）','Manual only (manual_only)')],
              ], function (next) { changeStep(index, 'retryPolicy', next) }),
              h('p', { className: 'dbte-policy-hint' }, retryPolicyHelp(step.retryPolicy ?? 'verify_before_retry')),
              h('div', { className: 'dbte-head' },
                button(tr('上移','Move up'), function () { move(index, -1) }, { disabled: index === 0, 'aria-label': prefix + ' ' + tr('上移','Move up') }),
                button(tr('下移','Move down'), function () { move(index, 1) },
                  { disabled: index === value.steps.length - 1, 'aria-label': prefix + ' ' + tr('下移','Move down') }),
                button(tr('删除步骤','Remove step'), function () {
                  if ((step.title || step.instruction || step.completionCriteria) &&
                      !window.confirm(prefix + tr(' 已填写内容，确定删除？',' has content. Remove this step?'))) return
                  change('steps')(value.steps.filter(function (_, position) { return position !== index }))
                }, { disabled: value.steps.length === 1, 'aria-label': prefix + ' ' + tr('删除','Remove') })))
          }),
          button(tr('添加步骤','Add step'), function () { change('steps')(value.steps.concat(blankStep())) },
            { disabled: value.steps.length >= props.stepLimit })),
        !task && props.scheduleAvailable ? h(TimingFields, { value: timing[0], disabled: busy[0], onChange: function (next) {
          previewRequest.current?.abort()
          draftPreview[1](null)
          message[1]('')
          dirty.current = true; props.setDirty(true); timing[1](next)
        } }) : null,
        !task && props.scheduleAvailable && timing[0].kind ? h('div', { 'aria-busy':!!draftPreview[0]?.busy },
          button(tr('预览下次时间','Preview next occurrence'), previewDraft, { disabled:busy[0] || draftPreview[0]?.busy }),
          draftPreview[0]?.result ? h(SchedulePreview, { data:draftPreview[0].result }) : null,
          draftPreview[0]?.error ? h('p', { role:'alert' }, draftPreview[0].error) : null) : null,
        h('div', { className: 'dbte-head' },
          h('button', { type: 'submit', className: 'dbte-btn', disabled: busy[0] || archived || !!diff || conflict[0] },
            busy[0] ? tr('保存中…','Saving…') : tr('保存任务','Save task')),
          task ? button(tr('另存为新任务', 'Save as new task'), function () {
            if (pending.current || busy[0]) return
            var tags = tagsOf(value.tags)
            if (value.title.trim().length < 2) { message[1](tr('任务名至少需要两个字符。', 'Use at least two characters for the name.')); return }
            pending.current = true
            busy[1](true)
            var cleanSteps = value.steps.map(function (s) {
              return { title: s.title, instruction: s.instruction, completionCriteria: s.completionCriteria ?? '', required: s.required !== false, ...(s.retryPolicy ? { retryPolicy: s.retryPolicy } : {}) }
            })
            requestJson('/task-create', undefined, {
              session: props.session, requestId: newRecoveryRequestId(),
              title: value.title, description: value.description, tags: tags,
              ...(value.inputs?.length ? { inputs: value.inputs } : {}),
              steps: cleanSteps,
            }).then(function (created) {
              dirty.current = false
              props.setDirty(false)
              props.onSaved(created.taskId)
            }).catch(function (error) {
              message[1](errorText(error))
            }).finally(function () { pending.current = false; busy[1](false) })
          }, { disabled: busy[0] }) : null))
    }

    function EditTaskView(props) {
      var loaded = useSnapshot(function (signal) {
        return requestJson('/task-edit', { session: props.session, taskId: props.taskId }, undefined, signal)
      }, [props.session, props.taskId])
      if (!loaded[0].data) return h('section', null, button(tr('返回','Back'), props.onBack),
        readError(loaded[0], loaded[1]) || h('p', { role: 'status' }, tr('读取任务…','Loading task…')))
      var data = loaded[0].data
      return h(TaskForm, { ...props, task: data.task, refresh: loaded[1],
        stepLimit: data.stepLimit, scheduleAvailable: data.scheduleAvailable })
    }

    function SchedulePreview(props) {
      var data = props.data
      var local = localZone()
      var notes = {
        past_due_at: tr('一次性时间已过。', 'This time has passed.'),
        estimated_from_preview_time: tr('间隔从预览时刻开始估算。', 'Intervals start at the preview time.'),
        unsupported_rrule: tr('本地无法预估，请在宿主核对。', 'Cannot estimate locally. Check the host.'),
        dst_gap_skipped: tr('已跳过夏令时缺失的钟点。', 'Skipped a nonexistent local time.'),
        dst_fold_first: tr('重复钟点采用第一次。', 'Using the first occurrence of a repeated time.'),
        dst_gap_shifted: tr('Cron 将缺失钟点顺延。', 'Cron shifted a nonexistent time forward.'),
        cron_host_may_differ: tr('Cron 本地估算，以宿主为准。', 'Local Cron estimate. Host times may differ.'),
        search_limit: tr('已达到预览搜索上限。', 'Reached the preview search limit.'),
      }
      function clock(at, zone) {
        var stamp = new Intl.DateTimeFormat(tr('zh-CN', 'en-GB'), {
          timeZone: zone,
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          weekday: 'short',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23',
          timeZoneName: 'longOffset',
        }).format(new Date(at))
        return h('div', null, h('strong', null, zone), h('br'), h('time', { dateTime: at }, stamp))
      }
      var warnings = new Set(data.warnings || [])
      if (data.unavailableReason) warnings.add(data.unavailableReason)
      return h(
        'div',
        { className: 'dbte-times', role: 'status', 'aria-live': 'polite' },
        h(
          'strong',
          null,
          tr('未来触发时间 · 本地估算，以宿主为准', 'Upcoming times · estimates, subject to the host'),
        ),
        h(
          'ol',
          null,
          data.occurrences.map(function (t) {
            return h(
              'li',
              { key: t.atUtc },
              clock(t.atUtc, t.ruleZone),
              local !== t.ruleZone ? clock(t.atUtc, local) : null,
            )
          }),
        ),
        Array.from(warnings).map(function (w) {
          return h('div', { key: w }, notes[w] || notes.unsupported_rrule)
        }),
      )
    }

    function ScheduleEditor(props) {
      var draft = React.useState(null)
      var message = React.useState(null)
      var busy = React.useState(false)
      var confirming = React.useState(null)
      var inFlight = React.useRef(false)
      var schedule = props.schedule
      // Exclude volatile delivery data and nextRunAt: a poll is not an edit.
      var key = JSON.stringify([props.task.revision, schedule?.scheduleId, schedule?.state, schedule?.timing])
      var dirty = !!draft[0]
      var value = draft[0]?.value ?? editableTiming(schedule)
      var previewKey=JSON.stringify([props.session,props.task.taskId,key,value])
      var latest=React.useRef(previewKey)
      latest.current=previewKey
      var archived = props.task.status === 'archived'
      var stale = dirty && draft[0].key !== key
      var locked = busy[0] || archived || !props.available || stale
      React.useEffect(function () {
        if (!dirty) return
        props.setDirty(true)
        return function () { props.setDirty(false) }
      }, [dirty])

      function change(next) {
        draft[1]({ key: draft[0]?.key ?? key, revision: draft[0]?.revision ?? props.task.revision, value: next })
        message[1](null)
        confirming[1](null)
      }
      function discard() {
        if (inFlight.current || !window.confirm(tr('放弃未保存的定时修改？','Discard unsaved schedule changes?'))) return
        draft[1](null)
        message[1](null)
      }
      function submit(operation) {
        var usesDraft = ['create','update','preview'].includes(operation)
        if (inFlight.current || locked || (usesDraft ? !value.kind : dirty)) return
        if (usesDraft && timingProblem(value)) { message[1]({ text:timingProblem(value), error:true }); return }
        if (operation === 'delete' && confirming[0] !== key) return
        inFlight.current = true
        busy[1](true)
        message[1](null)
        requestJson('/action', undefined, { action: 'configure-schedule', operation: operation, count: operation==='preview'?3:undefined,
          session: props.session, taskId: props.task.taskId, expectedRevision: draft[0]?.revision ?? props.task.revision,
          confirmed: operation === 'delete', timing: usesDraft ? timingValue(value) : undefined }).then(function (result) {
          confirming[1](null)
          if (operation === 'preview') {
            if(latest.current!==previewKey)return
            if(Array.isArray(result.occurrences)){message[1]({key:key,previewKey:previewKey,preview:result});return}
            message[1]({ key: key, text: result.nextRunAt
              ? tr('预计（本地时间）','Estimated (local time) ') + shortTime(result.nextRunAt) + ' · ' + localZone()
              : tr('没有可计算的下次时间','No next occurrence could be calculated') })
          } else {
            draft[1](null)
            message[1]({ text: tr('定时计划已更新','Schedule updated') })
            props.refresh()
          }
        }).catch(function (error) {
          if(operation==='preview' && latest.current!==previewKey)return
          message[1]({ text:errorText(error), error: true })
          if (operation !== 'preview' || error.code === 'TASK_REVISION_CONFLICT') props.refresh()
        }).finally(function () { inFlight.current = false; busy[1](false) })
      }
      if (archived && !dirty) return null
      return h('details', { className: 'dbte-form-block' },
        h('summary', null, schedule ? tr('管理定时计划','Manage schedule') : tr('配置定时计划','Set up schedule'), dirty ? tr(' · 未保存',' · Unsaved') : null),
        !props.available ? h('p', null, tr('宿主未提供定时服务，仍可手动执行。','The host has no Schedule service. Manual runs are available.')) : null,
        stale || archived ? h('p', { role: 'alert' }, tr('任务或定时已变更，草稿已保留。请核对最新计划后再编辑。',
          'The task or schedule changed. Your draft is preserved. Review the latest schedule before editing again.')) : null,
        (stale || archived) && dirty ? h(CopyPrompt, {
          text: JSON.stringify(timingProblem(value) ? value : timingValue(value) ?? value, null, 2),
          label: tr('复制定时草稿', 'Copy schedule draft'),
          manualLabel: tr('手动复制定时草稿', 'Copy schedule draft manually'),
          copied: tr('已复制定时草稿。', 'Schedule draft copied.'),
        }) : null,
        props.available || dirty ? h('form', { className: 'dbte-form', onSubmit: function (event) {
            event.preventDefault(); submit(schedule ? 'update' : 'create')
          } },
          h(TimingFields, { value: value, onChange: change, disabled: locked }),
          h('div', { className: 'dbte-head' },
            button(tr('预览下次时间','Preview next occurrence'), function () { submit('preview') }, { disabled: locked || !value.kind }),
            h('button', { type: 'submit', className: 'dbte-btn', disabled: locked || !value.kind }, tr('保存定时','Save schedule')),
            dirty ? button(tr('放弃定时修改','Discard schedule changes'), discard, { disabled: busy[0] }) : null,
            schedule ? button(schedule.state === 'paused' ? tr('启用规则','Enable rule') : tr('暂停规则','Pause rule'),
              function () { submit(schedule.state === 'paused' ? 'resume' : 'pause') }, { disabled: locked || dirty }) : null,
            schedule ? button(tr('删除计划','Delete schedule'), function () { confirming[1](key) }, { 'data-variant':'danger', disabled: locked || dirty }) : null),
          confirming[0] === key ? h('div', { className: 'dbte-note' }, tr('删除定时计划？运行历史会保留。','Delete this schedule? Run history stays available.'),
            button(tr('确认删除','Confirm deletion'), function () { submit('delete') }, { disabled: locked || dirty }),
            button(tr('返回','Back'), function () { confirming[1](null) })) : null,
          message[0]?.preview ? (message[0].previewKey===previewKey && !stale ? h(SchedulePreview,{data:message[0].preview}) : null)
          : message[0] && (!message[0].key || message[0].key === key)
            ? h('p', { role: message[0].error ? 'alert' : 'status' }, message[0].text) : null) : null)
    }

    function dateBoundary(value, end) {
      if (!value) return undefined
      var date = new Date(value + 'T00:00:00')
      if (isNaN(date.getTime())) return undefined
      if (end) date.setDate(date.getDate() + 1)
      return date.toISOString()
    }

    function HistoryView(props) {
      var filter = React.useState(props.filter ?? {})
      var cursor = React.useState(undefined)
      var previous = React.useState([])
      var values = filter[0]
      var loaded = useSnapshot(function (signal) {
        return requestJson('/runs', { session: props.session, cursor: cursor[0], taskId: values.taskId,
          status: values.status, trigger: values.trigger, relatedRunId: values.relatedRunId, day: values.day,
          timeZone: values.timeZone, current: values.current, from: dateBoundary(values.from, false), to: dateBoundary(values.to, true) },
        undefined, signal)
      }, [props.session, values, cursor[0]], function (data) { return data.hasActiveRuns }, props.reloadToken)
      var snapshot = loaded[0]
      var data = snapshot.data
      function change(key) { return function (value) {
        var next = { ...values, [key]: value }
        if (key === 'from' || key === 'to' || (key === 'day' && !value)
          || (key === 'status' && ['queued', 'running'].includes(value))) {
          delete next.day
          delete next.timeZone
        }
        if (key === 'status') delete next.current
        filter[1](next); cursor[1](undefined); previous[1]([])
      } }
      return h('section', { 'aria-label': tr('运行历史','Run history') },
        h('div', { className: 'dbte-head' }, h('h3', null, tr('运行历史','Run history')), button(tr('刷新','Refresh'), loaded[1])),
        h('p', { className: 'dbte-meta' }, values.day === 'today'
          ? tr('今日按完成时间筛选；选择日期将改按运行创建时间筛选。','Today uses completion time. Selecting dates switches to run creation time.')
          : tr('日期按运行创建时间筛选。','Dates filter by run creation time.') + ' · ' + localZone()),
        values.current === '1' ? button(tr('仅未过期 · 清除','Unexpired only · Clear'), function () { change('current')('') }) : null,
        values.day === 'today' ? button(tr('清除今日过滤','Clear today filter') + ' · ' + values.timeZone,
          function () { change('day')('') }) : null,
        h('div', { className: 'dbte-field-row' },
          selectField(tr('运行状态','Run status'), values.status ?? '',
            [['', tr('全部','All')]].concat(Object.keys(RUN_STATUS_LABELS).map(function (key) { return [key, RUN_STATUS_LABELS[key]] })), change('status')),
          selectField(tr('触发方式','Trigger'), values.trigger ?? '',
            [['', tr('全部','All')], ['manual', tr('手动','Manual')], ['schedule', tr('定时','Schedule')]], change('trigger')),
          inputField(tr('起始日期','From'), values.from ?? '', change('from'), { type: 'date' }),
          inputField(tr('结束日期','Through'), values.to ?? '', change('to'), { type: 'date' })),
        h('details', { className:'dbte-form-block' },
          h('summary', null, tr('更多筛选','More filters'), values.taskId || values.relatedRunId ? tr(' · 已筛选',' · Active') : ''),
          h('div', { className: 'dbte-field-row' },
            inputField(tr('任务 ID','Task ID'), values.taskId ?? '', change('taskId')),
            inputField(tr('关联运行 ID','Related run ID'), values.relatedRunId ?? '', change('relatedRunId')))),
        readError(snapshot, loaded[1]),
        !data ? snapshot.phase === 'loading' ? h('p', { role: 'status' }, tr('读取运行记录…','Loading runs…')) : null
          : data.items.length === 0 ? h('p', null, tr('没有匹配的运行。','No matching runs.')) :
            h('ul', { className: 'dbte-card-list' }, data.items.map(function (item) {
              return h('li', { key: item.runId, className: 'dbte-history-card' },
                h('div', { className: 'dbte-head' },
                  button(item.title || item.taskId, function () { props.onOpen(item, values) }, { 'data-variant': 'ghost', style: { fontWeight: 600, paddingInline: 0 } }),
                  h('span', { className: 'dbte-spacer' }),
                  h('span', { className: 'dbte-tag', 'data-tone': statusTone(item.status) }, runLabel(item))),
                typeof item.progress === 'number' && item.status !== 'succeeded' ? h(Bar, { percent: item.progress }) : null,
                h('p', { className: 'dbte-meta', style: { margin: 0 } },
                  values.day === 'today' ? tr('完成于 ','Finished ') : tr('创建于 ','Created '),
                  timeView(values.day === 'today' ? item.finishedAt : item.startedAt), ' · ',
                  item.triggerType === 'schedule' ? tr('定时','Schedule') : tr('手动','Manual'),
                  item.resumesRunId ? ' · ' + tr('恢复自 ','Resumed from ') + item.resumesRunId : '',
                  ' · ', h('code', { className: 'dbte-id' }, item.runId)),
                h('div', { className: 'dbte-head' },
                  button(tr('查看详情', 'View details'), function () { props.onOpen(item, values) })))
            })),
        previous[0].length ? button(tr('上一页','Previous'), function () {
          cursor[1](previous[0].at(-1)); previous[1](previous[0].slice(0, -1))
        }) : null,
        data?.nextCursor ? button(tr('下一页','Next'), function () {
          previous[1](previous[0].concat(cursor[0])); cursor[1](data.nextCursor)
        }) : null)
    }

    function DiagnosticsView(props) {
      var loaded = useSnapshot(function (signal) {
        return requestJson('/diagnostics', { session: props.session }, undefined, signal)
      }, [props.session], null, props.reloadToken)
      var action = React.useState(null)
      var data = loaded[0].data
      function scan() {
        action[1]({ busy: true })
        requestJson('/health-check', undefined, { session: props.session }).then(function (result) {
          action[1]({ text: tr('已检查 ', 'Checked ') + result.scanned + tr(' 条运行', ' runs') })
          loaded[1]()
        }).catch(function (error) { action[1]({ text: errorText(error), error: true }) })
      }
      var rows = data ? [
        [tr('插件版本','Plugin version'), data.pluginVersion], [tr('宿主版本','Host version'), data.hostVersion],
        ['Schema', data.schemaVersion], [tr('任务／运行','Tasks / runs'), data.taskCount + ' / ' + data.runCount],
        [tr('活动／疑似失联','Active / suspected'), data.activeRunCount + ' / ' + data.suspectedRunCount],
        [tr('最近健康扫描','Last health check'), data.lastRecoveryScanAt ? shortTime(data.lastRecoveryScanAt) : null],
        [tr('待对账定时','Schedules to reconcile'), data.unsettledScheduleOps], [tr('完整性','Integrity'), data.integrityStatus],
        [tr('错误码','Error code'), data.errorCode],
        [tr('失联核验方式','Executor verification'), data.capabilities?.livenessVerification === 'manual'
          ? tr('需人工核验','Manual review required') : tr('宿主或人工核验','Host or manual review')],
      ].concat(Object.entries(data.capabilities ?? {}).filter(function (pair) { return typeof pair[1] === 'boolean' }).map(function (pair) {
        var names = { scheduleAvailable: tr('定时服务','Schedule'), autoDispatchAvailable: tr('自动投递','Automatic delivery'),
          executorLivenessAvailable: tr('宿主执行方核验','Host executor observation'), composerAvailable: tr('对话输入框填充','Composer insertion') }
        return [names[pair[0]] ?? pair[0], pair[1] ? tr('可用','Available') : tr('不可用','Unavailable')]
      })) : []
      return h('section', { 'aria-label': tr('引擎诊断','Engine diagnostics') },
        h('div', { className: 'dbte-head' }, h('h3', null, tr('引擎诊断','Engine diagnostics')), button(tr('刷新','Refresh'), loaded[1]),
          button(tr('执行健康检查','Run health check'), scan, { disabled: !data?.storageAvailable || action[0]?.busy })),
        readError(loaded[0], loaded[1]),
        action[0]?.text ? h('p', { role: action[0].error ? 'alert' : 'status' }, action[0].text) : null,
        data ? h('div', null, h('dl', { className: 'dbte-kv' }, rows.map(function (item) {
          return h(React.Fragment, { key: item[0] }, h('dt', null, item[0]), h('dd', null, item[1] ?? tr('未知','Unknown')))
        })), h('p', null, data.storageAvailable ? tr('存储可用','Storage available') : tr('存储不可用','Storage unavailable')),
        data.integrity?.issues?.length ? h('ul', null, data.integrity.issues.map(function (issue, index) {
          return h('li', { key: index }, [issue.kind, issue.runId, issue.taskId, issue.detail].filter(Boolean).join(' · '))
        })) : null,
        data.integrity?.totalIssues > (data.integrity?.issues?.length ?? 0) ? h('p', null,
          tr('已显示部分问题', 'Showing a subset of issues') + ' ' + (data.integrity.issues?.length ?? 0) + '/' + data.integrity.totalIssues) : null,
        h(CopyPrompt, { label: tr('复制脱敏诊断','Copy redacted diagnostics'), text: JSON.stringify(data, null, 2),
          copied: tr('已复制脱敏诊断。','Redacted diagnostics copied.'),
          manualLabel: tr('手动复制脱敏诊断','Copy redacted diagnostics manually') }))
          : loaded[0].phase === 'loading' ? h('p', { role: 'status' }, tr('读取诊断…','Loading diagnostics…')) : null)
    }

    function CreateTaskView(props) {
      var loaded = useSnapshot(function (signal) {
        return requestJson('/status', { session: props.session }, undefined, signal)
      }, [props.session])
      var status = loaded[0].data
      if (!status || !status.storageAvailable) return h('section', null,
        button(tr('返回','Back'), props.onBack),
        readError(loaded[0], loaded[1]) || h('p', { role: 'status' }, status ?
          tr('存储不可用，请查看引擎诊断。','Storage is unavailable. Check diagnostics.') : tr('正在加载…','Loading…')))
      return h(TaskForm, { ...props, stepLimit: status.stepLimit ?? 10, scheduleAvailable: status.scheduleAvailable })
    }

    function BoardPanel(props) {
      var stack = React.useState(function () { return { view: readBoardPrefs().lastView || 'list', taskId: undefined, runId: undefined } })
      var route = stack[0]
      var pendingInputs = React.useState(null)
      var scheduleDirty = React.useRef(false)
      function setScheduleDirty(next) {
        scheduleDirty.current = next
        props.setDirty(next)
      }
      function setRoute(next) {
        if (scheduleDirty.current && !window.confirm(tr('放弃未保存的定时修改？','Discard unsaved schedule changes?'))) return
        if (['overview', 'list', 'schedules', 'history', 'attention', 'notifications'].includes(next.view)) {
          writeBoardPrefs({ lastView: next.view })
        }
        pendingInputs[1](null)
        stack[1](next)
      }
      var listFilter = React.useState({ status: '', query: '', pages: 1 })
      var scheduleFilter = React.useState({ status: '', query: '', pages: 1, schedule: 'any', sort: 'next' })
      var managementPending = React.useRef(false)
      var batchState = useBatchState()
      var attentionStore = usePageStore()
      var scheduleStore = usePageStore()
      var taskStore = usePageStore()
      var revision = React.useState(0)
      var reloadToken = revision[0]
      var setReloadToken = revision[1]
      var busy = React.useState(false)
      var setBusy = busy[1]
      var notice = React.useState(undefined)
      var setNotice = notice[1]
      React.useEffect(function () {
        if (notice[0]?.kind !== 'ok') return
        var timer = setTimeout(function () { setNotice(undefined) }, 4000)
        return function () { clearTimeout(timer) }
      }, [notice[0]])

      function refresh() {
        props.onCount(null)
        setReloadToken(function (previous) {
          return previous + 1
        })
      }

      function navigate(view, filter) {
        setNotice(undefined)
        if (view === 'list' && filter) listFilter[1]({ status: '', query: '', pages: 1, ...filter })
        setRoute({ view: view, filter: filter })
      }

      function manageTask(task, action) {
        if (busy[0] || managementPending.current) return
        var key = 'dbte-copy:' + JSON.stringify([props.session, task.taskId])
        var copy = action === 'copy-task'
        var requestId = copy ? savedRecoveryRequest(key) || newRecoveryRequestId() : undefined
        if (copy) saveRecoveryRequest(key, requestId)
        managementPending.current = true
        setBusy(true)
        setNotice(undefined)
        requestJson('/action', undefined, { session: props.session, taskId: task.taskId,
          expectedRevision: task.revision, action: action, requestId: requestId, favorite: !task.favorite,
        }).then(function (result) {
          if (copy) {
            saveRecoveryRequest(key, undefined)
            setRoute({ view: 'detail', taskId: result.taskId })
          }
          setNotice({ kind: 'ok', text: copy ? tr('已复制任务','Task copied') : tr('收藏已更新','Favorite updated') })
          refresh()
        }).catch(function (error) {
          setNotice({ kind: 'error', text: errorText(error) })
          if (error.code === 'TASK_REVISION_CONFLICT') refresh()
        }).finally(function () { managementPending.current = false; setBusy(false) })
      }

      var cancelPending = React.useRef(false)
      function cancelQueued(run) {
        if (busy[0] || cancelPending.current) return
        cancelPending.current = true
        setBusy(true)
        setNotice(undefined)
        requestJson('/action', undefined, {
          action: 'cancel-queued-run', session: props.session, taskId: run.taskId, runId: run.runId,
        }).then(function () {
          setNotice({ kind: 'ok', text: tr('已放弃待认领运行。', "Queued run cancelled.") })
        }).catch(function (error) {
          setNotice({ kind: 'error', text: errorText(error) })
        }).finally(function () { cancelPending.current = false; setBusy(false); refresh() })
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
          setNotice({ kind: 'error', text: errorText(error) })
          refresh()
        }).finally(function () { setBusy(false) })
      }

      function runAction(task, action) {
        if (busy[0]) return
        if (action === 'archive' && !window.confirm(tr('归档此任务？运行历史将保留。','Archive this task? Run history stays available.'))) return
        setBusy(true)
        setNotice(undefined)
        requestJson('/action', undefined, {
          session: props.session,
          taskId: task.taskId,
          action: action,
          expectedRevision: task.revision,
        })
          .then(function (result) {
            setNotice({ kind: 'ok', text: action === 'pause' ? tr('任务已暂停','Task paused') : action === 'resume' ? tr('任务已恢复','Task resumed') : tr('任务已归档','Task archived') })
            refresh()
          })
          .catch(function (error) {
            setNotice({ kind: 'error', text: errorText(error) })
          })
          .then(function () {
            setBusy(false)
          })
      }

      var submitting = React.useRef(false)
      var recoveryRequest = React.useRef(null)
      var startRequest = React.useRef(null)
      function queueAction(action, subject, runtimeInputs) {
        if (submitting.current || busy[0]) return
        var key = 'dbte-execution:' + JSON.stringify([props.session, action, subject.taskId, subject.runId, subject.revision, runtimeInputs || null])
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
          ...(runtimeInputs !== undefined ? { runtimeInputs: runtimeInputs } : {}),
        }).then(function (result) {
          saveRecoveryRequest(key, undefined)
          startRequest.current = null
          pendingInputs[1](null)
          setNotice({ kind: 'ok', text: result.status === 'queued' ? dispatchLabel(result.dispatch?.status) : tr('已找到原运行。', "Original run found.") })
          setRoute({ view: 'run', taskId: result.taskId, runId: result.runId })
          refresh()
        }).catch(function (error) {
          if (error.code && error.code !== 'TASK_STORAGE_ERROR' && error.code !== 'TASK_INTERNAL_ERROR' && error.code !== 'TASK_RATE_LIMITED') {
            saveRecoveryRequest(key, undefined)
            startRequest.current = null
          }
          setNotice({ kind: 'error', text: errorText(error) })
          if (error.code === 'TASK_REVISION_CONFLICT') refresh()
        }).finally(function () { submitting.current = false; setBusy(false) })
      }

      function requestStartRun(task, initialValues) {
        if (task.inputs && task.inputs.length > 0) {
          pendingInputs[1]({ task: task, initialValues: initialValues || null })
          return
        }
        queueAction('start-run', task)
      }

      function rerunFromRun(run) {
        if (busy[0]) return
        requestJson('/task', { session: props.session, taskId: run.taskId }).then(function (detail) {
          if (!detail.task || detail.task.status !== 'active') {
            setNotice({ kind: 'error', text: tr('当前任务已暂停或归档，无法再次运行。', 'Task is paused or archived and cannot run again.') })
            return
          }
          requestStartRun(detail.task, run.runtimeInputs || null)
        }).catch(function (error) {
          setNotice({ kind: 'error', text: errorText(error) })
        })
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
            ? tr('已核对恢复运行 ', "Reviewed recovery for ") + run.runId + tr(' 可能重跑的步骤：', ". Steps that may run again · ") +
              (preview.pendingSteps.filter(function (step) { return preview.riskyStepIds.includes(step.stepId) })
                .map(function (step) { return step.title }).join('、') || tr('已核对运行级风险。', "Reviewed run-level risks."))
            : undefined,
        }).then(function (result) {
          saveRecoveryRequest(key, undefined)
          recoveryRequest.current = null
          setNotice({ kind: 'ok', text: result.status === 'queued' ? tr('恢复运行已创建，等待 Agent 认领。', "Recovery run created. Waiting for an agent to claim it.") : tr('已找到此前创建的恢复运行。', "Found the existing recovery run.") })
          setRoute({ view: 'run', taskId: run.taskId, runId: result.runId })
        }).catch(function (error) {
          if (error.code && error.code !== 'TASK_STORAGE_ERROR') {
            saveRecoveryRequest(key, undefined)
            recoveryRequest.current = null
          }
          setNotice({ kind: 'error', text: errorText(error) })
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
          onCancelQueued: cancelQueued, sameSession: props.sameSession, onClose: props.onClose,
          onDispatch: function (run) { queueAction('dispatch-run', run) },
          onBack: function () {
            setRoute(route.back ?? (route.attention ? { view: 'attention' } : { view: 'detail', taskId: route.taskId }))
          },
          onOpenTask: function (taskId) {
            setRoute({ view: 'detail', taskId: taskId, back: route })
          },
          onRerun: rerunFromRun,
          onResumeRun: resumeRun,
          onOpenRun: function (runId) {
            setRoute({ view: 'run', taskId: route.taskId, runId: runId })
          },
        })
      } else if (route.view === 'detail' && route.taskId) {
        body = h(TaskDetail, {
          session: props.session,
          taskId: route.taskId,
          setScheduleDirty: setScheduleDirty,
          busy: busy[0] || props.dirty,
          scheduleDirty: props.dirty,
          reloadToken: reloadToken,
          onBack: function () {
            setRoute(route.back ?? { view: 'list' })
          },
          onEdit: function (task) { setRoute({ view: 'edit', taskId: task.taskId, back: route }) },
          onCopy: function (task) { manageTask(task, 'copy-task') },
          onFavorite: function (task) { manageTask(task, 'set-favorite') },
          onNotice: function (text) { setNotice({ kind: 'ok', text: text }) },
          onHistory: function (id) { navigate('history', { taskId: id }) },
          onAction: runAction,
          onStartRun: function (task) { requestStartRun(task) },
          onChanged: refresh,
          onOpenRun: function (runId) {
            setRoute({ view: 'run', taskId: route.taskId, runId: runId })
          },
        })
      } else if (route.view === 'overview') {
        body = h(Overview, { onCount:props.onCount, session: props.session, reloadToken: reloadToken, navigate: navigate })
      } else if (route.view === 'history') {
        body = h(HistoryView, { key: JSON.stringify(route.filter ?? {}), session: props.session, reloadToken: reloadToken,
          filter: route.filter, onOpen: function (item, filter) { setRoute({ view: 'run', taskId: item.taskId,
            runId: item.runId, back: { view: 'history', filter: filter } }) } })
      } else if (route.view === 'diagnostics') {
        body = h(DiagnosticsView, { session: props.session, reloadToken: reloadToken })
      } else if (route.view === 'create' || route.view === 'edit') {
        body = h(route.view === 'create' ? CreateTaskView : EditTaskView, { session: props.session, taskId: route.taskId,
          initialTemplate: route.template,
          setDirty: props.setDirty, onBack: function () { setRoute(route.back ?? { view: 'list' }) },
          onSaved: function (taskId, scheduleError) {
            setNotice(scheduleError ? { kind: 'error', text: scheduleError } : { kind: 'ok', text: tr('任务已保存','Task saved') })
            setRoute({ view: 'detail', taskId: taskId })
            refresh()
          } })
      } else if (route.view === 'notifications') {
        body = h(NotificationsView, { session: props.session, reloadToken: reloadToken, onOpen: function (item) {
          setRoute({ view: item.runId ? 'run' : 'detail', taskId: item.taskId, runId: item.runId, back: route })
        } })
      } else if (route.view === 'attention') {
        body = h(AttentionList, { onCount:props.onCount,
          session: props.session, store: attentionStore, reloadToken: reloadToken,
          onOpenRun: function (item, runId) {
            if (item.primaryAction === 'diagnostics') { navigate('diagnostics'); return }
            if (!runId) { setRoute({ view: 'detail', taskId: item.taskId, back: route }); return }
            setRoute({ view: 'run', taskId: item.taskId, runId: runId, back: route,
              attention: runId === item.runId ? item : { canAcknowledge: false } })
          },
        })
      } else {
        body = h(TaskList, {
          batch: batchState,
          store: route.view === 'schedules' ? scheduleStore : taskStore,
          key: route.view,
          filter: route.view === 'schedules' ? scheduleFilter : listFilter,
          schedulesOnly: route.view === 'schedules',
          busy: busy[0],
          onCreate: function () { setRoute({ view: 'create', back: route }) },
          onCreateTemplate: function (tpl) { setRoute({ view: 'create', template: tpl, back: route }) },
          onFavorite: function (task) { manageTask(task, 'set-favorite') },
          onStartRun: function (task) { requestStartRun(task) },
          session: props.session,
          reloadToken: reloadToken,
          onOpenTask: function (taskId) {
            setRoute({ view: 'detail', taskId: taskId, back: route })
          },
        })
      }

      return h(
        'div',
        { className: 'dbte-board' },
        notice[0]
          ? h('div', { className: 'dbte-note dbte-sticky dbte-notice', 'data-kind': notice[0].kind, role: notice[0].kind === 'error' ? 'alert' : 'status' }, notice[0].text,
              button('×', function () { setNotice(undefined) }, { 'aria-label':tr('关闭提示','Dismiss message'), 'data-variant':'ghost' }))
          : null,
        ['overview', 'list', 'schedules', 'history', 'attention', 'notifications', 'diagnostics'].includes(route.view)
          ? h('nav', { className: 'dbte-head dbte-center-nav',
              onKeyDown: function (event) {
                if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return
                var items = Array.from(event.currentTarget.querySelectorAll('button'))
                var index = items.indexOf(event.target)
                if (index < 0) return
                event.preventDefault()
                var next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
                  (index + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length
                items[next].focus()
              }, 'aria-label': tr('任务看板视图','Task center views') },
            [['overview',tr('概览','Overview')], ['list',tr('任务列表','Tasks')], ['schedules',tr('定时计划','Schedules')],
              ['history',tr('运行历史','History')], ['attention',tr('待处理','Needs attention')],
              ['notifications',tr('结果与提醒','Results and notices')], ['diagnostics',tr('引擎诊断','Diagnostics')]]
              .map(function (tab) { return button(tab[1], function () { navigate(tab[0]) },
                { key: tab[0], 'aria-pressed': route.view === tab[0],
                  'data-count':tab[0] === 'attention' ? props.count : undefined }) }))
          : null,
        pendingInputs[0] ? h(RuntimeInputsPrompt, {
          task: pendingInputs[0].task, initialValues: pendingInputs[0].initialValues, busy: busy[0],
          onCancel: function () { pendingInputs[1](null) },
          onSubmit: function (vals) { queueAction('start-run', pendingInputs[0].task, vals) },
        }) : null,
        body,
        h(
          'details',
          { className: 'dbte-board-footer' },
          h('summary', null, tr('本机访问范围', "Local access")),
          h('p', null, tr('任务看板仅用于本机单用户。会话 ID 用于选择数据，不能验证访问者身份。', "The task center is for one local user. The session ID selects data and does not authenticate the visitor.")),
        ),
      )
    }

    function BoardDock(props) {
      var wide = React.useState(function () { return readBoardPrefs().wide })
      var badge = React.useState(null)
      var panelId = React.useId()
      var panelRef = React.useRef(null)
      var trigger = React.useRef(null)
      var dirty = React.useState(false)
      var lastSession = React.useRef(null)
      var open = React.useState(false)
      var isOpen = open[0]
      var setOpen = open[1]
      var savedSession = React.useState(function () { var saved = storedSession(); return validSessionId(saved) ? saved : '' })
      var override = React.useState(null)
      var picking = React.useState(false)
      var detected = detectSessionId(props)
      var activeOverride = override[0] && override[0].forDetected === detected ? override[0].value : ''
      var sessionId = activeOverride || detected || savedSession[0]
      var attentionCount = badge[0]?.session === sessionId && badge[0]?.count > 0 ? badge[0].count : undefined
      var hasRunning = badge[0]?.session === sessionId && badge[0]?.running > 0 && !attentionCount
      function updateBadge(count, running) {
        badge[1](function (prev) {
          if (count === null) return null
          var nextCount = Number.isSafeInteger(count) ? count : (prev?.session === sessionId ? prev.count : 0)
          var nextRun = Number.isSafeInteger(running) ? running : (prev?.session === sessionId ? prev.running : 0)
          return { session: sessionId, count: nextCount, running: nextRun, at: Date.now() }
        })
      }
      var hasManualSession = Boolean(activeOverride || (!detected && savedSession[0]))

      // REQ-01: lightweight background summary badge probe when board is closed and document is visible.
      React.useEffect(function () {
        if (!sessionId || isOpen || typeof document === 'undefined' || document.visibilityState !== 'visible') return
        var cancelled = false
        var controller = null
        var timer
        var failures = 0
        function schedule(hasActive, refreshSeconds) {
          clearTimeout(timer)
          if (cancelled || document.visibilityState !== 'visible') return
          if (failures > 0) {
            var backoff = Math.min(300000, 60000 * Math.pow(2, failures - 1))
            timer = setTimeout(probe, backoff)
          } else if (hasActive) {
            timer = setTimeout(probe, Math.max(15000, (refreshSeconds || 30) * 1000))
          }
        }
        function probe() {
          clearTimeout(timer)
          if (cancelled || controller || document.visibilityState !== 'visible') return
          controller = new AbortController()
          requestJson('/overview', { session: sessionId, timeZone: localZone(), summary: '1' }, undefined, controller.signal)
            .then(function (data) {
              if (cancelled) return
              failures = 0
              if (data && data.counts) {
                badge[1]({ session: sessionId, count: Number(data.counts.attention) || 0, running: Number(data.counts.running) || 0, at: Date.now() })
              }
              schedule(Boolean(data?.hasActiveRuns), data?.boardRefreshSeconds)
            })
            .catch(function () {
              if (cancelled) return
              failures += 1
              schedule(false)
            })
            .finally(function () { controller = null })
        }
        function onVis() {
          if (document.visibilityState === 'visible') probe()
          else clearTimeout(timer)
        }
        window.addEventListener?.('focus', probe)
        document.addEventListener?.('visibilitychange', onVis)
        probe()
        return function () {
          cancelled = true
          clearTimeout(timer)
          controller?.abort()
          window.removeEventListener?.('focus', probe)
          document.removeEventListener?.('visibilitychange', onVis)
        }
      }, [sessionId, isOpen])

      React.useEffect(function () {
        var panel = panelRef.current
        function syncOpen() {
          var openNow = panel.matches(':popover-open')
          setOpen(openNow)
          if (openNow) panel.focus?.({ preventScroll: true })
          else { dirty[1](false); trigger.current?.focus?.({ preventScroll: true }) }
        }
        panel.addEventListener('toggle', syncOpen)
        return function () {
          panel.removeEventListener('toggle', syncOpen)
        }
      }, [])

      React.useEffect(function () {
        if (lastSession.current !== sessionId) {
          lastSession.current = sessionId
          dirty[1](false)
        }
      }, [sessionId])
      React.useEffect(function () {
        if (!dirty[0]) return
        var prevent = function (event) { event.preventDefault(); event.returnValue = '' }
        window.addEventListener?.('beforeunload', prevent)
        return function () { window.removeEventListener?.('beforeunload', prevent) }
      }, [dirty[0]])

      React.useEffect(function () {
        if (!isOpen || dirty[0]) return
        function closeOutside(event) {
          if (!panelRef.current?.contains?.(event.target) && !trigger.current?.contains?.(event.target)) {
            panelRef.current?.hidePopover()
          }
        }
        document.addEventListener?.('pointerdown', closeOutside)
        return function () { document.removeEventListener?.('pointerdown', closeOutside) }
      }, [isOpen, dirty[0]])

      function close() {
        if (dirty[0] && !window.confirm(tr('放弃未保存的修改？','Discard unsaved changes?'))) return
        dirty[1](false)
        panelRef.current.hidePopover()
      }

      function adopt(value) {
        if (value === '') {
          override[1](null)
          if (!detected) {
            rememberSession('')
            savedSession[1]('')
          }
        } else if (detected) {
          override[1](value === detected ? null : { forDetected: detected, value: value })
        } else {
          rememberSession(value)
          savedSession[1](value)
          override[1](null)
        }
        picking[1](false)
      }

      function changeSession(value) {
        if (dirty[0] && !window.confirm(tr('放弃未保存的修改？','Discard unsaved changes?'))) return
        dirty[1](false)
        if (value === '') { adopt(''); return }
        picking[1](!picking[0])
      }

      var content = null
      if (isOpen) {
        content = picking[0] || sessionId === ''
          ? h(SessionPrompt, { onSession: adopt, switching: Boolean(sessionId) })
          : h(BoardPanel, { key: sessionId, session: sessionId, onCount:updateBadge, count:attentionCount, sameSession: detected === sessionId, onClose: close, dirty: dirty[0], setDirty: dirty[1] })
      }

      return h(
        'div',
        { className: 'dbte-board' },
        h(
          'button',
          {
            type: 'button',
            className: 'dbte-chip',
            ref: trigger,
            onClick: function (event) { if (isOpen) { event.preventDefault(); close() } },
            popoverTarget: panelId,
            'aria-expanded': isOpen,
            'data-count':attentionCount,
            'data-running': hasRunning ? 'true' : undefined,
            'aria-label':attentionCount ? tr('任务，待处理 ','Tasks, needs attention ') + attentionCount : hasRunning ? tr('任务，有运行中任务','Tasks, runs active') : undefined,
            'data-active': isOpen ? 'true' : 'false',
          },
          tr('📋 任务','📋 Tasks'),
        ),
        h(
          'div',
          {
            id: panelId,
            ref: panelRef,
            className: 'dbte-panel dbte-board',
            tabIndex: -1,
            popover: 'manual', 'data-wide':wide[0],
            role: 'dialog',
            'aria-label': tr('任务看板','Task center'),
            onKeyDown: function (event) {
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
            },
          },
          isOpen
            ? [
                h(
                  'header',
                  { className: 'dbte-board-header', key: 'header' },
                  h('h2', null, tr('任务管理中心','Task center')),
                  sessionId ? h('details', { className: 'dbte-session', 'data-manual': hasManualSession || undefined },
                    h('summary', null, (activeOverride ? tr('已切换会话','Session override') :
                      hasManualSession ? tr('上次手动会话','Saved session') : tr('当前会话','Current session')) +
                      ' · …' + sessionId.slice(-6)),
                    h('code', null, sessionId)) : null,
                  button(wide[0] ? tr('紧凑','Compact') : tr('展开','Expand'), function () {
                    var next = !wide[0]
                    writeBoardPrefs({ wide: next })
                    wide[1](next)
                  }, { 'aria-pressed':wide[0] }),
                  sessionId ? button(picking[0] ? tr('取消切换','Cancel switch') : tr('切换会话','Switch session'),
                    function () { changeSession() }) : null,
                  hasManualSession ? button(tr('清除手动会话','Clear manual session'), function () { changeSession('') }) : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dbte-btn dbte-close',
                      'aria-label': tr('收起任务看板','Close task center'),
                      title: tr('收起任务看板','Close task center'),
                      onClick: close,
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
