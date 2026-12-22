import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

export const pages = JSON.parse(
  await readFile(new URL('../references/pages.json', import.meta.url)),
)
export const root =
  process.env.BRACELET_CONFIG_DIR ||
  path.join(
    process.platform === 'win32'
      ? process.env.LOCALAPPDATA || homedir()
      : process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'),
    'bracelet-admin-skill',
  )
const sessionFile = path.join(root, 'session.json')

export function originOf(value) {
  if (!value)
    throw new Error(
      '请从已打开的平台登录页取网址，或由使用者提供平台登录网址。',
    )
  const url = new URL(value)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error('请输入平台的 HTTP(S) 登录网址。')
  return url.origin
}
export async function session() {
  try {
    return JSON.parse(await readFile(sessionFile, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}
export async function saveSession(value) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const tmp = path.join(root, randomUUID())
  try {
    await writeFile(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    await rename(tmp, sessionFile)
  } finally {
    await rm(tmp, { force: true })
  }
}
export async function forget() {
  await rm(sessionFile, { force: true })
}

export class PlatformError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
export async function call(
  s,
  route,
  { method = 'GET', query = {}, body, binary = false, json } = {},
) {
  if (!/^\/[a-zA-Z0-9/_-]+$/.test(route)) throw new Error('无效的业务路径。')
  const url = new URL('/api' + route, s.origin)
  url.search = new URLSearchParams(query)
  let res
  try {
    res = await fetch(url, {
      method,
      body: json === undefined ? body : JSON.stringify(json),
      redirect: 'error',
      signal: AbortSignal.timeout(90000),
      headers: {
        Authorization: 'Bearer ' + s.token,
        ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
    })
  } catch {
    throw new PlatformError(
      'network',
      '连接中断、超时或站点发生跳转。已提交的写入请先查平台记录。',
    )
  }
  if (res.status === 401)
    throw new PlatformError(401, '会话已过期，请重新登录。')
  if (res.status === 403)
    throw new PlatformError(403, '当前账号没有此操作的权限。')
  if (!res.ok)
    throw new PlatformError(res.status, '平台返回 HTTP ' + res.status)
  if (binary && !res.headers.get('content-type')?.includes('json')) {
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.subarray(0, 4).toString('hex') === '504b0304') return bytes
    throw new Error('平台未返回 Excel 工作簿。')
  }
  const data = await res.json().catch(() => {
    throw new Error('平台响应格式不匹配，请检查平台登录网址。')
  })
  if (
    (data.code !== undefined && ![200, '200'].includes(data.code)) ||
    data.success === false ||
    data.data?.success === false
  ) {
    const code = Number(data.code)
    if (code === 401 || code === 403)
      throw new PlatformError(
        code,
        code === 401
          ? '会话已过期，请重新登录。'
          : '当前账号没有此操作的权限。',
      )
    throw new PlatformError(
      code || 'rejected',
      String(
        data.data?.message || data.msg || data.message || '平台未接受操作。',
      )
        .replace(/<[^>]*>/g, ' ')
        .slice(0, 1000),
    )
  }
  if (binary) throw new Error('平台返回了消息，未收到 Excel 工作簿。')
  return data
}
function routeMap(rows, prefix = '', found = new Map()) {
  for (const row of rows) {
    const item = String(row.path || '')
    const full = item.startsWith('/') ? item : prefix + '/' + item
    if (!/^\/(?!\/)[\w\-/]*$/.test(full)) continue
    if (row.component) found.set(row.component, full)
    if (Array.isArray(row.children))
      routeMap(row.children, full.replace(/\/$/, ''), found)
  }
  return found
}
// A confirmed platform administrator can use the onboarding workflow.
// Never turn a username, a menu item or an isolated wildcard into authorization.
const onboardingPermissions = new Set([
  'biz:deviceInfo:list',
  'biz:deviceInfo:import',
  'biz:studentInfo:list',
  'biz:classInfo:list',
  'biz:studentDeviceBind:list',
  'biz:studentDeviceBind:add',
  'biz:deviceReport:list',
  'biz:deviceReport:add',
])
export function checkCommand(profile, command, kind) {
  if (!profile.onboardingAdmin) return
  if (
    [
      'status',
      'guide',
      'catalog',
      'enroll',
      'pair',
      'verify',
      'apply',
      'receipt',
      'gateway',
      'm2',
    ].includes(command)
  )
    return
  if (
    command === 'query' &&
    ['students', 'classes', 'devices', 'bindings'].includes(kind)
  )
    return
  throw new PlatformError(
    'role',
    '最高管理员在此技能中仅开放手环接入、采集和核对功能。',
  )
}
export async function access(s) {
  const info = await call(s, '/getInfo')
  const roles = info.roles ?? []
  const wildcard =
    Array.isArray(info.permissions) && info.permissions.includes('*:*:*')
  const adminRole = Array.isArray(roles) && roles.includes('admin')
  const onboardingAdmin = info?.user?.admin === true && adminRole && wildcard
  const ordinary =
    info?.user?.admin === false &&
    !adminRole &&
    !wildcard &&
    String(info.user.userId) !== '1'
  if (
    !Array.isArray(info.permissions) ||
    !Array.isArray(roles) ||
    !/^[1-9]\d*$/.test(String(info?.user?.userId)) ||
    (!ordinary && !onboardingAdmin)
  ) {
    throw new PlatformError(
      'role',
      '平台未确认普通账号或最高管理员身份，已停止。',
    )
  }
  if (s.userId && String(info.user.userId) !== s.userId)
    throw new Error('账号已变化，请重新登录。')
  const routes = await call(s, '/getRouters')
  if (!Array.isArray(routes.data)) throw new Error('未取得平台菜单。')
  const available = routeMap(routes.data)
  const permits = onboardingAdmin
    ? onboardingPermissions
    : new Set(info.permissions)
  const menu = pages
    .filter(
      (page) =>
        available.has(page.component) &&
        (!onboardingAdmin ||
          Object.keys(page.actions).some(
            (key) =>
              key.startsWith(page.key.replace('/', ':') + ':') &&
              permits.has(key),
          )),
    )
    .map((page) => ({
      key: page.key,
      title: page.title,
      group: page.group,
      path: available.get(page.component),
      actions: Object.fromEntries(
        Object.entries(page.actions).filter(([key]) => permits.has(key)),
      ),
    }))
  return {
    userId: String(info.user.userId),
    username: info.user.userName,
    onboardingAdmin,
    fleetAdmin: onboardingAdmin || roles.includes('codex_ops_admin'),
    menu,
  }
}
export function requirePage(profile, key, permission) {
  const page = profile.menu.find((p) => p.key === key)
  if (!page || (permission && !Object.hasOwn(page.actions, permission)))
    throw new PlatformError(403, '当前账号未获此菜单或操作授权。')
  return page
}
export function guide(profile) {
  if (profile.onboardingAdmin)
    return {
      account: profile.username,
      mode: 'onboarding_admin',
      pages: profile.menu.map((p) => p.title),
      permissions: profile.menu.flatMap((p) => Object.keys(p.actions)),
      examples: [
        '按照片查重建档并登记 M2 自动采集，实际领表后按班级和学号核对交接。',
        '查这批手环的真实报告和学生趋势。',
        '用 Windows 蓝牙或已登记的 Mac 采集器预检一只 M2。',
      ],
      note: 'Windows 用 m2，Mac 用已登记的 gateway。锁屏取决于设备固件。',
    }
  const groups = Object.groupBy
    ? Object.groupBy(profile.menu, (p) => p.group)
    : profile.menu.reduce((all, p) => {
        ;(all[p.group] ||= []).push(p)
        return all
      }, {})
  const can = (p) => profile.menu.some((page) => Object.hasOwn(page.actions, p))
  const examples = []
  if (can('watch:commandBatch:timeSync'))
    examples.push('给固定网关覆盖的手环创建校时批次，告诉我批次号和进度。')
  if (can('watch:status:timeSync'))
    examples.push('列出这个班已绑定的手环，给我选中的学生校时。')
  const imports = profile.menu
    .filter((p) =>
      Object.keys(p.actions).some(
        (k) => k.endsWith(':import') && !k.startsWith('tool:'),
      ),
    )
    .map((p) => p.title)
  if (can('biz:deviceInfo:import') && can('biz:deviceInfo:list'))
    examples.push('把这些设备信息照片导入平台，引导我核对学生绑定和真实上报。')
  if (imports.length)
    examples.push(
      '下载“' + imports[0] + '”的导入模板，再帮我把填好的 Excel 导入。',
    )
  if (profile.menu.length)
    examples.push('列出我能做的操作；帮我打开' + profile.menu[0].title + '。')
  return {
    account: profile.username,
    menuCount: profile.menu.length,
    groups: Object.fromEntries(
      Object.entries(groups).map(([k, v]) => [k, v.map((p) => p.title)]),
    ),
    importPages: imports,
    examples,
  }
}
