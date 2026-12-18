import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

test('bench requires an explicit watch and clock confirmation, never issues platform or pilot writes', async (ctx) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'm2-local-'))
  ctx.after(() => rm(root, { recursive: true, force: true }))
  process.env.BRACELET_CONFIG_DIR = root
  const { localM2 } = await import('../scripts/m2.mjs')
  ctx.mock.method(Date, 'now', () => Date.parse('2026-11-10T03:33:22Z'))
  const network = ctx.mock.method(globalThis, 'fetch', () => {
    throw Error('unexpected network')
  })
  const file = path.join(root, 'local.json')
  const first = '020000000001',
    second = '020000000002'
  const firmware = '00.63.02.00-7432'
  await writeFile(
    file,
    JSON.stringify(
      [first, second].map((mac) => ({
        mac,
        firmware,
        model: 'M2',
        verified: true,
      })),
    ),
  )
  const base = { file, index: '2', bench: true }
  const run = { ...base, clock: true }
  let seen = [second],
    calls = 0,
    released = true
  const runtime = (fn) =>
    fn((job, callback) => {
      assert.deepEqual(job, {
        mode: 'collect',
        ids: [second],
        firmware: [firmware],
      })
      return callback({ seen }, async (id) => {
        assert.equal(id, second)
        calls++
        return {
          id,
          firmware,
          steps: 0,
          battery: 71,
          released,
          observed: new Date(Date.now()).toISOString(),
        }
      })
    })
  assert.equal((await localM2(base, runtime)).state, 'bench_preview')
  for (const opts of [
    { ...run, all: true },
    { ...run, run: true },
    { ...run, rounds: '2' },
    { file, clock: true },
    { file, bench: true, clock: true },
  ]) {
    await assert.rejects(localM2(opts, runtime))
  }
  assert.equal(calls, 0)
  const result = await localM2(run, runtime)
  assert.equal(result.state, 'bench_verified')
  assert.equal(result.steps, 0)
  assert.equal(result.uploaded, false)
  assert.equal(JSON.stringify(result).includes(second), false)
  seen = []
  assert.equal((await localM2(run, runtime)).state, 'not_seen')
  assert.equal(calls, 1)
  seen = [second]
  released = false
  await assert.rejects(localM2(run, runtime), /断开/)
  for (const proof of [true, null]) {
    const fail = () => {
      const error = Error('attached status only')
      error.ble = { stage: 'connect', code: 'TimeoutError', released: proof }
      throw error
    }
    const failed = await localM2(run, fail)
    assert.equal(failed.state, 'bench_failed')
    assert.equal(failed.released, proof)
    assert.equal(failed.uploaded, false)
    assert.equal(failed.stage, 'connect')
    assert.equal(failed.steps, undefined)
  }
  assert.equal(network.mock.callCount(), 0)
  assert.deepEqual(await readdir(path.join(root, 'm2-windows')), [])
})

test('nearby checks address type without connecting or displaying an alternate address', async (ctx) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'm2-nearby-'))
  ctx.after(() => rm(root,{ recursive: true, force: true }))
  const { localM2 } = await import('../scripts/m2.mjs')
  const file = path.join(root,'input.json')
  const ids = ['020000000001','020000000002','020000000003']
  await writeFile(file, JSON.stringify(ids.map(mac => ({
    mac, firmware: '01.63.01.00-7466', model:'M2',verified:true,
  }))))
  const result = await localM2({file, all:true, nearby:true}, fn => fn(job => {
    assert.deepEqual(job,{mode:'nearby', ids})
    return { seen:ids.slice(0,2), diagnostic:{
      reasons:['manufacturer_and_name','manufacturer_and_name','conflict'],
      links:[{sameAddress:true,addressType:'public'}, {sameAddress:false,addressType:'random'},null],
    } }
  }))
  assert.deepEqual(result.items.map(x=>x.addressType), ['public',null,null])
  assert.deepEqual(result.items.map(x=>x.sameAddress), [true,false,null])
  for (const mac of ids) assert.equal(JSON.stringify(result).includes(mac), false)
})
