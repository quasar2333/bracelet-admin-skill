// Windows pilot. Local BLE and the ordinary report API only. No gateway commands.
import { createHash, randomUUID } from 'node:crypto'
import {
  mkdir,
  readFile,
  writeFile,
  unlink,
  appendFile,
} from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import path from 'node:path'
import { call, requirePage, root, access } from './platform.mjs'
import { binding, findDevice, list } from './onboarding.mjs'
import { inventory, photos } from './photos.mjs'
import { trendEvidence } from './report-check.mjs'
import { withRuntime } from './m2-runtime.mjs'

const dir = path.join(root, 'm2-windows')
const active = path.join(dir, 'active.json')
const hash = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const clock = (ms) =>
  new Date(ms + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ')
const day = () => clock(Date.now()).slice(0, 10)
const check = (ok, message) => {
  if (!ok) throw Error(message)
}
export function inWindow(ms) {
  const stamp = clock(ms),
    dow = new Date(stamp.slice(0, 10) + 'T00:00:00Z').getUTCDay()
  return (
    dow > 0 &&
    dow < 6 &&
    stamp.slice(11) >= '07:30:00' &&
    stamp.slice(11) <= '17:30:00'
  )
}
const read = async (file) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    return null
  }
}
const firmwares = ['01.63.01.00-7466', '00.63.02.00-7432']
async function input(flags) {
  check(flags.file, '请指定 --file 已核对的照片清单。')
  const { rows, report: r } = await photos({ file: flags.file })
  check(
    !r.review.length &&
      !r.duplicates.length &&
      r.ready.every(
        (d) => d.model.toUpperCase() === 'M2' && firmwares.includes(d.firmware),
      ),
    '需要逐只核对 MAC、型号和固件，清单只能含无重复的 M2 01.63.01.00-7466 或 00.63.02.00-7432。',
  )
  check(!(flags.index && flags.all), '--index 和 --all 不能同时使用。')
  const idx = flags.index ?? '1'
  check(
    /^[1-9]\d*$/.test(idx) && Number(idx) <= r.ready.length,
    '照片序号无效。',
  )
  const items = flags.all ? r.ready : [r.ready[Number(idx) - 1]]
  check(items.length <= 30, '每批最多 30 只。')
  return items.map(({ index, deviceNo }) => ({
    index,
    deviceNo,
    row: rows[index - 1],
  }))
}
async function target(s, p, item, index) {
  const { deviceNo, id } = await findDevice(s, p, item.deviceNo, index)
  check(
    deviceNo === item.deviceNo,
    '设备编号格式不符合 M2 采集要求，不改动旧表。',
  )
  const b = await binding(s, p, { deviceNo, id })
  check(
    b?.bindTime &&
      b.bindTime <= clock(Date.now()) &&
      /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/.test(b.bindTime),
    '第 ' + item.index + ' 只缺少有效绑定。',
  )
  const { studentNo, classId } = item.row
  if (classId != null || studentNo != null) {
    check(
      Number.isSafeInteger(classId) &&
        classId > 0 &&
        typeof studentNo === 'string' &&
        studentNo,
      '清单中的班级和文本学号应同时提供。',
    )
    const matches = (
      await list(s, p, 'studentInfo', { classId, studentNo })
    ).filter((r) => r.studentNo === studentNo && r.classId === classId)
    check(
      matches.length === 1 && matches[0].id === b.studentId,
      '照片分配与当前学生绑定不一致。',
    )
  }
  return {
    index: item.index,
    firmware: item.row.firmware,
    deviceNo,
    deviceId: id,
    studentId: b.studentId,
    bindId: b.id,
    bindTime: b.bindTime,
  }
}
async function recheck(s, p, t, item) {
  const same = (
    await list(s, p, 'deviceInfo', { deviceNo: t.deviceNo })
  ).filter((d) => d.deviceNo === t.deviceNo)
  check(same.length === 1, '设备不存在或重复。')
  const fresh = await target(s, p, item, new Map([[t.deviceNo, same[0]]]))
  check(hash(fresh) === hash(t), '绑定变化，停止本批。')
}
export function report(t, r, now = Date.now()) {
  check(
    r?.id === t.deviceNo &&
      firmwares.includes(t.firmware) &&
      r.firmware === t.firmware &&
      r.released === true,
    '身份或释放连接未确认。',
  )
  const ms = Date.parse(r.observed)
  check(
    /(Z|\+00:00)$/.test(r.observed) &&
      ms <= now &&
      now - ms < 120000 &&
      inWindow(ms) &&
      inWindow(now) &&
      clock(ms) >= t.bindTime,
    '报告时间异常、早于绑定或不在当天工作时段。',
  )
  check(
    Number.isInteger(r.steps) &&
      r.steps >= 0 &&
      r.steps < 2147483648 &&
      Number.isInteger(r.battery) &&
      r.battery >= 0 &&
      r.battery <= 100,
    '步数或电量无效。',
  )
  const reportTime = clock(ms)
  return {
    msgId:
      'm2-' +
      hash([t.deviceNo, t.studentId, t.bindId, reportTime]).slice(0, 40),
    deviceNo: t.deviceNo,
    studentId: t.studentId,
    reportTime,
    stepCountTotal: r.steps,
    batteryLevel: r.battery,
    heartRate: null,
    stepCount: null,
    deviceTimestamp: null,
    sleepMinutes: null,
    sleepMinutesTotal: null,
    sportMinutes: null,
    sportMinutesTotal: null,
    caloriesTotal: null,
    signalStrength: null,
    reportType: '0',
    status: '0',
    rawJson: JSON.stringify({
      adapter: 'm2-hband-v1',
      firmware: t.firmware,
      source_transport: 'windows_ble',
      bindId: t.bindId,
      observed_at: r.observed,
    }),
    remark: 'M2 蓝牙实测。仅当日累计步数和电量，时间为电脑收数时间。',
  }
}
export async function submit(s, p, t, item, r, record, now = Date.now()) {
  const body = report(t, r, now)
  const { deviceNo, studentId, reportTime, msgId } = body
  const find = async () => {
    const data = await call(s, '/biz/deviceReport/list', {
      query: {
        deviceNo,
        studentId,
        reportTimeBegin: reportTime,
        reportTimeEnd: reportTime,
        pageNum: 1,
        pageSize: 100,
      },
    })
    check(
      Array.isArray(data.rows) && data.rows.length === data.total,
      '报告回查不完整。',
    )
    return data.rows.filter((row) => row.msgId === msgId)
  }
  let matches = await find()
  await recheck(s, p, t, item)
  if (!matches.length) {
    await record({ state: 'pending', index: t.index, msgId, reportTime })
    try {
      await call(s, '/biz/deviceReport', { method: 'POST', json: body })
    } catch {
      /* Never replay an uncertain POST. */
    }
    matches = await find()
  }
  check(
    matches.length === 1 &&
      [
        'deviceNo',
        'studentId',
        'reportTime',
        'stepCountTotal',
        'batteryLevel',
        'status',
      ].every((k) => matches[0][k] === body[k]),
    '未能按新表、学生和消息号确认入库。停止，先核对回执，禁止重发。',
  )
  const receipt = { state: 'readback', index: t.index, msgId, reportTime }
  await record(receipt)
  const trend = (
    await call(s, '/biz/deviceReport/student-day-trend', {
      query: { studentId, reportDate: reportTime.slice(0, 10) },
    })
  ).data
  const evidence = trendEvidence(matches, trend?.deviceTrend)
  check(
    evidence.steps === 'present' && evidence.battery === 'present',
    '新表报告已读回，学生趋势尚未核实。停止，不要重发。',
  )
  await record({ ...receipt, state: 'verified', trend: 'bucket_present' })
}
function options(flags, allowed) {
  check(
    Object.keys(flags).every((k) => allowed.includes(k)),
    '请把本机检查、附近核对、预检、执行和停止分开操作。',
  )
}
// Unissued watches have no confirmed wearer. This branch has no platform session.
async function bench(flags, runtime) {
  options(flags, ['bench', 'clock', 'index', 'file'])
  check(
    flags.bench && flags.index,
    '本地试读需 --bench 和明确的 --index 序号。',
  )
  const [t] = await input(flags)
  const device = {
    index: t.index,
    tail: t.deviceNo.slice(-4),
    firmware: t.row.firmware,
    uploaded: false,
  }
  if (!flags.clock)
    return {
      ...device,
      state: 'bench_preview',
      note: '未连接。核对实物后，经授权加 --clock 仅本机认证校时、读当日步数和电量，不上报。',
    }
  check(inWindow(Date.now()), '仅工作日北京时间 07:30 至 17:30。')
  const run = randomUUID()
  const stop = path.join(dir, run + '.stop')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(active, JSON.stringify({ run, rounds: 1, mode: 'bench' }), {
    flag: 'wx',
    mode: 0o600,
  }).catch((e) => {
    if (e.code === 'EEXIST')
      throw Error('已有未结束批次，请先核对 m2 --status。')
    throw e
  })
  try {
    return await runtime((io) =>
      io(
        { mode: 'collect', ids: [t.deviceNo], firmware: [device.firmware] },
        async ({ seen, diagnostic }, readOne) => {
          if (!seen.includes(t.deviceNo))
            return { ...device, state: 'not_seen', diagnostic }
          if ((await read(stop)) || !inWindow(Date.now()))
            return { ...device, state: 'stopped' }
          const sample = await readOne(t.deviceNo)
          check(
            sample.id === t.deviceNo &&
              sample.firmware === device.firmware &&
              sample.released === true &&
              Number.isInteger(sample.steps) &&
              sample.steps >= 0 &&
              sample.steps < 2147483648 &&
              Number.isInteger(sample.battery) &&
              sample.battery >= 0 &&
              sample.battery <= 100 &&
              inWindow(Date.parse(sample.observed)),
            '本机读数、身份或断开状态异常。',
          )
          return {
            ...device,
            state: 'bench_verified',
            released: true,
            steps: sample.steps,
            battery: sample.battery,
            observed: sample.observed,
          }
        },
      ),
    )
  } catch (error) {
    if (!error.ble) throw error
    return {
      ...device,
      state: 'bench_failed',
      code: error.ble.code,
      stage: error.ble.stage,
      released: error.ble.released === true ? true : null,
      note: '本地试读未完成，未上传。先核对连接，不自动重试。',
    }
  } finally {
    await unlink(active)
  }
}

