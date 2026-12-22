import { roster, enrollmentScope } from './fleet.mjs'
import { readFile } from 'node:fs/promises'
import { fixedGatewayEvidence, observations, pulse, trendEvidence } from './report-check.mjs'
import { call, requirePage } from './platform.mjs'
import {
  deviceNo,
  deviceWorkbook,
  enrollment,
  inventory,
  inspectPhotos,
  photos,
} from './photos.mjs'

export async function list(s, profile, resource, filters = {}) {
  requirePage(profile, 'biz/' + resource, 'biz:' + resource + ':list')
  const result = await call(s, '/biz/' + resource + '/list', {
    query: { ...filters, pageNum: 1, pageSize: 200 },
  })
  if (!Array.isArray(result.rows) || result.total !== result.rows.length)
    throw new Error('结果过多或分页不完整，请缩小范围。')
  return result.rows
}
const validId = (n) => Number.isSafeInteger(n) && n > 0
export async function findDevice(s, profile, id, index) {
  if (!id || deviceNo(id) !== id) throw new Error('需要规范设备编号。')
  const byId = index ?? (await inventory(s, profile))
  const device = byId.get(id)
  if (!validId(device?.id))
    throw new Error('无法唯一匹配设备，请检查建档结果和编号格式。')
  return device
}
export async function binding(s, profile, device, studentId) {
  const byDevice = await list(s, profile, 'studentDeviceBind', {
    deviceId: device.id,
    bindStatus: '0',
  })
  if (!byDevice.length && !studentId) return null
  const sid = studentId ?? byDevice[0].studentId
  if (!validId(sid)) throw new Error('学生 ID 无效。')
  const byStudent = await list(s, profile, 'studentDeviceBind', {
    studentId: sid,
    bindStatus: '0',
  })
  if (!byDevice.length && !byStudent.length) return null
  const b = byDevice[0]
  if (
    byDevice.length !== 1 ||
    byStudent.length !== 1 ||
    !validId(b.id) ||
    b.id !== byStudent[0].id ||
    b.deviceId !== device.id ||
    b.deviceNo !== device.deviceNo ||
    b.studentId !== sid ||
    b.bindStatus !== '0' ||
    b.unbindTime
  )
    throw new Error('当前绑定不一致或已被占用，已停止，未执行换绑。')
  return b
}
async function pairing(s, profile, file, handover) {
  requirePage(profile, 'biz/studentDeviceBind', 'biz:studentDeviceBind:add')
  const rows = JSON.parse(await readFile(file, 'utf8'))
  if (!Array.isArray(rows) || !rows.length)
    throw new Error('需要非空绑定清单。')
  if (
    rows.some(
      (r) =>
        r &&
        ['verified', 'model', 'firmware', 'tp'].some((key) =>
          Object.hasOwn(r, key),
        ),
    )
  ) {
    const checked = inspectPhotos(rows)
    if (checked.review.length || checked.duplicates.length)
      throw new Error(
        '按照片绑定时需要每只手环仅一张已核实的照片，请先处理待复核项和重复项。',
      )
  }
  const devices = await inventory(s, profile)
  const registry = handover ? await roster(s, profile) : null
  const pending = [],
    existing = [],
    used = new Set(),
    students = new Set()
  for (const [i, row] of rows.entries()) {
    const id = deviceNo(row.mac)
    if (
      !id ||
      used.has(id) ||
      !validId(row.classId) ||
      typeof row.studentNo !== 'string' ||
      !/^[a-zA-Z0-9-]{1,50}$/.test(row.studentNo)
    )
      throw new Error('第 ' + (i + 1) + ' 行需唯一 MAC、班级 ID 和文本学号。')
    used.add(id)
    const matches = (
      await list(s, profile, 'studentInfo', {
        classId: row.classId,
        studentNo: row.studentNo,
      })
    ).filter((r) => r.studentNo === row.studentNo && r.classId === row.classId)
    if (
      matches.length !== 1 ||
      !validId(matches[0].id) ||
      students.has(matches[0].id)
    )
      throw new Error('第 ' + (i + 1) + ' 行学生不唯一或重复。')
    const studentId = matches[0].id
    students.add(studentId)
    const device = await findDevice(s, profile, id, devices)
    const b = await binding(s, profile, device, studentId)
    const enrolled = registry?.get(id)
    if (handover && (!Number.isSafeInteger(enrolled?.seq) || enrolled.seq <= 0 ||
        device.deviceNo !== id || !['DEVICE', 'NEXT_DAY', 'ISSUED'].includes(enrolled.phase)))
      throw new Error('第 ' + (i + 1) + ' 行需核对 M2 采集登记及交接状态。')
    const target = {
      index: i + 1,
      deviceNo: id,
      deviceId: device.id,
      platformNo: device.deviceNo,
      ...(handover ? { bindId: b?.id ?? null, seq: enrolled.seq } : {}),
      studentId,
      classId: row.classId,
      studentNo: row.studentNo,
    }
    ;(b ? existing : pending).push(target)
  }
  return { pending, existing }
}

export async function onboarding(s, profile, type, file, handover = false) {
  if (!file) throw new Error('请指定 --file。')
  if (type === 'pair') return pairing(s, profile, file, handover)
  const selection = await enrollment(s, profile, file)
  return { ...selection, fleet: enrollmentScope(profile, selection) }
}

