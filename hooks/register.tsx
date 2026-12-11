import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Stats, DayCount } from '../types'

const PANE = 'usage-stats'
const HEATMAP_DAYS = 70
const CHUNK = 3 * 1024 * 1024 // ponytail: fixed-byte chunks, not line-aligned; see processFile

const initialStats: Stats = {
  status: 'loading',
  sessionCount: 0,
  messageCount: 0,
  tokenCount: 0,
  activeDays: 0,
  peakHour: '—',
  topModel: '—',
  days: [],
  updatedAt: 0,
}

const stats = atom({ plugin: 'usage-stats', key: 'stats' } as const, initialStats)

type Cache = {
  files: Record<string, number>
  messageCount: number
  tokenCount: number
  dateCounts: Record<string, number>
  hourCounts: number[]
  modelCounts: Record<string, number>
}

function emptyCache(): Cache {
  return {
    files: {},
    messageCount: 0,
    tokenCount: 0,
    dateCounts: {},
    hourCounts: new Array(24).fill(0),
    modelCounts: {},
  }
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

function fmtTokens(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B'
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
  return String(Math.round(n))
}

function fmtHour(h: number): string {
  const period = h < 12 ? 'AM' : 'PM'
  const hour12 = h % 12 === 0 ? 12 : h % 12
  return `${hour12} ${period}`
}

function fmtModel(id: string): string {
  const parts = id.replace(/^claude-/, '').split('-')
  const nums: string[] = []
  while (parts.length && /^\d+$/.test(parts[parts.length - 1] ?? '')) nums.unshift(parts.pop()!)
  const name = parts.map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ')
  return nums.length ? `${name} ${nums.join('.')}`.trim() : name
}

async function listSessionFiles($: any): Promise<string[]> {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  if (!home) return []
  const root = `${home}/.claude/projects`
  const projects = await $.fs.list(root).catch(() => [])
  const files: string[] = []
  for (const p of projects) {
    if (p.kind !== 'dir') continue
    const entries = await $.fs.list(`${root}/${p.name}`).catch(() => [])
    for (const f of entries) {
      if (f.kind === 'file' && f.name.endsWith('.jsonl')) files.push(`${root}/${p.name}/${f.name}`)
    }
  }
  return files
}

function applyLine(cache: Cache, line: string) {
  if (!line.trim()) return
  let obj: any
  try {
    obj = JSON.parse(line)
  } catch {
    return
  }
  const ts: string | undefined = obj.timestamp ?? obj.message?.timestamp
  if (typeof ts === 'string') {
    const d = new Date(ts)
    if (!Number.isNaN(d.getTime())) {
      const date = d.toISOString().slice(0, 10)
      const hour = d.getHours()
      cache.dateCounts[date] = (cache.dateCounts[date] ?? 0) + 1
      cache.hourCounts[hour] = (cache.hourCounts[hour] ?? 0) + 1
    }
  }
  const role = obj.message?.role
  if (role === 'user' || role === 'assistant') cache.messageCount += 1
  if (role === 'assistant') {
    const model = obj.message?.model
    if (typeof model === 'string') cache.modelCounts[model] = (cache.modelCounts[model] ?? 0) + 1
    const usage = obj.message?.usage
    if (usage) {
      cache.tokenCount +=
        (usage.input_tokens ?? 0) +
        (usage.output_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0)
    }
  }
}

// ponytail: incremental by file size, not by line boundary — a chunk can cut a
// multi-byte char at its edge (becomes U+FFFD inside a string value, harmless
// for JSON.parse); add a real resume cursor if that ever matters.
async function processFile($: any, cache: Cache, path: string) {
  const known = cache.files[path] ?? 0
  const st = await $.fs.stat(path).catch(() => undefined)
  if (!st || st.size <= known) {
    if (st) cache.files[path] = st.size
    return
  }
  let offset = known
  let leftover = ''
  while (offset < st.size) {
    const length = Math.min(CHUNK, st.size - offset)
    const text: string = await $.fs.read(path, { offset, length }).catch(() => '')
    offset += length
    const combined = leftover + text
    const lines = combined.split('\n')
    leftover = lines.pop() ?? ''
    for (const line of lines) applyLine(cache, line)
  }
  if (leftover) applyLine(cache, leftover)
  cache.files[path] = st.size
}

async function refresh($: any) {
  const cache: Cache = (await $.store.get('cache')) ?? emptyCache()
  const files = await listSessionFiles($)
  for (const path of files) await processFile($, cache, path)
  await $.store.set('cache', cache)

  const dateKeys = Object.keys(cache.dateCounts)
  const today = new Date()
  const days: DayCount[] = []
  for (let i = HEATMAP_DAYS - 1; i >= 0; i--) {
    const d = new Date(today)
    d.setDate(d.getDate() - i)
    const key = d.toISOString().slice(0, 10)
    days.push({ date: key, count: cache.dateCounts[key] ?? 0 })
  }

  let peakHourIdx = 0
  for (let h = 1; h < 24; h++) {
    if ((cache.hourCounts[h] ?? 0) > (cache.hourCounts[peakHourIdx] ?? 0)) peakHourIdx = h
  }

  let topModel = ''
  let topModelCount = -1
  for (const [m, c] of Object.entries(cache.modelCounts)) {
    if (c > topModelCount) {
      topModel = m
      topModelCount = c
    }
  }

  await update($, stats, () => ({
    status: 'ready',
    sessionCount: Object.keys(cache.files).length,
    messageCount: cache.messageCount,
    tokenCount: cache.tokenCount,
    activeDays: dateKeys.length,
    peakHour: fmtHour(peakHourIdx),
    topModel: topModel ? fmtModel(topModel) : '—',
    days,
    updatedAt: Date.now(),
  }))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'usage-stats', description: 'Show your Claude Code usage stats' })
    void $.ui.open({ id: PANE, title: 'Usage stats' })
    void refresh($)

    return next(e)
  })

  on('command.run', { command: 'usage-stats' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Usage stats' })
    void refresh($)

    return { text: 'Usage stats pane opened.' }
  }).catch(() => ({ text: 'Could not open the usage stats pane.' }))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const s = await read($, stats)

    if (s.status === 'loading') {
      return (
        <Box flexDirection="column">
          <Text dimColor>Scanning your Claude Code history…</Text>
        </Box>
      )
    }

    const tile = (label: string, value: string) => (
      <Box flexDirection="column" width={18}>
        <Text dimColor>{label}</Text>
        <Text bold>{value}</Text>
      </Box>
    )

    const maxCount = Math.max(1, ...s.days.map(d => d.count))
    const shades = ['#2a2a2a', '#1f3a52', '#2b5a82', '#3f82b8', '#5fb0ea']

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" flexWrap="wrap">
          {tile('Sessions', fmtInt(s.sessionCount))}
          {tile('Messages', fmtInt(s.messageCount))}
          {tile('Total tokens', fmtTokens(s.tokenCount))}
          {tile('Active days', fmtInt(s.activeDays))}
          {tile('Peak hour', s.peakHour)}
          {tile('Favorite model', s.topModel)}
        </Box>
        <Box flexDirection="row" marginTop={1}>
          {s.days.map(d => {
            const level = d.count === 0 ? 0 : Math.min(4, Math.ceil((d.count / maxCount) * 4))
            return <Box key={d.date} width={1} height={1} backgroundColor={shades[level]} />
          })}
        </Box>
      </Box>
    )
  })
}
