import { createHash } from 'node:crypto'

// Reports are already filtered for this device, binding and day, newest first.
const steps = (r) =>
  Number.isSafeInteger(r.stepCountTotal) && r.stepCountTotal >= 0
const battery = (r) =>
  Number.isInteger(r.batteryLevel) &&
  r.batteryLevel >= 0 &&
  r.batteryLevel <= 100
export const pulse = (r) =>
  Number.isInteger(r.heartRate) && r.heartRate > 0 && r.heartRate < 255

export function observations(reports) {
  const hr = reports.find(pulse)
  const samples = reports.filter(steps)
  let stepChange = 'insufficient'
  if (samples.length > 1) {
    const dropped = samples.some(
      (r, i) => i && r.stepCountTotal > samples[i - 1].stepCountTotal,
    )
    const ambiguous = samples.some(
      (r, i) =>
        i &&
        r.reportTime === samples[i - 1].reportTime &&
        r.stepCountTotal !== samples[i - 1].stepCountTotal,
    )
    stepChange =
      dropped || ambiguous
        ? 'inconsistent'
        : samples[0].reportTime === samples.at(-1).reportTime
          ? 'insufficient'
          : samples[0].stepCountTotal > samples.at(-1).stepCountTotal
            ? 'increased'
            : 'unchanged'
  }
  return {
    distinctTimes: new Set(reports.map((r) => r.reportTime)).size,
    stepChange,
    lastPulse: hr ? { time: hr.reportTime, bpm: hr.heartRate } : null,
    batterySeen: reports.some(battery),
  }
}

export function trendEvidence(reports, points) {
  if (!Array.isArray(points)) return { state: 'unavailable' }
  const bucket = (r) =>
    r.reportTime.slice(0, 15) +
    (Number(r.reportTime[15]) < 5 ? '0' : '5') +
    ':00'
  function check(has, matches) {
    const sample = reports.find(has)
    if (!sample) return 'no_sample'
    const found = points.filter((p) => p?.time === bucket(sample))
    return found.length === 1 && has(found[0]) && matches(found[0], sample)
      ? 'present'
      : 'unconfirmed'
  }
  // The student view aggregates all reports within the five-minute window.
  const metrics = {
    steps: check(steps, (p, r) => p.stepCountTotal >= r.stepCountTotal),
    battery: check(battery, () => true),
    heartRate: check(pulse, () => true),
  }
  const states = Object.values(metrics)
  const state = states.includes('unconfirmed')
    ? 'unconfirmed'
    : states.includes('present')
      ? 'present'
      : 'no_sample'
  return { state, ...metrics }
}

// Source attribution for the fixed collector only. This is a consistency check,
// not a signature. A missing source field does not prove the gateway is offline.
export function fixedGatewayEvidence(reports, binding, now = Date.now()) {
  const times = new Set()
  for (const r of reports) {
    if (
      !steps(r) ||
      !battery(r) ||
      r.status !== '0' ||
      r.studentId !== binding.studentId ||
      r.deviceNo !== binding.deviceNo ||
      !r.reportTime ||
      r.reportTime < binding.bindTime ||
      typeof r.rawJson !== 'string'
    )
      continue
    let meta
    try {
      meta = JSON.parse(r.rawJson)
    } catch {
      continue
    }
    if (
      meta?.source_transport !== 'cassia_ble' ||
      meta.adapter !== 'm2-hband-v1' ||
      !['01.63.01.00-7466', '00.63.02.00-7432'].includes(meta.firmware) ||
      meta.bindId !== binding.id ||
      !Number.isSafeInteger(meta.gatewayId) ||
      meta.gatewayId <= 0 ||
      !Number.isSafeInteger(meta.observed_at) ||
      meta.observed_at > now ||
      meta.observed_at <= 0
    )
      continue
    const observed = Date.parse(r.reportTime.replace(' ', 'T') + '+08:00')
    if (!(Math.abs(observed - meta.observed_at) < 1000)) continue
    const digest = createHash('sha256')
      .update([binding.deviceId, binding.id, meta.observed_at].join(':'))
      .digest('hex')
    if (r.msgId === 'm2g-' + digest.slice(0, 40)) times.add(r.reportTime)
  }
  return {
    state: times.size > 1 ? 'repeated' : times.size ? 'single' : 'unconfirmed',
    distinctTimes: times.size,
    latest: [...times].sort().at(-1) ?? null,
  }
}
