import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const [input, output] = process.argv.slice(2)
if (!input || !output) throw new Error('Usage: report-test-results.mjs <vitest.json> <summary.json>')
const result = JSON.parse(readFileSync(input, 'utf8'))
const count = () => ({ passed: 0, failed: 0, skipped: 0 })
const summary = {
  commit: process.env.GITHUB_SHA ?? null,
  generatedAt: new Date().toISOString(),
  unit: count(),
  integration: count(),
  realHost: { status: 'not-run-by-ci', evidence: 'docs/HOST-E2E-REPORT.md' },
}
if (!Array.isArray(result.testResults) || result.testResults.length === 0) throw new Error('缺少 Vitest 用例记录')
for (const file of result.testResults) {
  const bucket = /[/\\]tests[/\\]integration[/\\]/.test(file.name) ? summary.integration : summary.unit
  if (!Array.isArray(file.assertionResults)) throw new Error('缺少测试断言记录')
  for (const test of file.assertionResults) {
    if (test.status === 'passed') bucket.passed++
    else if (test.status === 'failed') bucket.failed++
    else bucket.skipped++
  }
}
writeFileSync(resolve(output), JSON.stringify(summary, null, 2) + '\n')
