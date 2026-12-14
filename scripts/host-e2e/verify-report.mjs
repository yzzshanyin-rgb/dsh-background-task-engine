import { compareTimes, parseInstant, occurrenceIdentity } from '../../dist/utils/occurrence.js'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'

const version = z.string().regex(/^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/)
const instant = z.iso.datetime({ offset: true }).refine(value => !!parseInstant(value))
const identifier = z.string().regex(/^[A-Za-z0-9_-]{4,100}$/)
const completed = z.strictObject({
  runId: identifier,
  claimedAt: instant,
  finishedAt: instant,
  status: z.literal('succeeded'),
  steps: z.array(z.strictObject({
    stepId: identifier, startedAt: instant, finishedAt: instant, status: z.literal('completed'),
  })).min(1).max(10),
})
const occurrence = completed.extend({
  scheduleId: identifier, occurrenceKey: instant, deliveredAt: instant, receivedAt: instant,
  replayRunId: identifier, deduplicated: z.literal(true), extraExecutions: z.literal(0),
})
const schema = z.strictObject({
  version,
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  dshVersion: version,
  nodeVersion: version,
  verifiedAt: instant,
  profile: z.literal('isolated'),
  execution: z.literal('model-agent'),
  manual: completed,
  occurrences: z.array(occurrence).min(20).max(100),
  paused: z.strictObject({ scheduleId: identifier, expectedAt: instant, checkedAt: instant, deliveries: z.literal(0) }),
  agentUnavailable: z.strictObject({
    scheduleId: identifier, checkedAt: instant,
    stage: z.enum(['unknown', 'unclaimed']), finishedAt: z.null(),
  }),
  restart: z.strictObject({ stoppedAt: instant, restartedAt: instant, runId: identifier }),
  timeZone: z.strictObject({ name: z.string().min(1).max(64), expectedAt: instant, runId: identifier }),
})

function ordered(...times) {
  return times.every((time, index) => index === 0 || compareTimes(times[index - 1], time) <= 0)
}

export function verifyReport(value, { expectedVersion, commit }) {
  const checked = schema.safeParse(value)
  if (!checked.success) throw new Error('宿主验收字段缺失或无效: ' + checked.error.issues.slice(0, 8).map(issue => issue.path.join('.')).join(', '))
  const report = checked.data
  if (report.commit !== commit || report.version.replace(/^v/, '') !== expectedVersion) {
    throw new Error('宿主验收结果与当前提交或包版本不一致')
  }
  const runIds = new Set()
  const triggerKeys = new Set()
  for (const run of [report.manual, ...report.occurrences]) {
    if (runIds.has(run.runId)) throw new Error('验收记录包含重复运行')
    runIds.add(run.runId)
    let previous = run.claimedAt
    const stepIds = new Set()
    for (const step of run.steps) {
      if (stepIds.has(step.stepId) || !ordered(previous, step.startedAt, step.finishedAt, run.finishedAt)) {
        throw new Error('步骤的回执顺序或时间不一致')
      }
      stepIds.add(step.stepId)
      previous = step.finishedAt
    }
    if (!ordered(run.finishedAt, report.verifiedAt)) throw new Error('验收时间早于终态')
    if ('scheduleId' in run) {
      const key = occurrenceIdentity('report','report',run.scheduleId,run.occurrenceKey)
      if (triggerKeys.has(key) || run.replayRunId !== run.runId
        || !ordered(run.occurrenceKey, run.receivedAt, run.claimedAt)
        || !ordered(run.occurrenceKey, run.deliveredAt, report.verifiedAt)) {
        throw new Error('定时投递、认领或去重证据不一致')
      }
      triggerKeys.add(key)
    }
  }
  if (!ordered(report.paused.expectedAt, report.paused.checkedAt, report.verifiedAt)
    || !ordered(report.agentUnavailable.checkedAt, report.verifiedAt)) throw new Error('异常场景记录时间不一致')
  const afterRestart = report.occurrences.find(run => run.runId === report.restart.runId)
  if (!afterRestart || !ordered(report.restart.stoppedAt, report.restart.restartedAt, afterRestart.deliveredAt)) {
    throw new Error('缺少重启后的实际投递证据')
  }
  const zoned = report.occurrences.find(run => run.runId === report.timeZone.runId)
  new Intl.DateTimeFormat('en', { timeZone: report.timeZone.name })
  if (!zoned || compareTimes(zoned.occurrenceKey, report.timeZone.expectedAt) !== 0) {
    throw new Error('时区场景缺少与计划时间一致的实际投递')
  }
  return { version: expectedVersion, commit, dshVersion: report.dshVersion,
    nodeVersion: report.nodeVersion, realOccurrences: triggerKeys.size }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [file, commit] = process.argv.slice(2)
    const evidence = file === '-' ? process.env.DSH_HOST_E2E_REPORT : file && readFileSync(file, 'utf8')
    if (!evidence || !commit) throw new Error('Usage: verify-report.mjs <report.json|-> <git commit>')
    const { version: expectedVersion } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url)))
    console.log(JSON.stringify(verifyReport(JSON.parse(evidence), { expectedVersion, commit })))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
