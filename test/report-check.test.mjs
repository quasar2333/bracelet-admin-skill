import { test } from 'node:test'
import assert from 'node:assert/strict'
import { observations, trendEvidence } from '../scripts/report-check.mjs'

const first = {
  reportTime: '2025-01-02 09:59:58',
  stepCountTotal: 0,
  heartRate: 75,
  batteryLevel: 83,
}
const second = {
  reportTime: '2025-01-02 10:00:03',
  stepCountTotal: 17,
  heartRate: null,
  batteryLevel: 82,
}
const rows = [second, first]
test('zero is a step sample, missing pulse stays missing, no delta across reset', () => {
  assert.deepEqual(observations(rows), {
    distinctTimes: 2,
    stepChange: 'increased',
    lastPulse: { time: first.reportTime, bpm: 75 },
    batterySeen: true,
  })
  assert.equal(observations([second]).lastPulse, null)
  assert.equal(
    observations([second, { ...first, stepCountTotal: null }]).stepChange,
    'insufficient',
  )
  assert.equal(
    observations([second, { ...first, stepCountTotal: 21 }]).stepChange,
    'inconsistent',
  )
  assert.equal(
    observations([second, { ...first, stepCountTotal: 17 }]).stepChange,
    'unchanged',
  )
  assert.equal(observations([first, first]).stepChange, 'insufficient')
})

test('separate five-minute windows, positive averaged pulse and permission gaps', () => {
  const current = {
    time: '2025-01-02 10:00:00',
    stepCountTotal: 22,
    batteryLevel: 82,
    heartRate: 90,
  }
  const prior = { time: '2025-01-02 09:55:00', heartRate: 76 }
  assert.equal(trendEvidence(rows, null).state, 'unavailable')
  assert.equal(trendEvidence(rows, [current]).heartRate, 'unconfirmed')
  assert.equal(trendEvidence(rows, [current, prior]).state, 'present')
  assert.equal(
    trendEvidence(rows, [current, { ...prior, heartRate: 0 }]).state,
    'unconfirmed',
  )
  assert.equal(trendEvidence([second], [current]).heartRate, 'no_sample')
  assert.equal(
    trendEvidence(rows, [current, prior, current]).steps,
    'unconfirmed',
  )
})

test('conflicting totals at the same timestamp cannot prove motion', () => {
  assert.equal(
    observations([first, { ...first, stepCountTotal: 12 }]).stepChange,
    'inconsistent',
  )
})

test('gateway receipts match the binding, device, source and observed time', async () => {
  const { fixedGatewayEvidence } = await import('../scripts/report-check.mjs')
  const { createHash } = await import('node:crypto')
  const b = { studentId: 12, id: 22, deviceId: 15, deviceNo: '020000000001',
    bindTime: '2025-01-01 18:00:00' }
  const gateway = (row) => {
    const ms = Date.parse(row.reportTime.replace(' ', 'T') + '+08:00') + 420
    return {
      ...row, status: '0', studentId: 12, deviceNo: b.deviceNo,
      msgId: 'm2g-' + createHash('sha256').update('15:22:' + ms).digest('hex').slice(0,40),
      rawJson: JSON.stringify({ source_transport: 'cassia_ble', adapter: 'm2-hband-v1',
        firmware: '00.63.02.00-7432', bindId: 22, gatewayId: 1, observed_at: ms }),
    }
  }
  const [a, z] = rows.map(gateway)
  const check = (list) => fixedGatewayEvidence(list, b)
  assert.deepEqual(check([a,z,a]), {state:'repeated',distinctTimes:2,latest:a.reportTime})
  assert.equal(check([z,z]).state, 'single')
  assert.equal(check([{...a, studentId:null},{...a, deviceNo:'unknown'},
    {...a, rawJson:'?'},{...z, rawJson:z.rawJson.replace('cassia_ble','windows_ble')},
    {...z, reportTime:a.reportTime},{...z, msgId:a.msgId},{...a, status:'1'},
    {...z, batteryLevel:null},{...a, rawJson:null}]).state,'unconfirmed')
  assert.equal(fixedGatewayEvidence([a],{...b,id:99}).state,'unconfirmed')
  assert.equal(fixedGatewayEvidence([a],b,0).state,'unconfirmed')
})
