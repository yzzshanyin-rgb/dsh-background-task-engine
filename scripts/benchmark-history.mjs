// Run after npm run build. The benchmark uses only an isolated in-memory dataset.
import { performance } from 'node:perf_hooks'
import { configRefs } from '../dist/config.js'
import { TABLES, runIndexKey, stepKey } from '../dist/domain/records.js'
import { RunService } from '../dist/services/run-service.js'
import { TaskService } from '../dist/services/task-service.js'
import { Repository } from '../dist/storage/repository.js'

const sessionId = 'benchmark-session'
const taskCount = 20
const stepsPerRun = 3
const samples = 100
const warmups = 15
const pageSize = 20
const now = new Date('2026-11-30T00:00:00.000Z')
const stepDefinitions = Array.from({ length: stepsPerRun }, (_, index) => ({ stepId: 'stp_' + (index + 1) }))

function measure(query) {
  for (let index = 0; index < warmups; index += 1) query()
  const elapsed = Array.from({ length: samples }, () => {
    const start = performance.now()
    query()
    return performance.now() - start
  }).sort((a, b) => a - b)
  return { p50Ms: +elapsed[49].toFixed(3), p95Ms: +elapsed[94].toFixed(3) }
}

function benchmark(runCount) {
  global.gc?.()
  const heapBefore = process.memoryUsage().heapUsed
  const tables = new Map(Object.values(TABLES).map((name) => [name, new Map()]))
  const repo = new Repository({ table: (name) => tables.get(name) }, () => now)
  const config = configRefs()
  // These read paths do not use the audit, Schedule or journal services.
  const tasks = new TaskService(repo, config)
  const runs = new RunService(repo, config, undefined, () => now)
  for (let index = 0; index < taskCount; index += 1) {
    const taskId = `tsk_${index}`
    tables.get(TABLES.tasks).set(taskId, {
      taskId, ownerSessionId: sessionId, title: `Benchmark ${index}`,
      status: 'active', revision: 1, steps: [], updatedAt: now.toISOString(),
    })
  }
  for (let index = 0; index < runCount; index += 1) {
    // Put half the runs under a single busy task, the rest across 19 tasks.
    const taskId = `tsk_${index % 2 === 0 ? 0 : (index % 19) + 1}`
    const runId = `run_${index}`
    const startedAt = new Date(now.getTime() - index * 60_000).toISOString()
    const status = index % 3 === 0 ? 'failed' : 'succeeded'
    tables.get(TABLES.runs).set(runId, {
      runId, taskId, taskOwnerSessionId: sessionId, status, startedAt, updatedAt: startedAt,
      templateSnapshot: { title: taskId, steps: stepDefinitions },
      taskRevision: 1, triggerType: 'manual', progress: 100,
      requiredCompleted: 3, requiredTotal: 3,
    })
    tables.get(TABLES.runIndex).set(runIndexKey(taskId, startedAt, runId), {
      runId, taskId, ownerSessionId: sessionId, status, startedAt,
    })
    for (let order = 1; order <= stepsPerRun; order += 1) {
      const stepId = `stp_${order}`
      tables.get(TABLES.steps).set(stepKey(runId, stepId), {
        runId, taskId, stepId, order, title: `Step ${order}`, status: 'completed', required: true,
      })
    }
  }
  global.gc?.()
  const datasetHeapMiB = +((process.memoryUsage().heapUsed - heapBefore) / 1024 ** 2).toFixed(2)
  const history = { sessionId, taskId: 'tsk_0', status: 'succeeded', limit: pageSize }
  const cursor = runs.history(history).nextCursor
  return {
    tasks: taskCount, runs: runCount, steps: runCount * stepsPerRun, datasetHeapMiB,
    taskList: measure(() => tasks.list({ sessionId }, true)),
    attentionPage: measure(() => runs.attentionPage(sessionId, pageSize)),
    filteredHistoryFirstPage: measure(() => runs.history(history)),
    filteredHistorySecondPage: cursor ? measure(() => runs.history({ ...history, cursor })) : null,
    runSteps: measure(() => repo.listSteps('run_0')),
  }
}

console.log(JSON.stringify({
  runtime: process.version, platform: process.platform, arch: process.arch, samples, warmups, pageSize,
  datasets: [200, 2_000, 10_000, 50_000].map(benchmark),
}, null, 2))
