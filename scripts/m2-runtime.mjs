// Pinned Windows x64 embeddable Python + wheel files. No pip, shell or global install.
import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  writeFile,
} from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { unzipSync } from 'fflate'
import { root } from './platform.mjs'

const files = JSON.parse(
  await readFile(
    new URL('../references/windows-runtime.json', import.meta.url),
  ),
)
const worker = fileURLToPath(new URL('./m2_ble.py', import.meta.url))
const cache = path.join(root, 'windows-ble')
const hash = (b) => createHash('sha256').update(b).digest('hex')

async function download(item, folder, offline) {
  const link = new URL(item.url)
  if (
    !['https://www.python.org', 'https://files.pythonhosted.org'].includes(
      link.origin,
    )
  )
    throw Error('依赖来源异常')
  const key = path.join(folder, item.sha256)
  let data
  try {
    data = await readFile(key)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    if (offline) {
      const name = decodeURIComponent(link.pathname.split('/').at(-1))
      if (!/^[a-zA-Z0-9_!.-]+\.(whl|zip)$/.test(name))
        throw Error('离线组件名称无效。')
      data = await readFile(path.join(offline, name))
    } else
      try {
        const res = await fetch(link, {
          redirect: 'error',
          signal: AbortSignal.timeout(60000),
        })
        if (!res.ok) throw Error()
        data = Buffer.from(await res.arrayBuffer())
      } catch {
        throw Error(
          '无法下载蓝牙组件，请检查网络后重试 m2 --setup。来源 ' + link.host,
        )
      }
  }
  if (data.length !== item.bytes || hash(data) !== item.sha256)
    throw Error('蓝牙组件校验失败，未运行')
  await writeFile(key, data, { flag: 'wx', mode: 0o600 }).catch((e) => {
    if (e.code !== 'EEXIST') throw e
  })
  return data
}

async function contents(get) {
  const entries = new Map()
  for (const item of files) {
    const data = await get(item)
    if (data.length !== item.bytes || hash(data) !== item.sha256)
      throw Error('蓝牙组件校验失败，未运行')
    for (const [name, bytes] of Object.entries(unzipSync(data))) {
      if (name.endsWith('/')) continue
      if (
        name
          .split('/')
          .some((s) => !s || s === '.' || s === '..' || /[\\:]/.test(s))
      )
        throw Error('组件路径无效')
      if (entries.has(name)) throw Error('组件路径重复')
      entries.set(name, bytes)
    }
  }
  return entries
}

const unexpected = () => {
  throw Error('蓝牙运行目录与组件不符，已停止。请核查本机缓存，不要重发。')
}

// Check the entire tree, including extra modules, without trusting an on-disk manifest.
export async function verifyTree(dir, entries) {
  const expected = new Map()
  for (const [name, bytes] of entries) {
    const parts = name.split('/')
    for (let i = 1; i < parts.length; i++)
      expected.set(parts.slice(0, i).join('/'), null)
    expected.set(name, bytes)
  }
  async function walk(prefix) {
    const here = path.join(dir, prefix)
    const meta = await lstat(here)
    if (!meta.isDirectory() || meta.isSymbolicLink()) unexpected()
    for (const file of await readdir(here)) {
      const key = prefix ? prefix + '/' + file : file
      const bytes = expected.get(key)
      if (bytes === undefined) unexpected()
      expected.delete(key)
      if (bytes === null) await walk(key)
      else {
        const full = path.join(here, file)
        const st = await lstat(full)
        if (
          !st.isFile() ||
          st.nlink !== 1 ||
          st.size !== bytes.length ||
          !(await readFile(full)).equals(bytes)
        )
          unexpected()
      }
    }
  }
  await walk('')
  if (expected.size) unexpected()
}

// A verified, versioned runtime avoids mass removal at the end of a successful upload.
export async function prepare(folder, get) {
  const entries = await contents(get)
  const dir = path.join(
    folder,
    'runtime-' + hash(JSON.stringify(files)).slice(0, 24),
  )
  const existing = await lstat(dir).catch((err) => {
    if (err.code !== 'ENOENT') throw err
    return null
  })
  if (!existing) {
    const staging = await mkdtemp(path.join(folder, 'prepare-'))
    for (const [name, bytes] of entries) {
      const out = path.join(staging, name)
      await mkdir(path.dirname(out), { recursive: true })
      await writeFile(out, bytes, { flag: 'wx' })
    }
    await rename(staging, dir)
  }
  await verifyTree(dir, entries)
  return dir
}

export async function withRuntime(fn, offline) {
  if (process.platform !== 'win32' || process.arch !== 'x64')
    throw Error('本试点需要 64 位 Windows 和 x64 Node.js。Mac 使用 gateway。')
  await mkdir(cache, { recursive: true, mode: 0o700 })
  const dir = await prepare(cache, (item) => download(item, cache, offline))
  return fn((job, callback) => exchange(dir, job, callback))
}
async function exchange(dir, job, callback) {
  const env = Object.fromEntries(
    ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'USERPROFILE']
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]]),
  )
  const child = spawn(
    path.join(dir, 'python.exe'),
    ['-I', '-B', '-X', 'utf8', worker],
    { cwd: dir, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
  )
  const done = once(child, 'close').catch(() => [-1])
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  child.stdin.on('error', () => {})
  async function receive(request) {
    child.stdin.write(request + '\n')
    let alarm
    try {
      const row = await Promise.race([
        lines.next(),
        new Promise((_, reject) => {
          alarm = setTimeout(() => {
            child.kill()
            reject(Error('本机蓝牙进程超时，请核对连接，不要重发。'))
          }, 100000)
        }),
      ])
      if (row.done) throw Error('蓝牙进程提前退出，检查系统兼容性和蓝牙权限。')
      const msg = JSON.parse(row.value)
      if (msg.error) {
        const error = Error(
          '本机蓝牙停止，阶段 ' + msg.stage + '，代码 ' + msg.error + '。',
        )
        error.ble = {
          code: msg.error,
          stage: msg.stage,
          released: msg.released === true ? true : null,
        }
        throw error
      }
      return msg
    } finally {
      clearTimeout(alarm)
    }
  }
  let result
  try {
    const first = await receive(JSON.stringify(job))
    result = callback
      ? await callback(first, (id) => receive('read ' + id))
      : first
  } finally {
    child.stdin.end()
    await done
  }
  if ((await done)[0] !== 0) throw Error('采集器退出异常，请核对回执。')
  return result
}
