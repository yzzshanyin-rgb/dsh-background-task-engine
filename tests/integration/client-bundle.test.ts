import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

/**
 * Contract tests for the browser half.
 *
 * These are the parts that fail *silently* in the real app: the bundle registers
 * under the wrong slot key (the card never appears), or it edits a namespace the
 * host does not serve (the card renders but nothing saves). Both are only
 * observable by opening the Plugins page, so the shape is pinned here instead.
 *
 * The bundle is hand-written (no build step); it talks to the shell through
 * `window.__ModuleLoader__.load` and to React through the shell's module table.
 * The test therefore supplies both, plus a minimal hook runtime.
 */

const CLIENT_ENTRY = fileURLToPath(new URL('../../client/client.js', import.meta.url))
const PACKAGE_NAME = 'dsh-background-task-engine'
const ROW_ID = 'background-task-engine'

interface TreeNode {
  type: unknown
  props: Record<string, unknown>
}

/**
 * Minimal function component runtime.
 *
 * It expands function components recursively (keyed by tree path, so hook order
 * is stable per instance) and replays effects until nothing is dirty. That is
 * enough to observe what the card and the board actually render — including the
 * children, which a single-level expander would never execute.
 */
function createReact() {
  const store = new Map<string, unknown[]>()
  const depStore = new Map<string, Array<unknown[] | undefined>>()
  const cleanupStore = new Map<string, Map<number, () => void>>()
  let mounted = new Set<string>()
  let effects: Array<() => void> = []
  let dirty = false
  let currentPath = ''
  let currentIndex = 0

  function slotsFor(path: string): unknown[] {
    let slots = store.get(path)
    if (slots === undefined) {
      slots = []
      store.set(path, slots)
    }
    return slots
  }

  const React = {
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): TreeNode {
      const next: Record<string, unknown> = { ...(props ?? {}) }
      if (children.length > 0) next.children = children.length === 1 ? children[0] : children
      return { type, props: next }
    },
    useId() {
      return `id-${currentPath}-${currentIndex++}`
    },
    useState(initial: unknown) {
      const index = currentIndex++
      const slots = slotsFor(currentPath)
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
      const set = (value: unknown) => {
        // React semantics: an updater function receives the previous value.
        const next = typeof value === 'function' ? (value as (prev: unknown) => unknown)(slots[index]) : value
        // Object.is guard: an identical snapshot must not schedule a render, or a
        // subscribe-then-set effect would spin forever.
        if (Object.is(slots[index], next)) return
        slots[index] = next
        dirty = true
      }
      return [slots[index], set]
    },
    useRef(initial: unknown) {
      const index = currentIndex++
      const slots = slotsFor(currentPath)
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index]
    },
    useEffect(effect: () => unknown, deps?: unknown[]) {
      const index = currentIndex++
      let depsList = depStore.get(currentPath)
      if (depsList === undefined) {
        depsList = []
        depStore.set(currentPath, depsList)
      }
      const previous = depsList[index]
      const changed =
        deps === undefined ||
        previous === undefined ||
        previous.length !== deps.length ||
        deps.some((value, at) => !Object.is(value, previous[at]))
      depsList[index] = deps
      // Dependency tracking matters: without it the draft-sync effect would
      // rewrite state on every pass and never settle.
      if (changed) {
        const path = currentPath
        effects.push(() => {
          const cleanups = cleanupStore.get(path) ?? new Map<number, () => void>()
          cleanups.get(index)?.()
          const cleanup = effect()
          if (typeof cleanup === 'function') cleanups.set(index, cleanup as () => void)
          else cleanups.delete(index)
          cleanupStore.set(path, cleanups)
        })
      }
    },
  }

  type Component = (props: Record<string, unknown>) => unknown

  function expand(node: unknown, path: string): unknown {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}/${index}`))
    const tree = node as TreeNode
    if (typeof tree.type === 'function') {
      const outerPath = currentPath
      const outerIndex = currentIndex
      currentPath = `${path}/${tree.type.name}/${String(tree.props.key ?? '')}`
      mounted.add(currentPath)
      currentIndex = 0
      const output = (tree.type as Component)(tree.props)
      const expanded = expand(output, currentPath)
      currentPath = outerPath
      currentIndex = outerIndex
      return expanded
    }
    // Model the native popover toggle event that React does not synthesize
    // reliably for divs across host versions.
    if (tree.props.popover && tree.props.ref) {
      const ref = tree.props.ref as { current: ReturnType<typeof fakePopover> | null }
      ref.current ??= fakePopover()
    }
    const props: Record<string, unknown> = { ...tree.props }
    if ('children' in props) props.children = expand(props.children, `${path}/c`)
    return { type: tree.type, props }
  }

  function render(component: Component, props: Record<string, unknown>): TreeNode | null {
    for (let guard = 0; guard < 50; guard += 1) {
      dirty = false
      effects = []
      mounted = new Set()
      const tree = expand({ type: component, props }, 'root') as TreeNode | null
      for (const path of store.keys()) {
        if (mounted.has(path)) continue
        cleanupStore.get(path)?.forEach((cleanup) => cleanup())
        cleanupStore.delete(path)
        depStore.delete(path)
        store.delete(path)
      }
      for (const effect of effects) effect()
      if (!dirty) return tree
    }
    throw new Error('render loop did not settle')
  }

  return { React, render }
}

function walk(node: unknown, visit: (node: TreeNode) => void): void {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  const tree = node as TreeNode
  if (typeof tree.type !== 'string' && typeof tree.type !== 'function') return
  visit(tree)
  walk(tree.props?.children, visit)
}

function findAll(root: unknown, predicate: (node: TreeNode) => boolean): TreeNode[] {
  const found: TreeNode[] = []
  walk(root, (node) => {
    if (predicate(node)) found.push(node)
  })
  return found
}

interface FakeForm {
  getSnapshot: () => Record<string, unknown>
  subscribe: (listener: () => void) => () => void
  set: (field: string, value: unknown) => void
  unset: (field: string) => void
  mutate: (ops: unknown[], revision?: number) => Promise<boolean>
  calls: Array<Record<string, unknown>>
  rendered: () => void
}

function createForm(values: Record<string, number | boolean>): FakeForm {
  const calls: Array<Record<string, unknown>> = []
  const listeners = new Set<() => void>()
  let snapshot: Record<string, unknown> = {
    status: 'ready',
    value: { ...values },
    base: {},
    user: {},
    revision: 1,
    writable: true,
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set: (field, value) => calls.push({ op: 'set', path: [field], value }),
    unset: (field) => calls.push({ op: 'unset', path: [field] }),
    mutate: async (ops, revision) => {
      calls.push({ ops, revision })
      return true
    },
    calls,
    rendered: () => {
      for (const listener of listeners) listener()
    },
  }
}

interface Harness {
  focus: () => void
  outsideClick: () => void
  styleText: string
  module: { load: (definition: { id: string; factory: (require: (id: string) => unknown) => unknown }) => void }
  registrations: Array<{ options: Record<string, unknown>; Component: (props: Record<string, unknown>) => TreeNode | null }>
  servedWith: string[]
  render: ReturnType<typeof createReact>['render']
  React: unknown
}

function mountClient(
  form: FakeForm,
  served: string[],
  options: { language?: string; confirm?: (message: string) => boolean; fetchImpl?: (url: string, init?: unknown) => Promise<unknown>; session?: string; clipboard?: (text: string) => Promise<void>; sessionStorage?: Map<string, string> } = {},
): Harness {
  const source = readFileSync(CLIENT_ENTRY, 'utf8')
  const { React, render } = createReact()

  let definition: { id: string; factory: (require: (id: string) => unknown) => unknown } | undefined
  const storage = new Map<string, string>()
  if (options.session !== undefined) storage.set('dsh-background-task-engine:session', options.session)
  const focusListeners = new Set<() => void>()
  const pointerListeners = new Set<(event: { target: object }) => void>()
  const windowStub = {
    addEventListener(name: string, fn: () => void) { if (name === 'focus') focusListeners.add(fn) },
    removeEventListener(name: string, fn: () => void) { if (name === 'focus') focusListeners.delete(fn) },
    crypto: globalThis.crypto,
    confirm: options.confirm ?? (() => true),
    sessionStorage: options.sessionStorage ? {
      getItem: (key: string) => options.sessionStorage?.get(key) ?? null,
      setItem: (key: string, value: string) => options.sessionStorage?.set(key, value),
      removeItem: (key: string) => options.sessionStorage?.delete(key),
    } : undefined,
    __ModuleLoader__: {
      load(next: { id: string; factory: (require: (id: string) => unknown) => unknown }) {
        definition = next
      },
    },
    location: { search: '', hash: '' },
    navigator: { language: options.language, clipboard: options.clipboard ? { writeText: options.clipboard } : undefined },
    localStorage: {
      getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  }
  // The bundle installs its stylesheet through `document`; the real shell has
  // one, so the fixture needs the two calls it makes.
  const styles: Array<{ textContent: string }> = []
  const documentStub = {
    addEventListener(name: string, fn: (event: { target: object }) => void) { if (name === 'pointerdown') pointerListeners.add(fn) },
    removeEventListener(name: string, fn: (event: { target: object }) => void) { if (name === 'pointerdown') pointerListeners.delete(fn) },
    baseURI: 'http://127.0.0.1:64574/',
    head: { appendChild: (el: { textContent?: string }) => { if (el && typeof el.textContent === 'string') styles.push(el as { textContent: string }) } },
    createElement: () => ({ setAttribute: () => undefined, remove: () => undefined, textContent: '' }),
  }
  const fetchStub = (url: string, init?: unknown) => {
    if (options.fetchImpl === undefined) throw new Error(`unexpected fetch(${url})`)
    return options.fetchImpl(url, init)
  }
  // The bundle is a plain script (not a module): it installs itself on `window`.
  new Function('window', 'fetch', 'document', source)(windowStub, fetchStub, documentStub)
  expect(definition, 'client bundle did not register itself').toBeDefined()

  const registrations: Harness['registrations'] = []
  const servedWith: string[] = []

  const exports = definition!.factory(((id: string) => {
    if (id === 'react') return React
    throw new Error(`unexpected require(${id})`)
  }) as (id: string) => unknown) as {
    name: string
    inject: string[]
    apply: (ctx: Record<string, unknown>) => void
  }

  const slots = {
    inject(name: string, factory: () => unknown) {
      return factory()
    },
    register(options: Record<string, unknown>, Component: Harness['registrations'][number]['Component']) {
      registrations.push({ options, Component })
      return () => undefined
    },
  }

  // Mirrors the real `configForms.describe()` contract: a snapshot of the
  // served namespaces, keyed by profile row id, each carrying its schema.
  const mirror = {
    getSnapshot: () => ({
      view: {
        namespaces: served.map((ns) => ({
          ns,
          schema: ns.includes('stranger') ? { type: 'object', properties: { apiKey: { type: 'string' } } } : FORM_SCHEMA,
        })),
      },
    }),
    ensure: () => undefined,
    subscribe: () => () => undefined,
  }

  const forms = {
    get(namespace: string) {
      servedWith.push(namespace)
      return form
    },
    describe: () => mirror,
  }

  const ctx = {
    effect(fn: () => unknown) {
      fn()
      return () => undefined
    },
    inject(deps: string[], callback: (scoped: Record<string, unknown>) => void) {
      callback({ ...ctx, configForms: forms })
    },
    slots,
  }

  expect(exports.name).toBe(PACKAGE_NAME)
  expect(exports.inject).toContain('slots')
  exports.apply(ctx)

  return { module: windowStub.__ModuleLoader__, registrations, servedWith, render, React,
    get styleText() { return styles.map((el) => el.textContent).join('\n') },
    focus() { for (const fn of [...focusListeners]) fn() },
    outsideClick() { for (const fn of [...pointerListeners]) fn({ target: {} }) },
  }
}

const FORM_SCHEMA = {
  type: 'object',
  properties: {
    maxTasksPerOwner: { type: 'number' },
    maxStepsPerTask: { type: 'number' },
    maxActiveRunsPerOwner: { type: 'number' },
    maxParallelRunsPerTask: { type: 'number' },
    defaultTimeoutMinutes: { type: 'number' },
    staleRunAfterMinutes: { type: 'number' },
    historyRetentionDays: { type: 'number' },
    maxSummaryChars: { type: 'number' },
  },
}

const DEFAULTS = {
  maxTasksPerOwner: 100,
  maxStepsPerTask: 10,
  maxActiveRunsPerOwner: 3,
  maxParallelRunsPerTask: 1,
  defaultTimeoutMinutes: 60,
  staleRunAfterMinutes: 30,
  historyRetentionDays: 90,
  maxSummaryChars: 2000,
}

function registrationsFor(harness: Harness, slot: string) {
  return harness.registrations.filter((entry) => entry.options.name === slot)
}

describe('client bundle registration', () => {
  it('loads itself under the package name', () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID])
    expect(Object.keys(harness.module)).toContain('load')
  })

  it('registers the bundle configuration card under the package name', () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID])
    const cards = registrationsFor(harness, 'plugins.bundle.config')
    expect(cards).toHaveLength(1)
    const options = cards[0]!.options
    expect(options.name).toBe('plugins.bundle.config')
    // The Plugins page keys this slot by `pkg.name`: any other key means no card.
    expect(options.key).toBe(PACKAGE_NAME)
  })

  it('edits the profile row id, not the package name', () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID])
    // dsh-settings serves entries keyed by `entry.options.id` — the row id from
    // cordis.patch.yml.
    expect(harness.servedWith).toEqual([ROW_ID])
  })

  it('falls back to the package name when the row id is overridden', () => {
    const harness = mountClient(createForm(DEFAULTS), [PACKAGE_NAME])
    expect(harness.servedWith).toEqual([PACKAGE_NAME])
  })

  it('claims a namespace by schema when the row id is unrelated', () => {
    // A user who renames the row id still gets a card: the schema is the
    // identity of the plugin's own settings.
    const harness = mountClient(createForm(DEFAULTS), ['some-custom-bundle'])
    expect(registrationsFor(harness, 'plugins.bundle.config')).toHaveLength(1)
    expect(harness.servedWith).toEqual(['some-custom-bundle'])
  })

  it('stays out when no served namespace carries these fields', () => {
    const harness = mountClient(createForm(DEFAULTS), ['stranger'])
    expect(registrationsFor(harness, 'plugins.bundle.config')).toHaveLength(0)
  })

  it('stays out of the summary view', () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID])
    const { Component } = registrationsFor(harness, 'plugins.bundle.config')[0]!
    expect(Component({ view: 'summary' })).toBeNull()
  })
})

describe('configuration card', () => {
  function card(form: FakeForm) {
    const harness = mountClient(form, [ROW_ID])
    const { Component, options } = harness.registrations[0]!
    const injected = (options.inject as () => Record<string, unknown>)()
    const tree = harness.render(Component, { view: 'page', ...injected })
    return { tree, form, harness }
  }

  it('shows every field with its current value', () => {
    const { tree } = card(createForm(DEFAULTS))
    const inputs = findAll(tree, (node) => node.type === 'input')
    expect(inputs).toHaveLength(8)
    expect(inputs[3]!.props.readOnly).toBe(true)
    expect(inputs[3]!.props.disabled).toBe(true)
    expect(inputs.map((node) => node.props.value)).toEqual([
      '100',
      '10',
      '3',
      '1',
      '60',
      '30',
      '90',
      '2000',
    ])
  })

  it('saves only the fields that changed, at the observed revision', async () => {
    const form = createForm(DEFAULTS)
    const first = card(form)
    const input = findAll(first.tree, (node) => node.type === 'input')[1]!
    ;(input.props.onChange as (event: unknown) => void)({ target: { value: '7' } })

    // Re-render: the save handler closes over the draft of the render it came from.
    const second = first.harness.render(first.harness.registrations[0]!.Component, {
      view: 'page',
      ...(first.harness.registrations[0]!.options.inject as () => Record<string, unknown>)(),
    })
    const save = findAll(second, (node) => node.type === 'button' && node.props.className === 'dbte-save')[0]!
    ;(save.props.onClick as () => void)()
    await Promise.resolve()
    await Promise.resolve()

    expect(form.calls).toHaveLength(1)
    expect(form.calls[0]).toEqual({ ops: [{ op: 'set', path: ['maxStepsPerTask'], value: 7 }], revision: 1 })
  })

  it('refuses an out-of-range value instead of sending it', async () => {
    const form = createForm(DEFAULTS)
    const first = card(form)
    const input = findAll(first.tree, (node) => node.type === 'input')[1]!
    ;(input.props.onChange as (event: unknown) => void)({ target: { value: '99' } })

    const second = first.harness.render(first.harness.registrations[0]!.Component, {
      view: 'page',
      ...(first.harness.registrations[0]!.options.inject as () => Record<string, unknown>)(),
    })
    const save = findAll(second, (node) => node.type === 'button' && node.props.className === 'dbte-save')[0]!
    ;(save.props.onClick as () => void)()
    await Promise.resolve()

    // Nothing reached the host: the range check runs before the write.
    expect(form.calls).toHaveLength(0)
  })

  it('restores a single field to its default', async () => {
    const form = createForm({ ...DEFAULTS, maxSummaryChars: 500 })
    const { tree } = card(form)
    const reset = findAll(tree, (node) => node.type === 'button' && node.props.className === 'dbte-reset')[7]!
    ;(reset.props.onClick as () => void)()
    await Promise.resolve()

    expect(form.calls).toContainEqual({ op: 'unset', path: ['maxSummaryChars'] })
  })

  it('explains a namespace the host does not serve', () => {
    const form = createForm(DEFAULTS)
    const base = form.getSnapshot
    form.getSnapshot = () => ({ ...base(), status: 'unavailable' })
    const harness = mountClient(form, [ROW_ID])
    const { Component, options } = harness.registrations[0]!
    const tree = harness.render(Component, {
      view: 'page',
      ...(options.inject as () => Record<string, unknown>)(),
    })
    expect(findAll(tree, (node) => node.props?.className === 'dbte-banner')).toHaveLength(1)
    expect(findAll(tree, (node) => node.type === 'input')).toHaveLength(0)
  })
})

/**
 * 任务看板（PRD §6）。
 *
 * 看板是唯一会「静默坏掉」的界面：插槽名写错就整个入口消失，会话取错就会
 * 显示别人的任务，状态文案错就会让人误以为运行成功。这里把这三件事钉住。
 */
interface FakeResponse {
  headers?: { get: (name: string) => string | null }
  ok: boolean
  status: number
  text: () => Promise<string>
}

function jsonResponse(body: unknown, status = 200, headers: Record<string,string> = {}): FakeResponse {
  return {
    headers:{get:name=>headers[name.toLowerCase()]??null},
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
  }
}

/** 让 promise 链与 effect 队列都跑完，再渲染一次拿到新状态。 */
async function settle(
  harness: Harness,
  component: (props: Record<string, unknown>) => TreeNode | null,
  props: Record<string, unknown>,
): Promise<TreeNode | null> {
  let tree = harness.render(component, props)
  for (let pass = 0; pass < 8; pass += 1) {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = harness.render(component, props)
  }
  return tree
}

function textOf(node: unknown): string {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  const tree = node as TreeNode
  if (typeof tree.type === 'function') return textOf((tree.type as (p: unknown) => unknown)(tree.props))
  return textOf(tree.props?.children)
}

const BOARD_FIXTURE = {
  items: [
    {
      taskId: 'tsk_alpha',
      title: '每周巡检',
      status: 'active',
      revision: 2,
      stepCount: 3,
      updatedAt: '2026-11-26T10:00:00.000Z',
      trigger: 'manual',
      schedule: null,
      lastRun: {
        runId: 'run_alpha',
        status: 'succeeded',
        startedAt: '2026-11-26T09:00:00.000Z',
        finishedAt: '2026-11-26T09:05:00.000Z',
        health: 'finished',
      },
    },
  ],
  nextCursor: null,
}

function fakePopover() {
  let open = false
  const listeners = new Set<() => void>()
  return {
    matches: () => open,
    addEventListener: (_type: string, handler: () => void) => listeners.add(handler),
    removeEventListener: (_type: string, handler: () => void) => listeners.delete(handler),
    toggle(next: boolean) {
      open = next
      for (const handler of listeners) handler()
    },
    // Mirrors the browser: hidePopover() closes and fires the same toggle event,
    // which is how the bundle learns the popover went away.
    hidePopover() {
      if (!open) return
      open = false
      for (const handler of listeners) handler()
    },
  }
}

function toggleBoard(tree: TreeNode | null, open: boolean): void {
  const chip = findAll(tree, (node) => node.props.className === 'dbte-chip')[0]!
  const panel = findAll(tree, (node) => typeof node.props.popover === 'string')[0]!
  expect(chip.props.popoverTarget).toBe(panel.props.id)
  const ref = panel.props.ref as { current: ReturnType<typeof fakePopover> }
  ref.current.toggle(open)
}

function descendantOf(needle: TreeNode, root: TreeNode): boolean {
  if (needle === root) return true
  const children = root.children ?? []
  return children.some((child) => child !== null && descendantOf(needle, child as TreeNode))
}

describe('task board', () => {
  it('registers an entry point above the composer', () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], { session: 'sess_alpha_0001' })
    const docks = registrationsFor(harness, 'conversation.composer.dock')
    expect(docks).toHaveLength(1)
    expect(docks[0]!.options.id).toBe('background-task-board')
  })

  it('asks for a session instead of guessing one', async () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID])
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const chipTree = await settle(harness, Component, {})
    const chip = findAll(chipTree, (node) => node.props.className === 'dbte-chip')
    expect(chip).toHaveLength(1)
    toggleBoard(chipTree, true)

    const opened = await settle(harness, Component, {})
    expect(textOf(opened)).toContain('无法自动识别当前会话')
    toggleBoard(opened, false)
    const closed = await settle(harness, Component, {})
    expect(textOf(closed)).not.toContain('无法自动识别当前会话')
    expect(findAll(closed, (node) => node.props.className === 'dbte-chip')[0]!.props['aria-expanded']).toBe(false)
  })

  it('lists the tasks of the known session through the host route', async () => {
    const urls: string[] = []
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: (url) => {
        urls.push(url)
        return Promise.resolve(jsonResponse(BOARD_FIXTURE))
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const chipTree = await settle(harness, Component, {})
    toggleBoard(chipTree, true)

    const opened = await settle(harness, Component, {})
    expect(urls[0]).toContain('/dsh-background-task/api/tasks')
    expect(urls[0]).toContain('session=sess_alpha_0001')
    const text = textOf(opened)
    expect(text).toContain('每周巡检')
    expect(text).toContain('活动中')
    expect(text).toContain('已完成')
  })

  it('reuses the start request after a network error and opens the exact queued run', async () => {
    const requests: Array<Record<string, unknown>> = []
    const clipboard: string[] = []
    const runId = 'run_board_queued'
    const queued = {
      runId, taskId: BOARD_FIXTURE.items[0]!.taskId, title: '指定排队运行', status: 'queued',
      startedAt: '2026-11-26T00:00:00.000Z', awaitingAgent: true, totalSteps: 1,
      dispatch: { status: 'unavailable', manualPrompt: '认领 ' + runId },
    }
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      clipboard: async value => { clipboard.push(value) },
      fetchImpl: async (url, init) => {
        if (url.endsWith('/action')) {
          requests.push(JSON.parse((init as { body: string }).body))
          if (requests.length === 1) throw new Error('暂时离线')
          return jsonResponse({ taskId: queued.taskId, runId, status: 'queued', dispatch: queued.dispatch })
        }
        if (url.includes('/run?')) {
          expect(url).toContain('runId=' + runId)
          return jsonResponse({ run: queued, steps: [] })
        }
        return jsonResponse(BOARD_FIXTURE)
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    toggleBoard(await settle(harness, Component, {}), true)
    const clickNow = (tree: TreeNode | null) => {
      const start = findAll(tree, node => node.type === 'button' && textOf(node) === '立即执行')[0]!
      ;(start.props.onClick as () => void)()
      ;(start.props.onClick as () => void)()
    }
    clickNow(await settle(harness, Component, {}))
    const offline = await settle(harness, Component, {})
    expect(textOf(offline)).toContain('暂时离线')
    expect(requests).toHaveLength(1)
    clickNow(offline)
    const detail = await settle(harness, Component, {})
    expect(requests).toHaveLength(2)
    expect(requests[0]).toEqual(requests[1])
    expect(requests[0]).toMatchObject({ action: 'start-run', taskId: queued.taskId, requestId: expect.any(String) })
    expect(textOf(detail)).toContain(runId)
    const copy = findAll(detail, node => node.type === 'button' && textOf(node) === '复制继续执行指令')[0]!
    ;(copy.props.onClick as () => void)()
    await settle(harness, Component, {})
    expect(clipboard).toEqual([queued.dispatch.manualPrompt])
    toggleBoard(await settle(harness, Component, {}), false)
    await settle(harness, Component, {})
  })

  it('opens the run for a notification and marks it read without a write request', async () => {
    const sessionStorage = new Map<string, string>()
    const notices = { enabled: true, items: [{ id: 'event_1', kind: 'failed', title: '失败的任务',
      at: '2026-11-26T00:00:00.000Z', runId: 'run_notice_1', taskId: 'tsk_notice_1' }] }
    const urls: string[] = []
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001', sessionStorage,
      fetchImpl: async (url, init) => {
        urls.push(url)
        expect((init as { method?: string }).method).toBeUndefined()
        if (url.includes('/notifications?')) return jsonResponse(notices)
        if (url.includes('/run?')) return jsonResponse({ run: {
          runId: 'run_notice_1', taskId: 'tsk_notice_1', status: 'failed',
        }, steps: [] })
        return jsonResponse(BOARD_FIXTURE)
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const current = () => settle(harness, Component, {})
    const button = (tree: TreeNode | null, match: string, exact = true) =>
      findAll(tree, node => node.type === 'button' && (exact ? textOf(node) === match : textOf(node).includes(match)))[0]!
    const click = (node: TreeNode) => (node.props.onClick as () => void)()
    toggleBoard(await current(), true)
    click(button(await current(), '结果与提醒'))
    const unread = button(await current(), '失败的任务', false)
    expect(textOf(unread)).toContain('未读')
    click(unread)
    expect(textOf(await current())).toContain('run_notice_1')
    expect(urls.at(-1)).toContain('/run?session=sess_alpha_0001&runId=run_notice_1')
    expect([...sessionStorage.values()]).toEqual(['read'])
  })

  it('opens a task detail with its steps and runs', async () => {
    const posted: unknown[] = []
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: (url, init) => {
        if (url.endsWith('/action')) {
          posted.push(JSON.parse((init as { body: string }).body))
          return Promise.resolve(jsonResponse({ status: 'succeeded', revision: 3 }))
        }
        if (url.includes('/task?')) {
          return Promise.resolve(
            jsonResponse({
              task: {
                taskId: 'tsk_alpha',
                title: '每周巡检',
                description: null,
                status: 'active',
                revision: 2,
                createdAt: '2026-11-20T00:00:00.000Z',
                updatedAt: '2026-11-26T10:00:00.000Z',
                steps: [
                  { stepId: 'stp_1', order: 1, title: '检查 Git 状态', required: true, retryPolicy: 'safe_retry' },
                  { stepId: 'stp_2', order: 2, title: '生成巡检报告', required: true, retryPolicy: null },
                ],
              },
              schedule: null,
              operations: [{ operationId: 'op_waiting', action: 'create', status: 'failed_needs_user',
                updatedAt: '2026-11-26T10:00:00.000Z' }],
              runs: [
                {
                  runId: 'run_alpha',
                  taskId: 'tsk_alpha',
                  status: 'interrupted',
                  progress: 50,
                  requiredCompleted: 1,
                  requiredTotal: 2,
                  startedAt: '2026-11-26T09:00:00.000Z',
                  finishedAt: null,
                  health: 'interrupted',
                  healthLabel: '已中断',
                  needsUserConfirmation: true,
                  resumable: true,
                },
              ],
            }),
          )
        }
        return Promise.resolve(jsonResponse(BOARD_FIXTURE))
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const chipTree = await settle(harness, Component, {})
    toggleBoard(chipTree, true)

    const listed = await settle(harness, Component, {})
    const row = findAll(listed, (node) => node.props['data-clickable'] === 'true')
    expect(row.length).toBeGreaterThan(0)
    ;(row[0]!.props.onClick as () => void)()

    const detail = await settle(harness, Component, {})
    const text = textOf(detail)

    expect(text).toContain('检查 Git 状态')
    expect(text).toContain('恢复策略 safe_retry')
    expect(text).toContain('已中断')
    expect(text).toContain('最近一次运行需要人工确认才能恢复')
    const retry = findAll(detail, node => node.type === 'button' && textOf(node) === '重新对账')[0]!
    ;(retry.props.onClick as () => void)()
    const confirming = await settle(harness, Component, {})
    expect(posted).toHaveLength(0)
    expect(textOf(confirming)).toContain('请先在 DSH 原生定时中核对')
    const confirm = findAll(confirming, node => node.type === 'button' && textOf(node) === '确认对账')[0]!
    await (confirm.props.onClick as () => Promise<void>)()
    expect(posted).toEqual([{
      action: 'reconcile-schedule-op', session: 'sess_alpha_0001', taskId: 'tsk_alpha',
      operationId: 'op_waiting', expectedRevision: 2, confirmed: true,
    }])
  })

  it('shows the server error instead of an empty list', async () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: () =>
        Promise.resolve(
          jsonResponse({ error: { code: 'TASK_PERMISSION_DENIED', message: '缺少会话信息' } }, 403),
        ),
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const chipTree = await settle(harness, Component, {})
    toggleBoard(chipTree, true)

    const opened = await settle(harness, Component, {})
    expect(textOf(opened)).toContain('缺少会话信息')
  })

  it('pins the header outside the scrolling body and closes from it', async () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: () => Promise.resolve(jsonResponse(BOARD_FIXTURE)),
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const chipTree = await settle(harness, Component, {})
    toggleBoard(chipTree, true)
    const opened = await settle(harness, Component, {})

    // The header, including the close control, must not live inside the body:
    // a long task list scrolls under it rather than scrolling it away.
    const body = findAll(opened, (node) => node.props.className === 'dbte-board-body')
    expect(body).toHaveLength(1)
    const header = findAll(opened, (node) => node.props.className === 'dbte-board-header')
    expect(header).toHaveLength(1)
    expect(descendantOf(header[0]!, body[0]!)).toBe(false)

    const close = findAll(opened, (node) => node.props.className === 'dbte-btn dbte-close')
    expect(close).toHaveLength(1)
    expect(close[0]!.props['aria-label']).toBe('收起任务看板')

    const panel = findAll(opened, (node) => typeof node.props.popover === 'string')[0]!
    const ref = panel.props.ref as { current: ReturnType<typeof fakePopover> }
    ;(close[0]!.props.onClick as () => void)()
    expect(ref.current.matches()).toBe(false)
  })

  it('renders each task as a keyboard-reachable row with name, trigger and last run', async () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: () => Promise.resolve(jsonResponse(BOARD_FIXTURE)),
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const chipTree = await settle(harness, Component, {})
    toggleBoard(chipTree, true)
    const opened = await settle(harness, Component, {})

    const rows = findAll(opened, (node) => node.props.className === 'dbte-task-row')
    expect(rows.length).toBeGreaterThan(0)
    // A div with an onClick is invisible to the keyboard; a button is not.
    expect(rows.every((row) => row.type === 'button' && row.props.type === 'button')).toBe(true)
    const name = findAll(rows[0]!, (node) => node.props.className === 'dbte-task-name')
    expect(name).toHaveLength(1)
    expect(name[0]!.props.title).toBe('每周巡检')
    expect(textOf(rows[0]!)).toContain('手动')
    expect(findAll(rows[0]!, (node) => node.props.className === 'dbte-tag').length).toBe(2)
  })

  it('moves the access note into a collapsible footer', async () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: () => Promise.resolve(jsonResponse(BOARD_FIXTURE)),
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const chipTree = await settle(harness, Component, {})
    toggleBoard(chipTree, true)
    const opened = await settle(harness, Component, {})

    const footer = findAll(opened, (node) => node.props.className === 'dbte-board-footer')
    expect(footer).toHaveLength(1)
    expect(footer[0]!.type).toBe('details')
    expect(textOf(footer[0]!)).toContain('本机访问范围')
    expect(textOf(footer[0]!)).toContain('任务看板仅用于本机单用户')
    expect(textOf(footer[0]!)).toContain('会话 ID 用于选择数据，不能验证访问者身份')
    // It must not be rendered as a standing wall of text next to the list.
    const body = findAll(opened, (node) => node.props.className === 'dbte-board-body')[0]!
    expect(descendantOf(footer[0]!, body)).toBe(false)
  })
})

describe('TOP3 task center client', () => {
  function button(tree: TreeNode | null, label: string) {
    return findAll(tree, node => node.type === 'button' && textOf(node) === label)[0]!
  }
  function click(node: TreeNode) {
    expect(node.props.disabled).not.toBe(true)
    ;(node.props.onClick as () => void)()
  }
  function change(node: TreeNode, value: string) {
    ;(node.props.onChange as (event: unknown) => void)({ target: { value } })
  }
  function byValue(tree: TreeNode | null, value: string) {
    return findAll(tree, node => node.props.value === value)[0]!
  }
  async function submit(tree: TreeNode | null) {
    const form = findAll(tree, node => node.type === 'form')[0]!
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} })
  }
  async function editingFixture() {
    const posts: Array<Record<string, unknown>> = []
    const confirm = vi.fn(() => false)
    const clipboard = vi.fn(async (_value: string) => {})
    const task = { taskId: 'tsk_edit_center', title: '初始名称', revision: 1, status: 'active',
      steps: [{ stepId: 'step_center', title: '步骤一', required: true, instruction: '核对模板' }] }
    const schedule = { scheduleId: 'sched_01', state: 'active', canTest: true, timing: { kind: 'every', every_seconds: 600 },
      nextRunAt: '2026-12-15T00:00:00Z' }
    const server = { rejected: false, available: true }
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001', confirm, clipboard,
      fetchImpl: async (url, init) => {
        if (url.includes('/task-edit?')) return jsonResponse({ task, stepLimit: 10 })
        if (url.includes('/task?')) return jsonResponse({ task, schedule, scheduleAvailable: server.available, runs: [] })
        if (url.endsWith('/action')) {
          const request = JSON.parse((init as { body: string }).body)
          posts.push(request)
          if (request.expectedRevision !== task.revision) {
            return jsonResponse({ error: { code: 'TASK_REVISION_CONFLICT', message: '版本冲突' } }, 400)
          }
          if (request.action === 'review-schedule-test') return jsonResponse({ reviewToken: 'test-grant' })
          if (request.action === 'dismiss-schedule-test') return jsonResponse({ dismissed: true })
          if (request.operation === 'preview') return jsonResponse({ nextRunAt: '2026-12-16T00:00:00Z' })
          if (server.rejected) return jsonResponse({ error: { code: 'TASK_INVALID_ARGUMENTS', message: '计划未保存' } }, 400)
          if (request.operation === 'update') schedule.timing.every_seconds = request.timing.everySeconds
          task.revision += 1
          return jsonResponse({ taskId: task.taskId, revision: task.revision })
        }
        return jsonResponse({ items: [{ ...BOARD_FIXTURE.items[0], taskId: task.taskId, title: task.title }] })
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = () => settle(harness, Component, {})
    toggleBoard(await render(), true)
    click(findAll(await render(), node => node.props['data-task-id'] === task.taskId)[0]!)
    return { harness, render, posts, task, schedule, server, confirm, clipboard }
  }

  it('keeps expanded steps attached to saved IDs during reordering', async () => {
    const { render, task } = await editingFixture()
    for (let i = 2; i <= 4; i++) task.steps.push({ ...task.steps[0]!, stepId: 'step_' + i, title: '步骤' + i })
    click(button(await render(), '编辑'))
    const sections = async () => findAll(await render(), n => n.type === 'details' && textOf(n).includes('完成条件'))
    const initial = await sections()
    expect(initial.map(n => n.props.open)).toEqual([true, false, false, false])
    ;(initial[1]!.props.onToggle as Function)({ currentTarget: { open: true } })
    click(button((await sections())[0]!, '下移'))
    const moved = await sections()
    expect(byValue(moved[0]!, '步骤2')).toBeDefined()
    expect(moved.map(n => n.props.open)).toEqual([true, true, false, false])
  })

  it('displays whole hours when editing an hourly rule', async () => {
    const { render, schedule, harness } = await editingFixture()
    schedule.timing.every_seconds = 3600
    harness.focus()
    const page = await render()
    const control = (label: string) => findAll(findAll(page, n => n.type === 'label' && textOf(n).startsWith(label))[0]!,
      n => n.type === 'input' || n.type === 'select')[0]!
    expect(control('间隔单位').props.value).toBe('3600')
    expect(control('间隔数值').props.value).toBe('1')
  })

  it('honors server review while the browser clock is behind and dismisses without resending', async () => {
    const { harness, render, posts, schedule } = await editingFixture()
    Object.assign(schedule, { latestTest: {
      testId: 'test_id', requestStatus: 'accepted', reviewState: 'review', trackUntil: '2099-01-01T00:00:00Z',
    } })
    harness.focus()
    click(button(await render(), '核对试触发'))
    const checked = await render()
    expect(button(checked, '另发一次试触发').props.disabled).toBe(false)
    click(button(checked, '已核对，关闭本次提醒'))
    await render()
    expect(posts.map(p => p.action)).toEqual(['review-schedule-test','dismiss-schedule-test'])
  })

  it('never posts a stale template with the revision from a focus refresh; merges independent edits only on request', async () => {
    const { harness, render, posts, task } = await editingFixture()
    click(button(await render(), '编辑'))
    change(byValue(await render(), task.title), '窗口 A 修改名称')
    task.steps[0]!.instruction = '窗口 B 修改步骤'
    task.revision += 1
    harness.focus()
    const conflicted = await render()
    expect(textOf(conflicted)).toContain('外部修改：步骤')
    expect(byValue(conflicted, '窗口 A 修改名称')).toBeDefined()
    expect(byValue(conflicted, '核对模板')).toBeDefined()
    expect(button(conflicted, '保存任务').props.disabled).toBe(true)
    await submit(conflicted)
    expect(posts).toHaveLength(0)
    click(button(conflicted, '合并修改并检查'))
    const merged = await render()
    expect(posts).toHaveLength(0)
    expect(byValue(merged, '窗口 B 修改步骤')).toBeDefined()
    await submit(merged)
    expect(posts).toMatchObject([{ action: 'update-task', expectedRevision: 2, title: '窗口 A 修改名称',
      steps: [{ stepId: 'step_center', instruction: '窗口 B 修改步骤' }] }])
  })

  it('recovers from a server conflict even when saving a clean form before focus refresh', async () => {
    const { render, task, posts } = await editingFixture()
    click(button(await render(), '编辑'))
    const clean = await render()
    task.title = '外部修改'
    task.revision += 1
    await submit(clean)
    const conflict = await render()
    expect(posts).toMatchObject([{ expectedRevision: 1 }])
    expect(textOf(conflict)).toContain('版本冲突')
    click(button(conflict, '载入最新版本'))
    const latest = await render()
    expect(byValue(latest, '外部修改')).toBeDefined()
    expect(button(latest, '保存任务').props.disabled).toBe(false)
  })

  it('blocks overlapping changes, confirms discard and keeps archived drafts copyable', async () => {
    const { harness, render, posts, task, confirm, clipboard } = await editingFixture()
    click(button(await render(), '编辑'))
    change(byValue(await render(), task.title), '我的草稿')
    task.title = '另一窗口的标题'
    task.revision += 1
    harness.focus()
    const conflict = await render()
    expect(textOf(conflict)).toContain('双方都修改了')
    expect(button(conflict, '合并修改并检查')).toBeUndefined()
    click(button(conflict, '载入最新版本'))
    expect(confirm).toHaveBeenCalledOnce()
    expect(byValue(await render(), '我的草稿')).toBeDefined()
    task.revision += 1
    task.status = 'archived'
    harness.focus()
    const archived = await render()
    expect(textOf(archived)).toContain('已归档任务为只读')
    expect(button(archived, '保存任务').props.disabled).toBe(true)
    await submit(archived)
    click(button(archived, '复制草稿'))
    await render()
    expect(clipboard).toHaveBeenCalledWith(expect.stringContaining('我的草稿'))
    confirm.mockReturnValue(true)
    click(button(archived, '载入最新版本'))
    expect(byValue(await render(), task.title)).toBeDefined()
    expect(posts).toHaveLength(0)
  })

  it('guards unsaved schedules on outside click, navigation, session change, preview, and host refresh', async () => {
    const { harness, render, task, posts, schedule, server, confirm } = await editingFixture()
    change(byValue(await render(), '10'), '12')  // minutes
    expect(button(await render(), '试触发一次').props.disabled).toBe(true)
    click(button(await render(), '预览下次时间'))
    const previewed = await render()
    expect(textOf(previewed)).toContain('预计（本地时间）')
    expect(posts).toMatchObject([{ operation: 'preview', expectedRevision: 1, timing: { kind: 'every', everySeconds: 720 } }])
    harness.outsideClick()
    click(button(await render(), '历史'))
    click(button(await render(), '切换会话'))
    click(button(await render(), '返回'))
    expect(confirm).toHaveBeenCalledTimes(3)
    schedule.nextRunAt = '2026-12-17T00:00:00Z'
    harness.focus()
    expect(button(await render(), '保存定时').props.disabled).toBe(false)
    schedule.scheduleId = 'sched_02'
    schedule.timing.every_seconds = 900
    task.revision += 1
    harness.focus()
    const stale = await render()
    expect(textOf(stale)).toContain('任务或定时已变更')
    expect(textOf(stale)).not.toContain('预计（本地时间）')
    expect(byValue(stale, '12')).toBeDefined()
    expect(button(stale, '保存定时').props.disabled).toBe(true)
    await submit(stale)
    expect(posts).toHaveLength(1)
    server.available = false
    harness.focus()
    expect(byValue(await render(), '12')).toBeDefined()
    server.available = true
    harness.focus()
    confirm.mockReturnValue(true)
    click(button(await render(), '放弃定时修改'))
    expect(byValue(await render(), '15')).toBeDefined()
    harness.outsideClick()
    expect(button(await render(), '保存定时')).toBeUndefined()
  })

  it('keeps a rejected schedule draft until a successful save and invalidates stale delete confirmation', async () => {
    const { harness, render, posts, schedule, task, server } = await editingFixture()
    click(button(await render(), '试触发一次'))
    expect(button(await render(), '确认试触发')).toBeDefined()
    click(button(await render(), '删除计划'))
    expect(button(await render(), '确认删除')).toBeDefined()
    task.revision += 1
    harness.focus()
    expect(button(await render(), '确认试触发')).toBeUndefined()
    expect(button(await render(), '确认删除')).toBeUndefined()
    schedule.scheduleId = 'sched_03'
    harness.focus()
    change(byValue(await render(), '10'), '14')  // minutes
    server.rejected = true
    await submit(await render())
    const failed = await render()
    expect(textOf(failed)).toContain('计划未保存')
    expect(byValue(failed, '14')).toBeDefined()
    harness.outsideClick()
    server.rejected = false
    await submit(await render())
    const saved = await render()
    expect(button(saved, '放弃定时修改')).toBeUndefined()
    expect(byValue(saved, '14')).toBeDefined()
    expect(posts).toHaveLength(2)
    expect(posts[1]).toMatchObject({ operation: 'update', expectedRevision: 2, timing: { everySeconds: 840 } })
    harness.outsideClick()
    expect(button(await render(), '保存定时')).toBeUndefined()
  })

  it('retains an edited draft when the server rejects its revision and asks before discarding it', async () => {
    const logged: Array<Record<string, unknown>> = []
    const confirm = vi.fn(() => false)
    const task = { taskId: 'tsk_edit_center', title: '初始名称', revision: 1, status: 'active',
      steps: [{ stepId: 'step_center', title: '步骤一', required: true, instruction: '核对模板' }] }
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001', confirm,
      fetchImpl: async (url, init) => {
        if (url.includes('/task-edit?')) return jsonResponse({ task, stepLimit: 10 })
        if (url.includes('/task?')) return jsonResponse({ task, schedule: null, runs: [] })
        if (url.endsWith('/action')) {
          logged.push(JSON.parse((init as { body: string }).body))
          return jsonResponse({ error: { code: 'TASK_REVISION_CONFLICT', message: '版本冲突' } }, 400)
        }
        return jsonResponse({ items: [{ ...BOARD_FIXTURE.items[0], taskId: task.taskId, title: task.title }] })
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = () => settle(harness, Component, {})
    const named = (tree: TreeNode | null, label: string) =>
      findAll(tree, node => node.type === 'button' && textOf(node) === label)[0]!
    const click = (node: TreeNode) => (node.props.onClick as () => void)()
    toggleBoard(await render(), true)
    click(findAll(await render(), node => node.props['data-task-id'] === task.taskId)[0]!)
    click(named(await render(), '编辑'))
    const input = findAll(await render(), node => node.type === 'input' && node.props.value === task.title)[0]!
    ;(input.props.onChange as (event: unknown) => void)({ target: { value: '保留的新名称' } })
    const form = findAll(await render(), node => node.type === 'form' && node.props['aria-label'] === '编辑任务')[0]!
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} })
    const failed = await render()
    expect(textOf(failed)).toContain('版本冲突')
    expect(findAll(failed, node => node.props.value === '保留的新名称')).toHaveLength(1)
    expect(logged[0]).toMatchObject({ action: 'update-task', expectedRevision: 1, title: '保留的新名称',
      steps: [{ stepId: 'step_center', instruction: '核对模板' }] })
    click(named(failed, '返回'))
    expect(confirm).toHaveBeenCalledOnce()
    expect(findAll(await render(), node => node.props.value === '保留的新名称')).toHaveLength(1)
  })

  it('renders English overview and opens history filtered to today in the same time zone', async () => {
    const urls: string[] = []
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001', language: 'en-US',
      fetchImpl: async (url) => {
        urls.push(url)
        if (url.includes('/overview?')) return jsonResponse({ counts: {
          attention: 0, running: 0, queued: 0, succeeded: 2, failed: 0, enabledTasks: 1, schedules: 0,
        } })
        return jsonResponse({ items: [] })
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = () => settle(harness, Component, {})
    const click = (tree: TreeNode | null, label: string) => {
      const node = findAll(tree, candidate => candidate.type === 'button' && textOf(candidate) === label)[0]!
      ;(node.props.onClick as () => void)()
    }
    toggleBoard(await render(), true)
    click(await render(), 'Overview')
    click(await render(), 'Succeeded today · 2')
    expect(textOf(await render())).toContain('No matching runs.')
    const overview = new URL(urls.find(url => url.includes('/overview?'))!, 'http://localhost')
    const history = new URL(urls.find(url => url.includes('/runs?'))!, 'http://localhost')
    expect(history.searchParams.get('timeZone')).toBe(overview.searchParams.get('timeZone'))
    expect(history.searchParams.get('day')).toBe('today')
    expect(history.searchParams.get('status')).toBe('succeeded')
    const today = await render()
    expect(textOf(today)).toContain('Today uses completion time')
    change(findAll(today, node => node.type === 'input' && node.props.type === 'date')[0]!, '2026-12-14')
    expect(textOf(await render())).toContain('Dates filter by run creation time')
    const range = new URL(urls.filter(url => url.includes('/runs?')).at(-1)!, 'http://localhost')
    expect(range.searchParams.has('day')).toBe(false)
    expect(range.searchParams.has('timeZone')).toBe(false)
    expect(range.searchParams.get('from')).toBe(new Date('2026-12-14T00:00:00').toISOString())
    expect(range.searchParams.get('status')).toBe('succeeded')
    click(await render(), 'Overview')
    click(await render(), 'Awaiting claim · 0')
    const queued = await render()
    expect(textOf(queued)).toContain('Unexpired only')
    change(byValue(queued, 'queued'), 'running')
    expect(textOf(await render())).not.toContain('Unexpired only')
    const running = new URL(urls.filter(url => url.includes('/runs?')).at(-1)!, 'http://localhost')
    expect(running.searchParams.has('current')).toBe(false)
    expect(running.searchParams.get('status')).toBe('running')
  })
})

describe('board onboarding and refresh', () => {
  it.each([true, false])('offers the example in an empty session when clipboard success is %s', async (clipboardSucceeds) => {
    const attempted: string[] = []
    const requests: string[] = []
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: (url) => { requests.push(url); return Promise.resolve(jsonResponse({ items: [], nextCursor: null })) },
      clipboard: async (value) => { attempted.push(value); if (!clipboardSucceeds) throw new Error('denied') },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    toggleBoard(await settle(harness, Component, {}), true)
    const opened = await settle(harness, Component, {})
    const button = findAll(opened, node => node.type === 'button' && textOf(node) === '复制示例指令')[0]!
    ;(button.props.onClick as () => void)()
    const result = await settle(harness, Component, {})
    expect(attempted).toEqual([expect.stringContaining('整理示例待办')])
    expect(requests).toEqual([expect.stringContaining('/tasks?')])
    if (clipboardSucceeds) expect(textOf(result)).toContain('已复制')
    else expect(findAll(result, node => node.type === 'textarea')[0]!.props).toMatchObject({
      readOnly: true, value: attempted[0],
    })
  })

  it('loads additional pages, removes duplicates and resets the cursor on filtering', async () => {
    const requests: string[] = []
    const row = BOARD_FIXTURE.items[0]!
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: async (url) => {
        requests.push(url)
        if (url.includes('status=paused')) return jsonResponse({ items: [], nextCursor: null })
        if (url.includes('cursor=page2')) return jsonResponse({
          items: [row, { ...row, taskId: 'tsk_beta', title: '第二页任务' }], nextCursor: null,
        })
        return jsonResponse({ items: [row], nextCursor: 'page2' })
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    toggleBoard(await settle(harness, Component, {}), true)
    const buttonNamed = (tree: TreeNode | null, name: string) =>
      findAll(tree, node => node.type === 'button' && textOf(node) === name)[0]!
    ;(buttonNamed(await settle(harness, Component, {}), '加载更多').props.onClick as () => void)()
    const loaded = await settle(harness, Component, {})
    expect(findAll(loaded, node => node.props.className === 'dbte-task-row')).toHaveLength(2)
    const select = findAll(loaded, node => node.type === 'select')[0]!
    ;(select.props.onChange as (event: unknown) => void)({ target: { value: 'paused' } })
    const filtered = await settle(harness, Component, {})
    expect(textOf(filtered)).toContain('没有匹配的任务')
    expect(requests.at(-1)).toContain('status=paused')
    expect(requests.at(-1)).not.toContain('cursor=')
    ;(buttonNamed(filtered, '清除筛选').props.onClick as () => void)()
    await settle(harness, Component, {})
    expect(requests.at(-1)).not.toContain('status=')
  })

  it('polls active runs with one request in flight and stops on completion or closure', async () => {
    vi.useFakeTimers()
    try {
      let count = 0
      let respond: ((value: unknown) => void) | undefined
      const row = BOARD_FIXTURE.items[0]!
      const running = { ...row, lastRun: { ...row.lastRun, status: 'running', health: 'normal', currentStepTitle: '核对资料' } }
      const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
        session: 'sess_alpha_0001',
        fetchImpl: async () => {
          count++
          if (count === 1 || count === 4) return jsonResponse({ items: [running] })
          if (count === 2) throw new Error('暂时离线')
          return new Promise(resolve => { respond = resolve })
        },
      })
      const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
      const render = () => harness.render(Component, {})
      toggleBoard(render(), true)
      render()
      await vi.advanceTimersByTimeAsync(0)
      expect(textOf(render())).toContain('核对资料')
      await vi.advanceTimersByTimeAsync(4999)
      expect(count).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      const failed = render()
      expect(textOf(failed)).toContain('更新失败')
      expect(textOf(failed)).toContain('核对资料')
      await vi.advanceTimersByTimeAsync(9999)
      expect(count).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(count).toBe(3)
      await vi.advanceTimersByTimeAsync(30000)
      expect(count).toBe(3)
      respond!(jsonResponse(BOARD_FIXTURE))
      await vi.advanceTimersByTimeAsync(0)
      expect(textOf(render())).toContain('每周巡检：已完成')
      await vi.advanceTimersByTimeAsync(30000)
      expect(count).toBe(3)
      toggleBoard(render(), false)
      render()
      toggleBoard(render(), true)
      render()
      await vi.advanceTimersByTimeAsync(0)
      expect(count).toBe(4)
      toggleBoard(render(), false)
      render()
      await vi.advanceTimersByTimeAsync(30000)
      expect(count).toBe(4)
    } finally {
      vi.useRealTimers()
    }
  })
})

it('discards a late response from the previous conversation', async () => {
  let respondOld: ((value: unknown) => void) | undefined
  let oldSignal: AbortSignal | undefined
  const newResult = { items: [{ ...BOARD_FIXTURE.items[0], title: '新会话任务' }] }
  const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
    fetchImpl: async (url, init) => {
      if (url.includes('session=sess_alpha_0001')) {
        oldSignal = (init as { signal?: AbortSignal }).signal
        return new Promise(resolve => { respondOld = resolve })
      }
      return jsonResponse(newResult)
    },
  })
  const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
  const alpha = { sessionId: 'sess_alpha_0001' }
  const beta = { sessionId: 'sess_beta_0002' }
  toggleBoard(await settle(harness, Component, alpha), true)
  await settle(harness, Component, alpha)
  expect(respondOld).toBeTypeOf('function')
  expect(textOf(await settle(harness, Component, beta))).toContain('新会话任务')
  expect(oldSignal?.aborted).toBe(true)
  respondOld!(jsonResponse(BOARD_FIXTURE))
  const result = textOf(await settle(harness, Component, beta))
  expect(result).toContain('新会话任务')
  expect(result).not.toContain('每周巡检')
})

describe('audit UI and session priority regressions', () => {
  function buttonNamed(tree: TreeNode | null, label: string) {
    return findAll(tree, node => node.type === 'button' && textOf(node) === label)[0]!
  }

  it('prefers the live host-detected session over stale localStorage and clears manual override on host switch', async () => {
    const urls: string[] = []
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_stale_0001',
      fetchImpl: async (url) => {
        urls.push(url)
        return jsonResponse(BOARD_FIXTURE)
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const liveA = { sessionId: 'sess_live_0002' }
    toggleBoard(await settle(harness, Component, liveA), true)
    const opened = await settle(harness, Component, liveA)
    expect(urls.at(-1)).toContain('session=sess_live_0002')
    expect(urls.some(url => url.includes('sess_stale_0001'))).toBe(false)
    expect(buttonNamed(opened, '清除手动会话')).toBeUndefined()

    // Manual switch temporarily overrides the detected session until cleared or host switches.
    ;(buttonNamed(opened, '切换会话').props.onClick as () => void)()
    const prompt = await settle(harness, Component, liveA)
    const input = findAll(prompt, node => node.type === 'input' && node.props['aria-label'] === '会话 ID')[0]!
    ;(input.props.onChange as (event: unknown) => void)({ target: { value: 'sess_manual_0003' } })
    ;(buttonNamed(await settle(harness, Component, liveA), '使用').props.onClick as () => void)()
    const overridden = await settle(harness, Component, liveA)
    expect(urls.at(-1)).toContain('session=sess_manual_0003')
    expect(buttonNamed(overridden, '清除手动会话')).toBeDefined()

    // Host switching to another conversation clears the previous manual override.
    const liveB = { sessionId: 'sess_live_0004' }
    await settle(harness, Component, liveB)
    expect(urls.at(-1)).toContain('session=sess_live_0004')
  })

  it('offers direct navigation to an existing successor recovery run in RecoveryPlan', async () => {
    const urls: string[] = []
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: async (url) => {
        urls.push(url)
        if (url.includes('/task?')) {
          return jsonResponse({
            task: { taskId: 'tsk_alpha', title: '恢复导航测试', status: 'active', revision: 1, steps: [] },
            schedule: null,
            runs: [{ runId: 'run_old', taskId: 'tsk_alpha', status: 'failed', progress: 0, requiredCompleted: 0, requiredTotal: 1, startedAt: '2026-12-14T00:00:00.000Z', health: 'failed' }],
          })
        }
        if (url.includes('runId=run_old')) {
          return jsonResponse({
            run: { runId: 'run_old', taskId: 'tsk_alpha', status: 'failed', progress: 0, requiredCompleted: 0, requiredTotal: 1, triggerType: 'manual', health: 'failed', resumable: false },
            steps: [],
            resumePreview: {
              canResume: false,
              reason: '已有后续恢复运行，请查看该运行，勿重复执行。',
              recoveryRunId: 'run_successor_01',
              taskRevision: 1,
              sourceRunId: 'run_old',
              needsConfirmation: false,
              carriedSteps: [],
              pendingSteps: [{ stepId: 'stp_1', order: 1, title: '步骤一', status: 'failed' }],
              riskyStepIds: [],
              previewVersion: 'a'.repeat(64),
            },
          })
        }
        if (url.includes('runId=run_successor_01')) {
          return jsonResponse({
            run: { runId: 'run_successor_01', taskId: 'tsk_alpha', status: 'running', progress: 50, requiredCompleted: 1, requiredTotal: 2, triggerType: 'manual', health: 'normal' },
            steps: [],
          })
        }
        return jsonResponse(BOARD_FIXTURE)
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    toggleBoard(await settle(harness, Component, {}), true)
    ;(findAll(await settle(harness, Component, {}), node => node.props['data-task-id'] === 'tsk_alpha')[0]!.props.onClick as () => void)()
    const detail = await settle(harness, Component, {})
    ;(findAll(detail, node => node.type === 'button' && textOf(node).includes('run_old'))[0]!.props.onClick as () => void)()
    ;(buttonNamed(await settle(harness, Component, {}), '查看恢复计划').props.onClick as () => void)()
    const plan = await settle(harness, Component, {})
    const jump = buttonNamed(plan, '查看已有恢复运行')
    expect(jump).toBeDefined()
    ;(jump.props.onClick as () => void)()
    const openedSuccessor = await settle(harness, Component, {})
    expect(urls.at(-1)).toContain('runId=run_successor_01')
    expect(textOf(openedSuccessor)).toContain('run_successor_01')
  })

  it('shows multi-page auto-refresh notice, edits step retryPolicy, and copies stale schedule drafts', async () => {
    const posts: Array<Record<string, unknown>> = []
    const clipboard: string[] = []
    const runningRow = {
      ...BOARD_FIXTURE.items[0]!,
      lastRun: { ...BOARD_FIXTURE.items[0]!.lastRun, status: 'running', health: 'normal' },
    }
    const task = {
      taskId: 'tsk_alpha', title: '策略与草稿测试', revision: 1, status: 'active',
      steps: [{ stepId: 'stp_1', title: '步骤一', required: true, instruction: '执行检查', retryPolicy: 'manual_only' }],
    }
    const schedule = { scheduleId: 'sched_01', state: 'active', timing: { kind: 'every', every_seconds: 600 }, nextRunAt: '2026-12-15T00:00:00Z' }
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      clipboard: async (text) => { clipboard.push(text) },
      fetchImpl: async (url, init) => {
        if (url.includes('cursor=p2')) return jsonResponse({ items: [{ ...runningRow, taskId: 'tsk_beta', title: '第二页运行中' }], nextCursor: null })
        if (url.includes('/tasks?')) return jsonResponse({ items: [runningRow], nextCursor: 'p2' })
        if (url.includes('/task-edit?')) return jsonResponse({ task, stepLimit: 10 })
        if (url.includes('/task?')) return jsonResponse({ task, schedule, scheduleAvailable: true, runs: [] })
        if (url.endsWith('/action')) {
          posts.push(JSON.parse((init as { body: string }).body))
          task.revision += 1
          return jsonResponse({ taskId: task.taskId, revision: task.revision })
        }
        return jsonResponse(BOARD_FIXTURE)
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = () => settle(harness, Component, {})
    toggleBoard(await render(), true)
    ;(buttonNamed(await render(), '加载更多').props.onClick as () => void)()
    const multiPage = await render()
    expect(textOf(multiPage)).toContain('已加载多页，自动刷新已暂停')

    // Open task detail, make schedule dirty & stale, then copy schedule draft.
    ;(findAll(multiPage, node => node.props['data-task-id'] === 'tsk_alpha')[0]!.props.onClick as () => void)()
    const detail = await render()
    const everyInput = findAll(detail, node => node.type === 'input' && node.props.value === '10')[0]!
    ;(everyInput.props.onChange as (event: unknown) => void)({ target: { value: '13' } })
    await render()
    schedule.timing.every_seconds = 900
    task.revision += 1
    harness.focus()
    const stale = await render()
    ;(buttonNamed(stale, '复制定时草稿').props.onClick as () => void)()
    await render()
    expect(clipboard.at(-1)).toContain('780')  // 13 minutes in seconds

    // Open task edit form and change step retryPolicy from manual_only to safe_retry.
    ;(buttonNamed(stale, '放弃定时修改').props.onClick as () => void)()
    ;(buttonNamed(await render(), '编辑').props.onClick as () => void)()
    const formTree = await render()
    const policySelect = findAll(formTree, node => node.type === 'select' && node.props.value === 'manual_only')[0]!
    ;(policySelect.props.onChange as (event: unknown) => void)({ target: { value: 'safe_retry' } })
    const updatedForm = await render()
    const form = findAll(updatedForm, node => node.type === 'form')[0]!
    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault() {} })
    await render()
    expect(posts).toMatchObject([{
      action: 'update-task',
      steps: [{ stepId: 'stp_1', retryPolicy: 'safe_retry' }],
    }])
  })
})

describe('E05/E06 board operations', () => {
  function setup(fetchImpl: (url: string, init?: any) => Promise<unknown>) {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], { session: 'sess_alpha_0001', fetchImpl })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = async () => {
      if (!vi.isFakeTimers()) return settle(harness, Component, {})
      harness.render(Component, {})
      await vi.advanceTimersByTimeAsync(0)
      return harness.render(Component, {})
    }
    const button = (tree: TreeNode | null, name: string) =>
      findAll(tree, n => n.type === 'button' && textOf(n).startsWith(name))[0]!.props as any
    const select = async (i: number) => {
      ;(findAll(await render(), n => n.props.type === 'checkbox')[i]!.props.onChange as Function)()
    }
    return { render, button, select }
  }

  it('audit tags match server normalization after losing the response', async () => {
    const writes: string[][] = []
    const {render,select,button} = setup(async (url,init) => {
      if (url.endsWith('/batch-action')) {
        writes.push(JSON.parse(init.body).tags)
        throw new Error('offline')
      }
      if (url.endsWith('/batch-status')) return jsonResponse({items:[{
        taskId: JSON.parse(init.body).taskIds[0],current:{revision:2,status:'active',tags:['ops']},scheduleReviewRequired:false,
      }]})
      return jsonResponse({...BOARD_FIXTURE, items:[{...BOARD_FIXTURE.items[0],tags:[]}]})
    })
    toggleBoard(await render(),true)
    await select(0)
    const op = findAll(await render(),n => n.type==='select' && n.props.value==='pause')[0]!
    ;(op.props.onChange as Function)({target:{value:'set-tags'}})
    const input = findAll(await render(),n=>n.type==='fieldset').flatMap(node=>findAll(node,n=>n.type==='input'))[0]!
    ;(input.props.onChange as Function)({target:{value:'ops, OPS'}})
    button(await render(),'执行批量操作').onClick()
    expect(textOf(await render())).not.toContain('将移除')
    button(await render(),'确认操作').onClick()
    button(await render(),'核对当前状态').onClick()
    expect(textOf(await render())).toContain('当前已是目标状态')
    expect(writes).toEqual([['ops']])
  })

  it('isolates two unresolved rows and only sends newly confirmed revisions', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      ...BOARD_FIXTURE.items[0],
      taskId: 'tsk_' + i,
      title: 'sample ' + i,
    }))
    const writes: any[] = [],
      checks: any[] = []
    const { render, select, button } = setup(async (url, init) => {
      if (url.endsWith('/batch-action')) {
        const body = JSON.parse(init.body)
        writes.push(body)
        return jsonResponse({
          items: body.items.map(({ taskId }: any, i: number) =>
            i < 18
              ? { taskId, success: true }
              : {
                  taskId,
                  success: false,
                  error: { code: i === 18 ? 'TASK_REVISION_CONFLICT' : 'TASK_ALREADY_RUNNING' },
                },
          ),
        })
      }
      if (url.endsWith('/batch-status')) {
        const ids = JSON.parse(init.body).taskIds
        checks.push(ids)
        return jsonResponse({
          items: ids.map((taskId: string) => ({
            taskId,
            current: { revision: 3, status: 'active', tags: [] },
            scheduleReviewRequired: false,
          })),
        })
      }
      return jsonResponse({ items: rows })
    })
    toggleBoard(await render(), true)
    for (let i = 0; i < 20; i++) await select(i)
    const click = button(await render(), '执行批量操作').onClick
    click()
    click()
    expect(textOf(await render())).toContain('成功 18 项，需处理 2')
    button(await render(), '核对当前状态').onClick()
    button(await render(), '确认重试').onClick()
    await render()
    expect(checks).toEqual([['tsk_18', 'tsk_19']])
    expect(writes).toHaveLength(2)
    expect(writes[1].items).toEqual([{ taskId: 'tsk_18', expectedRevision: 3 }])
  })

  it('checks fifty selected IDs across pages once after a disconnect without assuming attribution', async () => {
    const writes: string[][] = [],
      checks: string[][] = []
    const { render, select, button } = setup(async (url, init) => {
      if (url.endsWith('/batch-action')) {
        writes.push(JSON.parse(init.body).items.map((row: { taskId: string }) => row.taskId))
        throw new Error('disconnected')
      }
      if (url.endsWith('/batch-status')) {
        const ids: string[] = JSON.parse(init.body).taskIds
        checks.push(ids)
        return jsonResponse({
          items: ids
            .slice(0, 49)
            .map((taskId, i) => ({
              taskId,
              current: i === 2 ? null : { revision: 3, status: i === 0 ? 'paused' : 'active', tags: [] },
              scheduleReviewRequired: i === 1,
            })),
        })
      }
      const page = Number(new URL(url, 'http://localhost').searchParams.get('cursor') || 1)
      return jsonResponse({
        items: Array.from({ length: 20 }, (_, i) => ({
          ...BOARD_FIXTURE.items[0],
          taskId: 'tsk_' + (20 * (page - 1) + i),
        })),
        nextCursor: page < 3 ? String(page + 1) : null,
      })
    })
    toggleBoard(await render(), true)
    for (let i = 0; i < 50; i++) {
      if (i === 20 || i === 40) button(await render(), '加载更多').onClick()
      await select(i)
    }
    button(await render(), '执行批量操作').onClick()
    const check = button(await render(), '核对当前状态').onClick
    check()
    check()
    const tree = await render()
    expect(textOf(tree)).toContain('当前已是目标状态')
    expect(textOf(tree)).toContain('结果未知')
    expect(textOf(tree)).toContain('请先核对定时台账')
    expect(findAll(tree, n => n.type === 'button' && textOf(n).startsWith('确认另起操作'))).toHaveLength(46)
    expect(writes).toEqual([Array.from({ length: 50 }, (_, i) => 'tsk_' + i)])
    expect(checks).toEqual(writes)
  })

  it('retains unknown rows on a malformed 429 and never retries on timeout', async () => {
    vi.useFakeTimers()
    try {
      let posts = 0
      const { render, select, button } = setup(async url => {
        if (url.endsWith('/batch-action')) {
          posts++
          return { ...jsonResponse({}, 429, { 'retry-after': 'invalid' }), text: async () => '<error>' }
        }
        return jsonResponse(BOARD_FIXTURE)
      })
      toggleBoard(await render(), true)
      await select(0)
      button(await render(), '执行批量操作').onClick()
      expect(textOf(await render())).toContain('结果未知')
      expect(button(await render(), '核对当前状态').disabled).toBe(true)
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(1000)
        await render()
      }
      expect(button(await render(), '核对当前状态').disabled).toBe(false)
      expect(posts).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

it.each(['tasks', 'attention'])('E06 reads five pages of %s exactly once', async endpoint => {
  const reads: number[] = []
  const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
    session: 'sess_alpha_0001',
    fetchImpl: async url => {
      if (!url.includes('/' + endpoint + '?')) return jsonResponse(BOARD_FIXTURE)
      const page = Number(new URL(url, 'http://localhost').searchParams.get('cursor') || 1)
      reads.push(page)
      return jsonResponse({
        items: Array.from({ length: 20 }, (_, i) => ({
          ...BOARD_FIXTURE.items[0],
          taskId: 'tsk_' + page + '_' + i,
          itemId: 'attention_' + page + '_' + i,
          reason: 'failed',
          primaryAction: 'view-task',
          enteredAt: '2026-12-14T00:00:00Z',
        })),
        nextCursor: page === 5 ? null : String(page + 1),
        total: 100,
      })
    },
  })
  const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
  const render = () => settle(harness, Component, {})
  const button = async (name: string) =>
    findAll(await render(), n => n.type === 'button' && textOf(n) === name)[0]!.props.onClick as Function
  toggleBoard(await render(), true)
  if (endpoint === 'attention') (await button('待处理'))()
  for (let i = 1; i < 5; i++) {
    const more = await button('加载更多')
    more()
    more()
  }
  const tree = await render()
  expect(reads).toEqual([1, 2, 3, 4, 5])
  expect(findAll(tree, n => !!n.props[endpoint === 'tasks' ? 'data-task-id' : 'data-attention-id'])).toHaveLength(
    100,
  )
})

it('E06 retries just the failed cursor, keeps newer revisions and stops a cursor loop', async () => {
  const reads: number[] = []
  const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
    session: 'sess_alpha_0001',
    fetchImpl: async url => {
      const page = Number(new URL(url, 'http://localhost').searchParams.get('cursor') || 1)
      reads.push(page)
      if (reads.length === 4) throw Error('offline')
      const row = { ...BOARD_FIXTURE.items[0], title: 'page ' + page, taskId: 'tsk_page' + page }
      const items = page === 4 ? [row, { ...row, taskId: 'tsk_page1', revision: 1, title: 'old' }] : [row]
      return jsonResponse({ items, nextCursor: String(Math.min(4, page + 1)) })
    },
  })
  const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
  const render = () => settle(harness, Component, {})
  const button = async (name: string) =>
    findAll(await render(), n => n.type === 'button' && textOf(n) === name)[0]?.props.onClick as Function
  toggleBoard(await render(), true)
  for (let i = 0; i < 3; i++) (await button('加载更多'))()
  expect(textOf(await render())).toContain('page 3')
  ;(await button('重试'))()
  expect(textOf(await render())).toContain('page 1')
  expect(await button('加载更多')).toBeUndefined()
  expect(reads).toEqual([1, 2, 3, 4, 4])
})

it('audit attention marks changed duplicate rows stale and presents English actions', async () => {
  const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
    session: 'sess_alpha_0001', language: 'en-US',
    fetchImpl: async url => {
      if (!url.includes('/attention?')) return jsonResponse(BOARD_FIXTURE)
      const next = url.includes('cursor=')
      return jsonResponse({items:[{itemId:'item_1',title:'Review',runId:'run_alpha',primaryAction:'view-run',
        reason:next?'confirmation':'blocked',enteredAt:'2026-12-15T00:00:00Z'}],total:1,nextCursor:next?null:'page2'})
    },
  })
  const {Component} = registrationsFor(harness,'conversation.composer.dock')[0]!
  const render = () => settle(harness,Component,{})
  const click = async (name:string) => {
    const node = findAll(await render(),n=>n.type==='button' && textOf(n)===name)[0]!
    ;(node.props.onClick as Function)()
  }
  toggleBoard(await render(),true)
  await click('Needs attention')
  expect(textOf(await render())).toContain('Waiting for input')
  await click('Load more')
  const result = textOf(await render())
  expect(result).toContain('List may be stale')
  expect(result).toContain('Manual confirmation required')
  expect(result).toContain('View run')
  expect(result).not.toContain('查看运行')
})

describe('task center usability', () => {
  function named(tree: TreeNode | null, label: string) {
    return findAll(tree, n => n.type === 'button' && textOf(n) === label)[0]
  }
  function click(node?: TreeNode) {
    expect(node?.props.disabled).not.toBe(true)
    ;(node!.props.onClick as () => void)()
  }
  function change(node: TreeNode, value: string) {
    ;(node.props.onChange as (event: unknown) => void)({ target: { value } })
  }
  async function board(options: Parameters<typeof mountClient>[2], props = {sessionId: 'sess_active'}) {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], options)
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = () => settle(harness, Component, props)
    toggleBoard(await render(), true)
    return render
  }
  it('distinguishes the target session and requires a separate confirmation before skipping a queued run', async () => {
    const actions: string[] = []
    const run = { runId: 'run_x', taskId: 'tsk_alpha', title: '每周巡检', status: 'queued', awaitingAgent: true,
      dispatch: {status:'unavailable',manualPrompt:'begin run_x'} }
    const render = await board({ session:'sess_saved', clipboard:async()=>{}, fetchImpl:async(url, init)=>{
      if (url.endsWith('/action')) {
        actions.push(JSON.parse((init as RequestInit).body as string).action)
        return jsonResponse(run)
      }
      return jsonResponse(url.includes('/run?') ? {run,steps:[]} : BOARD_FIXTURE)
    } }, { sessionId:'' })
    const tasks = await render()
    expect(textOf(tasks)).toContain('上次手动')
    click(named(tasks, '立即执行'))
    const detail = await render()
    expect(textOf(detail)).toContain('sess_saved')
    click(named(detail, '复制继续执行指令'))
    expect(textOf(await render())).not.toContain('粘贴到当前对话')
    click(named(await render(), '放弃待认领运行'))
    expect(actions).toEqual(['start-run'])
    click(named(await render(), '保留运行'))
    expect(actions).toEqual(['start-run'])
    click(named(await render(), '放弃待认领运行'))
    const confirm = named(await render(), '确认放弃')
    click(confirm)
    click(confirm)
    await render()
    expect(actions).toEqual(['start-run','cancel-queued-run'])
  })
  it('localizes settings and preserves actionable English error details', async () => {
    const en = mountClient(createForm(DEFAULTS),[ROW_ID],{language:'en-US'})
    const { Component, options } = en.registrations[0]!
    const card = en.render(Component, { view:'page', ...(options.inject as () => object)() })
    expect(textOf(card)).not.toMatch(/[\u4e00-\u9fff]/)
    const render = await board({language:'en-US',fetchImpl:async()=>jsonResponse({
      error:{message:'任务已变更',code:'TASK_REVISION_CONFLICT'}},409)})
    expect(textOf(await render())).toContain('TASK_REVISION_CONFLICT')
    expect(textOf(await render())).toMatch(/changed/i)
  })
  it.each([
    ['TASK_INVALID_ARGUMENTS', 'check the submitted fields', '检查填写内容'],
    ['TASK_PERMISSION_DENIED', 'check permissions', '核对权限'],
    ['TASK_SCHEDULE_FAILED', 'schedule journal', '定时操作记录'],
    ['', 'connection', '连接'],
  ])('explains how to recover from %s in both languages', async (code, en, zh) => {
    for (const [language, expected] of [['zh-CN', zh], ['en-US', en]] as const) {
      const render = await board({ language, fetchImpl: async () => {
        if (!code) throw new Error('offline')
        return jsonResponse({ error: { code, message: '用户输入的说明' } }, code === 'TASK_PERMISSION_DENIED' ? 403 : 400)
      } })
      const text = textOf(await render())
      expect(text.toLowerCase()).toContain(expected)
      if (code) expect(text).toContain('用户输入的说明')
    }
  })

  it('copies diagnostics and output references without asking anyone to send a command', async () => {
    const copied: string[] = []
    const run = { runId: 'run_1', taskId: 'tsk_alpha', title: '巡检', status: 'succeeded' }
    const render = await board({ clipboard: async text => { copied.push(text) }, fetchImpl: async url => {
      if (url.includes('/diagnostics?')) return jsonResponse({ taskCount: 1, storageAvailable: true })
      if (url.endsWith('/action')) return jsonResponse(run)
      if (url.includes('/run?')) return jsonResponse({ run, steps: [], artifacts: [{ kind: 'host_file', ref: 'report.md', label: '报告' }] })
      return jsonResponse(BOARD_FIXTURE)
    } })
    click(named(await render(), '引擎诊断'))
    click(named(await render(), '复制脱敏诊断'))
    const report = await render()
    expect(textOf(report)).toContain('已复制脱敏诊断')
    expect(textOf(report)).not.toContain('发送')
    expect(JSON.parse(copied[0]!)).toMatchObject({ taskCount: 1 })
    click(named(report, '任务列表'))
    click(named(await render(), '立即执行'))
    click(named(await render(), '复制引用'))
    const output = textOf(await render())
    expect(output).toContain('已复制产出引用')
    expect(output).not.toContain('发送')
    expect(copied[1]).toBe('report.md')
  })

  it('keeps a nonempty step on cancelled removal and identifies invalid fields', async () => {
    const confirm = vi.fn(()=>false)
    const render = await board({confirm,fetchImpl:async url=>jsonResponse(url.includes('/status?') ?
      {storageAvailable:true} : BOARD_FIXTURE)})
    click(named(await render(),'新建任务'))
    click(named(await render(),'添加步骤'))
    const editor = await render()
    change(findAll(editor,n=>n.type==='textarea' && n.props.required===true)[0]!, '不要丢弃')
    click(named(await render(),'删除步骤'))
    expect(confirm).toHaveBeenCalledOnce()
    const kept = await render()
    expect(findAll(kept,n=>n.props.value==='不要丢弃')).toHaveLength(1)
    const form = findAll(kept,n=>n.type==='form')[0]!
    await (form.props.onSubmit as Function)({preventDefault(){}})
    expect(findAll(await render(), n=>n.props['aria-invalid']===true).length).toBeGreaterThan(0)
  })
  it('debounces composition and requires explicit review of hidden selected tasks', async () => {
    const writes: unknown[] = []
    const queries: string[] = []
    const render = await board({fetchImpl:async (url,init)=>{
      if (init?.method==='POST') writes.push(init)
      const query = new URL(url,'http://localhost').searchParams.get('query')
      if(query) queries.push(query)
      return jsonResponse(query ? {items:[]} : BOARD_FIXTURE)
    }})
    click(named(await render(),'选择已加载任务（1）'))
    const search = findAll(await render(),n=>n.props.type==='search')[0]!
    ;(search.props.onCompositionStart as Function)()
    change(search,'x')
    await render()
    ;(search.props.onCompositionEnd as Function)({currentTarget:{value:'新'}})
    await render()
    expect(queries).toEqual([])
    await new Promise(resolve=>setTimeout(resolve,300))
    const filtered = await render()
    expect(queries).toEqual(['新'])
    expect(textOf(filtered)).toContain('筛选外 1')
    click(named(filtered,'执行批量操作'))
    expect(writes).toEqual([])
    const review = await render()
    expect(named(review,'确认操作')).toBeDefined()
    click(named(review,'移除 · 每周巡检'))
    expect(named(await render(),'执行批量操作')).toBeUndefined()
  })
  it('marks displayed notifications read locally without opening a run or clearing attention', async () => {
    const sessionStorage=new Map<string,string>()
    const render=await board({sessionStorage,fetchImpl:async(url,init)=>{
      expect(init?.method).not.toBe('POST')
      return jsonResponse(url.includes('/notifications?') ? {enabled:true,items:[
        {id:'one',title:'One',kind:'failed'}, {id:'two',title:'Two',kind:'succeeded'}]} : BOARD_FIXTURE)
    }})
    click(named(await render(),'结果与提醒'))
    click(named(await render(),'将当前通知标为已读'))
    expect([...sessionStorage.values()]).toEqual(['read','read'])
    expect(textOf(await render())).not.toContain('未读')
  })
  it('previews the draft interval and invalidates stale results without creating a task',async()=>{
    const posts: unknown[]=[]
    const render=await board({fetchImpl:async(url,init)=>{
      if(init?.method==='POST') {
        posts.push(JSON.parse(init.body as string))
        return jsonResponse({occurrences:[],warnings:['estimated_from_preview_time']})
      }
      return jsonResponse(url.includes('/status?') ? {storageAvailable:true,scheduleAvailable:true}:BOARD_FIXTURE)
    }})
    click(named(await render(),'新建任务'))
    const field=async(label:string)=>findAll(await render(),n=>n.type==='label'&&textOf(n).startsWith(label))[0]!
    change(findAll(await field('规则类型'),n=>n.type==='select')[0]!, 'every')
    change(findAll(await field('间隔单位'),n=>n.type==='select')[0]!, '3600')
    change(findAll(await field('间隔数值'),n=>n.type==='input')[0]!, '6')
    click(named(await render(),'预览下次时间'))
    expect(textOf(await render())).toContain('间隔从预览时刻')
    expect(posts).toEqual([{action:'preview-draft',session:'sess_active',count:3,timing:{kind:'every',everySeconds:21600}}])
    change(findAll(await field('间隔数值'),n=>n.type==='input')[0]!, '3')
    expect(textOf(await render())).not.toContain('间隔从预览时刻')
  })
  it('computes exact decimal intervals and rejects incomplete schedule fields before preview', async () => {
    const requests: Array<{ everySeconds: number }> = []
    const render = await board({ fetchImpl: async (url, init) => {
      if (init?.method === 'POST') {
        requests.push(JSON.parse(init.body as string).timing)
        return jsonResponse({ occurrences: [] })
      }
      return jsonResponse(url.includes('/status?') ? { storageAvailable: true, scheduleAvailable: true } : BOARD_FIXTURE)
    } })
    click(named(await render(), '新建任务'))
    async function fill(label: string, value: string) {
      const field = findAll(await render(), n => n.type === 'label' && textOf(n).startsWith(label))[0]!
      change(findAll(field, n => ['textarea','select','input'].includes(String(n.type)))[0]!, value)
    }
    async function preview() {
      click(named(await render(), '预览下次时间'))
      return textOf(await render())
    }
    await fill('规则类型','every')
    await fill('间隔单位','3600')
    for (const hours of ['1.1','0.14']) {
      await fill('间隔数值', hours)
      await preview()
    }
    expect(requests.map(r => r.everySeconds)).toEqual([3960, 504])
    await fill('间隔单位','60')
    for (const minutes of ['0.01','1.000000000000000001']) {
      await fill('间隔数值',minutes)
      expect(await preview()).toContain('精确到整秒')
    }
    for (const kind of ['daily','weekly','weekdays']) {
      await fill('规则类型',kind)
      await fill('小时','')
      expect(await preview()).toContain('小时')
      await fill('小时','0')
      await fill('分钟','1.5')
      expect(await preview()).toContain('分钟')
      await fill('分钟','0')
    }
    await fill('规则类型','weekly')
    await fill('时区','  ')
    expect(await preview()).toContain('请填写时区')
    await fill('时区','Asia/Shanghai')
    for (const kind of ['cron','rrule']) {
      await fill('规则类型',kind)
      expect(await preview()).toContain(kind === 'cron' ? '请填写 Cron' : '请填写 RRULE')
    }
    expect(requests).toHaveLength(2)
  })

  it('distinguishes empty schedules from a filtered view and restores next-run sorting', async () => {
    const queries: URLSearchParams[] = []
    const render = await board({ fetchImpl: async url => {
      queries.push(new URL(url, 'http://localhost').searchParams)
      return jsonResponse({ items: [] })
    } })
    click(named(await render(), '定时计划'))
    const page = await render()
    expect(textOf(page)).toContain('还没有定时计划')
    expect(named(page, '清除筛选')).toBeUndefined()
    change(findAll(page, n => n.props['aria-label'] === '按任务状态筛选')[0]!, 'paused')
    click(named(await render(), '清除筛选'))
    expect(textOf(await render())).toContain('还没有定时计划')
    expect(queries.at(-1)?.get('schedule')).toBe('any')
    expect(queries.at(-1)?.get('sort')).toBe('next')
  })

  it('preserves the collapsed state of a new unsaved step after moving it', async () => {
    const render = await board({ fetchImpl: async url => jsonResponse(url.includes('/status?') ? { storageAvailable: true } : BOARD_FIXTURE) })
    click(named(await render(), '新建任务'))
    click(named(await render(), '添加步骤'))
    const sections = async () => findAll(await render(), n => n.type === 'details' && textOf(n).includes('完成条件'))
    const first = (await sections())[0]!
    change(findAll(first, n => n.props['data-input'] === 'title-0')[0]!, '第一条')
    ;((await sections())[0]!.props.onToggle as Function)({ currentTarget: { open: false } })
    click(named((await sections())[1]!, '上移'))
    const moved = await sections()
    expect(textOf(moved[1]!)).toContain('第一条')
    expect(moved.map(n => n.props.open)).toEqual([true, false])
  })

  it('waits for composed tag input and blocks a pending bulk action', async () => {
    const tags: string[] = []
    const render = await board({ fetchImpl: async url => {
      const tag = new URL(url, 'http://localhost').searchParams.get('tag')
      if (tag) tags.push(tag)
      return jsonResponse(BOARD_FIXTURE)
    } })
    click(named(await render(), '选择已加载任务（1）'))
    const label = findAll(await render(), n => n.type === 'label' && textOf(n).trim() === '标签')[0]!
    const tag = findAll(label, n => n.type === 'input')[0]!
    ;(tag.props.onCompositionStart as Function)()
    change(tag,'ri')
    await render()
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(named(await render(),'执行批量操作')?.props.disabled).toBe(true)
    expect(tags).toEqual([])
    ;(tag.props.onCompositionEnd as Function)({currentTarget:{value:'日报'}})
    await render()
    await new Promise(resolve => setTimeout(resolve, 300))
    await render()
    expect(tags).toEqual(['日报'])
  })

  it('shows the settings group without its first option and uses balanced English fallback text', async () => {
    const form = createForm({ ...DEFAULTS, enableBoardNotifications: true })
    const en = mountClient(form, [ROW_ID], { language: 'en-US' })
    const { Component, options } = en.registrations[0]!
    const card = en.render(Component, { view: 'page', ...(options.inject as () => object)() })
    expect(textOf(card)).toContain('Board and notifications')
    const render = await board({language:'en-US', fetchImpl: async () => jsonResponse({ error: {} }, 500)})
    const text = textOf(await render())
    expect(text).toContain('Request failed (500)')
    expect(text).not.toContain('500）')
  })

  it('rejects missing or ambiguous wall clocks and accepts an explicit offset or valid date',async()=>{
    const posts: Array<{timing:{at:string}}> = []
    const render = await board({fetchImpl: async(url,init)=>{
      if(init?.method==='POST'){
        posts.push(JSON.parse(init.body as string))
        return jsonResponse({occurrences:[]})
      }
      return jsonResponse(url.includes('/status?')?{storageAvailable:true,scheduleAvailable:true}:BOARD_FIXTURE)
    }})
    click(named(await render(),'新建任务'))
    const control=async(label:string)=>findAll(findAll(await render(),n=>n.type==='label'&&textOf(n).startsWith(label))[0]!,
      n=>n.type==='input'||n.type==='select')[0]!
    change(await control('规则类型'),'at')
    change(await control('时区'),'America/Los_Angeles')
    for (const date of ['2027-03-14T02:30','2027-11-07T01:30']){
      change(await control('日期与时间'),date)
      click(named(await render(),'预览下次时间'))
      expect(textOf(await render())).toContain('夏令时')
      expect(posts).toHaveLength(0)
    }
    change(await control('日期与时间'),'2027-07-01T09:00')
    click(named(await render(),'预览下次时间'))
    await render()
    expect(posts[0]?.timing.at).toBe('2027-07-01T16:00:00.000Z')
    click(named(await render(),'手填带偏移的时间'))
    change(await control('时间及偏移量'),'2027-11-07T01:30:00-08:00')
    click(named(await render(),'预览下次时间'))
    await render()
    expect(posts[1]?.timing.at).toBe('2027-11-07T01:30:00-08:00')
  })

  it('keeps cached counts in their own session and only reformats recognized recurrences',async()=>{
    const props = {sessionId:'sess_first'}
    const rule='DTSTART;TZID=Asia/Shanghai:20261216T090000\nRRULE:FREQ=DAILY'
    const render = await board({fetchImpl:async url=>jsonResponse(url.includes('/overview?') ?
      {counts:{attention:url.includes('sess_first')?3:0}}:{items:[rule,rule+';INTERVAL=2'].map((rrule,i)=>({
        ...BOARD_FIXTURE.items[0],taskId:'tsk_'+i,trigger:'schedule',
        schedule:{timingKind:'daily',rule:{kind:'rrule',rrule},timing:rrule}
      }))})},props)
    const list=await render()
    expect(textOf(list)).toContain('每天 09:00 · Asia/Shanghai')
    expect(textOf(list)).toContain('FREQ=DAILY;INTERVAL=2')
    click(named(list,'概览'))
    const chip=async()=>findAll(await render(),n=>n.props.className==='dbte-chip')[0]!
    expect((await chip()).props['data-count']).toBe(3)
    props.sessionId='sess_second'
    expect((await chip()).props['data-count']).toBeUndefined()
  })
})

describe('Apple HIG UI polish and accessibility', () => {
  it('defines semantic light/dark tokens, accessibility media queries, and avoids external assets', () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID])
    const css = harness.styleText
    for (const token of ['--dbte-bg-grouped', '--dbte-bg-cell', '--dbte-accent-fill', '--dbte-accent-text', '--dbte-glass-bg']) {
      expect(css).toContain(token)
    }
    expect(css).toContain('prefers-reduced-motion:reduce')
    expect(css).toContain('prefers-reduced-transparency:reduce')
    expect(css).toContain('prefers-contrast:more')
    expect(css).toContain('-apple-system')
    expect(css).not.toContain('https://')
    expect(css).not.toContain('@import')
  })

  it('scopes backdrop-filter only to floating functional chrome and keeps content rows glass-free', () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID])
    const blocks = [...harness.styleText.matchAll(/([^{}]+)\{([^{}]+)\}/g)]
    const glassSelectors = blocks
      .filter(([, , body]) => body.includes('backdrop-filter') && !body.includes('backdrop-filter:none'))
      .map(([, selector]) => selector.trim())
    expect(glassSelectors.length).toBeGreaterThan(0)
    for (const selector of glassSelectors) {
      expect(selector).toMatch(/\.dbte-chip|\.dbte-board-header|\.dbte-sticky/)
      expect(selector).not.toMatch(/\.dbte-task-row|\.dbte-management-row|\.dbte-card \.dbte-field/)
    }
  })

  it('keeps white button labels legible on hover and disables transitions on clickable rows', () => {
    const css = mountClient(createForm(DEFAULTS), [ROW_ID]).styleText
    const colors = [...css.matchAll(/--dbte-accent-(?:fill|hover):#([0-9a-f]{6});/gi)]
    expect(colors.length).toBeGreaterThanOrEqual(4)
    for (const [, hex] of colors) {
      const rgb = hex!.match(/../g)!.map(channel => parseInt(channel, 16) / 255)
      const [r, g, b] = rgb.map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      expect(1.05 / (0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05)).toBeGreaterThanOrEqual(4.5)
    }
    expect(css).not.toContain('filter:brightness(1.07)')
    expect(css).toMatch(/prefers-reduced-motion:reduce\)\{[^{}]*\.dbte-row\[data-clickable="true"\][^{}]*\{transition:none/)
  })

  it('renders optional boolean settings as accessible pill switches', () => {
    const form = createForm({ ...DEFAULTS, autoDispatchEnabled: false, enableBoardNotifications: true })
    const harness = mountClient(form, [ROW_ID])
    const { Component, options } = harness.registrations[0]!
    const tree = harness.render(Component, { view: 'page', ...(options.inject as () => object)() })
    const switches = findAll(tree, (node) => node.type === 'input' && node.props.type === 'checkbox')
    expect(switches).toHaveLength(2)
    for (const toggle of switches) {
      expect(toggle.props.role).toBe('switch')
      expect(toggle.props.className).toBe('dbte-switch')
    }
  })

  it('renders structured overview metric tiles while keeping existing accessible text', async () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      language: 'en-US',
      fetchImpl: async (url) => {
        if (url.includes('/overview?')) {
          return jsonResponse({ counts: { attention: 2, running: 1, queued: 0, succeeded: 2, failed: 0, enabledTasks: 1, schedules: 0 } })
        }
        return jsonResponse({ items: [] })
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = () => settle(harness, Component, {})
    toggleBoard(await render(), true)
    const overviewBtn = findAll(await render(), (n) => n.type === 'button' && textOf(n) === 'Overview')[0]!
    ;(overviewBtn.props.onClick as () => void)()
    const view = await render()
    const succeeded = findAll(view, (n) => n.type === 'button' && n.props['data-metric'] === 'succeeded')[0]!
    expect(succeeded.props['data-positive']).toBe('true')
    expect(textOf(succeeded)).toBe('Succeeded today · 2')
    expect(findAll(succeeded, (n) => n.props.className === 'dbte-metric-label')).toHaveLength(1)
    expect(findAll(succeeded, (n) => n.props.className === 'dbte-metric-value')).toHaveLength(1)
    const queued = findAll(view, (n) => n.type === 'button' && n.props['data-metric'] === 'queued')[0]!
    expect(queued.props['data-positive']).toBe('false')
  })

  it('exposes progressbar semantics on the run progress bar', async () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: async (url) => {
        if (url.includes('/task?')) {
          return jsonResponse({
            task: { taskId: 'tsk_alpha', title: '每周巡检', status: 'active', revision: 1, steps: [] },
            schedule: null,
            runs: [{ runId: 'run_prog', taskId: 'tsk_alpha', status: 'running', progress: 40, startedAt: '2026-12-20T00:00:00Z' }],
          })
        }
        if (url.includes('/run?')) {
          return jsonResponse({ run: { runId: 'run_prog', taskId: 'tsk_alpha', status: 'running', progress: 40, startedAt: '2026-12-20T00:00:00Z' }, steps: [] })
        }
        return jsonResponse(BOARD_FIXTURE)
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = () => settle(harness, Component, {})
    toggleBoard(await render(), true)
    const row = findAll(await render(), (n) => n.props['data-clickable'] === 'true')[0]!
    ;(row.props.onClick as () => void)()
    const detail = await render()
    const runRow = findAll(detail, (n) => n.type === 'button' && textOf(n).includes('run_prog'))[0]!
    ;(runRow.props.onClick as () => void)()
    const runView = await render()
    const bars = findAll(runView, (n) => n.props.className === 'dbte-bar')
    expect(bars.length).toBeGreaterThan(0)
    expect(bars[0]!.props.role).toBe('progressbar')
    expect(bars[0]!.props['aria-label']).toMatch(/运行进度|Run progress/)
    expect(bars[0]!.props['aria-valuenow']).toBe(40)
    expect(bars[0]!.props['aria-valuemin']).toBe(0)
    expect(bars[0]!.props['aria-valuemax']).toBe(100)
  })
})

describe('P0+P1 user experience features', () => {
  it('REQ-01 probes overview summary=1 when visible and closed without expiring after 60s', async () => {
    const calls: string[] = []
    const form = createForm(DEFAULTS)
    const source = readFileSync(CLIENT_ENTRY, 'utf8')
    const { React, render } = createReact()
    let definition: { factory: (require: (id: string) => unknown) => { apply: (ctx: Record<string, unknown>) => void } } | undefined
    const windowStub = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      crypto: globalThis.crypto,
      location: { search: '', hash: '' },
      navigator: { language: 'zh-CN' },
      localStorage: { getItem: (k: string) => (k.endsWith(':session') ? 'sess_badge_001' : null), setItem: () => undefined },
      __ModuleLoader__: { load: (def: typeof definition) => { definition = def } },
    }
    const documentStub = {
      visibilityState: 'visible',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      baseURI: 'http://127.0.0.1:64574/',
      head: { appendChild: () => undefined },
      createElement: () => ({ setAttribute: () => undefined, remove: () => undefined, textContent: '' }),
    }
    const fetchStub = async (url: string) => {
      calls.push(url)
      return jsonResponse({ counts: { attention: 0, running: 2, queued: 0 }, hasActiveRuns: true, boardRefreshSeconds: 30 })
    }
    new Function('window', 'fetch', 'document', source)(windowStub, fetchStub, documentStub)
    const regs: Array<{ options: Record<string, unknown>; Component: (p: Record<string, unknown>) => TreeNode | null }> = []
    definition!.factory((id: string) => { if (id === 'react') return React; throw new Error(id) }).apply({
      effect: (fn: () => unknown) => { fn(); return () => undefined },
      inject: (_d: string[], cb: (s: Record<string, unknown>) => void) => cb({ effect: (fn: () => unknown) => fn(), configForms: { get: () => form, describe: () => ({ getSnapshot: () => ({ view: { namespaces: [] } }), ensure: () => undefined, subscribe: () => () => undefined }) }, slots: { inject: (_n: string, f: () => unknown) => f(), register: (o: Record<string, unknown>, c: (p: Record<string, unknown>) => TreeNode | null) => { regs.push({ options: o, Component: c }); return () => undefined } } }),
      slots: { inject: (_n: string, f: () => unknown) => f(), register: (o: Record<string, unknown>, c: (p: Record<string, unknown>) => TreeNode | null) => { regs.push({ options: o, Component: c }); return () => undefined } },
    })
    const Dock = regs.find(r => r.options.name === 'conversation.composer.dock')!.Component
    render(Dock, {})
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    const chip = findAll(render(Dock, {}), n => n.props.className === 'dbte-chip')[0]!
    expect(calls.some(u => u.includes('/overview?') && u.includes('summary=1'))).toBe(true)
    expect(chip.props['data-running']).toBe('true')
    expect(chip.props['data-count']).toBeUndefined()
  })

  it('REQ-02 prompts for runtimeInputs when starting a parameterized task and shows them in RunView', async () => {
    const posted: Array<Record<string, unknown>> = []
    const task = {
      ...BOARD_FIXTURE.items[0]!,
      taskId: 'tsk_param',
      title: '参数审查',
      inputs: [{ key: 'target', label: '目标分支', required: true, defaultValue: 'main' }],
    }
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/action')) {
          const body = JSON.parse((init as { body: string }).body)
          posted.push(body)
          return jsonResponse({ taskId: 'tsk_param', runId: 'run_param_1', status: 'queued', dispatch: { status: 'unavailable', manualPrompt: 'go' } })
        }
        if (url.includes('/run?')) {
          return jsonResponse({
            run: { runId: 'run_param_1', taskId: 'tsk_param', title: '参数审查', status: 'queued', awaitingAgent: true, progress: 0, requiredCompleted: 0, requiredTotal: 1, runtimeInputs: { target: 'feat/ui' }, dispatch: { status: 'unavailable', manualPrompt: 'go' } },
            steps: [],
          })
        }
        return jsonResponse({ items: [task], nextCursor: null })
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = () => settle(harness, Component, {})
    toggleBoard(await render(), true)
    const runBtn = findAll(await render(), n => n.type === 'button' && textOf(n) === '立即执行')[0]!
    ;(runBtn.props.onClick as () => void)()
    const prompt = await render()
    expect(textOf(prompt)).toContain('目标分支')
    expect(posted).toHaveLength(0)
    const input = findAll(prompt, n => n.type === 'input' && n.props.value === 'main')[0]!
    ;(input.props.onChange as (e: unknown) => void)({ target: { value: 'feat/ui' } })
    const form = findAll(await render(), n => n.type === 'form' && n.props['aria-label'] === '填写本次运行参数')[0]!
    await (form.props.onSubmit as (e: unknown) => Promise<void>)({ preventDefault() {} })
    const runView = await render()
    expect(posted[0]).toMatchObject({ action: 'start-run', runtimeInputs: { target: 'feat/ui' } })
    expect(textOf(runView)).toContain('target=feat/ui')
  })

  it('REQ-03 shows built-in templates on empty list and populates TaskForm draft', async () => {
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: async (url) => url.includes('/status?') ? jsonResponse({ storageAvailable: true, stepLimit: 10 }) : jsonResponse({ items: [], nextCursor: null }),
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = () => settle(harness, Component, {})
    toggleBoard(await render(), true)
    const empty = await render()
    const tplBtn = findAll(empty, n => n.type === 'button' && textOf(n).includes('PR 代码审查清单'))[0]!
    expect(tplBtn).toBeDefined()
    ;(tplBtn.props.onClick as () => void)()
    const form = await render()
    expect(findAll(form, n => n.type === 'input' && n.props.value === 'PR 代码审查清单')).toHaveLength(1)
  })

  it('REQ-04 exposes View task, Copy Markdown report, and Run again on terminal RunView', async () => {
    const copied: string[] = []
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      clipboard: async (t) => { copied.push(t) },
      fetchImpl: async (url) => {
        if (url.includes('/task?')) {
          return jsonResponse({
            task: { taskId: 'tsk_alpha', title: '每周巡检', status: 'active', revision: 2, steps: [] },
            schedule: null,
            health: { sampleCount: 2, terminalCount: 2, successRate: 0, avgExecutionMs: 5000, consecutiveFailures: 2 },
            runs: [{ runId: 'run_done', taskId: 'tsk_alpha', status: 'failed', progress: 0, requiredCompleted: 0, requiredTotal: 1, startedAt: '2026-12-20T00:00:00Z' }],
          })
        }
        if (url.includes('/run?')) {
          return jsonResponse({
            run: { runId: 'run_done', taskId: 'tsk_alpha', title: '每周巡检', status: 'failed', progress: 0, requiredCompleted: 0, requiredTotal: 1, startedAt: '2026-12-20T00:00:00Z', summary: '超时失败' },
            steps: [{ stepId: 's1', order: 1, title: '检查', status: 'failed', error: { message: 'boom' } }],
            artifacts: [{ kind: 'host_file', label: '日志', ref: 'out.log' }],
          })
        }
        return jsonResponse(BOARD_FIXTURE)
      },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = () => settle(harness, Component, {})
    toggleBoard(await render(), true)
    ;(findAll(await render(), n => n.props['data-clickable'] === 'true')[0]!.props.onClick as () => void)()
    const detail = await render()
    expect(findAll(detail, n => n.props['data-alert'] === 'true')).toHaveLength(1)
    ;(findAll(detail, n => n.type === 'button' && textOf(n).includes('run_done'))[0]!.props.onClick as () => void)()
    const runView = await render()
    expect(findAll(runView, n => n.type === 'button' && textOf(n) === '查看任务')).toHaveLength(1)
    expect(findAll(runView, n => n.type === 'button' && textOf(n) === '再次运行')).toHaveLength(1)
    ;(findAll(runView, n => n.type === 'button' && textOf(n) === '复制报告 (Markdown)')[0]!.props.onClick as () => void)()
    await render()
    expect(copied[0]).toContain('# 每周巡检')
    expect(copied[0]).toContain('out.log')
  })

  it('REQ-05 renders quick filter pills and clickable tag buttons outside task button', async () => {
    const queries: string[] = []
    const tagged = { ...BOARD_FIXTURE.items[0]!, tags: ['巡检'] }
    const harness = mountClient(createForm(DEFAULTS), [ROW_ID], {
      session: 'sess_alpha_0001',
      fetchImpl: async (url) => { queries.push(url); return jsonResponse({ items: [tagged], nextCursor: null }) },
    })
    const { Component } = registrationsFor(harness, 'conversation.composer.dock')[0]!
    const render = () => settle(harness, Component, {})
    toggleBoard(await render(), true)
    const list = await render()
    expect(findAll(list, n => n.props.className === 'dbte-pill-filter').length).toBeGreaterThanOrEqual(5)
    const tagBtn = findAll(list, n => n.type === 'button' && n.props.className === 'dbte-tag-btn')[0]!
    const rowBtn = findAll(list, n => n.type === 'button' && n.props.className === 'dbte-task-row')[0]!
    expect(descendantOf(tagBtn, rowBtn)).toBe(false)
    ;(tagBtn.props.onClick as () => void)()
    await render()
    expect(queries.at(-1)).toContain('tag=')
  })

  it('REQ-09 supports reverting unsaved config edits without writing and confirms reset-all', async () => {
    const form = createForm(DEFAULTS)
    const confirm = vi.fn(() => false)
    const harness = mountClient(form, [ROW_ID], { confirm })
    const { Component, options } = harness.registrations[0]!
    const render = () => harness.render(Component, { view: 'page', ...(options.inject as () => object)() })
    const input = findAll(render(), n => n.type === 'input')[0]!
    ;(input.props.onChange as (e: unknown) => void)({ target: { value: '42' } })
    const dirty = render()
    const undo = findAll(dirty, n => n.type === 'button' && textOf(n) === '撤销修改')[0]!
    ;(undo.props.onClick as () => void)()
    expect(findAll(render(), n => n.type === 'input')[0]!.props.value).toBe('100')
    expect(form.calls).toHaveLength(0)
    const resetAll = findAll(render(), n => n.type === 'button' && textOf(n) === '全部恢复默认')[0]!
    ;(resetAll.props.onClick as () => void)()
    expect(confirm).toHaveBeenCalledOnce()
    expect(form.calls).toHaveLength(0)
  })
})
