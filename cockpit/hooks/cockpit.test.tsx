import type { AgentInfo } from 'claude-code'
import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'cockpit',
  component: 'Pane',
  requestId: 'cockpit',
  props: {
    title: 'Cockpit',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const AGENT: AgentInfo = {
  id: 'a1',
  description: 'Pull county tax records',
  type: 'general-purpose',
  status: 'running',
  kind: 'local_agent',
  taskStatus: 'running',
  label: 'Fetching parcel 12-34',
  startTime: 1_000,
  cwd: '/',
  contextWindowSize: 200_000,
  tokenCount: 40_000,
  tokenSamples: [10_000, 20_000, 40_000],
  usage: [{ input_tokens: 1, output_tokens: 3_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'm' }],
  cost: { usd: 0.42 },
  hasRow: true,
}

test('flags a subagent repeating the same call and shows its burn', async ($, on) => {
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('clock.now', () => ({ value: 61_000 }))
  on('clock.every', () => ({ value: undefined }))
  on('agent.list', () => ({ value: [AGENT] }))
  on('session.usage', () => ({
    value: { startedAt: 1_000, context: { tokens: 5_000, window: 200_000, percent: 2.5 }, rateLimits: [], cost: { usd: 1.23 } },
  }))
  on('tool.call', () => ({ result: {} }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  for (let i = 0; i < 3; i++) {
    await $.tool.call({ tool: 'Bash', command: 'curl county.gov/parcel/1234', agentId: 'a1' })
  }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const alert = await ui.find({ type: 'Text', text: /same Bash call ×3/ })
  expect(alert?.text).toContain('Pull county tax records')
  const burn = await ui.find({ type: 'Text', text: /\$1\.23/ })
  expect(burn).toBeTruthy()
  const row = await ui.find({ type: 'Text', text: /40\.0k tok \(20%\)/ })
  expect(row?.text).toContain('$0.42')
  await ui.unmount()
})

test('on a phone (no pane placed) /cockpit prints the dashboard as text', async ($, on) => {
  on('command.register', () => ({ value: { command: 'cockpit' } }))
  on('ui.open', () => ({ value: { isPlaced: false, reason: 'mobile' } }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('clock.now', () => ({ value: 61_000 }))
  on('clock.every', () => ({ value: undefined }))
  on('agent.list', () => ({ value: [AGENT] }))
  on('session.usage', () => ({
    value: { startedAt: 1_000, context: { tokens: 5_000, window: 200_000, percent: 2.5 }, rateLimits: [], cost: { usd: 1.23 } },
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.run', () => ({ text: '' }))

  await $.session.start({ cwd: '/', surface: 'mobile', isInteractive: true })
  const out = await $.command.run({ command: 'cockpit', args: '' } as never)
  expect(out.text).toContain('Pull county tax records')
  expect(out.text).toContain('$1.23')
})
