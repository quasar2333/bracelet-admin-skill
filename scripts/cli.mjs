#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import {
  access,
  checkCommand,
  call,
  forget,
  guide,
  requirePage,
  session,
} from './platform.mjs'
import { apply, batch, plan, query, receipt, template } from './operations.mjs'
import { login, runPage } from './browser.mjs'
import { checkUpdate } from './updates.mjs'
import { photos, deviceWorkbook } from './photos.mjs'
import { followUp } from './onboarding.mjs'
import { gateway } from './gateway.mjs'
import { localM2, collectM2 } from './m2.mjs'
import { install } from './install.mjs'

const commands = {
  install: { dir: 'string', upgrade: 'boolean' },
  'check-update': {},
  photos: {
    image: 'many',
    dir: 'string',
    file: 'string',
    out: 'string',
    xlsx: 'string',
  },
  enroll: { file: 'string' },
  pair: { file: 'string', handover: 'boolean' },
  verify: { file: 'string', out: 'string', trend: 'boolean' },
  m2: {
    setup: 'boolean',
    offline: 'string',
    nearby: 'boolean',
    bench: 'boolean',
    clock: 'boolean',
    file: 'string',
    index: 'string',
    all: 'boolean',
    rounds: 'string',
    interval: 'string',
    run: 'boolean',
    plan: 'string',
    status: 'boolean',
    stop: 'boolean',
  },
  gateway: {
    file: 'string',
    rounds: 'string',
    interval: 'string',
    pulse: 'boolean',
    history: 'boolean',
    run: 'boolean',
    plan: 'string',
    status: 'boolean',
    stop: 'boolean',
    link: 'string',
  },
  login: { url: 'string' },
  status: {},
  guide: {},
  catalog: {},
  logout: {},
  sync: { fixed: 'boolean', students: 'string', 'class-id': 'string' },
  import: { file: 'string', batch: 'string', overwrite: 'boolean' },
  template: { batch: 'string', out: 'string' },
  apply: {},
  receipt: {},
  query: { filter: 'many', page: 'string', size: 'string', out: 'string' },
  batch: { tasks: 'boolean', offset: 'string', out: 'string' },
  page: {
    steps: 'string',
    'read-only': 'boolean',
    apply: 'boolean',
    out: 'string',
  },
  report: { out: 'string' },
}
const help =
  'bracelet-admin check-update | install [workbuddy|codex|claude|agents] [--upgrade] | photos --image 照片 或 --file 清单 | enroll/verify --file 清单 | pair --file 清单 [--handover] | m2 --setup / --bench --file 清单 --index 序号 [--clock] / --file 清单 [--index 序号 | --all] | gateway --file 清单 或 --status 或 --stop | status | login [--url URL] | guide | catalog [页面键] | query 类型 | sync --fixed / --students ID,ID / --class-id ID | import 类型 --file 文件 | template 类型 --out 文件 | apply 预览号 | receipt 预览号 | batch 批次号 | report --out 文件 | page 页面键 | logout。详细参数见 references/commands.md。'

