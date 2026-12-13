/** Per-loop tool-call history, keyed by agent id ('main' for the main loop). */
export type Trail = {
  calls: number
  errors: number
  errStreak: number
  lastTool: string
  lastAt: number
  /** Signatures (tool + args) of the most recent calls, newest last. */
  sigs: string[]
}

export type AgentView = {
  id: string
  name: string
  type: string
  status: string
  label: string
  parentId?: string
  startTime: number
  endTime?: number
  model?: string
  tokens: number
  ctxPct?: number
  samples: number[]
  /** Context growth over the sampled window, tokens per minute. */
  burn: number
  outTokens: number
  usd?: number
  /** Why Cockpit thinks it is stuck, if it does. */
  alert?: string
}

export type Summary = {
  updatedAt: number
  startedAt: number
  usd?: number
  usdPerMin: number
  outPerMin: number
  ctxPct?: number
  ctxTokens?: number
  running: number
  rateLimits: { kind: string; pct: number }[]
  /** Session cost samples for the spark line, one per tick. */
  usdSamples: number[]
}

declare module 'claude-code' {
  interface PluginState {
    cockpit: {
      agents: Shaped<AgentView[]>
      trails: Shaped<Record<string, Trail>>
      summary: Shaped<Summary | null>
      /** Agent ids whose alert the person dismissed. */
      muted: Shaped<string[]>
    }
  }
}
