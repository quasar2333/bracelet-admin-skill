import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  readFile,
  writeFile,
  realpath,
  mkdir,
  stat,
  readdir,
} from 'node:fs/promises'
import path from 'node:path'
import { root, requirePage } from './platform.mjs'

const registration = path.join(root, 'm2-gateway.json')
const entry = 'tools/m2-bridge.mjs'

// Only an operator-selected local installation. Never resolve programs from the photo manifest.
async function fingerprint(home) {
  if (
    !path.isAbsolute(home) ||
    path.basename(home) !== 'bracelet-ota' ||
    (await realpath(home)) !== home
  )
    throw Error('请指定已核对的本地采集器根目录。')
  const files = [
    entry,
    'tools/hband_data_inspect.py',
    'tools/hband_controls_inspect.py',
    'local/bin/macos_ble_probe',
    '../bracelet-admin-skill/references/pages.json',
  ]
  for (const [folder, extension] of [
    ['campus_control', '.py'],
    ['../bracelet-admin-skill/scripts', '.mjs'],
  ]) {
    for (const name of await readdir(path.resolve(home, folder))) {
      if (name.endsWith(extension)) files.push(folder + '/' + name)
    }
  }
  const hash = createHash('sha256')
  for (const name of files.sort()) {
    const file = path.resolve(home, name)
    const meta = await stat(file)
    if (
      !meta.isFile() ||
      (await realpath(file)) !== file ||
      meta.uid !== process.getuid() ||
      meta.mode & 0o022
    )
      throw Error('采集器文件所有者、路径或写入权限不符合要求。')
    const data = await readFile(file)
    hash.update(JSON.stringify([name, data.length])).update(data)
  }
  return hash.digest('hex')
}
export async function gateway(flags, profile) {
  const local = flags.link !== undefined || flags.status || flags.stop
  if (local && Object.keys(flags).length !== 1)
    throw Error('登记、查看和停止必须分别使用。')
  if (process.platform !== 'darwin')
    throw Error('本地 M2 网关需要已配置蓝牙的 Mac。')
  if (flags.link !== undefined) {
    if (!path.isAbsolute(flags.link))
      throw Error('登记需提供已核实的绝对路径。')
    const home = await realpath(flags.link)
    const sha256 = await fingerprint(home)
    await mkdir(root, { recursive: true, mode: 0o700 })
    await writeFile(registration, JSON.stringify({ home, sha256 }), {
      mode: 0o600,
      flag: 'wx',
    })
    return { state: 'linked', home }
  }
  if (!local) {
    if (!profile || !flags.file || Boolean(flags.run) !== Boolean(flags.plan))
      throw Error('请先用 --file 预检，执行时同时给出 --run 和 --plan。')
    requirePage(profile, 'biz/deviceReport', 'biz:deviceReport:add')
    requirePage(profile, 'biz/deviceReport', 'biz:deviceReport:list')
  }
  const info = await readFile(registration, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!info) {
    if (flags.status) return { state: 'not_linked' }
    throw Error('尚未登记本地采集器。')
  }
  const { home, sha256 } = JSON.parse(info)
  if ((await fingerprint(home)) !== sha256)
    throw Error('采集器内容已变化，请核实本地版本后重新登记。')
  const args = [path.join(home, entry)]
  for (const name of ['file', 'rounds', 'interval', 'plan']) {
    if (flags[name] !== undefined)
      args.push(
        '--' +
          name +
          '=' +
          (name === 'file' ? path.resolve(flags[name]) : flags[name]),
      )
  }
  for (const name of ['run', 'pulse', 'history', 'stop', 'status'])
    if (flags[name]) args.push('--' + name)
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: home,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, BRACELET_CONFIG_DIR: path.resolve(root) },
    })
    child.once('error', reject)
    child.once('close', resolve)
  })
  if (code !== 0)
    throw Error('采集器已停止，请检查上一条消息与本机回执，不要盲目重试。')
}
