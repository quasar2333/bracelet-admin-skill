import { constants } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { access, guide, originOf, saveSession } from './platform.mjs'

async function launch(headless) {
  let chromium
  try {
    ;({ chromium } = await import('playwright-core'))
  } catch {
    throw new Error('请用 npm 安装技能依赖，详见 README。')
  }
  const candidates = ['chrome', 'msedge', undefined]
  for (const channel of candidates) {
    try {
      return await chromium.launch({ channel, headless })
    } catch {
      /* Try the next installed browser. */
    }
  }
  throw new Error(
    '找不到可用浏览器。请安装 Chrome 或 Edge，或在技能目录运行 npx playwright-core install chromium。',
  )
}

export async function login(address) {
  const browser = await launch(false)
  try {
    const page = await browser.newPage()
    if (!address) {
      await page.setContent(
        '<html lang="zh"><meta charset="utf-8"><title>连接手环平台</title><main style="max-width:34em;margin:12vh auto;font:18px/1.65 system-ui"><h1>连接手环平台</h1><p>粘贴平时登录平台的网址。下一步将在平台自己的页面输入账号、密码和验证码。建议使用 HTTPS；HTTP 仅在你信任的网络上使用。</p><form><label>平台登录网址 <input type="url" required autofocus size="36"></label> <button>打开平台</button></form></main><script>document.querySelector("form").onsubmit=e=>{e.preventDefault();document.body.dataset.site=document.querySelector("input").value}</script></html>',
      )
      await page.waitForFunction(
        () => Boolean(document.body.dataset.site),
        null,
        { timeout: 300000 },
      )
      address = await page.locator('body').getAttribute('data-site')
    }
    const origin = originOf(address)
    const signedIn = page.waitForResponse(
      (resp) => {
        const url = new URL(resp.url())
        return (
          resp.request().method() === 'POST' &&
          url.origin === origin &&
          url.pathname === '/api/login' &&
          resp.ok()
        )
      },
      { timeout: 300000 },
    )
    // Read only a successful login response. Failed attempts can be corrected in the same form.
    const tokenPromise = (async () => {
      let response = await signedIn
      const deadline = Date.now() + 300000
      for (;;) {
        const body = await response.json().catch(() => ({}))
        if (body.code === 200 && typeof body.token === 'string' && body.token)
          return body.token
        response = await page.waitForResponse(
          (r) =>
            r.url() === origin + '/api/login' &&
            r.request().method() === 'POST',
          { timeout: Math.max(1, deadline - Date.now()) },
        )
      }
    })()
    tokenPromise.catch(() => {})
    await page.goto(origin + '/login', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    })
    const token = await tokenPromise
    const s = { origin, token }
    const profile = await access(s)
    await saveSession({ ...s, userId: profile.userId })
    return { state: 'ready', ...guide(profile) }
  } finally {
    await browser.close()
  }
}

function locate(parent, target) {
  if (!target || typeof target !== 'object')
    throw new Error('步骤需要 role、label、placeholder 或 text。')
  if (target.role)
    return parent.getByRole(
      target.role,
      target.name === undefined ? {} : { name: target.name, exact: true },
    )
  if (target.label) return parent.getByLabel(target.label, { exact: true })
  if (target.placeholder)
    return parent.getByPlaceholder(target.placeholder, { exact: true })
  if (target.text) return parent.getByText(target.text, { exact: true })
  throw new Error('无法定位控件。')
}

const visibleControls = () =>
  Array.from(
    document.querySelectorAll(
      'button,input:not([type="password"]),textarea,select,a,[role="button"],[role="tab"],[role="combobox"]',
    ),
  )
    .filter(
      (el) =>
        el.getClientRects().length &&
        getComputedStyle(el).visibility !== 'hidden',
    )
    .map((el) => ({
      control: el.getAttribute('role') || el.tagName.toLowerCase(),
      name: (
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.innerText ||
        el.title ||
        ''
      )
        .trim()
        .slice(0, 100),
    }))
    .filter((x) => x.name)

