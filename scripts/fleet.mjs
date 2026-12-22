import { call, requirePage } from './platform.mjs'
import { inventory } from './photos.mjs'

export const supported = (r) => r.model?.toUpperCase() === 'M2' &&
  ['01.63.01.00-7466', '00.63.02.00-7432'].includes(r.firmware)

export function enrollmentScope(profile, selection) {
  const all = [...selection.pending, ...selection.existing]
  return {
    register: profile.fleetAdmin ? all.filter(supported) : [],
    review: all.filter((r) => r.model?.toUpperCase() === 'M2' &&
      (!profile.fleetAdmin || !supported(r))).map((r) => ({
        index: r.index,
        reason: supported(r) ? '需要平台管理员或运维管理员登记' : '需核对完整固件或采集适配',
      })),
  }
}

export async function roster(s, profile) {
  if (!profile.fleetAdmin) throw new Error('需平台管理员或运维管理员核对采集登记。')
  requirePage(profile, 'biz/deviceInfo', 'biz:deviceInfo:list')
  requirePage(profile, 'biz/deviceReport', 'biz:deviceReport:list')
  const res = await call(s, '/biz/deviceReport/fleet-status')
  const rows = res.data?.rows
  if (!Array.isArray(rows) || new Set(rows.map((r) => r.deviceNo)).size !== rows.length)
    throw new Error('未能核对设备采集清单。')
  return new Map(rows.map((r) => [r.deviceNo, r]))
}

export async function registerFleet(s, profile, rows) {
  if (!profile.fleetAdmin) throw new Error('未获采集登记权限。')
  const devices = await inventory(s, profile)
  const result = []
  for (const r of rows) {
    const d = devices.get(r.deviceNo)
    const item = { index: r.index, registered: false }
    result.push(item)
    if (!supported(r) || !Number.isSafeInteger(d?.id) || d.id <= 0 || d.deviceNo !== r.deviceNo) {
      item.reason = '建档或设备编号未通过回读'
      continue
    }
    try {
      const { data } = await call(s, '/biz/deviceReport/m2-register', {
        method: 'POST',
        json: { deviceId: d.id, deviceNo: r.deviceNo, model: 'M2', firmware: r.firmware, verified: true },
      })
      if (!Number.isSafeInteger(data?.seq) || data.seq <= 0 || typeof data.accepted !== 'boolean')
        throw new Error('采集登记回执不完整，请先核对平台。')
      Object.assign(item, { registered: true, seq: data.seq, accepted: data.accepted })
    } catch (err) {
      item.reason = err.message
      if (['network', 401, 403, 404].includes(err.code)) {
        for (const rest of rows.slice(result.length))
          result.push({ index: rest.index, registered: false, reason: '本次未尝试' })
        break
      }
    }
  }
  return result
}
