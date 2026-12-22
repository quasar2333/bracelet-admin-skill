import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'
import { checkUpdate, compareVersions, local } from '../scripts/updates.mjs'
const dir = await mkdtemp(path.join(tmpdir(), 'bracelet-photos-'))
process.env.BRACELET_CONFIG_DIR = dir
const { candidate, deviceNo, inspectPhotos, deviceWorkbook } = await import(
  '../scripts/photos.mjs'
)
const { plan, apply, receipt } = await import('../scripts/operations.mjs')
const { followUp } = await import('../scripts/onboarding.mjs')
const { install } = await import('../scripts/install.mjs')
const mac = '02:00:00:00:00:01'
const first = { mac, model: 'M2', firmware: '01.63.01.00-7466', verified: true }
const second = { ...first, mac: '02-00-00-00-00-02' }
const s = { origin: 'http://localhost', userId: '9' }
const profile = {
  userId: s.userId,
  menu: ['deviceInfo', 'studentInfo', 'studentDeviceBind', 'deviceReport'].map(
    (k) => ({
      key: 'biz/' + k,
      actions: Object.fromEntries(
        ['list', 'import', 'add'].map((a) => ['biz:' + k + ':' + a, true]),
      ),
    }),
  ),
}
const old = global.fetch
after(async () => {
  global.fetch = old
  await rm(dir, { recursive: true, force: true })
})
test('OCR candidates require review, collisions quarantine the whole group', () => {
  const r = candidate(['M2', 'MAC', mac, first.firmware, '12.34.00.00.00.00'])
  assert.equal(r.mac, mac)
  assert.equal(inspectPhotos([r]).ready.length, 0)
  assert.equal(candidate(['M2', 'MAC', mac, second.mac]).mac, null)
  for (const value of [
    '000000000000',
    'FFFFFFFFFFFF',
    '02:00:00:00:00:0O',
    '02:00:00-00:00:01',
    '02:00:00:00:00:01;',
  ])
    assert.equal(deviceNo(value), null)
  const batch = inspectPhotos([
    first,
    { ...first, mac: deviceNo(mac) },
    second,
    { ...second, model: 'X10' },
    {},
  ])
  assert.deepEqual(
    [batch.ready.length, batch.duplicates.length, batch.review.length],
    [1, 1, 3],
  )
  const xml = strFromU8(
    unzipSync(deviceWorkbook([deviceNo(mac)]))['xl/worksheets/sheet1.xml'],
  )
  assert.match(xml, /设备编号.*厂商.*固定网关ID.*inlineStr.*020000000001/)
  assert.doesNotMatch(xml, /7466|M2/)
})
test('release check is anonymous, numeric, and tolerates errors without following redirects', async () => {
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0)
  for (const [v, state] of [
    [local, 'current'],
    ['99.0.0', 'update_available'],
    ['0.0.1', 'local_ahead'],
    ['1.0.1-a', 'unavailable'],
  ]) {
    const r = await checkUpdate(async (url, init) => {
      assert.equal(
        url.split('?')[0],
        'https://github.com/quasar2333/bracelet-admin-skill/releases/latest',
      )
      assert.match(new URL(url).search, /^\?check=\d+$/)
      assert.equal(init.method, 'HEAD')
      assert.equal(init.headers, undefined)
      assert.equal(init.redirect, 'manual')
      return new Response(null, {
        status: 302,
        headers: { location: url.split('?')[0].replace('latest', 'tag/v' + v) },
      })
    })
    assert.equal(r.state, state)
  }
  assert.equal(
    (
      await checkUpdate(async () => {
        throw Error()
      })
    ).state,
    'unavailable',
  )
})
const file = path.join(dir, 'photos.json')
const bindfile = path.join(dir, 'pairs.json')
const writes = []
let devices = [],
  bindings = [],
  reports = [],
  fail = false