export async function runPage(s, route, steps, mode) {
  const supported = [
    'click',
    'fill',
    'select',
    'check',
    'uncheck',
    'wait',
    'read',
    'download',
  ]
  for (const step of steps) {
    if (
      !supported.includes(step.action) ||
      !step.target ||
      (step.action === 'download' && !step.out) ||
      (['fill', 'select'].includes(step.action) &&
        typeof step.value !== 'string')
    )
      throw new Error('无效的页面步骤。请查看 references/commands.md。')
  }
  if (steps.length && mode === 'preview')
    return { state: 'preview', route, steps: steps.map((s) => s.action) }
  const browser = await launch(true)
  let completed = 0
  try {
    const context = await browser.newContext({
      serviceWorkers: 'block',
      storageState: {
        cookies: [],
        origins: [
          {
            origin: s.origin,
            localStorage: [
              { name: 'Admin-Token', value: JSON.stringify(s.token) },
            ],
          },
        ],
      },
    })
    const blocked = new Set()
    await context.route('**/*', async (intercepted) => {
      const req = intercepted.request()
      const url = new URL(req.url())
      if (url.origin !== s.origin) return intercepted.abort()
      if (
        mode !== 'apply' &&
        !['GET', 'HEAD', 'OPTIONS'].includes(req.method())
      ) {
        blocked.add(url.pathname)
        return intercepted.abort()
      }
      return intercepted.continue()
    })
    const pending = new Set()
    const rejected = new Set()
    const mutates = (req) =>
      mode === 'apply' &&
      new URL(req.url()).origin === s.origin &&
      !['GET', 'HEAD', 'OPTIONS'].includes(req.method())
    context.on('request', (req) => {
      if (mutates(req)) pending.add(req)
    })
    context.on('requestfailed', (req) => {
      if (pending.delete(req)) rejected.add(new URL(req.url()).pathname)
    })
    context.on('requestfinished', async (req) => {
      if (!pending.has(req)) return
      try {
        const res = await req.response()
        if (!res?.ok()) throw new Error()
        if (res.headers()['content-type']?.includes('json')) {
          const data = await res.json()
          if (
            (data.code !== undefined && Number(data.code) !== 200) ||
            data.success === false ||
            data.data?.success === false
          )
            throw new Error()
        }
      } catch {
        rejected.add(new URL(req.url()).pathname)
      } finally {
        pending.delete(req)
      }
    })
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    await page.goto(new URL(route, s.origin).href, {
      waitUntil: 'domcontentloaded',
    })
    await page.locator('#app').waitFor()
    await page
      .waitForLoadState('networkidle', { timeout: 3500 })
      .catch(() => {})
    const reads = []
    const downloads = []
    for (const step of steps) {
      const base = step.within ? locate(page, step.within) : page
      const el = locate(base, step.target)
      if (step.action === 'read')
        reads.push((await el.innerText()).slice(0, 4000))
      else if (step.action === 'wait') await el.waitFor({ state: 'visible' })
      else if (step.action === 'select')
        await el.selectOption({ label: step.value })
      else if (step.action === 'fill') await el.fill(step.value)
      else if (step.action === 'download') {
        const [download] = await Promise.all([
          page.waitForEvent('download', { timeout: 90000 }),
          el.click(),
        ])
        const source = await download.path()
        if (!source) throw new Error('下载失败。')
        await copyFile(source, step.out, constants.COPYFILE_EXCL)
        downloads.push(step.out)
      } else await el[step.action]()
      completed++
      if (mode === 'apply') {
        await page.waitForTimeout(120)
        const deadline = Date.now() + 90000
        while (pending.size && Date.now() < deadline)
          await page.waitForTimeout(100)
        if (pending.size || rejected.size)
          return {
            state: 'stopped',
            completed,
            reads,
            downloads,
            message: '页面请求失败或结果未确认，请先核对业务记录。',
          }
      }
    }
    if (
      !page.url().startsWith(s.origin + '/') ||
      new URL(page.url()).pathname === '/login'
    )
      throw new Error('页面要求重新登录。')
    return {
      state: 'observed',
      path: new URL(page.url()).pathname,
      completed,
      reads,
      downloads,
      controls: await page.evaluate(visibleControls),
      blockedWriteRequests: blocked.size,
    }
  } catch (error) {
    if (error.message === '页面要求重新登录。') throw error
    throw new Error(
      '页面操作停在第 ' +
        (completed + 1) +
        ' 步。请读取当前业务记录与可见控件再继续。',
    )
  } finally {
    await browser.close()
  }
}
