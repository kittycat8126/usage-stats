export type DayCount = { date: string; count: number }

export type Stats = {
  status: 'loading' | 'ready'
  sessionCount: number
  messageCount: number
  tokenCount: number
  activeDays: number
  peakHour: string
  topModel: string
  days: DayCount[]
  updatedAt: number
}

declare module 'claude-code' {
  interface PluginState {
    'usage-stats': { stats: Stats }
  }
}
