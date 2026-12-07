import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const read = (file) => readFileSync(new URL(file, root), 'utf8')
const pkg = JSON.parse(read('package.json'))
const config = read('src/config.ts').split('export const CONFIG_LIMITS = {')[1].split('} as const')[0]
const limits = Object.fromEntries([...config.matchAll(/^  (\w+): \{ min: (\d+), max: (\d+), default: (\d+) \},?$/gm)]
  .map(([, key, minimum, maximum, defaultValue]) => [key, { minimum, maximum, defaultValue }]))
const configKeys = [...config.matchAll(/^  (\w+):/gm)].map(([, key]) => key)
const expected = [
  'dsh plugin --profile',
  'add dsh-background-task-engine',
  pkg.engines.dsh,
  pkg.engines.node,
  'HOST-E2E-REPORT.md',
  'BACKUP-RESTORE.md',
]
for (const file of ['README.md', 'README.en.md']) {
  const doc = read(file)
  const missing = expected.filter((item) => !doc.includes(item))
  const documented = Object.fromEntries([...doc.matchAll(/^\| `([\w]+)` \| (\d+) \| ([\d–-]+) \|/gm)]
    .map(([, key, defaultValue, range]) => [key, { defaultValue, range }]))
  const drift = configKeys.filter(key => {
    const limit = limits[key]
    const row = documented[key]
    if (!limit || !row || limit.defaultValue !== row.defaultValue) return true
    const expectedRange = limit.minimum === limit.maximum ? limit.minimum : limit.minimum + '–' + limit.maximum
    return row.range.replace('-', '–') !== expectedRange
  })
  const stale = doc.split('\n').filter((line) =>
    /npm test\s+#.*\d+|(?:当前版本|current version)\s+v?\d+\.\d+\.\d+/i.test(line))
  for (const item of missing) console.error(file, '缺少', item)
  for (const key of drift) console.error(file, '配置范围或默认值与代码不一致', key)
  for (const line of stale) console.error(file, '包含易过期的验证数据', line)
  if (missing.length || drift.length || stale.length) process.exitCode = 1
}
if (!process.exitCode) console.log('Both README files match the package documentation checks.')