export async function localM2(flags, runtime = withRuntime) {
  if (flags.bench || flags.clock) return bench(flags, runtime)
  if (flags.status || flags.stop) {
    options(flags, [flags.status ? 'status' : 'stop'])
    const state = await read(active)
    if (!state) return { state: 'idle' }
    check(/^[0-9a-f-]{36}$/.test(state.run), '批次标记异常。')
    if (flags.stop)
      await writeFile(path.join(dir, state.run + '.stop'), 'true', {
        mode: 0o600,
      })
    return { state: flags.stop ? 'stop_requested' : 'active_marker', ...state }
  }
  if (flags.setup) {
    options(flags, ['setup', 'offline'])
    return withRuntime((io) => io({ mode: 'check' }), flags.offline)
  }
  options(flags, ['file', 'index', 'all', 'nearby'])
  const items = await input(flags)
  return runtime(async (io) => {
    const { seen, diagnostic } = await io({
      mode: 'nearby',
      ids: items.map((x) => x.deviceNo),
    })
    return {
      state: 'no_connection',
      windows: diagnostic.windows,
      radio: diagnostic.radio,
      m2Name: diagnostic.m2Name,
      f8f8: diagnostic.f8f8,
      items: items.map((t, i) => ({
        reason: diagnostic.reasons[i],
        firmware: t.row.firmware,
        index: t.index,
        tail: t.deviceNo.slice(-4),
        seen: seen.includes(t.deviceNo),
        sameAddress: seen.includes(t.deviceNo)
          ? diagnostic.links?.[i]?.sameAddress ?? null
          : null,
        addressType:
          seen.includes(t.deviceNo) &&
          diagnostic.links?.[i]?.sameAddress === true &&
          ['public', 'random'].includes(diagnostic.links[i].addressType)
            ? diagnostic.links[i].addressType
            : null,
      })),
    }
  })
}
export async function collectM2(s, p, flags, runtime = withRuntime) {
  options(flags, ['file', 'index', 'all', 'rounds', 'interval', 'run', 'plan'])
  check(!!flags.run === !!flags.plan, '执行需要 --run 和本次 --plan，先预检。')
  requirePage(p, 'biz/deviceReport', 'biz:deviceReport:list')
  requirePage(p, 'biz/deviceReport', 'biz:deviceReport:add')
  const items = await input(flags),
    index = await inventory(s, p),
    targets = []
  for (const item of items) targets.push(await target(s, p, item, index))
  check(
    new Set(targets.map((t) => t.studentId)).size === targets.length,
    '学生重复，先核对绑定。',
  )
  const rounds = Number(flags.rounds ?? 1),
    interval = Number(flags.interval ?? 300)
  check(
    Number.isInteger(rounds) &&
      rounds >= 1 &&
      rounds <= 60 &&
      Number.isInteger(interval) &&
      interval >= 60 &&
      interval <= 3600,
    '轮数 1 至 60，间隔 60 至 3600 秒。',
  )
  const date = day()
  const account = hash([s.origin, s.userId, p.username, date])
  const pilot = (fw) => path.join(dir, hash([account, fw]) + '.pilot')
  if (targets.length > 1 || rounds > 1) {
    for (const fw of new Set(targets.map((t) => t.firmware))) {
      const proof = await read(pilot(fw))
      check(
        proof &&
          targets.some((t) => t.firmware === fw && hash(t) === proof.target),
        '请先对本批 ' + fw + ' 的一只表做单轮实测并核实入库和趋势，再扩大。',
      )
    }
  }
  const digest = hash([account, targets, rounds, interval])
  const plan = flags.plan || randomUUID()
  check(/^[a-f0-9-]{36}$/.test(plan), '预检编号无效。')
  const preview = path.join(dir, plan + '.preview')
  if (!flags.run) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(
      preview,
      JSON.stringify({ digest, expires: Date.now() + 900000 }),
      { flag: 'wx', mode: 0o600 },
    )
    return {
      state: 'preview',
      account: p.username,
      rounds,
      interval,
      targets: targets.map((t) => ({
        index: t.index,
        tail: t.deviceNo.slice(-4),
        firmware: t.firmware,
        studentId: t.studentId,
        bindTime: t.bindTime,
      })),
      plan,
      note: '本次未连接。执行时逐只认证校时、读取当天累计步数和电量并写入当前绑定。请核实佩戴者与当天累计值归属。',
    }
  }
  const snapshot = await read(preview)
  check(
    snapshot?.digest === digest && snapshot.expires > Date.now(),
    '预检已使用、已过期或绑定已变化，请核对回执与绑定。',
  )
  check(inWindow(Date.now()), '仅工作日北京时间 07:30 至 17:30。')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const run = randomUUID(),
    file = path.join(dir, run + '.jsonl'),
    stop = path.join(dir, run + '.stop')
  const stopping = async () =>
    day() !== date || !inWindow(Date.now()) || !!(await read(stop))
  try {
    await writeFile(active, JSON.stringify({ run, rounds }), {
      flag: 'wx',
      mode: 0o600,
    })
  } catch (e) {
    if (e.code === 'EEXIST')
      throw Error('有未结束标记，请核对 m2 --status 及本机回执。')
    throw e
  }
  let verified = 0,
    missing = 0,
    round = 1
  const record = async (row) => {
    const line = JSON.stringify({ round, ...row })
    await appendFile(file, line + '\n', { mode: 0o600 })
    console.error(line)
  }
  try {
    await unlink(preview)
    await record({ state: 'started', run, plan })
    await runtime(async (io) => {
      for (; round <= rounds; round++) {
        if (round > 1) {
          const next = Date.now() + interval * 1000
          while (Date.now() < next && !(await stopping()))
            await sleep(Math.min(1000, next - Date.now()))
        }
        if (await stopping()) break
        await io(
          {
            mode: 'collect',
            ids: targets.map((t) => t.deviceNo),
            firmware: targets.map((t) => t.firmware),
          },
          async ({ seen, diagnostic }, readOne) => {
            if (diagnostic?.windows)
              await record({
                state: 'scan',
                windows: diagnostic.windows,
                radio: diagnostic.radio,
              })
            for (const [i, t] of targets.entries()) {
              if (await stopping()) break
              if (!seen.includes(t.deviceNo)) {
                missing++
                await record({ index: t.index, state: 'not_seen' })
                continue
              }
              const fresh = await access(s)
              check(fresh.username === p.username, '账号已改变。')
              requirePage(fresh, 'biz/deviceReport', 'biz:deviceReport:add')
              requirePage(fresh, 'biz/deviceReport', 'biz:deviceReport:list')
              await recheck(s, fresh, t, items[i])
              if (await stopping()) break
              await record({ state: 'reading', index: t.index })
              const sample = await readOne(t.deviceNo)
              await submit(s, fresh, t, items[i], sample, record)
              verified++
              if (targets.length === 1 && rounds === 1)
                await writeFile(
                  pilot(t.firmware),
                  JSON.stringify({ target: hash(t) }),
                  {
                    mode: 0o600,
                  },
                )
            }
          },
        )
      }
    })
    return {
      state: (await stopping())
        ? 'stopped'
        : missing
          ? 'incomplete'
          : 'complete',
      verified,
      missing,
      file,
    }
  } catch (e) {
    await record({ state: 'stopped_for_review' })
    throw Error(e.message + ' 回执 ' + file)
  } finally {
    await unlink(active)
  }
}
