import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const temp = await mkdtemp(path.join(tmpdir(), 'bracelet-test-'))
process.env.BRACELET_CONFIG_DIR = temp
const { access, session, saveSession, guide } = await import(
  '../scripts/platform.mjs'
)
const { plan, apply, receipt, query, template } = await import(
  '../scripts/operations.mjs'
)
const secret = 'synthetic-session'
const permissions = [
  'watch:status:list',
  'watch:status:timeSync',
  'watch:commandBatch:timeSync',
  'biz:deviceInfo:import',
  'biz:classInfo:query',
]
const modules = [
  'watch/status',
  'watch/commandBatch',
  'biz/deviceInfo',
  'biz/classInfo',
]
const watches = [
  {
    studentId: 11,
    deviceId: 211,
    mac: 'example-a',
    gradeName: 'A',
    className: 'B',
  },
  {
    studentId: 12,
    deviceId: 212,
    mac: 'example-b',
    gradeName: 'A',
    className: 'B',
  },
  {
    studentId: 13,
    deviceId: 213,
    mac: 'example-c',
    gradeName: 'C',
    className: 'B',
  },
]
let isSuper = false,
  grants = permissions,
  submits = [],
  failSync = false,
  server,
  s,
  profile
const workbook = Buffer.concat([
  Buffer.from('504b0304', 'hex'),
  Buffer.from('synthetic content for upload transport checks'),
])
before(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const reply = (data) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(data))
    }
    if (req.headers.authorization !== 'Bearer ' + secret)
      return reply({ code: 401 })
    if (url.pathname === '/api/getInfo')
      return reply({
        code: 200,
        user: { admin: isSuper, userId: 42, userName: 'sample' },
        permissions: grants,
      })
    if (url.pathname === '/api/getRouters')
      return reply({
        code: 200,
        data: modules.map((k) => ({ path: '/' + k, component: k + '/index' })),
      })
    if (url.pathname === '/api/biz/classInfo/7')
      return reply({ code: 200, data: { gradeName: 'A', className: 'B' } })
    if (url.pathname === '/api/emqx/watch/status') {
      const offset = Number(url.searchParams.get('offset'))
      return reply({
        success: true,
        data: {
          total: watches.length,
          records: watches.slice(offset, offset + 1),
        },
      })
    }
    if (url.pathname.endsWith('/importTemplate')) return res.end(workbook)
    if (req.method === 'POST') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      submits.push({
        path: url.pathname,
        query: url.searchParams,
        body: Buffer.concat(chunks),
      })
      if (failSync && url.pathname.endsWith('/12/watch/time-sync'))
        return reply({ success: false, message: 'simulated failure' })
      return reply({ code: 200, data: { batchNo: 'SAMPLE' } })
    }
    reply({ code: 404 })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  s = {
    origin: 'http://localhost:' + server.address().port,
    token: secret,
    userId: '42',
  }
  await saveSession(s)
  profile = await access(await session())
})
after(async () => {
  await new Promise((resolve) => server.close(resolve))
  await rm(temp, { recursive: true, force: true })
})
test('uses ordinary menus and checks super identity before proceeding', async () => {
  assert.equal(profile.menu.length, 4)
  assert.deepEqual(guide(profile).importPages, ['设备管理'])
  isSuper = true
  try {
    await assert.rejects(access(s), /普通/)
  } finally {
    isSuper = false
  }
  await assert.rejects(query(s, profile, 'students', {}), /授权/)
  await assert.rejects(
    access({ ...s, token: 'expired' }),
    (e) => e.code === 401,
  )
})
test('binds an upload to its contents, account and permission; only one concurrent submit wins', async () => {
  const file = path.join(temp, 'devices.xlsx')
  await writeFile(file, workbook)
  const p = await plan(s, profile, 'import', 'devices', { file })
  await writeFile(file, Buffer.concat([workbook, Buffer.from('changed')]))
  await assert.rejects(apply(s, profile, p.id), /文件已变化/)
  await writeFile(file, workbook)
  await assert.rejects(
    apply(s, { ...profile, userId: '99' }, p.id),
    /其他平台或账号/,
  )
  grants = permissions.filter((p) => p !== 'biz:deviceInfo:import')
  try {
    await assert.rejects(apply(s, await access(s), p.id), /授权/)
  } finally {
    grants = permissions
  }
  const before = submits.length
  const results = await Promise.allSettled([
    apply(s, profile, p.id),
    apply(s, profile, p.id),
  ])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(submits.length, before + 1)
  assert.equal(submits.at(-1).query.get('updateSupport'), 'false')
  assert.ok(submits.at(-1).body.includes(workbook))
  assert.equal((await receipt(s, p.id)).state, 'processed')
  await writeFile(file, Buffer.alloc(0))
  await assert.rejects(apply(s, profile, p.id), /receipt/)
  assert.deepEqual(await template(s, profile, 'devices'), workbook)
})
test('class preview pages through bindings, filters the grade, and checks for reassignment', async () => {
  const p = await plan(s, profile, 'sync', null, { 'class-id': '7' })
  assert.deepEqual(p.students, ['11', '12'])
  watches[0].deviceId = 411
  try {
    await assert.rejects(apply(s, profile, p.id), /绑定已改变/)
  } finally {
    watches[0].deviceId = 211
  }
  await assert.rejects(
    plan(s, profile, 'sync', null, { students: '99' }),
    /未出现在/,
  )
})
test('stops on business failure and reports remaining targets without replay', async () => {
  const p = await plan(s, profile, 'sync', null, { students: '11,11,12,13' })
  const before = submits.length
  failSync = true
  try {
    const result = await apply(s, profile, p.id)
    assert.equal(result.state, 'stopped')
    assert.equal(result.completed[0].target, '11')
    assert.equal(result.current, '12')
    assert.deepEqual(result.unattempted, ['13'])
    assert.equal(submits.length, before + 2)
    await assert.rejects(apply(s, profile, p.id), /receipt/)
  } finally {
    failSync = false
  }
})
test('fixed scope creates only a fixed-gateway batch and returns its number', async () => {
  const before = submits.length
  const p = await plan(s, profile, 'sync', null, { fixed: true })
  assert.equal(submits.length, before)
  const result = await apply(s, profile, p.id)
  assert.equal(
    submits.at(-1).path,
    '/api/emqx/watch/command-batches/fixed-gateway-time-sync',
  )
  assert.equal(result.completed[0].batchNo, 'SAMPLE')
  assert.equal(result.state, 'submitted')
})
test('do not issue legacy time sync to compact MACs or a mixed class, including changes after preview', async () => {
  const preview = await plan(s, profile, 'sync', null, { students: '11' })
  const before = submits.length
  const old = watches[0].mac
  watches[0].mac = '020000000001'
  try {
    await assert.rejects(
      plan(s, profile, 'sync', null, { students: '11' }),
      /M2/,
    )
    await assert.rejects(
      plan(s, profile, 'sync', null, { 'class-id': '7' }),
      /M2/,
    )
    await assert.rejects(apply(s, profile, preview.id), /M2/)
    assert.equal(submits.length, before)
  } finally {
    watches[0].mac = old
  }
})
