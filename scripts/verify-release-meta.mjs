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
if (errors.length) process.exitCode = 1
else console.log('Release metadata verified', pkg.version, tag)
