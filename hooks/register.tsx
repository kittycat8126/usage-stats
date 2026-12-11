import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Stats, DayCount, WeekColumn } from '../types'

const PANE = 'usage-stats'
const NUM_WEEKS = 26
const CHUNK = 3 * 1024 * 1024 // ponytail: fixed-byte chunks, not line-aligned; see processFile
const CACHE_VERSION = 2
const BOOK_TOKENS = 36_000 // ponytail: rough estimate for "The Old Man and the Sea", not measured

const initialStats: Stats = {
  status: 'loading',
  sessionCount: 0,
  messageCount: 0,
  tokenCount: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  activeDays: 0,
  spanDays: 0,
  peakHour: '—',
  topModel: '—',
  mostActiveDate: '—',
  maxDayCount: 0,
  weeks: [],
  updatedAt: 0,
}

const stats = atom({ plugin: 'usage-stats', key: 'stats' } as const, initialStats, { shape: 'stats-2' })

type Cache = {
  version: number
  files: Record<string, number>
  messageCount: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  dateCounts: Record<string, number>
  hourCounts: number[]
  modelCounts: Record<string, number>
}

function emptyCache(): Cache {
  return {
    version: CACHE_VERSION,
    files: {},
    messageCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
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

function fmtMonthDay(key: string): string {
  const d = new Date(`${key}T00:00:00Z`)
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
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
      cache.inputTokens += usage.input_tokens ?? 0
      cache.outputTokens += usage.output_tokens ?? 0
      cache.cacheReadTokens += usage.cache_read_input_tokens ?? 0
      cache.cacheWriteTokens += usage.cache_creation_input_tokens ?? 0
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

function buildWeeks(dateCounts: Record<string, number>): { weeks: WeekColumn[]; maxDayCount: number } {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const endSunday = new Date(today)
  endSunday.setDate(today.getDate() - today.getDay())
  const startSunday = new Date(endSunday)
  startSunday.setDate(endSunday.getDate() - (NUM_WEEKS - 1) * 7)

  let lastMonth = -1
  let maxDayCount = 0
  const weeks: WeekColumn[] = []
  for (let w = 0; w < NUM_WEEKS; w++) {
    const days: DayCount[] = []
    let month: string | undefined
    for (let d = 0; d < 7; d++) {
      const day = new Date(startSunday)
      day.setDate(startSunday.getDate() + w * 7 + d)
      const key = day.toISOString().slice(0, 10)
      const count = dateCounts[key] ?? 0
      if (count > maxDayCount) maxDayCount = count
      days.push({ date: key, count })
      if (day.getDate() === 1 && day.getMonth() !== lastMonth) {
        month = day.toLocaleDateString('en-US', { month: 'short' })
        lastMonth = day.getMonth()
      }
    }
    weeks.push({ month, days })
  }
  return { weeks, maxDayCount }
}

async function refresh($: any) {
  const stored: Cache | undefined = await $.store.get('cache')
  const cache: Cache = stored && stored.version === CACHE_VERSION ? stored : emptyCache()
  const files = await listSessionFiles($)
  for (const path of files) await processFile($, cache, path)
  await $.store.set('cache', cache)

  const dateKeys = Object.keys(cache.dateCounts).sort()
  const today = new Date()
  let spanDays = 0
  if (dateKeys.length > 0) {
    const first = new Date(`${dateKeys[0]}T00:00:00Z`)
    spanDays = Math.floor((today.getTime() - first.getTime()) / 86_400_000) + 1
  }

  let mostActiveDate = ''
  let mostActiveCount = -1
  for (const [k, c] of Object.entries(cache.dateCounts)) {
    if (c > mostActiveCount) {
      mostActiveDate = k
      mostActiveCount = c
    }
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

  const { weeks, maxDayCount } = buildWeeks(cache.dateCounts)
  const tokenCount = cache.inputTokens + cache.outputTokens + cache.cacheReadTokens + cache.cacheWriteTokens

  await update($, stats, () => ({
    status: 'ready',
    sessionCount: Object.keys(cache.files).length,
    messageCount: cache.messageCount,
    tokenCount,
    inputTokens: cache.inputTokens,
    outputTokens: cache.outputTokens,
    cacheReadTokens: cache.cacheReadTokens,
    cacheWriteTokens: cache.cacheWriteTokens,
    activeDays: dateKeys.length,
    spanDays,
    peakHour: fmtHour(peakHourIdx),
    topModel: topModel ? fmtModel(topModel) : '—',
    mostActiveDate: mostActiveDate ? fmtMonthDay(mostActiveDate) : '—',
    maxDayCount,
    weeks,
    updatedAt: Date.now(),
  }))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'usage-stats', description: 'Show your Claude Code usage stats' })
    void $.ui.open({ id: PANE, title: 'Stats' })
    void refresh($)

    return next(e)
  })

  on('command.run', { command: 'usage-stats' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Stats' })
    void refresh($)

    return { text: 'Stats pane opened.' }
  }).catch(() => ({ text: 'Could not open the stats pane.' }))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const s = await read($, stats)

    if (s.status === 'loading') {
      return (
        <Box flexDirection="column">
          <Text bold>Stats</Text>
          <Text dimColor>Scanning your Claude Code history…</Text>
        </Box>
      )
    }

    const shades = ['#2a2a2a', '#1f3a52', '#2b5a82', '#3f82b8', '#5fb0ea']
    const levelOf = (count: number) =>
      count === 0 ? 0 : Math.min(4, Math.ceil((count / Math.max(1, s.maxDayCount)) * 4))

    const row = (label: string, value: string) => (
      <Box flexDirection="row" justifyContent="space-between" width={34}>
        <Text dimColor>{label}</Text>
        <Text bold>{value}</Text>
      </Box>
    )

    const bookRatio = Math.round((s.inputTokens + s.outputTokens) / BOOK_TOKENS)

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>Stats</Text>
        </Box>
        <Box flexDirection="row" justifyContent="space-between" marginTop={1}>
          <Text dimColor>Overview ⌄</Text>
          <Text dimColor>All time ⌄</Text>
        </Box>
        <Text dimColor>Counts sessions saved on this computer, not cloud sessions.</Text>

        <Box flexDirection="row" marginTop={1}>
          {s.weeks.map(week => (
            <Box key={week.days[0]?.date} flexDirection="column" marginRight={1}>
              <Text dimColor>{week.month ?? ' '}</Text>
              {week.days.map(d => (
                <Box key={d.date} width={2} height={1} marginBottom={1} backgroundColor={shades[levelOf(d.count)]} />
              ))}
            </Box>
          ))}
        </Box>

        <Box flexDirection="row">
          <Text dimColor>0 </Text>
          {shades.map(c => (
            <Box key={c} width={2} height={1} marginRight={1} backgroundColor={c} />
          ))}
          <Text dimColor> {fmtInt(s.maxDayCount)}</Text>
        </Box>

        <Box flexDirection="row" marginTop={1}>
          <Box flexDirection="column" marginRight={2}>
            {row('Favorite model', s.topModel)}
            {row('Sessions', fmtInt(s.sessionCount))}
            {row('Most active day', s.mostActiveDate)}
          </Box>
          <Box flexDirection="column">
            {row('Total tokens', fmtTokens(s.tokenCount))}
            {row('Active days', `${fmtInt(s.activeDays)}/${fmtInt(s.spanDays)}`)}
          </Box>
        </Box>

        <Text bold>{'\n'}Tokens</Text>
        {row('Input', fmtTokens(s.inputTokens))}
        {row('Output', fmtTokens(s.outputTokens))}
        {row('Cache read', fmtTokens(s.cacheReadTokens))}
        {row('Cache write', fmtTokens(s.cacheWriteTokens))}
        {row('Total', fmtTokens(s.tokenCount))}

        {bookRatio >= 1 && (
          <Text dimColor>
            {'\n'}Your input and output are ~{fmtInt(bookRatio)}× the tokens in The Old Man and the Sea.
          </Text>
        )}
      </Box>
    )
  })
}
