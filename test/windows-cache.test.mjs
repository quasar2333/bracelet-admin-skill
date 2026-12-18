import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, link, unlink } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { verifyTree, prepare } from '../scripts/m2-runtime.mjs'

test('Windows runtime rejects incomplete or changed content, links and extra modules', async (ctx) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'm2-cache-'))
  ctx.after(() => rm(dir, { recursive: true, force: true }))
  const runtime = path.join(dir, 'runtime')
  await mkdir(path.join(runtime, 'pkg'), { recursive: true })
  const manifest = new Map([['pkg/a', Buffer.from('good')]])
  const file = path.join(runtime, 'pkg', 'a')
  const check = () => verifyTree(runtime, manifest)
  await assert.rejects(check, /蓝牙运行目录/)
  await writeFile(file, 'good')
  await check()
  await check()
  await writeFile(file, 'evil')
  await assert.rejects(check, /蓝牙运行目录/)
  await writeFile(file, 'good')
  await link(file, path.join(dir, 'second'))
  await assert.rejects(check, /蓝牙运行目录/)
  await unlink(path.join(dir, 'second'))
  await check()
  await writeFile(path.join(runtime, 'asyncio.py'), 'pass')
  await assert.rejects(check, /蓝牙运行目录/)
  await assert.rejects(
    prepare(runtime, async () => Buffer.alloc(0)),
    /蓝牙组件校验失败/,
  )
})
