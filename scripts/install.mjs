import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { compareVersions } from './updates.mjs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const source = fileURLToPath(new URL('../', import.meta.url))
export async function install(host, directory, upgrade = false) {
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
  let backup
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
        path.join(destination, 'node_modules/fflate/package.json'),
      )) &&
      (await stat(
        path.join(destination, 'node_modules/playwright-core/index.js'),
      ))
    )
      return { state: 'installed', destination, version: current.version }
    if (
      !upgrade ||
      current.name !== incoming.name ||
      compareVersions(incoming.version, current.version) <= 0
    )
      throw new Error(
        '安装目录已存在。升级旧版本请显式加 --upgrade，原目录会备份。',
      )
    try {
      await stat(path.join(destination, '.git'))
      throw new Error('目标属于 Git 源码目录，请使用 Git 管理版本。')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    backup = path.join(
      parent,
      '..',
      'bracelet-backup-' + current.version + '-' + Date.now(),
    )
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
    const fflate = path.resolve(
      path.dirname(createRequire(import.meta.url).resolve('fflate')),
      '..',
    )
    await cp(fflate, path.join(stage, 'node_modules/fflate'), {
      recursive: true,
      dereference: true,
    })
    if (backup) await rename(destination, backup)
    try {
      await rename(stage, destination)
    } catch (error) {
      if (backup) await rename(backup, destination)
      throw error
    }
    return { state: 'installed', destination, backup }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
