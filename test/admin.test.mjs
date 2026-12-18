import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  access,
  checkCommand,
  requirePage,
  guide,
} from '../scripts/platform.mjs'

const fixture = {
  user: { userId: 23, admin: true, userName: 'owner' },
  permissions: ['*:*:*'],
  roles: ['admin'],
}
const s = { origin: 'http://localhost', userId: '23' }
function server(t) {
  let info = fixture
  const names = [
    'classInfo',
    'studentInfo',
    'studentCard',
    'deviceInfo',
    'studentDeviceBind',
    'deviceReport',
    'healthExamStudent',
  ]
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url.origin, s.origin)
    if (url.pathname === '/api/getInfo') return Response.json(info)
    if (url.pathname === '/api/getRouters')
      return Response.json({
        data: names.map((name) => ({
          path: 'biz/' + name,
          component: 'biz/' + name + '/index',
        })),
      })
    throw Error('unexpected request')
  })
  return (next) => {
    info = next
  }
}

test('admin onboarding is restricted to approved commands and actual menu grants', async (t) => {
  server(t)
  const profile = await access(s)
  assert.equal(guide(profile).mode, 'onboarding_admin')
  assert.equal(profile.menu.length, 5)
  for (const [key, action] of [
    ['studentInfo', 'list'],
    ['classInfo', 'list'],
    ['studentDeviceBind', 'add'],
    ['deviceInfo', 'import'],
    ['deviceReport', 'list'],
    ['deviceReport', 'add'],
  ])
    requirePage(profile, 'biz/' + key, 'biz:' + key + ':' + action)
  for (const command of [
    'enroll',
    'pair',
    'apply',
    'receipt',
    'gateway',
    'm2',
    'verify',
  ])
    checkCommand(profile, command)
  checkCommand(profile, 'query', 'students')
  for (const command of [
    'sync',
    'page',
    'report',
    'import',
    'batch',
    'template',
  ])
    assert.throws(() => checkCommand(profile, command))
  assert.throws(() => checkCommand(profile, 'query', 'fitness'))
  assert.throws(() =>
    requirePage(profile, 'biz/deviceInfo', 'biz:deviceInfo:remove'),
  )
  assert.throws(() =>
    requirePage(profile, 'biz/studentInfo', 'biz:studentInfo:resetPwd'),
  )
  await assert.rejects(access({ ...s, userId: '24' }), /变化/)
})

test('admin name alone cannot grant access, partial admin signals fail closed', async (t) => {
  const set = server(t)
  for (const change of [
    { roles: [] },
    { permissions: [] },
    { user: { admin: false, userId: 23 } },
    { roles: 'admin' },
    { user: { userId: 23 } },
  ]) {
    set({ ...fixture, ...change })
    await assert.rejects(access(s), (e) => e.code === 'role')
  }
  set({
    user: { admin: false, userId: 23, userName: 'admin' },
    permissions: ['biz:deviceInfo:list'],
    roles: [],
  })
  const ordinary = await access(s)
  assert.equal(ordinary.onboardingAdmin, false)
  assert.throws(() =>
    requirePage(ordinary, 'biz:deviceInfo', 'biz:deviceInfo:import'),
  )
})

test(
  'Mac gateway rejects conflicting actions and changed files before invocation',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const { mkdtemp, mkdir, writeFile, rm, realpath } = await import(
      'node:fs/promises'
    )
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')
    const dir = await realpath(
      await mkdtemp(path.join(tmpdir(), 'local-gateway-test-')),
    )
    t.after(() => rm(dir, { recursive: true, force: true }))
    const install = path.join(dir, 'bracelet-admin-skill')
    const home = path.join(dir, 'bracelet-ota')
    // Use a separate Node process and isolated config, with no platform session or radio.
    const { execFileSync } = await import('node:child_process')
    const cli = (...args) =>
      execFileSync(process.execPath, ['scripts/cli.mjs', 'gateway', ...args], {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          BRACELET_CONFIG_DIR: dir,
          NODE_OPTIONS: '--import=' + path.join(dir, 'mock.mjs'),
        },
        encoding: 'utf8',
        stdio: 'pipe',
      })
    await writeFile(
      path.join(dir, 'mock.mjs'),
      "globalThis.fetch=async()=>{throw Error('offline')}",
    )
    for (const name of ['tools', 'local/bin', 'campus_control'])
      await mkdir(path.join(home, name), { recursive: true })
    for (const name of ['scripts', 'references'])
      await mkdir(path.join(install, name), { recursive: true })
    for (const file of [
      'local/bin/macos_ble_probe',
      'tools/hband_data_inspect.py',
      'tools/hband_controls_inspect.py',
      '../bracelet-admin-skill/references/pages.json',
    ])
      await writeFile(path.join(home, file), '', { mode: 0o600 })
    const entry = path.join(home, 'tools/m2-bridge.mjs')
    await writeFile(
      entry,
      'console.log(JSON.stringify(process.argv.slice(2)))',
      { mode: 0o600 },
    )
    assert.equal(JSON.parse(cli('--status')).state, 'not_linked')
    assert.throws(() => cli('--link', home, '--stop'))
    assert.equal(JSON.parse(cli('--link', home)).state, 'linked')
    assert.deepEqual(JSON.parse(cli('--status')), ['--status'])
    assert.deepEqual(JSON.parse(cli('--stop')), ['--stop'])
    assert.throws(() => cli('--status', '--pulse'))
    await writeFile(entry, 'process.exit(0)')
    assert.throws(() => cli('--status'), /内容已变化/)
  },
)