function mock() {
  global.fetch = async (url, init) => {
    let rows
    if (init.method === 'POST') writes.push(url.pathname)
    switch (url.pathname) {
      case '/api/biz/deviceInfo/list':
        rows = devices
        break
      case '/api/biz/deviceInfo/importData': {
        assert.equal(url.searchParams.get('updateSupport'), 'false')
        const data = await init.body.get('file').arrayBuffer()
        const xml = strFromU8(
          unzipSync(new Uint8Array(data))['xl/worksheets/sheet1.xml'],
        )
        const ids = [...xml.matchAll(/<t>([A-F0-9]{12})<\/t>/g)].map(
          (m) => m[1],
        )
        for (const id of ids) {
          devices.push({ id: devices.length + 1, deviceNo: id })
          if (fail) return Response.json({ code: 500 })
        }
        return Response.json({ code: 200 })
      }
      case '/api/biz/studentInfo/list':
        rows = [
          { studentNo: '0012', classId: 7, id: 23 },
          { studentNo: '00120', classId: 7, id: 25 },
        ]
        break
      case '/api/biz/studentDeviceBind/list':
        rows = bindings
        break
      case '/api/biz/studentDeviceBind': {
        const body = JSON.parse(init.body)
        assert.deepEqual(body, { studentId: 23, deviceId: 1, bindStatus: '0' })
        bindings = [
          {
            id: 99,
            ...body,
            deviceNo: devices[0].deviceNo,
            bindTime: '2020-01-01 00:00:00',
          },
        ]
        return Response.json({ code: 200 })
      }
      case '/api/biz/deviceReport/list':
        rows = reports
        break
      default:
        throw Error(url.pathname)
    }
    return Response.json({ code: 200, total: rows.length, rows })
  }
}
test('rechecks before submitting, reconciles partial failure, never sends a gateway command', async () => {
  mock()
  await writeFile(file, JSON.stringify([first, second]))
  const p = await plan(s, profile, 'enroll', null, { file })
  devices = [{ id: 1, deviceNo: mac }]
  await assert.rejects(apply(s, profile, p.id), /已改变/)
  assert.equal(writes.length, 0)
  devices = []
  fail = true
  const result = await apply(s, profile, p.id)
  assert.equal(result.state, 'stopped')
  assert.deepEqual((await receipt(s, p.id)).reconciliation.missing, [
    deviceNo(second.mac),
  ])
  await assert.rejects(apply(s, profile, p.id), /回执|receipt/)
  fail = false
  const next = await plan(s, profile, 'enroll', null, { file })
  assert.equal(next.selection.pending.length, 1)
  assert.equal((await apply(s, profile, next.id)).state, 'processed')
  assert.deepEqual(writes, Array(2).fill('/api/biz/deviceInfo/importData'))
})
test('legacy MAC, exact class and leading zeros, no rebind and today-only reports', async () => {
  mock()
  devices = [{ id: 1, deviceNo: mac }]
  await writeFile(file, JSON.stringify([first]))
  await writeFile(
    bindfile,
    JSON.stringify([{ mac, classId: 7, studentNo: '0012' }]),
  )
  const p = await plan(s, profile, 'pair', null, { file: bindfile })
  assert.equal((await apply(s, profile, p.id)).state, 'processed')
  assert.equal(
    (await plan(s, profile, 'pair', null, { file: bindfile })).state,
    'nothing_pending',
  )
  const time = (ms) =>
    new Date(Date.now() + 8 * 3600000 - ms)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ')
  const row = {
    deviceNo: mac,
    studentId: 23,
    status: '0',
    reportTime: time(0),
    batteryLevel: 86,
    stepCountTotal: 234,
  }
  reports = [{ ...row, reportTime: time(86400000) }]
  assert.equal(
    (await followUp(s, profile, file)).devices[0].state,
    'no_recent_report',
  )
  reports.push({ ...row, reportTime: time(3600000) }, row)
  const check = (await followUp(s, profile, file)).devices[0]
  assert.equal(check.latest, row.reportTime)
  assert.equal(check.state, 'recent_record')
  bindings[0].studentId = 41
  await assert.rejects(
    plan(s, profile, 'pair', null, { file: bindfile }),
    /占用/,
  )
  devices.push({ id: 2, deviceNo: deviceNo(mac) })
  await assert.rejects(
    plan(s, profile, 'pair', null, { file: bindfile }),
    /唯一匹配/,
  )
})
test('upgrade is explicit and preserves previous skill outside the active directory', async () => {
  const parent = path.join(dir, 'skills'),
    plugin = path.join(parent, 'bracelet-admin-skill')
  await mkdir(plugin, { recursive: true })
  await writeFile(
    path.join(plugin, 'package.json'),
    JSON.stringify({ name: 'bracelet-admin-skill', version: '1.0.0' }),
  )
  await writeFile(path.join(plugin, 'old.txt'), 'preserve')
  await assert.rejects(install('codex', parent), /upgrade/)
  const result = await install('codex', parent, true)
  assert.equal(
    await readFile(path.join(result.backup, 'old.txt'), 'utf8'),
    'preserve',
  )
  assert.equal(
    (
      await import(path.join(result.destination, 'scripts/photos.mjs'))
    ).deviceNo(mac),
    deviceNo(mac),
  )
})

