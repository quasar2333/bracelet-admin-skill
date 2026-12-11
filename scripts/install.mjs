import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const source = fileURLToPath(new URL('../', import.meta.url))
export async function install(host, directory) {
  const hosts = {
    workbuddy: '.workbuddy',
    codex: '.codex',
    claude: '.claude',
    agents: '.agents',
  }
  if (!Object.hasOwn(hosts, host))
    throw new Error('可选 workbuddy、codex、claude 或 agents。')
  const parent = directory
    ? path.resolve(directory)
    : path.join(homedir(), hosts[host], 'skills')
  const destination = path.join(parent, 'bracelet-admin-skill')
  await mkdir(parent, { recursive: true })
  try {
    await stat(destination)
    const current = JSON.parse(
      await readFile(path.join(destination, 'package.json')),
    )
    const incoming = JSON.parse(
      await readFile(path.join(source, 'package.json')),
    )
    if (
      current.name === incoming.name &&
      current.version === incoming.version &&
      (await stat(path.join(destination, 'SKILL.md'))) &&
      (await stat(
        path.join(destination, 'node_modules/playwright-core/index.js'),
      ))
    )
      return { state: 'installed', destination, version: current.version }
    throw new Error('安装目录已存在，请先将旧技能目录改名备份，再重新安装。')
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const stage = await mkdtemp(path.join(parent, '.bracelet-install-'))
  try {
    for (const name of [
      'SKILL.md',
      'README.md',
      'LICENSE',
      'package.json',
      'scripts',
      'references',
    ]) {
      await cp(path.join(source, name), path.join(stage, name), {
        recursive: true,
      })
    }
    const dep = path.dirname(
      createRequire(import.meta.url).resolve('playwright-core/package.json'),
    )
    await mkdir(path.join(stage, 'node_modules'))
    await cp(dep, path.join(stage, 'node_modules/playwright-core'), {
      recursive: true,
      dereference: true,
    })
    await rename(stage, destination)
    return { state: 'installed', destination }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
