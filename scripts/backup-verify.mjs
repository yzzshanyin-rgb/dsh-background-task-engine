import { createHash } from 'node:crypto'
import { link, lstat, mkdtemp, open, readFile, rename, rmdir, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DOMAIN_NAME, SCHEMA_VERSION, TABLES, stepKey } from '../dist/domain/records.js'
import { validPrune } from '../dist/storage/occurrences.js'
import { createDomainSpec, verifyIntegrity, runMigrations, MIGRATIONS } from '../dist/storage/spec.js'

const coreTables = [TABLES.tasks, TABLES.runs, TABLES.steps]
const checksum = (buffer) => createHash('sha256').update(buffer).digest('hex')
const validVersion = (value) => typeof value === 'string' && /^v?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(value)
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function parseJson(text, label) {
  let data
  try { data = JSON.parse(text) } catch { throw new Error(label + '不是有效 JSON') }
  // JSON.parse accepts duplicate keys. Detect them before inspecting the resulting data.
  const stack = []
  const tokens = /"(?:[^"\\]|\\.)*"|[{}\[\]]/g
  const nextColon = /\s*:/y
  for (const token of text.matchAll(tokens)) {
    const part = token[0]
    if (part === '{' || part === '[') stack.push(part === '{' ? new Set() : null)
    else if (part === '}' || part === ']') stack.pop()
    else {
      const keys = stack.at(-1)
      nextColon.lastIndex = token.index + part.length
      if (!keys || !nextColon.test(text)) continue
      const key = JSON.parse(part)
      if (keys.has(key)) throw new Error(label + '包含重复 JSON 键')
      keys.add(key)
    }
  }
  return data
}

async function inspect(buffer, engine) {
  const { unit, tables } = parseJson(buffer.toString('utf8'), '存储文件') ?? {}
  const meta = tables?.meta?.global?.schemaVersion
  const allowedVersions = engine === '1' ? [1] : [1, SCHEMA_VERSION]
  if (unit?.name !== DOMAIN_NAME || !allowedVersions.includes(unit.version) || !object(tables)
    || (meta !== undefined && !allowedVersions.includes(meta))) {
    throw new Error('目标引擎无法读取此存储单元或 schema 版本')
  }
  const schemaVersion = meta ?? unit.version
  const spec = createDomainSpec()
  const views = new Map()
  for (const [name, rows] of Object.entries(tables)) {
    if (!object(rows)) throw new Error('存储表结构无效 ' + name)
    const schema = Object.hasOwn(spec.tables, name) ? spec.tables[name].valueSchema : undefined
    if (schema && (schemaVersion === SCHEMA_VERSION || coreTables.includes(name))) {
      for (const value of Object.values(rows)) {
        if (!schema.safeParse(value).success) throw new Error('数据结构无效 ' + name)
      }
    }
    views.set(name, new Map(Object.entries(rows)))
  }
  for (const name of coreTables) {
    if (!views.has(name)) throw new Error('缺少数据表 ' + name)
  }
  const table = (name) => views.get(name) ?? new Map()
  const tasks = table(TABLES.tasks)
  const runs = table(TABLES.runs)
  const steps = table(TABLES.steps)
  let contradictoryOwner = false
  const stepIdsByRun = new Map()
  let activeRuns = 0
  for (const [key, task] of tasks) {
    if (task?.taskId !== key || typeof task.ownerSessionId !== 'string') throw new Error('任务主键或所有者无效')
  }
  for (const [key, run] of runs) {
    if (run?.runId !== key || !tasks.has(run.taskId)) {
      throw new Error('运行主键、任务引用或所有者无效')
    }
    if (tasks.get(run.taskId).ownerSessionId !== run.taskOwnerSessionId) contradictoryOwner = true
    if (run.status === 'queued' || run.status === 'running') activeRuns++

    const wanted = run.templateSnapshot?.steps?.map(step => step.stepId)
    if (!Array.isArray(wanted) || new Set(wanted).size !== wanted.length) throw new Error('运行快照步骤无效')
    stepIdsByRun.set(key, new Set(wanted))
  }
  for (const [key, step] of steps) {
    if (!step || key !== stepKey(step.runId, step.stepId) || runs.get(step.runId)?.taskId !== step.taskId
      || !stepIdsByRun.get(step.runId)?.delete(step.stepId)) throw new Error('步骤主键或运行引用无效')
  }
  for (const [runId, ids] of stepIdsByRun) {
    if (!ids.size) continue
    const run = runs.get(runId)
    if (!validPrune(run, tasks.get(run.taskId)) || table(TABLES.activeRuns).has(runId)) {
      throw new Error('运行快照缺少步骤记录')
    }
  }
  // Only migrate the in-memory copy. The original bytes remain immutable.
  const domain = { table(name) {
    if (!views.has(name)) views.set(name, new Map())
    const rows = views.get(name)
    rows.put = (key,value) => rows.set(key,value)
    rows.update = (key,fn) => rows.set(key,fn(rows.get(key)))
    return rows
  } }
  if (schemaVersion === 1) await runMigrations(domain, MIGRATIONS, () => new Date())
  const issues = verifyIntegrity(domain).issues.map(({ kind, severity }) => ({kind,severity}))
  const blockedByConflict = contradictoryOwner || issues.some(i => i.severity === 'manual')
  return { schemaVersion, blockedByConflict, storageVersion: unit.version, counts: { tasks: tasks.size, runs: runs.size, steps: steps.size,
    idempotency: table(TABLES.idempotency).size, scheduleOps: table(TABLES.scheduleOps).size, activeRuns }, issues }
}