async function saveOutput(file, data) {
  if (!file) throw new Error('请指定 --out 新文件。')
  await writeFile(file, data, { flag: 'wx', mode: 0o600 })
  return { saved: file }
}
function pageOf(profile, key) {
  if (key === 'home') return { key, title: '驾驶舱', path: '/index' }
  if (key === 'profile')
    return { key, title: '个人中心', path: '/user/profile' }
  return requirePage(profile, key)
}
async function main(args) {
  const [cmd, ...rest] = args
  const update = await checkUpdate()
  if (cmd === 'check-update' && !rest.length) return update
  if (['update_available', 'unavailable'].includes(update.state))
    console.error(JSON.stringify({ update }))
  if (!cmd || ['help', '-h', '--help'].includes(cmd)) return { help }
  if (!Object.hasOwn(commands, cmd)) throw new Error(help)
  const options = Object.fromEntries(
    Object.entries(commands[cmd]).map(([k, type]) => [
      k,
      type === 'many' ? { type: 'string', multiple: true } : { type },
    ]),
  )
  const { values: flags, positionals } = parseArgs({
    args: rest,
    options,
    allowPositionals: true,
    strict: true,
  })
  const optional = ['catalog', 'install'],
    required = [
      'apply',
      'receipt',
      'template',
      'query',
      'batch',
      'page',
      'import',
    ]
  if (
    positionals.length >
      (optional.includes(cmd) || required.includes(cmd) ? 1 : 0) ||
    (required.includes(cmd) && positionals.length !== 1)
  )
    throw new Error(help)
  const [arg] = positionals
  if (cmd === 'install')
    return install(arg || 'workbuddy', flags.dir, flags.upgrade)
  if (cmd === 'photos') {
    const { rows, report } = await photos(flags)
    const output = { ...report }
    if (flags.out)
      output.file = (
        await saveOutput(flags.out, JSON.stringify(rows, null, 2))
      ).saved
    else if (!flags.file) output.candidates = rows
    if (flags.xlsx) {
      if (!/\.xlsx$/i.test(flags.xlsx)) throw new Error('请选择 .xlsx 新文件。')
      output.workbook = (
        await saveOutput(
          flags.xlsx,
          deviceWorkbook(report.ready.map((r) => r.deviceNo)),
        )
      ).saved
    }
    return output
  }
  if (cmd === 'gateway' && (flags.stop || flags.status || flags.link))
    return gateway(flags)
  if (
    cmd === 'm2' &&
    (flags.setup ||
      flags.nearby ||
      flags.bench ||
      flags.clock ||
      flags.stop ||
      flags.status)
  )
    return localM2(flags)
  const s = await session()
  if (cmd === 'login')
    return login(flags.url || process.env.BRACELET_PLATFORM_URL || s?.origin)
  if (cmd === 'logout') {
    if (s) {
      try {
        await call(s, '/logout', { method: 'POST' })
      } catch (e) {
        if (e.code !== 401)
          return forget().then(() => ({
            state: 'cleared_locally',
            message: '本机已退出，平台端会话注销未得到确认。',
          }))
      }
      await forget()
    }
    return { state: 'signed_out' }
  }
  if (!s) {
    if (cmd === 'status') return { state: 'unconfigured', next: 'login' }
    throw new Error('尚未配置账号，请运行 login。')
  }
  let profile
  try {
    profile = await access(s)
  } catch (e) {
    if (cmd === 'status' && [401, 'role'].includes(e.code))
      return {
        state: e.code === 401 ? 'expired' : 'unsupported_account',
        next: 'login',
      }
    throw e
  }
  checkCommand(profile, cmd, arg)
  if (cmd === 'm2') return collectM2(s, profile, flags)
  if (cmd === 'gateway') return gateway(flags, profile)
  if (cmd === 'status')
    return {
      state: 'ready',
      account: profile.username,
      menuCount: profile.menu.length,
      mode: profile.onboardingAdmin ? 'onboarding_admin' : 'ordinary',
    }
  if (cmd === 'guide') return guide(profile)
  if (cmd === 'catalog')
    return arg
      ? pageOf(profile, arg)
      : {
          pages: profile.menu,
          common: profile.onboardingAdmin ? [] : ['home', 'profile'],
          more: '功能目录见 references/catalog.md；报告权限由平台单独核验。',
        }
  if (['sync', 'import', 'enroll', 'pair'].includes(cmd))
    return plan(s, profile, cmd, arg, flags)
  if (cmd === 'apply') return apply(s, profile, arg)
  if (cmd === 'receipt') return receipt(s, arg)
  if (cmd === 'template')
    return saveOutput(flags.out, await template(s, profile, arg, flags.batch))
  if (cmd === 'report') {
    if ((await call(s, '/biz/schoolSportsReport/capability')).data !== true)
      throw new Error('当前账号未获全校体育报告导出权限。')
    if (!flags.out) throw new Error('请指定 --out 新文件。')
    return saveOutput(
      flags.out,
      await call(s, '/biz/schoolSportsReport/export', {
        method: 'POST',
        binary: true,
      }),
    )
  }
  let result
  if (cmd === 'verify')
    result = await followUp(s, profile, flags.file, flags.trend)
  if (cmd === 'batch')
    result = await batch(
      s,
      profile,
      arg,
      flags.tasks,
      Number(flags.offset || 0),
    )
  if (cmd === 'query') result = await query(s, profile, arg, flags)
  if (cmd === 'page') {
    if (flags.apply && flags['read-only'])
      throw new Error('请选择一种执行模式。')
    const route = pageOf(profile, arg).path
    const steps = flags.steps
      ? JSON.parse(await readFile(flags.steps, 'utf8'))
      : []
    if (!Array.isArray(steps)) throw new Error('步骤文件须为 JSON 数组。')
    result = await runPage(
      s,
      route,
      steps,
      flags.apply ? 'apply' : flags['read-only'] ? 'read' : 'preview',
    )
  }
  if (!flags.out) return result
  const saved = await saveOutput(flags.out, JSON.stringify(result, null, 2))
  return { state: result?.state ?? 'saved', ...saved }
}
try {
  const result = await main(process.argv.slice(2))
  if (result !== undefined) console.log(JSON.stringify(result, null, 2))
  if (result?.state === 'stopped') process.exitCode = 2
  if (result?.state === 'bench_failed') process.exitCode = 1
} catch (e) {
  console.error(JSON.stringify({ state: 'error', message: e.message }))
  process.exitCode = 1
}
