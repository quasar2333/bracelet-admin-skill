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