async function readRegular(path) {
  const stat = await lstat(path)
  if (!stat.isFile()) throw new Error('请输入普通文件路径')
  return readFile(path)
}

async function readTarget(path) {
  try { return await readRegular(path) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function writeDurable(path, buffer) {
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(buffer)
    await file.sync()
  } catch (error) {
    await unlink(path)
    throw error
  } finally {
    await file.close()
  }
}

function required(value, name) {
  if (!value) throw new Error('缺少 --' + name)
  return value
}

const UNSUPPORTED_DIR_SYNC_CODES = new Set(['EINVAL', 'EROFS', 'EBADF', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR'])

export async function syncDirectoryBestEffort(dir, openFn = open, warn = console.error) {
  let handle
  try {
    handle = await openFn(dir, 'r')
    await handle.sync()
  } catch (error) {
    if (error && typeof error === 'object' && UNSUPPORTED_DIR_SYNC_CODES.has(error.code)) {
      warn(`warning: directory fsync unsupported for ${dir} (${error.code}); restore already completed`)
      return
    }
    throw error
  } finally {
    await handle?.close()
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      storage: { type: 'string' }, backup: { type: 'string' }, 'dsh-version': { type: 'string' },
      'plugin-version': { type: 'string' }, engine: { type: 'string' }, offline: { type: 'boolean' },
      'allow-corrupted-target': { type: 'boolean' }, apply: { type: 'boolean' }, confirm: { type: 'string' }, 'confirm-target': { type: 'string' },
    },
  })
  const [action] = positionals
  if (!['backup', 'verify', 'restore'].includes(action) || positionals.length !== 1) {
    throw new Error('Usage: backup-verify.mjs <backup|verify|restore> --backup <file> [--storage <file>]')
  }
  const backup = resolve(required(values.backup, 'backup'))
  const engine = values.engine ?? String(SCHEMA_VERSION)
  if (!['1', String(SCHEMA_VERSION)].includes(engine)) throw new Error('目标引擎 schema 不支持')
  if (action === 'backup') {
    if (!values.offline) throw new Error('停止宿主写入后显式传入 --offline')
    const storage = resolve(required(values.storage, 'storage'))
    const snapshot = await readRegular(storage)
    const facts = await inspect(snapshot, engine)
    const sha256 = checksum(snapshot)
    const pluginVersion = values['plugin-version'] ?? JSON.parse(await readFile(new URL('../package.json', import.meta.url))).version
    const dshVersion = required(values['dsh-version'], 'dsh-version')
    if (!validVersion(pluginVersion) || !validVersion(dshVersion)) throw new Error('版本号格式无效')
    if (checksum(await readRegular(storage)) !== sha256) throw new Error('存储仍在变化，请停止宿主后重试')
    const staging = await mkdtemp(join(dirname(backup), '.dsh-task-backup-'))
    const pending = join(staging, 'backup.json')
    try {
      await writeDurable(pending, JSON.stringify({
        format: 1, generatedAt: new Date().toISOString(), pluginVersion, dshVersion,
        sha256, schemaVersion: facts.schemaVersion, snapshot: snapshot.toString('base64'),
      }) + '\n')
      await link(pending, backup)
    } finally {
      try {
        await unlink(pending)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      await rmdir(staging)
    }
    return { sha256, ...facts }
  }
  const envelope = parseJson((await readRegular(backup)).toString('utf8'), '备份文件')
  if (envelope?.format !== 1 || typeof envelope.snapshot !== 'string'
    || typeof envelope.generatedAt !== 'string' || !Number.isFinite(Date.parse(envelope.generatedAt))
    || !validVersion(envelope.pluginVersion) || !validVersion(envelope.dshVersion)) throw new Error('备份格式无效')
  const snapshot = Buffer.from(envelope.snapshot, 'base64')
  const sha256 = checksum(snapshot)
  if (snapshot.toString('base64') !== envelope.snapshot || sha256 !== envelope.sha256) throw new Error('备份 SHA-256 校验失败')
  const facts = await inspect(snapshot, engine)
  if (facts.schemaVersion !== envelope.schemaVersion) throw new Error('备份声明的 schema 与文件不一致')
  if (action === 'verify') return { sha256, ...facts }
  const storage = resolve(required(values.storage, 'storage'))
  if (storage === backup) throw new Error('备份路径和目标存储路径必须不同')
  const current = await readTarget(storage)
  const targetSha256 = current ? checksum(current) : 'missing'
  let currentFacts = null
  let targetCorrupted = false
  let visibleActiveRun = false
  if (current) {
    try {
      currentFacts = await inspect(current, String(SCHEMA_VERSION))
    } catch (error) {
      // Explicit recovery can replace broken data, never an unrelated unit or
      // newer schema. Preserve any readable active-run evidence.
      let unit
      try { unit = JSON.parse(current.toString('utf8')) } catch { /* truncated JSON */ }
      if ((unit?.unit?.name && unit.unit.name !== DOMAIN_NAME)
        || [unit?.unit?.version, unit?.tables?.meta?.global?.schemaVersion].some(v => v != null && ![1, SCHEMA_VERSION].includes(v))
        || error.message.includes('重复 JSON 键')) throw error
      const runs = unit?.tables?.[TABLES.runs]
      const active = unit?.tables?.[TABLES.activeRuns]
      // Even a damaged table can contain recognizable queued or running rows.
      const hasLiveRow = table => (object(table) || Array.isArray(table))
        && Object.values(table).some(row => row?.status === 'queued' || row?.status === 'running')
      const activeIndex = object(active) ? Object.keys(active).length > 0
        : Array.isArray(active) && active.some(row => object(row) && typeof row.runId === 'string' && row.runId)
      visibleActiveRun = hasLiveRow(runs) || hasLiveRow(active) || activeIndex
      targetCorrupted = true
    }
  }
  const preview = { sha256, ...facts, targetSha256, targetCorrupted, targetCounts: currentFacts?.counts ?? null,
    blockedByActiveRuns: visibleActiveRun || (currentFacts?.counts.activeRuns ?? 0) > 0 }
  if (!values.apply) return { dryRun: true, ...preview }
  if (!values.offline || values.confirm !== sha256 || values['confirm-target'] !== targetSha256) {
    throw new Error('请先 dry-run，停止宿主，再确认源和目标的校验值')
  }
  if (targetCorrupted && !values['allow-corrupted-target']) throw new Error('目标存储损坏，需显式确认 --allow-corrupted-target')
  if (facts.blockedByConflict) throw new Error('备份包含未解决的记录冲突，请先人工核对')
  if (preview.blockedByActiveRuns) throw new Error('目标存在排队或执行中的运行，禁止覆盖')
  const lockPath = storage + '.restore.lock'
  const lock = await open(lockPath, 'wx', 0o600)
  try {
    const staging = await mkdtemp(join(dirname(storage), '.dsh-task-restore-'))
    const replacement = join(staging, 'replacement.json')
    const rollback = join(staging, 'previous.json')
    let installed = false
    try {
      if (current) await writeDurable(rollback, current)
      await writeDurable(replacement, snapshot)
      const rechecked = await readTarget(storage)
      if ((rechecked ? checksum(rechecked) : 'missing') !== targetSha256) throw new Error('目标存储已变化，重新预览后再试')
      await rename(replacement, storage)
      installed = true
      if (process.platform !== 'win32') {
        for (const dir of [staging, dirname(storage)]) {
          await syncDirectoryBestEffort(dir)
        }
      }
      return { applied: true, ...preview, rollbackFile: current ? rollback : null }
    } finally {
      if (!installed || !current) {
        for (const file of [replacement, rollback]) {
          try { await unlink(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
        }
        await rmdir(staging)
      }
    }
  } finally {
    await lock.close()
    await unlink(lockPath)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await main(), null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
