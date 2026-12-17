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
