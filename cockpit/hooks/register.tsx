import { atom, read, update } from 'claude-code'
import type { AgentInfo, Register } from 'claude-code'

import type { AgentView, Summary, Trail } from '../types'

// Cockpit: a live pane of every agent loop in the session (main + subagents),
// with stuck-loop detection and token / cost burn.

const PANE = 'cockpit'
const TICK_MS = 5000
const MAIN = 'main'

// Thresholds for the stuck-loop detector.
const REPEAT_LIMIT = 3 // identical calls in a row
const ERROR_LIMIT = 3 // failed calls in a row
const IDLE_MS = 3 * 60_000 // running, no tool call, flat tokens
const CTX_WARN = 85 // % of the context window

const agents = atom({ plugin: 'cockpit', key: 'agents' } as const, [], { shape: 'agents-1' })
const trails = atom({ plugin: 'cockpit', key: 'trails' } as const, {}, { shape: 'trails-1' })
const summary = atom({ plugin: 'cockpit', key: 'summary' } as const, null, { shape: 'summary-1' })
const muted = atom({ plugin: 'cockpit', key: 'muted' } as const, [], { shape: 'muted-1' })

// ---------- helpers ----------

const BARS = '▁▂▃▄▅▆▇█'
const spark = (xs: number[]): string => {
  if (xs.length < 2) return ''
  const lo = Math.min(...xs)
  const hi = Math.max(...xs)
  return xs.map(x => BARS[hi === lo ? 0 : Math.round(((x - lo) / (hi - lo)) * 7)]).join('')
}

const fmtTok = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n)}`

const fmtUsd = (n: number | undefined): string =>
  n === undefined ? '—' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`

const fmtAge = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

const GLYPH: Record<string, string> = {
  pending: '◌',
  running: '●',
  waiting: '◐',
  idle: '○',
  completed: '✓',
  failed: '✗',
  killed: '■',
}

const isLive = (status: string): boolean => status === 'running' || status === 'pending' || status === 'waiting'

/** A stable signature for a tool call: its name and arguments. */
const signature = (e: Record<string, unknown>): string => {
  const { tool_use_id: _id, agentId: _a, requestMeta: _m, consent: _c, ...rest } = e
  let args: string
  try {
    args = JSON.stringify(rest)
  } catch {
    args = String(e.tool)
  }
  return args.length > 400 ? args.slice(0, 400) : args
}

/** Why a loop looks stuck, from its call trail and token samples. */
const diagnose = (trail: Trail | undefined, view: Pick<AgentView, 'status' | 'samples' | 'ctxPct'>, now: number) => {
  if (trail) {
    const s = trail.sigs
    const last = s[s.length - 1]
    let run = 0
    for (let i = s.length - 1; i >= 0 && s[i] === last; i--) run++
    if (run >= REPEAT_LIMIT) return `loop: same ${trail.lastTool} call ×${run}`

    const tail = s.slice(-6)
    if (tail.length === 6 && new Set(tail).size === 2 && tail.every((x, i) => i < 2 || x === tail[i - 2])) {
      return 'loop: cycling between the same 2 calls'
    }
    if (trail.errStreak >= ERROR_LIMIT) return `${trail.errStreak} failed ${trail.lastTool} calls in a row`
  }
  if (isLive(view.status)) {
    const since = now - (trail?.lastAt ?? now)
    const flat = view.samples.length >= 6 && new Set(view.samples.slice(-6)).size === 1
    if (trail && since > IDLE_MS && flat) return `no progress for ${fmtAge(since)}`
  }
  if ((view.ctxPct ?? 0) >= CTX_WARN) return `context ${Math.round(view.ctxPct ?? 0)}% full`
  return undefined
}

const toView = (a: AgentInfo, trail: Trail | undefined, now: number): AgentView => {
  const samples = a.tokenSamples ?? []
  const span = Math.max(1, samples.length - 1) * (TICK_MS / 1000)
  const burn = samples.length >= 2 ? Math.max(0, (((samples[samples.length - 1] ?? 0) - (samples[0] ?? 0)) / span) * 60) : 0
  const ctxPct = a.contextWindowSize ? (a.tokenCount / a.contextWindowSize) * 100 : undefined
  const view: AgentView = {
    id: a.id,
    name: a.name ?? a.description ?? a.type,
    type: a.type,
    status: a.status,
    label: (a.label ?? '').trim(),
    parentId: a.parentId,
    startTime: a.startTime,
    model: a.model,
    tokens: a.tokenCount,
    ctxPct,
    samples,
    burn,
    outTokens: (a.usage ?? []).reduce((n, u) => n + u.output_tokens, 0),
    usd: a.cost?.usd,
  }
  view.alert = diagnose(trail, view, now)
  return view
}

