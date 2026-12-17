import { execFile } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { strToU8, zipSync } from 'fflate'
import { call, requirePage } from './platform.mjs'

export function deviceNo(value) {
  if (typeof value !== 'string') return null
  const text = value.trim().toUpperCase().replaceAll('：', ':')
  if (
    !/^(?:[A-F0-9]{12}|[A-F0-9]{2}([:-])(?:[A-F0-9]{2}\1){4}[A-F0-9]{2})$/.test(
      text,
    )
  )
    return null
  const id = text.replace(/[:-]/g, '')
  return /^(0{12}|F{12})$/.test(id) ? null : id
}

const modelPattern = /^[a-z0-9][a-z0-9 ._-]{0,39}$/i
const fwPattern = /^\d{1,3}(?:\.\d{1,3}){3}(?:-\d{1,8})?$/
const tpPattern = /^\d{1,3}(?:\.\d{1,3}){4,7}$/

export function candidate(lines) {
  if (!Array.isArray(lines)) return { verified: false }
  const clean = lines.map((x) => x.trim())
  function unique(pattern) {
    const matches = clean.filter((x) => pattern.test(x))
    return matches.length === 1 ? matches[0] : null
  }
  const addresses = clean.filter((x) => /[:：-]/.test(x) && deviceNo(x))
  const model = clean[clean.findIndex((x) => /^mac$/i.test(x)) - 1]
  return {
    mac: addresses.length === 1 ? addresses[0] : null,
    model: modelPattern.test(model || '') ? model : null,
    firmware: unique(fwPattern),
    tp: unique(tpPattern),
    verified: false,
  }
}

async function recognize(flags) {
  const images = flags.dir
    ? (await readdir(flags.dir, { withFileTypes: true }))
        .filter(
          (x) => x.isFile() && /\.(jpe?g|png|heic|webp|tiff?)$/i.test(x.name),
        )
        .map((x) => path.join(flags.dir, x.name))
        .sort()
    : flags.image
  if (!images?.length) throw new Error('没有找到设备照片。')
  const rows = []
  for (let i = 0; i < images.length; i += 30) {
    const chunk = images.slice(i, i + 30).map((file) => path.resolve(file))
    let result
    try {
      const { stdout } = await promisify(execFile)(
        '/usr/bin/swift',
        [
          fileURLToPath(new URL('read-screen.swift', import.meta.url)),
          ...chunk,
        ],
        { timeout: 180000, maxBuffer: 4 * 1024 * 1024 },
      )
      result = stdout
        .trim()
        .split('\n')
        .map((x) => JSON.parse(x))
      if (result.length !== chunk.length) throw new Error()
    } catch {
      throw new Error(
        '本机识别需要 macOS 和 Swift。可由 AI 逐图核对后用 photos --file 读取。',
      )
    }
    result.forEach((lines, j) =>
      rows.push({ source: path.basename(chunk[j]), ...candidate(lines) }),
    )
  }
  return rows
}

export function inspectPhotos(rows) {
  if (!Array.isArray(rows) || !rows.length)
    throw new Error('需要非空照片记录数组。')
  const groups = new Map(),
    review = [],
    duplicates = [],
    ready = []
  for (const [i, row] of rows.entries()) {
    const id = deviceNo(row?.mac)
    const index = i + 1
    if (!id) {
      review.push({ index, reason: 'MAC 缺失、含混或无效' })
      continue
    }
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push({ index, row })
  }
  for (const [id, group] of groups) {
    const valid = group.every(
      ({ row }) =>
        row.verified === true &&
        typeof row.model === 'string' &&
        modelPattern.test(row.model) &&
        (row.firmware == null ||
          (typeof row.firmware === 'string' && fwPattern.test(row.firmware))) &&
        (row.tp == null ||
          (typeof row.tp === 'string' && tpPattern.test(row.tp))),
    )
    const conflict = ['model', 'firmware', 'tp'].some(
      (key) =>
        new Set(
          group
            .map(({ row }) => row[key]?.toString?.().trim().toUpperCase())
            .filter(Boolean),
        ).size > 1,
    )
    if (!valid || conflict) {
      for (const { index } of group)
        review.push({
          index,
          reason: conflict ? '同一 MAC 资料冲突' : '需核对原图或字段格式',
        })
      continue
    }
    const first = group[0]
    const model = first.row.model.trim()
    const firmware = group.find((x) => x.row.firmware)?.row.firmware ?? null
    const tp = group.find((x) => x.row.tp)?.row.tp ?? null
    ready.push({
      index: first.index,
      deviceNo: id,
      model,
      firmware,
      tp,
      screen:
        model.toUpperCase() === 'M2' && firmware === '01.63.01.00-7466'
          ? '同版样机长按锁屏不支持、灭屏实测无效，运动专用界面未验证'
          : '待实机验证',
    })
    for (const { index } of group.slice(1))
      duplicates.push({ index, duplicateOf: first.index })
  }
  return { count: rows.length, ready, duplicates, review }
}

