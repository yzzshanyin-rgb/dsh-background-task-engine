/**
 * Configuration schema (PRD 4.4 / FR-012).
 *
 * Exported as `Config` so the DSH loader validates profile config before the
 * plugin is applied, and so the Plugins page can render an editable card.
 *
 * ## Why every field is volatile
 *
 * `dsh-settings` only serves a configuration namespace whose schema exposes at
 * least one volatile field (`volatileForm(schema)` returns `undefined` for a
 * schema made only of ordinary fields), and the Plugins page only draws a form
 * for a *served* namespace. A schema of plain fields therefore has no settings
 * UI at all.
 *
 * Volatile also decides what survives a save: the page writes the whole config
 * object back, built from the (volatile-only) form schema. Any ordinary field
 * would be dropped from that object and disappear from the profile on the first
 * save from the UI. Making every field volatile is what keeps the card and the
 * profile config in agreement.
 *
 * Volatile fields arrive at `apply()` as stable references (`{ get() }`) that
 * the host updates in place, so the engine reads the *current* value on every
 * use instead of a value frozen at mount. {@link ConfigRef} keeps the plugin
 * independent of the host's own reference type.
 */

import Schema from '@deepseek-ai/schemastery'

/** A live configuration reference; the value it returns may change in place. */
export interface ConfigRef<T> {
  /** @returns the current value */
  get(): T
}

/** Engine settings as the plugin consumes them: one live reference per field. */
export interface EngineConfig {
  maxTasksPerOwner: ConfigRef<number>
  maxStepsPerTask: ConfigRef<number>
  maxActiveRunsPerOwner: ConfigRef<number>
  maxParallelRunsPerTask: ConfigRef<number>
  defaultTimeoutMinutes: ConfigRef<number>
  staleRunAfterMinutes: ConfigRef<number>
  historyRetentionDays: ConfigRef<number>
  maxSummaryChars: ConfigRef<number>
  boardRefreshSeconds: ConfigRef<number>
  healthScanIntervalSeconds: ConfigRef<number>
  autoDispatchEnabled: ConfigRef<boolean>
  enableBoardNotifications: ConfigRef<boolean>
}

export type EngineConfigValues = { [K in keyof EngineConfig]: ReturnType<EngineConfig[K]['get']> }

export const CONFIG_LIMITS = {
  maxTasksPerOwner: { min: 1, max: 1000, default: 100 },
  maxStepsPerTask: { min: 1, max: 10, default: 10 },
  maxActiveRunsPerOwner: { min: 1, max: 20, default: 3 },
  maxParallelRunsPerTask: { min: 1, max: 1, default: 1 },
  defaultTimeoutMinutes: { min: 1, max: 1440, default: 60 },
  staleRunAfterMinutes: { min: 1, max: 1440, default: 30 },
  historyRetentionDays: { min: 1, max: 3650, default: 90 },
  maxSummaryChars: { min: 100, max: 10000, default: 2000 },
  healthScanIntervalSeconds: { min: 15, max: 300, default: 30 },
  boardRefreshSeconds: { min: 3, max: 60, default: 5 },
} as const

/** Every configuration key, in declaration order. */
const NUMERIC_KEYS = Object.keys(CONFIG_LIMITS) as (keyof typeof CONFIG_LIMITS)[]
export const BOOLEAN_DEFAULTS = { autoDispatchEnabled: false, enableBoardNotifications: true }
const BOOLEAN_KEYS = Object.keys(BOOLEAN_DEFAULTS) as (keyof typeof BOOLEAN_DEFAULTS)[]
export const CONFIG_KEYS = [...NUMERIC_KEYS, ...BOOLEAN_KEYS]

/**
 * A field the Plugins page may edit.
 *
 * `.volatile()` is the schemastery spelling of "hand this field back as a
 * live reference"; it is what makes the namespace served by `dsh-settings`.
 */
function editable(schema: Schema) {
  return schema.volatile()
}

