/**
 * Stable error codes, error payloads and message sanitisation.
 *
 * The 13 codes below are the PRD (chapter 6.5) contract. Two additional codes
 * cover cases the PRD table does not name but that must never be reported as a
 * misleading PRD code:
 *   - TASK_INVALID_ARGUMENTS: a tool argument failed schema/limit validation.
 *   - TASK_INTERNAL_ERROR:    an unexpected runtime failure (bug / IO).
 * They are documented in README.md and docs/API-COMPATIBILITY-AUDIT.md.
 */

export type TaskErrorCode =
  | 'TASK_NOT_FOUND'
  | 'TASK_ALREADY_RUNNING'
  | 'TASK_REVISION_CONFLICT'
  | 'TASK_REQUEST_CONFLICT'
  | 'TASK_RATE_LIMITED'
  | 'TASK_LIVENESS_CHANGED'
  | 'TASK_LIVENESS_UNVERIFIED'
  | 'TASK_INVALID_STEPS'
  | 'TASK_RUN_NOT_FOUND'
  | 'TASK_RUN_ALREADY_FINISHED'
  | 'TASK_STEP_ORDER_INVALID'
  | 'TASK_PERMISSION_DENIED'
  | 'TASK_SCHEDULE_UNAVAILABLE'
  | 'TASK_SCHEDULE_FAILED'
  | 'TASK_STORAGE_ERROR'
  | 'TASK_RUN_INTERRUPTED'
  | 'TASK_MAX_CONCURRENCY'
  | 'TASK_INVALID_ARGUMENTS'
  | 'TASK_INTERNAL_ERROR'

export const TASK_ERROR_CODES: readonly TaskErrorCode[] = [
  'TASK_NOT_FOUND',
  'TASK_ALREADY_RUNNING',
  'TASK_REVISION_CONFLICT',
  'TASK_REQUEST_CONFLICT',
  'TASK_RATE_LIMITED',
  'TASK_LIVENESS_CHANGED',
  'TASK_LIVENESS_UNVERIFIED',
  'TASK_INVALID_STEPS',
  'TASK_RUN_NOT_FOUND',
  'TASK_RUN_ALREADY_FINISHED',
  'TASK_STEP_ORDER_INVALID',
  'TASK_PERMISSION_DENIED',
  'TASK_SCHEDULE_UNAVAILABLE',
  'TASK_SCHEDULE_FAILED',
  'TASK_STORAGE_ERROR',
  'TASK_RUN_INTERRUPTED',
  'TASK_MAX_CONCURRENCY',
  'TASK_INVALID_ARGUMENTS',
  'TASK_INTERNAL_ERROR',
]

/** Codes callers may safely retry with the same arguments. */
const RETRYABLE = new Set<TaskErrorCode>([
  'TASK_ALREADY_RUNNING',
  'TASK_REVISION_CONFLICT',
  'TASK_MAX_CONCURRENCY',
  'TASK_RATE_LIMITED',
  'TASK_SCHEDULE_FAILED',
  'TASK_STORAGE_ERROR',
])

export interface TaskErrorPayload {
  code: TaskErrorCode
  message: string
  retryable: boolean
  relatedRunId?: string
}

export class TaskEngineError extends Error {
  readonly code: TaskErrorCode
  readonly retryable: boolean
  readonly relatedRunId?: string
  readonly details?: Record<string, unknown>

  constructor(
    code: TaskErrorCode,
    message: string,
    options: { retryable?: boolean; relatedRunId?: string; details?: Record<string, unknown> } = {},
  ) {
    super(sanitizeMessage(message))
    this.name = 'TaskEngineError'
    this.code = code
    this.retryable = options.retryable ?? RETRYABLE.has(code)
    if (options.relatedRunId !== undefined) this.relatedRunId = options.relatedRunId
    if (options.details !== undefined) this.details = options.details
  }
}

/**
 * Remove host paths, stack frames and credentials from any message that may
 * reach the model (PRD 10.3 / 12.3: errors must not leak paths, stacks or
 * other Sessions' data).
 */
export function sanitizeMessage(input: string, maxLength = 800): string {
  let text = String(input ?? '')
  // Drop stack frames entirely.
  text = text
    .split('\n')
    .filter((line) => !/^\s+at\s/.test(line))
    .join(' ')
  text = text.replace(/\b(Bearer|Basic)[ \t]+[A-Za-z0-9_.+=/-]{12,}/gi, '[redacted]')
  text = text.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|execution[_-]?token|token|secret|password|authorization)\b["']?(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|\S+)/gi,
    (_match, key: string) => `${key}: [redacted]`,
  )
  text = text.replace(/\bexec_[A-Za-z0-9_-]+_\d+_[a-f0-9]{32}\b/gi, '[redacted]')
  const posixRoot = String.raw`/(?:Users|home|Applications|private|var|opt|usr|tmp|srv|root|System|nix|mnt|etc|run|Volumes)/`
  const driveRoot = String.raw`[A-Za-z]:\\`
  const absoluteRoot = `(?:${posixRoot}|${driveRoot})`
  // Quotes delimit full paths. For bare paths, consume spaces within directory
  // names while keeping the text after the last path component.
  const quoted = new RegExp('(["\'])' + absoluteRoot + '.*?\\1', 'g')
  const barePath = new RegExp(absoluteRoot + String.raw`(?:[^\n"'\/\\<>|:()]*[/\\])*[^\s"'<>|:()]*`, 'g')
  text = text.replace(quoted, '<path>').replace(barePath, '<path>')
  text = text.replace(/\s+/g, ' ').trim()
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…`
  return text
}

/** Normalise any thrown value into the plugin's uniform error payload. */
export function toErrorPayload(error: unknown): TaskErrorPayload {
  if (error instanceof TaskEngineError) {
    const payload: TaskErrorPayload = {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    }
    if (error.relatedRunId !== undefined) payload.relatedRunId = error.relatedRunId
    return payload
  }
  const message = error instanceof Error ? error.message : String(error)
  const isMissingKey = /missing-key/.test(message)
  if (isMissingKey) {
    return { code: 'TASK_NOT_FOUND', message: '记录不存在或已被清理', retryable: false }
  }
  return {
    code: 'TASK_INTERNAL_ERROR',
    message: sanitizeMessage(message || '未知错误'),
    retryable: false,
  }
}

export function invalidArguments(message: string): TaskEngineError {
  return new TaskEngineError('TASK_INVALID_ARGUMENTS', message)
}