export async function confirmHandover(s, profile, target) {
  if (!profile.fleetAdmin) throw new Error('未获交接确认权限。')
  const device = { id: target.deviceId, deviceNo: target.platformNo }
  const b = await binding(s, profile, device, target.studentId)
  if (!b || (target.bindId != null && target.bindId !== b.id)) throw new Error('交接前绑定发生变化。')
  const { data } = await call(s, '/biz/deviceReport/m2-handover', {
    method: 'POST',
    json: { deviceId: target.deviceId, deviceNo: target.deviceNo, studentId: target.studentId,
      bindId: b.id, confirmed: true },
  })
  if (data?.seq !== target.seq || !/^\d{4}-\d{2}-\d{2}$/.test(data?.effective))
    throw new Error('交接回执待核实，请查平台。')
  return { msg: '已确认交接，计入学生的起始日为 ' + data.effective }
}

export async function submitDevices(s, profile, targets) {
  const ids = targets.map((t) => t.deviceNo)
  const form = new FormData()
  form.append('file', new Blob([deviceWorkbook(ids)]), 'devices.xlsx')
  let accepted = false
  try {
    await call(s, '/biz/deviceInfo/importData', {
      method: 'POST',
      query: { updateSupport: false },
      body: form,
    })
    accepted = true
  } catch {
    /* A failed import can still commit valid rows. Reconcile once. */
  }
  const found = await inventory(s, profile)
  return {
    accepted,
    found: ids.filter((id) => found.get(id)),
    missing: ids.filter((id) => !found.get(id)),
  }
}

export async function submitPair(s, profile, target) {
  const { studentId, deviceId, deviceNo: id } = target
  const matches = (
    await list(s, profile, 'deviceInfo', { deviceNo: target.platformNo })
  ).filter(
    (d) => d.deviceNo === target.platformNo && deviceNo(d.deviceNo) === id,
  )
  const device = matches[0]
  if (
    matches.length !== 1 ||
    device.id !== deviceId ||
    (await binding(s, profile, device, studentId))
  )
    throw new Error('绑定已变化。')
  await call(s, '/biz/studentDeviceBind', {
    method: 'POST',
    json: { studentId, deviceId, bindStatus: '0' },
  })
  if (!(await binding(s, profile, device, studentId)))
    throw new Error('绑定回读未通过。')
  return { msg: '已绑定并回读。' }
}

export async function followUp(s, profile, file, trend = false) {
  if (!file) throw new Error('请指定 --file 设备照片核对清单。')
  const { report } = await photos({ file })
  const devices = []
  const inventoryIndex = await inventory(s, profile)
  const collection = profile.fleetAdmin ? await roster(s, profile).catch(() => null) : null
  const day = new Intl.DateTimeFormat('sv-SE', {
    dateStyle: 'short',
    timeZone: 'Asia/Shanghai',
  }).format(new Date())
  for (const { deviceNo: id, screen, index } of report.ready) {
    const row = { index, deviceNo: id, screen }
    devices.push(row)
    const live = collection?.get(id)
    if (live) {
      const { seq, reported, state, phase, gateway, attemptGateway, accepted } = live
      row.collection = { seq, reported, state, phase, gateway, attemptGateway, accepted }
    } else if (profile.fleetAdmin) row.collection = { state: collection ? 'NOT_LISTED' : 'UNAVAILABLE' }
    try {
      const device = await findDevice(s, profile, id, inventoryIndex)
      const b = await binding(s, profile, device)
      if (!b) {
        row.state = 'unbound'
        continue
      }
      requirePage(profile, 'biz/deviceReport', 'biz:deviceReport:list')
      const data = await call(s, '/biz/deviceReport/list', {
        query: {
          deviceNo: device.deviceNo,
          ownerStudentId: b.studentId,
          reportTimeBegin: day + ' 00:00:00',
          reportTimeEnd: day + ' 23:59:59',
          pageNum: 1,
          pageSize: 20,
        },
      })
      if (!Array.isArray(data.rows) || !b.bindTime)
        throw new Error('无法确认报告和绑定时间。')
      const reports = data.rows
        .filter(
          (r) =>
            r.deviceNo === device.deviceNo &&
            (r.studentId == null || r.studentId === b.studentId) &&
            typeof r.reportTime === 'string' &&
            r.reportTime.startsWith(day + ' ') &&
            r.reportTime >= b.bindTime &&
            r.status === '0',
        )
        .sort((a, b) => b.reportTime.localeCompare(a.reportTime))
      row.fixedGateway = fixedGatewayEvidence(reports, b)
      const last = reports[0]
      row.state = 'no_recent_report'
      if (last) {
        const age =
          Date.now() - Date.parse(last.reportTime.replace(' ', 'T') + '+08:00')
        row.state =
          age >= 0 && age <= 15 * 60000
            ? 'recent_record'
            : 'older_or_clock_skew'
        row.latest = last.reportTime
        row.steps = last.stepCountTotal
        row.battery = last.batteryLevel
        Object.assign(row, observations(reports))
        row.heartRate = pulse(last) ? last.heartRate : null
        if (trend) {
          try {
            const result = await call(
              s,
              '/biz/deviceReport/student-day-trend',
              {
                query: { studentId: b.studentId, reportDate: day },
              },
            )
            row.trend = trendEvidence(reports, result.data?.deviceTrend)
          } catch {
            row.trend = { state: 'unavailable' }
          }
        }
      }
    } catch (e) {
      row.state = 'unverified'
      row.reason = e.message
    }
  }
  return {
    devices,
    review: report.review,
    duplicates: report.duplicates,
    counts: devices.reduce((counts, row) => {
      counts[row.state] = (counts[row.state] ?? 0) + 1
      return counts
    }, {}),
    note: '每只检查当日返回的前 20 条，限当前绑定。学生趋势是五分钟汇总。最近有记录不证明持续采集或全指标可用。',
  }
}
