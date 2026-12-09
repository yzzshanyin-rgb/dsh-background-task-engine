import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { verifyReport } from './host-e2e/verify-report.mjs'

const root = new URL('../', import.meta.url)
const read = (name) => readFileSync(new URL(name, root), 'utf8')
const pkg = JSON.parse(read('package.json'))
const lock = JSON.parse(read('package-lock.json'))
const heading = /^## \[(\d+\.\d+\.\d+(?:-[\w.-]+)?)\](?: - ([0-9-]+))?\s*$/m.exec(read('CHANGELOG.md'))
const [, changelog, releasedOn] = heading ?? []
const tag = process.argv[2] || (process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : '')
const checks = [
  ['package-lock.json 的 version', lock.version],
  ['package-lock.json 的根包 version', lock.packages?.['']?.version],
  ['CHANGELOG 的最新版本', changelog],
  ...(tag ? [['Git tag', /^v\d/.test(tag) ? tag.slice(1) : undefined]] : []),
]
const errors = checks.filter(([, actual]) => actual !== pkg.version)
for (const [field, actual] of errors) console.error(field, '实际', actual ?? '缺失', '预期', pkg.version)
try {
  if (errors.length) throw new Error('发布版本不一致')
  const date = new Date(releasedOn + 'T00:00:00Z')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(releasedOn ?? '') || !Number.isFinite(date.getTime())
    || date.toISOString().slice(0, 10) !== releasedOn) throw new Error('CHANGELOG 缺少有效的发布日期')
  const evidenceDir = 'release-evidence/v' + pkg.version + '/'
  const evidence = JSON.parse(read(evidenceDir + 'release.json'))
  if (evidence.version !== pkg.version || !['candidate', 'published'].includes(evidence.status)) {
    throw new Error('发行记录的版本或状态无效')
  }
  if (evidence.status === 'published') {
    if (!/^[a-f0-9]{40}$/.test(evidence.commit ?? '') || evidence.releasedOn !== releasedOn) {
      throw new Error('已发布记录缺少有效的提交或发布日期')
    }
    verifyReport(JSON.parse(read(evidenceDir + 'host-e2e-report.json')), { expectedVersion: pkg.version, commit: evidence.commit })
  }
  if (tag) {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const ref = 'refs/tags/' + tag
    const gitCommit = (name) => git('rev-parse', '--verify', name + '^{commit}').trim()
    let taggedCommit
    try {
      taggedCommit = gitCommit(ref)
    } catch {
      throw new Error('Git 中没有可用的发布标签 ' + tag)
    }
    if (taggedCommit !== gitCommit('HEAD')) throw new Error('发布标签未指向当前检出的提交 ' + tag)
    const annotation = /^DSH real-host verification report SHA-256 ([a-f0-9]{64})\r?\n\r?\n([\s\S]+)$/m
      .exec(git('for-each-ref', '--format=%(contents)', ref))
    if (!annotation) throw new Error('发布标签未归档真实宿主报告 ' + tag)
    const [, expectedHash, body] = annotation
    const canonicalBody = body.trimEnd() + '\n'
    const actualHash = createHash('sha256').update(canonicalBody).digest('hex')
    if (actualHash !== expectedHash) throw new Error('标签中的宿主报告摘要不匹配')
    const report = JSON.parse(canonicalBody)
    verifyReport(report, { expectedVersion: pkg.version, commit: taggedCommit })
    if (process.env.DSH_HOST_E2E_REPORT && !isDeepStrictEqual(JSON.parse(process.env.DSH_HOST_E2E_REPORT), report)) {
      throw new Error('发布工作流提供的报告与标签中的报告不一致')
    }
  }
  console.log('Release metadata verified', pkg.version, tag)
} catch (error) {
  console.error(error.code === 'ENOENT' ? '缺少版本化的发行记录或实机报告 release-evidence/v' + pkg.version : error.message)
  process.exitCode = 1
}