test('one checked photo file can carry an assignment, unresolved and duplicate photos block pairing', async () => {
  mock()
  devices = [{ id: 1, deviceNo: mac }]
  bindings = []
  const row = { ...first, studentNo: '0012', classId: 7 }
  const preview = async (rows) => {
    await writeFile(file, JSON.stringify(rows))
    return plan(s, profile, 'pair', null, { file })
  }
  assert.equal((await preview([row])).selection.pending[0].studentId, 23)
  await assert.rejects(preview([{ ...row, verified: false }]), /复核/)
  await assert.rejects(preview([row, row]), /重复/)
  await assert.rejects(preview([row, { ...second }]), /学号/)
})

test('fleet enrollment and explicit next-day handover, including a retry with existing records', async () => {
  const admin = { ...profile, fleetAdmin: true }
  devices = []
  bindings = []
  reports = []
  fail = false
  writes.length = 0
  mock()
  const normal = global.fetch
  let registered = false
  let signed = false
  let registerCalls = 0
  global.fetch = async (url, init) => {
    const payload = (data) => Response.json({ code: 200, data })
    switch (url.pathname) {
      case '/api/biz/deviceReport/m2-register': {
        registerCalls++
        const body = JSON.parse(init.body)
        assert.deepEqual(body, { deviceId: 1, deviceNo: deviceNo(mac), model: 'M2',
          firmware: first.firmware, verified: true })
        registered = true
        return payload({ seq: 1001, accepted: false })
      }
      case '/api/biz/deviceReport/fleet-status':
        return payload({ rows: registered ? [{ deviceNo: deviceNo(mac), seq: 1001,
          phase: signed ? 'NEXT_DAY' : 'DEVICE', reported: false, state: 'MISSED' }] : [] })
      case '/api/biz/deviceReport/m2-handover': {
        const body = JSON.parse(init.body)
        assert.deepEqual(body, { deviceId: 1, deviceNo: deviceNo(mac),
          studentId: 23, bindId: 99, confirmed: true })
        signed = true
        return payload({ seq: 1001, effective: '2030-01-02' })
      }
      default: return normal(url, init)
    }
  }
  const changed = { ...second, firmware: '00.63.02.00-9999' }
  await writeFile(file, JSON.stringify([first, changed]))
  const make = () => plan(s, admin, 'enroll', null, { file })
  const preview = await make()
  assert.equal(preview.selection.fleet.register.length, 1)
  assert.equal(preview.selection.fleet.review.length, 1)
  assert.equal(registerCalls, 0)
  const firstSubmit = await apply(s, admin, preview.id)
  assert.equal(firstSubmit.state, 'processed')
  assert.equal(firstSubmit.fleet[0].registered, true)
  assert.equal(firstSubmit.fleet[0].accepted, false)
  assert.equal((await apply(s, admin, (await make()).id)).state, 'processed')
  assert.deepEqual(writes, ['/api/biz/deviceInfo/importData'])
  assert.equal(registerCalls, 2)
  await writeFile(file, JSON.stringify([{ ...first, studentNo: '0012', classId: 7 }]))
  const check = await followUp(s, admin, file)
  assert.equal(check.devices[0].state, 'unbound')
  assert.equal(check.devices[0].collection.reported, false)
  assert.equal(check.devices[0].collection.state, 'MISSED')
  devices = [devices[0]]
  const handover = () => plan(s, admin, 'pair', null, { file, handover: true })
  await assert.rejects(plan(s, profile, 'pair', null, { file, handover: true }), /管理员/)
  const a = await handover()
  assert.equal(signed, false)
  const r = await apply(s, admin, a.id)
  assert.equal(r.state, 'processed')
  assert.match(r.completed[0].message, /2030-01-02/)
  assert.equal(signed, true)
  assert.equal((await apply(s, admin, (await handover()).id)).state, 'processed')
  assert.equal(writes.filter((w) => w.endsWith('/studentDeviceBind')).length, 1)
  const stale = await handover()
  bindings[0].id++
  await assert.rejects(apply(s, admin, stale.id), /已改变/)
})
