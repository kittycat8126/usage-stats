export type DayCount = { date: string; count: number }
export type WeekColumn = { month?: string; days: DayCount[] }

export type Stats = {
  status: 'loading' | 'ready'
  sessionCount: number
  messageCount: number
  tokenCount: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  activeDays: number
  spanDays: number
  peakHour: string
  topModel: string
  mostActiveDate: string
  maxDayCount: number
  weeks: WeekColumn[]
  updatedAt: number
}

declare module 'claude-code' {
  interface PluginState {
    'usage-stats': { stats: Shaped<Stats> }
  }
}