// Module-local (reset on reload, which is fine): what we already toasted.
const toasted = new Set<string>()
let lastOut: { at: number; out: number; usd: number } | undefined
let refresh: (() => Promise<void>) | undefined

/** The dashboard as plain text, for surfaces that draw no pane (the mobile app). */
const report = (list: AgentView[], sum: Summary | null, trailMap: Record<string, Trail>, mutedIds: string[]): string => {
  if (!sum) return 'Cockpit: no reading yet. Try again in a few seconds.'
  const now = sum.updatedAt
  const lines: string[] = []
  lines.push('**Cockpit**')
  lines.push(
    `Burn: session ${fmtUsd(sum.usd)} · ${fmtUsd(sum.usdPerMin)}/min · ${fmtTok(sum.outPerMin)} out-tok/min` +
      (sum.ctxPct !== undefined ? ` · main ctx ${Math.round(sum.ctxPct)}%` : ''),
  )
  for (const r of sum.rateLimits) lines.push(`${r.kind}: ${Math.round(r.pct)}% used`)
  const alerts = list.filter(v => v.alert && !mutedIds.includes(v.id))
  if (alerts.length) {
    lines.push('', `⚠ ${alerts.length} possible stuck loop${alerts.length === 1 ? '' : 's'}:`)
    for (const v of alerts) lines.push(`- ${v.name}: ${v.alert}`)
  }
  const subs = list.filter(v => v.id !== MAIN)
  lines.push('', `Agents: ${sum.running} running · ${subs.length} total`)
  if (!subs.length) lines.push('No subagents yet.')
  for (const v of [...list].sort((a, b) => Number(isLive(b.status)) - Number(isLive(a.status)))) {
    const t = trailMap[v.id]
    const live = isLive(v.status)
    lines.push(
      `- ${GLYPH[v.status] ?? '·'} ${v.name}` +
        (v.id === MAIN ? '' : ` (${v.status}, ${fmtAge((live ? now : v.endTime ?? now) - v.startTime)})`) +
        ` — ${fmtTok(v.tokens)} tok` +
        (v.ctxPct !== undefined ? ` (${Math.round(v.ctxPct)}%)` : '') +
        (v.burn > 0 ? `, +${fmtTok(v.burn)}/min` : '') +
        (v.usd !== undefined ? `, ${fmtUsd(v.usd)}` : '') +
        (t ? `, ${t.calls} calls${t.errors ? `/${t.errors} err` : ''}` : ''),
    )
    if (v.label && v.label !== v.name) lines.push(`  ${v.label.split('\n')[0]?.slice(0, 120)}`)
  }
  return lines.join('\n')
}