export async function photos(flags) {
  if ([flags.file, flags.image, flags.dir].filter(Boolean).length !== 1)
    throw new Error(
      '选择 --image 照片（可重复）、--dir 照片目录或 --file 核对清单。',
    )
  const rows = flags.file
    ? JSON.parse(await readFile(flags.file, 'utf8'))
    : await recognize(flags)
  const report = inspectPhotos(rows)
  return { rows, report }
}

// Only text cells, matching the platform's import template. Never infer vendor or gateway.
export function deviceWorkbook(ids) {
  if (
    !ids.length ||
    ids.some((id) => !id || deviceNo(id) !== id) ||
    new Set(ids).size !== ids.length
  )
    throw new Error('设备清单无效或有重复。')
  const rel =
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const sheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  const types = 'application/vnd.openxmlformats-officedocument.spreadsheetml.'
  const link = (type, target) =>
    strToU8(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`,
    )
  const cells = [['设备编号', '厂商', '固定网关ID'], ...ids.map((id) => [id])]
    .map(
      (values, i) =>
        `<row r="${i + 1}">${values.map((value, j) => `<c r="${'ABC'[j]}${i + 1}" t="inlineStr"><is><t>${value}</t></is></c>`).join('')}</row>`,
    )
    .join('')
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8(
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${types}sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${types}worksheet+xml"/></Types>`,
      ),
      '_rels/.rels': link('officeDocument', 'xl/workbook.xml'),
      'xl/workbook.xml': strToU8(
        `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="设备" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      ),
      'xl/_rels/workbook.xml.rels': link('worksheet', 'worksheets/sheet1.xml'),
      'xl/worksheets/sheet1.xml': strToU8(
        `<worksheet xmlns="${sheet}"><sheetData>${cells}</sheetData></worksheet>`,
      ),
    }),
  )
}

export async function inventory(s, profile) {
  requirePage(profile, 'biz/deviceInfo', 'biz:deviceInfo:list')
  const known = new Map(),
    seen = new Set()
  let total
  for (let pageNum = 1; ; pageNum++) {
    const page = await call(s, '/biz/deviceInfo/list', {
      query: { pageNum, pageSize: 200 },
    })
    if (
      !Array.isArray(page.rows) ||
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      (total !== undefined && total !== page.total)
    )
      throw new Error('设备清单分页异常或数量变化，请重新核对。')
    total = page.total
    for (const row of page.rows) {
      if (
        !row.id ||
        seen.has(String(row.id)) ||
        typeof row.deviceNo !== 'string'
      )
        throw new Error('设备清单分页重复或字段不完整。')
      seen.add(String(row.id))
      const id = deviceNo(row.deviceNo)
      if (id)
        known.set(
          id,
          known.has(id) ? null : { deviceNo: row.deviceNo, id: row.id },
        )
    }
    if (seen.size === total) return known
    if (!page.rows.length || seen.size > total)
      throw new Error('设备清单不完整。')
  }
}

export async function enrollment(s, profile, file) {
  requirePage(profile, 'biz/deviceInfo', 'biz:deviceInfo:import')
  const { report } = await photos({ file })
  const known = await inventory(s, profile)
  const existing = [],
    pending = []
  for (const row of report.ready) {
    if (known.get(row.deviceNo) === null)
      report.review.push({ index: row.index, reason: '平台有多个等价设备编号' })
    else (known.has(row.deviceNo) ? existing : pending).push(row)
  }
  return {
    pending,
    existing,
    duplicates: report.duplicates,
    review: report.review,
  }
}