export const Config = Schema.object({
  maxTasksPerOwner: editable(
    Schema.number()
      .min(CONFIG_LIMITS.maxTasksPerOwner.min)
      .max(CONFIG_LIMITS.maxTasksPerOwner.max)
      .default(CONFIG_LIMITS.maxTasksPerOwner.default)
      .description('每个 Session 允许保留的未归档任务上限（1–1000）。'),
  ),
  maxStepsPerTask: editable(
    Schema.number()
      .min(CONFIG_LIMITS.maxStepsPerTask.min)
      .max(CONFIG_LIMITS.maxStepsPerTask.max)
      .default(CONFIG_LIMITS.maxStepsPerTask.default)
      .description('单个任务的步骤上限，V1.0 固定为线性 1–10 步。'),
  ),
  maxActiveRunsPerOwner: editable(
    Schema.number()
      .min(CONFIG_LIMITS.maxActiveRunsPerOwner.min)
      .max(CONFIG_LIMITS.maxActiveRunsPerOwner.max)
      .default(CONFIG_LIMITS.maxActiveRunsPerOwner.default)
      .description('每个 Session 的排队运行和执行中运行各自的数量上限（1–20）。'),
  ),
  maxParallelRunsPerTask: editable(
    Schema.number()
      .min(CONFIG_LIMITS.maxParallelRunsPerTask.min)
      .max(CONFIG_LIMITS.maxParallelRunsPerTask.max)
      .default(CONFIG_LIMITS.maxParallelRunsPerTask.default)
      .description('同一任务允许的并行运行数，V1.0 固定为 1。'),
  ),
  defaultTimeoutMinutes: editable(
    Schema.number()
      .min(CONFIG_LIMITS.defaultTimeoutMinutes.min)
      .max(CONFIG_LIMITS.defaultTimeoutMinutes.max)
      .default(CONFIG_LIMITS.defaultTimeoutMinutes.default)
      .description('运行默认超时（分钟）；超时只标记待核验，不自动重启。'),
  ),
  staleRunAfterMinutes: editable(
    Schema.number()
      .min(CONFIG_LIMITS.staleRunAfterMinutes.min)
      .max(CONFIG_LIMITS.staleRunAfterMinutes.max)
      .default(CONFIG_LIMITS.staleRunAfterMinutes.default)
      .description('执行中运行多久没有活动后标为疑似失联并等待核验（分钟）。'),
  ),
  historyRetentionDays: editable(
    Schema.number()
      .min(CONFIG_LIMITS.historyRetentionDays.min)
      .max(CONFIG_LIMITS.historyRetentionDays.max)
      .default(CONFIG_LIMITS.historyRetentionDays.default)
      .description('终态运行记录保留天数（默认 90）。首次升级为已有规则建立保护下界。缩短保留期将立即收紧新投递的接受范围。下次清理会按批删除旧记录；已写入的保护下界不会因调大天数而回退。 Existing schedules receive an initial replay floor on upgrade. Shorter retention immediately narrows acceptance. Cleanup permanently protects expired occurrences even if retention increases.'),
  ),
  maxSummaryChars: editable(
    Schema.number()
      .min(CONFIG_LIMITS.maxSummaryChars.min)
      .max(CONFIG_LIMITS.maxSummaryChars.max)
      .default(CONFIG_LIMITS.maxSummaryChars.default)
      .description('运行/步骤摘要最大字符数（默认 2000），超长截断。'),
  ),
  healthScanIntervalSeconds: editable(Schema.number().min(CONFIG_LIMITS.healthScanIntervalSeconds.min)
    .max(CONFIG_LIMITS.healthScanIntervalSeconds.max).default(CONFIG_LIMITS.healthScanIntervalSeconds.default)
    .description('机会式健康扫描的最小间隔（秒）。')),
  boardRefreshSeconds: editable(Schema.number().min(CONFIG_LIMITS.boardRefreshSeconds.min)
    .max(CONFIG_LIMITS.boardRefreshSeconds.max).default(CONFIG_LIMITS.boardRefreshSeconds.default)
    .description('任务看板活跃刷新间隔（秒）。')),
  autoDispatchEnabled: editable(Schema.boolean().default(BOOLEAN_DEFAULTS.autoDispatchEnabled)
    .description('仅在宿主提供可验证、授权的投递适配器时开启自动投递。')),
  enableBoardNotifications: editable(Schema.boolean().default(BOOLEAN_DEFAULTS.enableBoardNotifications)
    .description('在任务看板显示运行结果和异常提醒。')),
}).description('dsh-background-task-engine 配置（所有数值均有下界/上界校验）。')

