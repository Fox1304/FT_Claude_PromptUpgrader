import { expect, mock, test } from 'claude-code/testing'

import { PANE, READ_WITH_QUESTIONS, REWRITE, typed, world } from './world'

const NOW = new Date(2026, 9, 12, 15, 0).getTime()
const PROMPT = 'Add a cache to the scanner so we stop paying for repeated scans of the same page'

// In a file of its own: the mod asks for Claude Code's version once, then keeps the answer.
test('the apps draw the cards, icons and mascot of the Overview; no drawing can move the scroll', async ($, on) => {
  world(on, { haiku: [READ_WITH_QUESTIONS], sonnet: [REWRITE], version: '2.1.354' })
  // An older Claude Code refuses a drawing in a Button, whatever version this test says it is: ask the one that runs the test.
  let isTaken = true
  on('ui.render', { component: 'Pane', requestId: 'probe' }, (_, e) => {
    const { Box, Button } = _.ui.resolve(e)
    try {
      return (
        <Button key="probe" label="probe" onPress={() => undefined}>
          <Box key="inside" />
        </Button>
      )
    } catch {
      isTaken = false

      return <Box key="refused" />
    }
  })
  mock.clock(on, { now: NOW })
  await $.prompt.submit(typed(PROMPT))
  await (await $.ui.mount({ ...PANE, plugin: 'probe', requestId: 'probe', surface: 'desktop' })).unmount()
  if (!isTaken) return
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const height = async (key: string) => {
    const props = (await ui.find({ key }))?.props

    return Number(props?.height ?? props?.minHeight ?? 0) * 17
  }
  const check = async (sections: string[]) => {
    for (const drawing of await ui.findAll({ type: 'Svg' })) expect(drawing.props.isInteractive).toBeUndefined()
    expect(await height('hero')).toBeGreaterThanOrEqual(44)
    expect(await height('trail')).toBeGreaterThanOrEqual(6)
    for (const name of sections) {
      expect((await ui.find({ key: `section:${name}` }))?.props.borderStyle).toBe('round')
      expect(await height(`section-icon:${name}`)).toBeGreaterThanOrEqual(22)
    }
  }
  await check(['prompt', 'ask', 'runs'])
  expect((await ui.find({ key: 'section:ask' }))?.props.borderColor).toBe('#b07d2b8c')
  // A choice carries its icon; a framed button its words alone.
  expect(await ui.find({ key: 'face:opt:q1:0' })).toBeDefined()
  expect((await ui.find({ key: 'improve' }))?.props.label).toBe('Improve prompt')
  await ui.press({ key: 'improve' })
  await check(['improved', 'runs'])
  expect((await ui.find({ key: 'launch' }))?.props.label).toBe('Launch on Opus · Extra')
  await ui.unmount()

  const terminal = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await terminal.find({ type: 'Svg' })).toBeUndefined()
  await terminal.unmount()
})
