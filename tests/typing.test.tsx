import { expect, mock, test } from 'claude-code/testing'

import { PANE, READ_WITH_QUESTIONS, READ_WITH_SIX_QUESTIONS, REWRITE, typed, world } from './world'

const NOW = new Date(2026, 9, 12, 15, 0).getTime()
const PROMPT = 'Add a cache to the scanner so we stop paying for repeated scans of the same page'
const LONG = 'Redesign the onboarding so new parents reach their first scan faster and drop off less often'

// The apps keep the words being typed, and the cursor's place, across a redraw only while the field is drawn
// with the same value as before: a value that follows the typing puts older words over newer ones.
test('a field is never drawn with the words being typed in it, on any surface', async ($, on) => {
  const w = world(on, { haiku: [READ_WITH_QUESTIONS], sonnet: [REWRITE] })
  mock.clock(on, { now: NOW })
  await $.prompt.submit(typed(PROMPT))
  for (const surface of ['desktop', 'vscode', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    for (const key of ['own:q2', 'extra-input']) {
      const before = (await ui.find({ key }))?.props
      expect(before?.rows).toBe(2)
      for (const text of ['S', 'Se', 'Second scan under 1 s']) {
        await ui.input({ key, text, kind: 'change' })
        expect((await ui.find({ key }))?.props.value).toBe(before?.value)
      }
    }
    await ui.unmount()
  }
  // The words typed, without Enter, still reach the rewrite.
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'improve' })
  const sent = JSON.stringify(w.completions[1]?.prompt)
  expect(sent).toContain('How will you check it works? → Second scan under 1 s')
  expect(sent).toContain('Also: Second scan under 1 s')
  await ui.unmount()
})

test('typed words come back with their question, and choosing an option empties the field', async ($, on) => {
  world(on, { haiku: [READ_WITH_SIX_QUESTIONS] })
  mock.clock(on, { now: NOW })
  await $.prompt.submit(typed(LONG))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.input({ key: 'own:q2', text: 'Two steps', kind: 'change' })
  expect((await ui.find({ key: 'opt:q2:0' }))?.text).toBe('○ Option 2a')
  await ui.press({ key: 'more' })
  await ui.press({ key: 'back' })
  expect((await ui.find({ key: 'own:q2' }))?.props.value).toBe('Two steps')

  await ui.press({ key: 'opt:q2:1' })
  expect((await ui.find({ key: 'opt:q2:1' }))?.text).toBe('● Option 2b')
  // Another field, empty, in place of the one that held the words.
  expect(await ui.find({ key: 'own:q2' })).toBeUndefined()
  expect((await ui.find({ key: 'own:q2:1' }))?.props.value).toBeUndefined()

  // Enter keeps the words in the field.
  await ui.input({ key: 'own:q2:1', text: 'One step', kind: 'submit' })
  expect((await ui.find({ key: 'own:q2:1' }))?.props.value).toBe('One step')
  await ui.unmount()
})