export const DEFAULT_CONFIG: EngineConfigValues = {
  maxTasksPerOwner: CONFIG_LIMITS.maxTasksPerOwner.default,
  maxStepsPerTask: CONFIG_LIMITS.maxStepsPerTask.default,
  maxActiveRunsPerOwner: CONFIG_LIMITS.maxActiveRunsPerOwner.default,
  maxParallelRunsPerTask: CONFIG_LIMITS.maxParallelRunsPerTask.default,
  defaultTimeoutMinutes: CONFIG_LIMITS.defaultTimeoutMinutes.default,
  staleRunAfterMinutes: CONFIG_LIMITS.staleRunAfterMinutes.default,
  historyRetentionDays: CONFIG_LIMITS.historyRetentionDays.default,
  maxSummaryChars: CONFIG_LIMITS.maxSummaryChars.default,
  boardRefreshSeconds: CONFIG_LIMITS.boardRefreshSeconds.default,
  healthScanIntervalSeconds: CONFIG_LIMITS.healthScanIntervalSeconds.default,
  ...BOOLEAN_DEFAULTS,
}

/** Read a field that may be a live reference or a plain value. */
function unwrap(source: unknown): unknown {
  if (source !== null && typeof source === 'object' && typeof (source as ConfigRef<unknown>).get === 'function') {
    return (source as ConfigRef<unknown>).get()
  }
  return source
}

/**
 * Coerce one field to a validated integer.
 *
 * `strict` is the load-time pass: an out-of-range profile value must fail the
 * plugin load instead of being silently clamped (PRD FR-012). The non-strict
 * pass runs on every read, where a value can only be wrong if the profile was
 * edited by hand after load — then the default is safer than throwing inside a
 * tool call.
 */
function coerce(source: unknown, key: keyof typeof CONFIG_LIMITS, strict: boolean): number {
  const limits = CONFIG_LIMITS[key]
  const raw = unwrap(source)
  if (raw === undefined || raw === null) return limits.default
  const value = typeof raw === 'string' ? Number(raw) : raw
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    if (strict) throw new Error(`配置项 ${key} 必须是整数，收到 ${JSON.stringify(raw)}`)
    return limits.default
  }
  if (value < limits.min || value > limits.max) {
    if (strict) throw new Error(`配置项 ${key} 超出允许范围 ${limits.min}–${limits.max}，收到 ${value}`)
    return limits.default
  }
  return value
}

/**
 * Validate a raw config object and return one live reference per field.
 *
 * Throws (naming the key and the allowed range) instead of clamping, so a
 * misconfigured profile fails loudly.
 */
export function resolveConfig(raw?: unknown): EngineConfig {
  if (raw === undefined || raw === null) return configRefs()
  if (typeof raw !== 'object') throw new Error('配置必须是对象')
  const source = raw as Record<string, unknown>
  const config = {} as EngineConfig
  for (const key of NUMERIC_KEYS) {
    const field = source[key]
    coerce(field, key, true)
    config[key] = { get: () => coerce(field, key, false) }
  }
  for (const key of BOOLEAN_KEYS) {
    const field = source[key]
    const read = (strict: boolean) => {
      const raw = unwrap(field)
      if (typeof raw === 'boolean') return raw
      if (strict && raw !== undefined && raw !== null) throw new Error(`配置项 ${key} 必须是布尔值`)
      return BOOLEAN_DEFAULTS[key]
    }
    read(true)
    config[key] = { get: () => read(false) }
  }
  return config
}

/** Build validated references over static values. */
export function configRefs(values: Partial<EngineConfigValues> = {}): EngineConfig {
  return resolveConfig(values)
}

/** Snapshot every field as a plain object (diagnostics, logs, tests). */
export function configValues(config: EngineConfig): EngineConfigValues {
  const values = {} as EngineConfigValues
  for (const key of NUMERIC_KEYS) values[key] = config[key].get()
  for (const key of BOOLEAN_KEYS) values[key] = config[key].get()
  return values
}
