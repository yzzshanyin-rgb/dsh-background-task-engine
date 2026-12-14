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

const PROSE_AFTER_PATH = /^(?:to|from|into|after|before|when|while|with|without|at|in|on|by|for|of|and|or|as|is|was|are|were|not|no|see|via|per|vs|failed|error|attempt|read|write|copy|move|delete|open|close|during|because|instead|expected|got|found|missing|cannot|could|unable)\b/i
const FILE_EXT = /\.[A-Za-z]{2,6}$/

/**
 * Redact bare absolute paths while allowing spaces inside directory names
 * (e.g. `Application Support/`), without swallowing prose up to later slashes
 * (`1/3`) or subsequent paths (`to /tmp/b.json`).
 */
function redactBarePaths(text: string): string {
  const rootPattern = /\/(?:Users|home|Applications|private|var|opt|usr|tmp|srv|root|System|nix|mnt|etc|run|Volumes)\/|\b[A-Za-z]:\\/g
  const isStop = (ch: string) => /\s|["'`<>|:(),;!?]/.test(ch)
  let out = ''
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = rootPattern.exec(text)) !== null) {
    const start = match.index
    if (start < cursor) continue
    const sep = match[0].endsWith('\\') ? '\\' : '/'
    let end = start + match[0].length
    while (end < text.length) {
      let segmentStart = end
      while (end < text.length && !isStop(text[end]!)) {
        if (text[end] === sep) segmentStart = end + 1
        end += 1
      }
      if (text[end] !== ' ') break
      const prevWord = text.slice(segmentStart, end)
      if (FILE_EXT.test(prevWord)) break
      const nextSep = text.indexOf(sep, end + 1)
      if (nextSep === -1) break
      const bridge = text.slice(end + 1, nextSep)
      if (
        bridge.length === 0
        || bridge.length > 64
        || /\s$/.test(bridge)
        || /["'`<>|:(),;!?=\\/]/.test(bridge)
        || bridge.split(' ').length > 3
        || PROSE_AFTER_PATH.test(bridge)
      ) break
      const tailAfterSep = text.slice(nextSep + 1)
      if (/^\d+$/.test(bridge.split(' ').at(-1) ?? '') && /^\d+(?=$|[\s.,;!?)\]])/.test(tailAfterSep)) break
      if (nextSep + 1 < text.length && /\s/.test(text[nextSep + 1]!)) break
      end = nextSep + 1
    }
    out += text.slice(cursor, start) + '<path>'
    cursor = end
    rootPattern.lastIndex = end
  }
  return out + text.slice(cursor)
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
  text = text.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|execution[_-]?token|token|secret|password|authorization)\b["']?(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|(?:(?:Bearer|Basic)[ \t]+)?\S+)/gi,
    (_match, key: string) => `${key}: [redacted]`,
  )
  text = text.replace(/\b(Bearer|Basic)[ \t]+[A-Za-z0-9_.+=/-]{12,}/gi, '[redacted]')
  text = text.replace(/\bexec_[A-Za-z0-9_-]+_\d+_[a-f0-9]{32}\b/gi, '[redacted]')
  const posixRoot = String.raw`/(?:Users|home|Applications|private|var|opt|usr|tmp|srv|root|System|nix|mnt|etc|run|Volumes)/`
  const driveRoot = String.raw`\b[A-Za-z]:\\`
  const absoluteRoot = `(?:${posixRoot}|${driveRoot})`
  // Quotes delimit full paths; bare paths use the bounded directory scanner.
  const doubleQuoted = new RegExp('"' + absoluteRoot + '[^"\\n]*"', 'g')
  const singleQuoted = new RegExp("'" + absoluteRoot + "[^'\\n]*'", 'g')
  const backtickQuoted = new RegExp('`' + absoluteRoot + '[^`\\n]*`', 'g')
  text = redactBarePaths(
    text.replace(doubleQuoted, '<path>').replace(singleQuoted, '<path>').replace(backtickQuoted, '<path>'),
  )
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