// ---------- the mod ----------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'cockpit',
      description: 'Open the Cockpit pane (agents, stuck loops, token burn). "/cockpit reset" clears history.',
    })
    void $.ui.open({ id: PANE, title: 'Cockpit' })

    const tick = async () => {
      const now = await $.clock.now()
      const [list, usage, trailMap, mutedIds] = await Promise.all([
        $.agent.list(),
        $.session.usage(),
        read($, trails),
        read($, muted),
      ])

      const views = list.map(a => toView(a, trailMap[a.id], now))

      // The main loop, as a row of its own.
      const mainTrail = trailMap[MAIN]
      const mainView: AgentView = {
        id: MAIN,
        name: 'main conversation',
        type: 'main',
        status: 'running',
        label: mainTrail ? `last: ${mainTrail.lastTool} · ${mainTrail.calls} calls` : '',
        startTime: usage.startedAt,
        tokens: usage.context.tokens ?? 0,
        ctxPct: usage.context.percent,
        samples: [],
        burn: 0,
        outTokens: 0,
      }
      mainView.alert = diagnose(mainTrail, { ...mainView, status: 'idle' }, now)

      // Burn: session $ and subagent output tokens per minute since last tick.
      const usd = usage.cost?.usd ?? 0
      const out = views.reduce((n, v) => n + v.outTokens, 0)
      let usdPerMin = 0
      let outPerMin = 0
      if (lastOut && now > lastOut.at) {
        const mins = (now - lastOut.at) / 60_000
        usdPerMin = Math.max(0, (usd - lastOut.usd) / mins)
        outPerMin = Math.max(0, (out - lastOut.out) / mins)
      }
      lastOut = { at: now, out, usd }

      const all = [mainView, ...views]
      const running = views.filter(v => isLive(v.status)).length

      await update($, agents, () => all)
      await update($, summary, prev => ({
        updatedAt: now,
        startedAt: usage.startedAt,
        usd: usage.cost?.usd,
        usdPerMin,
        outPerMin,
        ctxPct: usage.context.percent,
        ctxTokens: usage.context.tokens,
        running,
        rateLimits: usage.rateLimits.map(r => ({ kind: r.kind, pct: r.percentUsed })),
        usdSamples: [...(prev?.usdSamples ?? []), usd].slice(-24),
      }))

      // Alerts: toast once per new (agent, reason).
      const alerts = all.filter(v => v.alert && !mutedIds.includes(v.id))
      for (const v of alerts) {
        const key = `${v.id}|${v.alert}`
        if (!toasted.has(key)) {
          toasted.add(key)
          $.ui.toast(`Cockpit: ${v.name} — ${v.alert}`)
        }
      }

      $.ui.status(
        `✈ ${running} agent${running === 1 ? '' : 's'} · ${fmtUsd(usage.cost?.usd)} · ${fmtUsd(usdPerMin)}/min` +
          (alerts.length ? ` · ⚠ ${alerts.length}` : ''),
      )
    }

    refresh = tick
    void tick().catch(() => {})
    $.clock.every(TICK_MS, () => {
      void tick().catch(() => {})
    })

    return next(e)
  })

  on('command.run', { command: 'cockpit' }, async ($, e) => {
    if (e.args.trim() === 'reset') {
      await update($, trails, () => ({}))
      await update($, muted, () => [])
      toasted.clear()
      return { text: 'Cockpit history cleared.' }
    }
    const text = async () => (await refresh?.().catch(() => {}),
      report(await read($, agents), await read($, summary), await read($, trails), await read($, muted)))
    if (e.args.trim() === 'status') return { text: await text() }
    const opened = await $.ui.open({ id: PANE, title: 'Cockpit' })
    if (opened.isPlaced) return { text: 'Cockpit pane opened. (`/cockpit status` prints it as text.)' }
    // No pane here (the mobile app, or no surface): print the dashboard instead.
    return { text: await text() }
  })

  // Record every tool call per loop, for the stuck-loop detector.
  on('tool.call', async ($, e, next) => {
    const key = e.agentId ?? MAIN
    const sig = signature(e as unknown as Record<string, unknown>)
    const now = await $.clock.now()
    const ran = await next(e)
    const failed = ran.deny === undefined && ran.isError === true

    await update($, trails, map => {
      const t = map[key] ?? { calls: 0, errors: 0, errStreak: 0, lastTool: '', lastAt: 0, sigs: [] }
      return {
        ...map,
        [key]: {
          calls: t.calls + 1,
          errors: t.errors + (failed ? 1 : 0),
          errStreak: failed ? t.errStreak + 1 : 0,
          lastTool: e.tool,
          lastAt: now,
          sigs: [...t.sigs, sig].slice(-12),
        },
      }
    })
    return ran
  })

  // ---------- the pane ----------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const [list, sum, trailMap, mutedIds] = await Promise.all([
      read($, agents),
      read($, summary),
      read($, trails),
      read($, muted),
    ])
    const now = sum?.updatedAt ?? 0
    const width = e.props?.bodyColumns ?? 60

    const rank = (v: AgentView) =>
      (v.alert && !mutedIds.includes(v.id) ? 0 : 2) + (isLive(v.status) ? 0 : 1) + (v.id === MAIN ? 0.5 : 0)
    const sorted = [...list].sort((a, b) => rank(a) - rank(b) || b.startTime - a.startTime)
    const alerts = sorted.filter(v => v.alert && !mutedIds.includes(v.id))
    const room = Math.max(3, Math.floor(((e.viewport?.rows ?? 30) - 8) / 3))

    return (
      <Box flexDirection="column" gap={1}>
        {/* Burn summary */}
        <Box flexDirection="column">
          <Text bold>Token burn</Text>
          {sum ? (
            <Box flexDirection="column">
              <Text>
                Session {fmtUsd(sum.usd)} · <Text color={sum.usdPerMin > 0.5 ? 'warning' : 'success'}>{fmtUsd(sum.usdPerMin)}/min</Text>
                {' · '}
                {fmtTok(sum.outPerMin)} out-tok/min
              </Text>
              <Text dimColor>
                {spark(sum.usdSamples)} up {fmtAge(now - sum.startedAt)}
                {sum.ctxPct !== undefined ? ` · main ctx ${Math.round(sum.ctxPct)}%` : ''}
              </Text>
              {sum.rateLimits.map(r => (
                <Text color={r.pct >= 80 ? 'warning' : undefined} dimColor={r.pct < 80}>
                  {r.kind}: {Math.round(r.pct)}% used
                </Text>
              ))}
            </Box>
          ) : (
            <Text dimColor>Waiting for the first reading…</Text>
          )}
        </Box>

        {/* Alerts */}
        {alerts.length > 0 && (
          <Box flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1}>
            <Text bold color="warning">⚠ {alerts.length} possible stuck loop{alerts.length === 1 ? '' : 's'}</Text>
            {alerts.map(v => (
              <Box flexDirection="row" gap={1}>
                <Text wrap="truncate" color="warning">
                  {v.name}: {v.alert}
                </Text>
                <Button
                  key={`mute-${v.id}`}
                  label="dismiss"
                  plain
                  onPress={() => update($, muted, m => [...m, v.id])}
                />
              </Box>
            ))}
          </Box>
        )}

        {/* Agents */}
        <Box flexDirection="column">
          <Text bold>
            Agents <Text dimColor>({sum?.running ?? 0} running · {list.length - 1} total)</Text>
          </Text>
          {list.length <= 1 && <Text dimColor>No subagents yet. Spawned agents appear here live.</Text>}
          {sorted.slice(0, room).map(v => {
            const trail = trailMap[v.id]
            const live = isLive(v.status)
            const flagged = !!v.alert && !mutedIds.includes(v.id)
            const color = flagged ? 'warning' : v.status === 'failed' ? 'error' : live ? 'success' : undefined
            return (
              <Box flexDirection="column" marginTop={1}>
                <Text wrap="truncate">
                  <Text color={color}>{GLYPH[v.status] ?? '·'} </Text>
                  <Text bold>{v.name}</Text>
                  <Text dimColor>
                    {' '}
                    {v.type !== 'main' ? `${v.type} · ` : ''}
                    {v.id === MAIN ? '' : fmtAge((live ? now : v.endTime ?? now) - v.startTime)}
                  </Text>
                </Text>
                <Text dimColor wrap="truncate">
                  {'  '}
                  {fmtTok(v.tokens)} tok
                  {v.ctxPct !== undefined ? ` (${Math.round(v.ctxPct)}%)` : ''}
                  {v.burn > 0 ? ` · +${fmtTok(v.burn)}/min` : ''}
                  {v.outTokens ? ` · ${fmtTok(v.outTokens)} out` : ''}
                  {v.usd !== undefined ? ` · ${fmtUsd(v.usd)}` : ''}
                  {trail ? ` · ${trail.calls} calls${trail.errors ? `, ${trail.errors} err` : ''}` : ''}
                  {v.samples.length > 1 ? ` ${spark(v.samples)}` : ''}
                </Text>
                {v.label && v.label !== v.name && (
                  <Text dimColor maxLines={2} wrap="truncate-end">
                    {'  '}
                    {v.label.slice(0, width * 2)}
                  </Text>
                )}
              </Box>
            )
          })}
          {sorted.length > room && <Text dimColor>…and {sorted.length - room} more</Text>}
        </Box>
      </Box>
    )
  })
}
