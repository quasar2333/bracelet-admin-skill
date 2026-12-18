import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
const dir = await mkdtemp(path.join(os.tmpdir(), 'm2-test-'))
process.env.BRACELET_CONFIG_DIR = dir
const { access } = await import('../scripts/platform.mjs')
const { report, collectM2, localM2, inWindow } = await import(
  '../scripts/m2.mjs'
)
const now = Date.parse('2026-11-10T03:33:22Z')
const id = '020000000001',
  second = '020000000002'
const sample = {
  id,
  steps: 0,
  battery: 81,
  firmware: '01.63.01.00-7466',
  released: true,
  observed: new Date(now).toISOString(),
}
const t = {
  deviceNo: id,
  firmware: sample.firmware,
  bindTime: '2026-11-10 11:12:00',
  studentId: 2,
  bindId: 3,
}
test('Windows report accepts zero, rejects wrong, missing or stale data', () => {
  const out = report(t, sample, now)
  assert.equal(out.stepCountTotal, 0)
  assert.equal(out.heartRate, null)
  assert.equal(out.reportTime, '2026-11-10 11:33:22')
  for (const diff of [
    { id: second },
    { steps: null },
    { steps: 2 ** 31 },
    { battery: null },
    { released: false },
    { firmware: 'different' },
  ])
    assert.throws(() => report(t, { ...sample, ...diff }, now))
  assert.throws(() => report(t, sample, now + 125000))
  assert.equal(inWindow(Date.parse('2026-11-14T03:33:22Z')), false)
})
test('Windows pilot, binding change, missing device, one-use authorization, response loss and trend failure', async (ctx) => {
  ctx.after(() => rm(dir, { recursive: true, force: true }))
  ctx.mock.method(Date, 'now', () => now)
  const s = { origin: 'http://localhost', userId: '18' }
  const file = path.join(dir, 'input.json')
  await writeFile(
    file,
    JSON.stringify(
      [id, second].map((mac) => ({
        mac,
        verified: true,
        model: 'M2',
        firmware: sample.firmware,
      })),
    ),
  )
  const devices = [id, second].map((deviceNo, i) => ({ deviceNo, id: i + 4 }))
  let writes = 0,
    rows = [],
    change = false,
    trend = true
  ctx.mock.method(globalThis, 'fetch', async (url, init) => {
    const page = (rows) => Response.json({ total: rows.length, rows })
    const q = (k) => url.searchParams.get(k)
    switch (url.pathname) {
      case '/api/getInfo':
        return Response.json({
          user: { userName: 'demo', userId: 18, admin: true },
          roles: ['admin'],
          permissions: ['*:*:*'],
        })
      case '/api/getRouters':
        return Response.json({
          data: ['deviceInfo', 'deviceReport', 'studentDeviceBind'].map(
            (n) => ({ path: 'biz/' + n, component: 'biz/' + n + '/index' }),
          ),
        })
      case '/api/biz/deviceInfo/list':
        return page(
          devices.filter((d) => !q('deviceNo') || q('deviceNo') === d.deviceNo),
        )
      case '/api/biz/studentDeviceBind/list':
        return page(
          devices
            .map((d) => ({
              id: d.id + (change ? 10 : 0),
              bindTime: t.bindTime,
              studentId: d.id + 10,
              deviceId: d.id,
              deviceNo: d.deviceNo,
              bindStatus: '0',
            }))
            .filter(
              (d) =>
                (!q('studentId') || Number(q('studentId')) === d.studentId) &&
                (!q('deviceId') || Number(q('deviceId')) === d.deviceId),
            ),
        )
      case '/api/biz/deviceReport/list':
        return page(rows)
      case '/api/biz/deviceReport':
        writes++
        rows.push(JSON.parse(init.body))
        throw Error('response lost')
      case '/api/biz/deviceReport/student-day-trend':
        return Response.json({
          data: {
            deviceTrend: trend
              ? [
                  {
                    time: '2026-11-10 11:30:00',
                    stepCountTotal: 0,
                    batteryLevel: 81,
                  },
                ]
              : [],
          },
        })
      default:
        throw Error('unexpected ' + url.pathname)
    }
  })
  const p = await access(s)
  const preview = async (more) => collectM2(s, p, { file, ...more })
  const run = async (plan, more = {}, reader = async () => sample) =>
    collectM2(s, p, { file, run: true, plan, ...more }, (fn) =>
      fn(async (job, handle) => handle({ seen: [id] }, reader)),
    )
  await assert.rejects(preview({ all: true }), /单轮/)
  const first = await preview({})
  assert.equal(first.targets.length, 1)
  assert.equal(writes, 0)
  await assert.rejects(
    run(first.plan, {}, async () => {
      change = true
      return sample
    }),
    /绑定变化/,
  )
  assert.equal(writes, 0)
  change = false
  const { plan } = await preview({})
  assert.equal((await run(plan)).verified, 1)
  assert.equal(writes, 1)
  await assert.rejects(run(plan), /已使用/)
  const both = await preview({ all: true })
  const result = await run(both.plan, { all: true })
  assert.equal(result.missing, 1)
  assert.equal(result.verified, 1)
  assert.equal(writes, 1)
  const mixed = JSON.parse(
    await (await import('node:fs/promises')).readFile(file),
  )
  mixed[1].firmware = '00.63.02.00-7432'
  await writeFile(file, JSON.stringify(mixed))
  assert.equal(
    (await preview({ index: '2' })).targets[0].firmware,
    mixed[1].firmware,
  )
  await assert.rejects(preview({ all: true }), /7432/)
  trend = false
  await assert.rejects(run((await preview({})).plan), /趋势/)
  assert.equal(writes, 1)
  assert.deepEqual(await localM2({ status: true }), { state: 'idle' })
})
