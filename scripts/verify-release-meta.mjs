import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const read = (name) => readFileSync(new URL(name, root), 'utf8')
const pkg = JSON.parse(read('package.json'))
const lock = JSON.parse(read('package-lock.json'))
const changelog = /^## \[(\d+\.\d+\.\d+(?:-[\w.-]+)?)\]/m.exec(read('CHANGELOG.md'))?.[1]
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
  const evidenceFile = 'release-evidence/v' + pkg.version + '/README.md'
  if (!read(evidenceFile).trim()) throw new Error('缺少版本化的发行记录 ' + evidenceFile)
  if (tag) {
    const gitCommit = (ref) => execFileSync('git', ['rev-parse', '--verify', ref],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    let taggedCommit
    try {
      taggedCommit = gitCommit('refs/tags/' + tag + '^{commit}')
    } catch {
      throw new Error('Git 中没有可用的发布标签 ' + tag)
    }
    if (taggedCommit !== gitCommit('HEAD^{commit}')) throw new Error('发布标签未指向当前检出的提交 ' + tag)
  }
  console.log('Release metadata verified', pkg.version, tag)
} catch (error) {
  console.error(error.code === 'ENOENT' ? '缺少版本化的发行记录 release-evidence/v' + pkg.version + '/README.md' : error.message)
  process.exitCode = 1
}
