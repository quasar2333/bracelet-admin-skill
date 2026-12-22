import { createHash, randomUUID } from 'node:crypto'
import {
  access as fileAccess,
  mkdir,
  open,
  readFile,
  rename,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { registerFleet } from './fleet.mjs'
import { confirmHandover, onboarding, submitDevices, submitPair } from './onboarding.mjs'
import { call, requirePage, root } from './platform.mjs'

export const imports = {
  students: 'biz/studentInfo',
  devices: 'biz/deviceInfo',
  users: 'system/user',
  fitness: 'biz/physicalTestStudent',
  health: 'biz/healthExamStudent',
}
const tables = {
  students: [
    'biz/studentInfo',
    'studentNo studentName classId gradeName status',
  ],
  devices: ['biz/deviceInfo', 'deviceNo status'],
  classes: ['biz/classInfo', 'className gradeName'],
  bindings: [
    'biz/studentDeviceBind',
    'studentId deviceId bindStatus studentName deviceNo',
  ],
  fitness: ['biz/physicalTestStudent', 'keyword gradeName classId gender'],
  health: [
    'biz/healthExamStudent',
    'batchId classId keyword gradeName gender examStatus resultStatus',
  ],
  'health-batches': [
    'biz/healthExamBatch',
    'batchName batchCode status schoolYear semester',
  ],
  watches: [
    'watch/status',
    'studentNo studentName mac initStatus timeSyncStatus manualCommandStatus',
    '/emqx/watch/status',
    'watch:status:list',
  ],
  batches: [
    'watch/commandBatch',
    'batchNo taskType triggerType batchStatus',
    '/emqx/watch/command-batches',
    'watch:commandBatch:list',
  ],
}
const actionPerm = (key, action) => key.replace('/', ':') + ':' + action
export const integerId = (v) => {
  if (!/^[1-9][0-9]*$/.test(String(v))) throw new Error('需要有效的数字 ID。')
  return String(v)
}

export async function query(s, profile, kind, flags) {
  if (!Object.hasOwn(tables, kind))
    throw new Error('可查询 ' + Object.keys(tables).join(', '))
  const [key, fields, route, perm] = tables[kind]
  requirePage(profile, key, perm || actionPerm(key, 'list'))
  const page = Number(flags.page || 1),
    size = Number(flags.size || 20)
  if (
    ![page, size].every((n) => Number.isSafeInteger(n) && n > 0) ||
    size > 200
  )
    throw new Error('页码须为正整数，每页 1 至 200 条。')
  const params = key.startsWith('watch/')
    ? { limit: size, offset: (page - 1) * size }
    : { pageNum: page, pageSize: size }
  for (const pair of flags.filter || []) {
    const split = pair.indexOf('='),
      name = pair.slice(0, split)
    if (split < 1 || !fields.split(' ').includes(name))
      throw new Error('可筛选字段 ' + fields)
    params[name] = pair.slice(split + 1)
  }
  if (kind === 'health') integerId(params.batchId)
  return await call(s, route || '/' + key + '/list', { query: params })
}
function importPage(profile, kind, batch, overwrite) {
  if (!Object.hasOwn(imports, kind))
    throw new Error('导入类型可选 students、devices、users、fitness、health。')
  const key = imports[kind]
  requirePage(profile, key, actionPerm(key, 'import'))
  if (kind === 'health') integerId(batch)
  else if (batch !== undefined) throw new Error('只有批次体检需要 --batch。')
  if (overwrite && ['fitness', 'health'].includes(kind))
    requirePage(profile, key, actionPerm(key, 'overwrite'))
  return key
}
export async function template(s, profile, kind, batch) {
  const key = importPage(profile, kind, batch, false)
  return call(
    s,
    '/' + key + '/importTemplate' + (kind === 'health' ? '/' + batch : ''),
    { method: 'POST', binary: true },
  )
}
async function workbook(file) {
  if (!file || !/\.xlsx?$/i.test(file))
    throw new Error('请选择平台模板填写的 .xls 或 .xlsx 文件。')
  const bytes = await readFile(file)
  if (
    bytes.subarray(0, 4).toString('hex') !==
    (/\.xlsx$/i.test(file) ? '504b0304' : 'd0cf11e0')
  )
    throw new Error('文件头与 Excel 工作簿不符。')
  return { bytes, digest: createHash('sha256').update(bytes).digest('hex') }
}
const planDir = path.join(root, 'operations')
function files(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('无效的操作回执编号。')
  const base = path.join(planDir, id)
  return {
    plan: base + '.json',
    claim: base + '.lock',
    receipt: base + '.result',
  }
}
async function saveReceipt(file, data) {
  const tmp = file + '.' + randomUUID()
  await writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
  await rename(tmp, file)
}
export async function receipt(s, id) {
  const f = files(id)
  const plan = JSON.parse(await readFile(f.plan))
  if (plan.origin !== s.origin || plan.userId !== s.userId)
    throw new Error('回执属于其他平台或账号。')
  try {
    return JSON.parse(await readFile(f.receipt))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    try {
      await readFile(f.claim)
      return {
        id,
        state: 'submitted_or_unknown',
        instruction: '请先核对平台记录。',
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      return { id, state: 'preview' }
    }
  }
}
async function boundWatches(s, profile, ids, classId) {
  requirePage(profile, 'watch/status', 'watch:status:timeSync')
  let classroom
  if (classId) {
    requirePage(profile, 'biz/classInfo', 'biz:classInfo:query')
    classroom = (await call(s, '/biz/classInfo/' + integerId(classId))).data
    if (!classroom?.gradeName || !classroom.className)
      throw new Error('班级不存在或缺少年级和班级名称。')
  }
  const wanted = ids && new Set(ids)
  const found = new Map()
  for (let offset = 0; ; ) {
    const res = await call(s, '/emqx/watch/status', {
      query: { limit: 200, offset },
    })
    const data = res.data || res
    const rows = data.records || data.rows || data.list
    const total = Number(data.total ?? data.count)
    if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < 0)
      throw new Error('无法核对手环清单的分页范围。')
    for (const row of rows) {
      const id = String(row.studentId)
      if (
        !row.deviceId ||
        !row.mac ||
        !/^[1-9][0-9]*$/.test(id) ||
        (wanted && !wanted.has(id))
      )
        continue
      if (
        classroom &&
        (String(classroom.gradeName) !== String(row.gradeName) ||
          String(classroom.className) !== String(row.className))
      )
        continue
      if (
        /^[0-9a-f]{12}$/i.test(String(row.mac).trim()) ||
        /^m2$/i.test(String(row.model || row.deviceModel || '').trim())
      )
        throw Error(
          '范围包含 M2 或采集协议未核实的 12 位设备编号，已停止整批旧表校时。请分开处理。M2 用 m2 或已登记的 Mac gateway，禁止重复下发。',
        )
      const binding = String(row.deviceId) + '/' + String(row.mac)
      if (found.has(id) && found.get(id) !== binding)
        throw new Error('同一学生有多个设备，须先核对绑定。')
      found.set(id, binding)
    }
    offset += rows.length
    if (offset >= total) break
    if (!rows.length) throw new Error('清单在分页期间发生变化，请重新核对。')
  }
  if (wanted && [...wanted].some((id) => !found.has(id)))
    throw new Error(
      '有学生未出现在当前账号可见的已绑定手环清单中，请核对 ID 和班级。',
    )
  if (!found.size) throw new Error('范围内没有当前可校时的已绑定手环。')
  const students = Array.from(found.keys()).sort()
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(students.map((id) => [id, found.get(id)])))
    .digest('hex')
  return {
    students,
    fingerprint,
    gradeName: classroom?.gradeName,
    className: classroom?.className,
  }
}
function workCount(sel, handover) {
  return sel.pending.length + (handover ? sel.existing.length : sel.fleet?.register.length || 0)
}
async function verifyPlan(s, profile, p) {
  if (['enroll', 'pair'].includes(p.type)) {
    const fresh = await onboarding(s, profile, p.type, p.file, p.handover)
    if (
      JSON.stringify(fresh) !== JSON.stringify(p.selection) ||
      !workCount(fresh, p.handover)
    )
      throw new Error('清单或平台状态已改变，请重新预览。')
    return fresh
  }
  if (p.type === 'import') {
    const key = importPage(profile, p.kind, p.batch, p.overwrite)
    const file = await workbook(p.file)
    if (file.digest !== p.sha256)
      throw new Error('预览后文件已变化，请重新预览。')
    return { key, bytes: file.bytes }
  }
  if (p.type !== 'sync') throw new Error('未知操作。')
  if (p.scope === 'fixed')
    requirePage(profile, 'watch/commandBatch', 'watch:commandBatch:timeSync')
  else if (p.scope === 'students' && p.students?.length) {
    requirePage(profile, 'watch/status', 'watch:status:timeSync')
    p.students.forEach(integerId)
    const snapshot = await boundWatches(s, profile, p.students, p.classId)
    if (snapshot.fingerprint !== p.fingerprint)
      throw new Error('学生绑定已改变，请重新预览校时。')
  } else throw new Error('请选择固定网关或指定学生。')
  return {}
}
export async function plan(s, profile, type, kind, flags) {
  let op
  if (['enroll', 'pair'].includes(type)) {
    if (!flags.file) throw new Error('请指定 --file。')
    const file = path.resolve(flags.file)
    const handover = type === 'pair' && flags.handover === true
    const selection = await onboarding(s, profile, type, file, handover)
    if (!workCount(selection, handover))
      return {
        state: 'nothing_pending',
        account: profile.username,
        ...selection,
      }
    op = { type, file, selection, handover }
  } else if (type === 'sync') {
    const classId = flags['class-id']
    if ([flags.fixed, flags.students, classId].filter(Boolean).length !== 1)
      throw new Error('请选择一种范围：--fixed、--students 或 --class-id。')
    if (flags.fixed) {
      requirePage(profile, 'watch/commandBatch', 'watch:commandBatch:timeSync')
      op = { type, scope: 'fixed' }
    } else {
      const ids = flags.students?.split(',').map((x) => integerId(x.trim()))
      const snapshot = await boundWatches(s, profile, ids, classId)
      op = {
        type,
        scope: 'students',
        classId,
        count: snapshot.students.length,
        ...snapshot,
      }
    }
  } else {
    importPage(profile, kind, flags.batch, flags.overwrite)
    if (!flags.file) throw new Error('请指定 --file。')
    const file = path.resolve(flags.file)
    op = {
      type: 'import',
      kind,
      file,
      batch: flags.batch,
      overwrite: Boolean(flags.overwrite),
      sha256: (await workbook(file)).digest,
    }
  }
  const id = randomUUID()
  await mkdir(planDir, { recursive: true, mode: 0o700 })
  await writeFile(
    files(id).plan,
    JSON.stringify({
      origin: s.origin,
      userId: s.userId,
      created: Date.now(),
      ...op,
    }),
    { mode: 0o600, flag: 'wx' },
  )
  return {
    id,
    state: 'preview',
    account: profile.username,
    ...op,
    note:
      type === 'enroll'
        ? (op.selection.fleet.register.length
          ? '仅导入缺少的档案，并登记清单中的兼容 M2 自动采集。学校网关短连会校时、读步数和电量。未交接只记设备。登记成功后仍需查上报。'
          : '仅补缺失档案。请查看 fleet.review，未获登记回执不能认定已接入。')
        : type === 'pair'
          ? (op.handover
            ? '仅在确认本人已实际领表后执行。补缺少的绑定并确认交接，次日起计入学生。已有交接不顺延。'
            : '仅新增绑定，不替换已有绑定，未确认 M2 交接。')
          : type === 'import'
            ? '已检查扩展名、文件头和指纹；工作簿内容及行级匹配由平台在导入时校验。'
            : flags.fixed
              ? '平台按固定网关确定覆盖范围，将创建一个批次。'
              : '将逐个按平台学生 ID 下发校时。',
  }
}
function commandReply(data) {
  const d = data.data ?? data
  return Object.fromEntries(
    [
      'batchNo',
      'taskId',
      'id',
      'taskStatus',
      'batchStatus',
      'totalCount',
      'insertedCount',
      'updatedCount',
      'skippedCount',
      'failedCount',
      'successCount',
    ]
      .filter((k) => ['number', 'string'].includes(typeof d[k]))
      .map((k) => [k, d[k]]),
  )
}
export async function apply(s, profile, id) {
  const f = files(id)
  const p = JSON.parse(await readFile(f.plan))
  if (profile.onboardingAdmin && !['enroll', 'pair'].includes(p.type))
    throw new Error('最高管理员仅可执行手环建档和绑定预览。')
  if (p.origin !== s.origin || p.userId !== profile.userId)
    throw new Error('预览属于其他平台或账号。')
  try {
    await fileAccess(f.claim)
    throw new Error('这份预览已执行或正在执行，请查 receipt ' + id)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  if (Date.now() - p.created > 24 * 3600000)
    throw new Error('预览已过一天，请重新核对。')
  const checked = await verifyPlan(s, profile, p)
  try {
    await (await open(f.claim, 'wx', 0o600)).close()
  } catch (e) {
    if (e.code === 'EEXIST')
      throw new Error('这份预览已执行或正在执行，请查 receipt ' + id)
    throw e
  }
  const targets =
    p.type === 'pair'
      ? [...checked.pending, ...(p.handover ? checked.existing : [])]
      : p.type === 'enroll'
        ? ['devices']
        : p.type === 'sync' && p.scope === 'students'
          ? p.students
          : [p.scope || p.kind]
  const result = {
    id,
    state: 'running',
    total: p.type === 'enroll' ? checked.pending.length : targets.length,
    completed: [],
    current: null,
  }
  for (const [index, target] of targets.entries()) {
    result.current = target
    await saveReceipt(f.receipt, result)
    let data
    try {
      if (p.type === 'enroll') {
        result.reconciliation = checked.pending.length
          ? await submitDevices(s, profile, checked.pending)
          : { accepted: true, found: [], missing: [] }
        result.completed = result.reconciliation.found.map((target) => ({
          target,
        }))
        result.fleet = checked.fleet.register.length
          ? await registerFleet(s, profile, checked.fleet.register)
          : []
        result.review = checked.fleet.review
        if (result.fleet.some((r) => !r.registered))
          throw new Error('部分采集登记未确认。请按 fleet 和建档回执逐项核对，勿重复导入。')
        if (
          !result.reconciliation.accepted ||
          result.reconciliation.missing.length
        )
          throw new Error(
            '平台未明确成功或回读不完整，按核对清单确认，禁止整批重发。',
          )
        continue
      } else if (p.type === 'pair') {
        if (!p.handover || !target.bindId) data = await submitPair(s, profile, target)
        if (p.handover) data = await confirmHandover(s, profile, target)
      } else if (p.type === 'import') {
        const form = new FormData()
        form.append('file', new Blob([checked.bytes]), path.basename(p.file))
        const query = ['fitness', 'health'].includes(p.kind)
          ? { overwrite: p.overwrite }
          : { updateSupport: p.overwrite }
        if (p.batch) query.batchId = p.batch
        data = await call(s, '/' + checked.key + '/importData', {
          method: 'POST',
          query,
          body: form,
        })
      } else {
        const route =
          p.scope === 'fixed'
            ? '/emqx/watch/command-batches/fixed-gateway-time-sync'
            : '/emqx/students/' + target + '/watch/time-sync'
        data = await call(s, route, { method: 'POST' })
      }
      result.completed.push({
        target,
        ...commandReply(data),
        message: String(data.msg || data.message || '')
          .replace(/<[^>]*>/g, ' ')
          .slice(0, 1200),
      })
    } catch (error) {
      result.state = 'stopped'
      result.message = error.message
      result.unattempted = targets.slice(index + 1)
      result.instruction =
        '请核对当前目标的平台记录，已受理或结果不明的目标不能直接重发。'
      await saveReceipt(f.receipt, result)
      return result
    }
  }
  result.current = null
  result.state = p.type === 'sync' ? 'submitted' : 'processed'
  await saveReceipt(f.receipt, result)
  return result
}
export async function batch(s, profile, id, tasks, offset) {
  requirePage(profile, 'watch/commandBatch', 'watch:commandBatch:detail')
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id))
    throw new Error('请输入平台返回的批次号。')
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error('offset 须为非负整数。')
  return call(
    s,
    '/emqx/watch/command-batches/' + id + (tasks ? '/tasks' : ''),
    { query: tasks ? { offset, limit: 50 } : {} },
  )
}
