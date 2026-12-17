import { readFile } from 'node:fs/promises'

const releases = 'https://github.com/quasar2333/bracelet-admin-skill/releases/'
export const local = JSON.parse(
  await readFile(new URL('../package.json', import.meta.url)),
).version
export function compareVersions(a, b) {
  for (const version of [a, b])
    if (!/^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(version))
      throw new Error('版本号无效。')
  const other = b.split('.')
  return (
    a
      .split('.')
      .map((n, i) => Number(n) - Number(other[i]))
      .find(Boolean) || 0
  )
}

// Only ask for the public release redirect. Never forward platform session headers.
export async function checkUpdate(request = fetch) {
  const url = releases + 'latest'
  try {
    // Some intermediaries replay an older release redirect even with no-store.
    // Send only the request timestamp, never a device, host, or account identifier.
    const response = await request(url + '?check=' + Date.now(), {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(3500),
      cache: 'no-store',
    })
    const link = response.headers.get('location')
    const prefix = releases + 'tag/v'
    if (
      ![301, 302, 303, 307, 308].includes(response.status) ||
      !link?.startsWith(prefix)
    )
      throw new Error()
    const latest = link.slice(prefix.length)
    const diff = compareVersions(local, latest)
    return {
      state:
        diff < 0 ? 'update_available' : diff > 0 ? 'local_ahead' : 'current',
      local,
      latest,
      url: link,
    }
  } catch {
    return {
      state: 'unavailable',
      local,
      url,
      message: '未能核实 GitHub 发布版本，本次继续使用本机版本。',
    }
  }
}
