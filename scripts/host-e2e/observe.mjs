import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  url: { type: 'string' }, session: { type: 'string' }, task: { type: 'string' }, run: { type: 'string' },
} })
if (!values.url) throw new Error('请用 --url 指定隔离宿主的回环 URL')
const base = new URL(values.url)
if (!['http:', 'https:'].includes(base.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname)
  || base.username || base.password || base.search || base.hash || !values.session) {
  throw new Error('指定隔离宿主的回环 URL 和测试 Session，URL 不包含任何凭证')
}

async function read(route, fields) {
  const url = new URL('/dsh-background-task/api/' + route, base)
  url.search = new URLSearchParams({ session: values.session, ...fields })
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error('宿主检查失败 ' + response.status)
  return response.json()
}
const status = await read('status')
const result = { observedAt: new Date().toISOString(), storageAvailable: status.storageAvailable,
  scheduleAvailable: status.scheduleAvailable, integrityStatus: status.integrityStatus, run: null, schedule: null }
if (values.task) {
  const { schedule } = await read('task', { taskId: values.task })
  if (schedule) result.schedule = {
    scheduleId: schedule.scheduleId, hostStatus: schedule.hostStatus,
    expectedAt: schedule.nextRunAt, expectedSource: schedule.nextRunSource, latestScheduledRun: schedule.latestScheduledRun,
  }
}
if (values.run) {
  const { run, steps } = await read('run', { runId: values.run })
  result.run = {
    runId: run.runId, status: run.status, triggerType: run.triggerType, startedAt: run.startedAt, finishedAt: run.finishedAt,
    steps: steps.map(({ stepId, status, startedAt, finishedAt }) => ({ stepId, status, startedAt, finishedAt })),
  }
}
console.log(JSON.stringify(result, null, 2))
