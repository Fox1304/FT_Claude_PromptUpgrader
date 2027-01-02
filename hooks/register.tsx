import { atom, read, update } from 'claude-code'
import type { Color, EngineInterface, PromptOrigin, Register, RenderChildren, RenderSurface } from 'claude-code'

import type { Effort, Field, ModelName, Pick, RememberedAnswer, SwitchCost, TrustEntry, TurnCost, Upgrade, UpgradeAnswer, UpgradeQuestion, UsageWindow } from '../types'
import {
  BATCH_SIZE,
  EFFORTS,
  EFFORT_LABEL,
  TRUST_AFTER,
  MODELS,
  MODEL_LABEL,
  answerWords,
  answersText,
  batchCount,
  batchLabel,
  batchOf,
  costKey,
  costText,
  estimateTurn,
  holdMode,
  isContinuation,
  isTrusted,
  keepIfTooLong,
  keepStronger,
  kindKey,
  kindOf,
  label,
  memoryBlock,
  meter,
  neighbours,
  parseClassify,
  parsePickWords,
  parseRead,
  parseRewrite,
  parseTags,
  recordAnswer,
  rememberAnswers,
  recordTurnCost,
  rulePick,
  samePick,
  seenQuestions,
  startingAnswer,
  switchCost,
  tierOf,
  holdFable,
  wordCount,
} from './decide'
import type { Read } from './decide'
import { MARK, MASCOT, PALETTE, TILE_SIZE, TRAIL_HEIGHT, drawIcon, drawMark, drawMascot, drawTrail } from './draw'
import type { IconKind, Ink, MarkKind, Mood, TrailInput } from './draw'
import { CLASSIFY_SYSTEM, READ_SYSTEM, RECAP_PROMPT, REWRITE_SYSTEM } from './prompts'

const PLUGIN = 'prompt-pilot'
const PANE = 'prompt-upgrader'
const PANE_TITLE = '✨ Prompt upgrader'
const READ_TIMEOUT_MS = 15_000
const CLASSIFY_TIMEOUT_MS = 6_000
const WRITE_TIMEOUT_MS = 60_000
const HANDOFF_MS = 15 * 60_000
const RULES_CHARS = 2_500

const active = atom({ plugin: 'prompt-pilot', key: 'active' } as const, null)
const upgrade = atom({ plugin: 'prompt-pilot', key: 'upgrade' } as const, null)
const busy = atom({ plugin: 'prompt-pilot', key: 'busy' } as const, '')
const usage = atom({ plugin: 'prompt-pilot', key: 'usage' } as const, [])
const cache = atom({ plugin: 'prompt-pilot', key: 'cache' } as const, {})
const handoff = atom({ plugin: 'prompt-pilot', key: 'handoff' } as const, null)
const turnStart = atom({ plugin: 'prompt-pilot', key: 'turnStart' } as const, null)
const chooserOn = atom({ plugin: 'prompt-pilot', key: 'chooserOn' } as const, true)
const upgraderOn = atom({ plugin: 'prompt-pilot', key: 'upgraderOn' } as const, true)

/** Model ids, cache lifetime and warning level, from the mod's settings. */
const config = {
  ids: { fable: 'claude-fable-5-2', opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5' } as Record<ModelName, string>,
  cacheMs: 60 * 60_000,
  warnAt: 80,
}

const MODEL_COLOR: Record<ModelName, string> = { fable: PALETTE.queue, opus: 'claude', sonnet: PALETTE.crew, haiku: PALETTE.map }
/** Text takes Claude's own theme colours, by what it means. */
const INK_COLOR: Record<Ink, Color> = { claude: 'claude', ok: 'success', warn: 'warning', bad: 'error', mute: 'inactive' }

/** « Anything to add? », among the panel's text fields. */
const EXTRA_FIELD = 'extra'

/**
 * The rows a box holding a picture keeps for it (a row is 17 pixels at the smallest text size). The desktop app
 * lifts the pictures out while it redraws: a row that shrank without its picture would move the scroll.
 */
const rowsOf = (pixels: number) => Math.ceil((pixels / 17) * 20) / 20

/** The first release known to take a drawing inside a Button; an older one refuses the whole pane for it. */
const ICON_BUTTONS_SINCE = [2, 1, 354] as const
let iconButtons: Promise<boolean> | undefined
const drawsIconButtons = ($: EngineInterface) => {
  iconButtons ??= $.session.version().then(
    ({ version }) => {
      const parts = version.split(/[.-]/).slice(0, 3).map(Number)
      const at = ICON_BUTTONS_SINCE.findIndex((since, index) => parts[index] !== since)

      return at === -1 || (parts[at] ?? 0) > (ICON_BUTTONS_SINCE[at] ?? 0)
    },
    () => false,
  )

  return iconButtons
}

/** Prompts that come from elsewhere than the person (notifications, peers, other plugins) run on what runs now. */
const NOT_THE_PERSON = new Set<PromptOrigin['kind']>([
  'task-notification',
  'scheduled-trigger',
  'peer',
  'peer-send-message',
  'projects-relay',
  'channel',
  'coordinator',
  'observer',
  'observer-activity',
  'auto-continuation',
  'plugin',
  'slack-ping',
])

const cap = (text: string) => (text ? text[0]?.toUpperCase() + text.slice(1) : text)
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

// ── Reading the session ────────────────────────────────────────────────────

type Conversation = { lastUser: string; lastAssistant: string; hasHistory: boolean; contextTokens: number }

const conversation = async ($: EngineInterface): Promise<Conversation> => {
  const listed = await $.session.messages()
  const messages = Array.isArray(listed) ? listed : []
  const said = messages.filter(one => one.text.trim())
  const lastAssistant = [...said].reverse().find(one => one.role === 'assistant')?.text ?? ''
  const lastUser = [...said].reverse().find(one => one.role === 'user')?.text ?? ''
  const used = await $.session.usage()

  return { lastUser, lastAssistant, hasHistory: messages.some(one => one.role === 'assistant'), contextTokens: used.context.tokens ?? 0 }
}

/**
 * What runs now: the last pick, else the session's own model (at High). A session the
 * person set to Fable is on Fable whatever the chooser picked before, unless the person
 * themself moved it off (a tag, the dialog, the panel).
 */
const currentPick = async ($: EngineInterface): Promise<Pick> => {
  const pick = await read($, active)
  const session = tierOf(await $.session.model())
  if (pick && !(session === 'fable' && pick.model !== 'fable' && pick.by !== 'you')) return pick
  if (session === 'fable') return { model: 'fable', effort: pick?.effort ?? 'high', reason: 'your session model', by: 'kept' }

  return { model: session ?? 'opus', effort: 'high', reason: 'session model', by: 'kept' }
}

/** Whether what runs now is worth knowing before the first answer: a history, an earlier pick, or a session set to Fable. */
const hasCurrent = async ($: EngineInterface, conv: Conversation) =>
  conv.hasHistory || !!(await read($, active)) || tierOf(await $.session.model()) === 'fable'

const projectRules = async ($: EngineInterface) => {
  const root = await $.session.root()
  for (const name of ['CLAUDE.md', '.claude/CLAUDE.md']) {
    try {
      const text = await $.fs.read(`${root}/${name}`)
      if (text.trim()) return clip(text.trim(), RULES_CHARS)
    } catch {
      // no rules file there
    }
  }

  return ''
}

const setActive = async ($: EngineInterface, pick: Pick) => {
  await update($, active, () => pick)
  $.ui.status(`◆ ${label(pick)} · ${pick.reason}`)
}

const setBusy = async ($: EngineInterface, text: string) => {
  await update($, busy, () => text)
}

// ── The models' reads ──────────────────────────────────────────────────────

const contextBlock = (conv: Conversation) =>
  [conv.lastUser ? `Previous request: ${clip(conv.lastUser, 500)}` : '', conv.lastAssistant ? `Claude's last answer: ${clip(conv.lastAssistant, 900)}` : '']
    .filter(Boolean)
    .join('\n')

// ── Answers remembered per project (this machine's plugin store only) ─────

/** The project an answer belongs to: the repository's root (its worktrees share it), else the session's folder. */
const projectOf = async ($: EngineInterface) => {
  try {
    const repo = await $.session.repo()
    if (repo?.root) return repo.root
  } catch {
    // no repository: the folder below
  }

  return $.session.root()
}

const memoryKeyOf = async ($: EngineInterface) => `answers:${await projectOf($)}`

/** This project's remembered answers, oldest first. Kept in Claude Code's plugin store on this machine, never in the repository. */
const loadMemory = async ($: EngineInterface): Promise<RememberedAnswer[]> => {
  const value = await $.store.get(await memoryKeyOf($))

  return Array.isArray(value) ? (value as RememberedAnswer[]) : []
}

/** Keeps the answers the person gave (or kept from memory) for the next prompts of this project. */
const saveAnswers = async ($: EngineInterface, questions: readonly UpgradeQuestion[], answers: Record<string, UpgradeAnswer>) => {
  const now = await $.clock.now()
  const given: RememberedAnswer[] = questions.flatMap(question => {
    const answer = answers[question.id]
    const words = answerWords(question, answer)
    if (!words || !(answer?.touched || answer?.remembered)) return []

    return [{ topic: question.topic, question: question.question, answer: words, at: now }]
  })
  if (given.length === 0) return
  await $.store.set(await memoryKeyOf($), rememberAnswers(await loadMemory($), given))
}

/** Where the session draws now; an engine that cannot say is taken as a terminal, as before. */
const surfacesOf = async ($: EngineInterface): Promise<readonly string[]> => {
  try {
    return await $.session.surfaces()
  } catch {
    return ['terminal']
  }
}

/** Haiku reads a substantial prompt: clear or not, the questions worth asking, and the pick. */
const readPrompt = async ($: EngineInterface, text: string, conv: Conversation, fallback: Pick, memory: readonly RememberedAnswer[]): Promise<Read | undefined> => {
  const rules = await projectRules($)
  const reply = await $.model.complete({
    model: 'haiku',
    system: READ_SYSTEM,
    prompt: [
      { text: rules ? `Project rules (start of CLAUDE.md):\n${rules}` : 'This project has no rules file.', cache: true },
      { text: `${contextBlock(conv)}${memoryBlock(memory) ? `\n\n${memoryBlock(memory)}` : ''}\n\nPrompt to triage:\n<<<\n${clip(text, 6000)}\n>>>` },
    ],
    // Room for a long list of questions: a reply cut short is unreadable JSON and shows no panel at all.
    maxTokens: 4000,
    effort: 'low',
    timeoutMs: READ_TIMEOUT_MS,
  })
  if (!reply.isAnswered) {
    $.ui.log(`prompt-pilot: the read failed (${reply.reason})`, { to: 'debug' })

    return undefined
  }

  return parseRead(reply.text, fallback)
}

/** The chooser's pick: the rules when they are sure, else a quick Haiku read. */
const choosePick = async ($: EngineInterface, text: string, hasImages: boolean, conv: Conversation): Promise<Pick> => {
  const ruled = rulePick(text, hasImages)
  if (ruled.isConfident || wordCount(text) < 5) return ruled.pick
  await setBusy($, 'Choosing a model…')
  try {
    const reply = await $.model.complete({
      model: 'haiku',
      system: CLASSIFY_SYSTEM,
      prompt: `${contextBlock(conv)}\n\nPrompt:\n<<<\n${clip(text, 4000)}\n>>>`,
      maxTokens: 120,
      effort: 'low',
      timeoutMs: CLASSIFY_TIMEOUT_MS,
    })

    return (reply.isAnswered ? parseClassify(reply.text, ruled.pick) : undefined) ?? ruled.pick
  } finally {
    await setBusy($, '')
  }
}

// ── Asking the person ──────────────────────────────────────────────────────

/** One question in the engine's own dialog; the label chosen, the words typed under Other, or undefined when dismissed. */
const askOne = async ($: EngineInterface, question: string, header: string, options: string[]) => {
  try {
    const answer = await $.ui.ask(question, { options, header })

    return answer.trim() || undefined
  } catch (error) {
    $.ui.log(`prompt-pilot: the confirm dialog closed without an answer (${String(error)})`, { to: 'debug' })

    return undefined
  }
}

/** `agreed`: the plain confirm's answer kept the recommendation (true), chose otherwise (false), or said nothing (undefined). */
type Decision = { kind: 'run'; pick: Pick; agreed?: boolean } | { kind: 'new' }

/** A choice's label with what one turn on it usually costs: "Opus · High (recommended) · ≈3%". */
const priced = (text: string, pick: { model: ModelName; effort: Effort }, costs: Record<string, TurnCost>) => {
  const cost = costText(estimateTurn(costs, pick))

  return cost ? `${text} · ${cost}` : text
}

/** The confirm step: a plain confirm, or, when a model switch would re-read the conversation, three choices. */
const confirmPick = async (
  $: EngineInterface,
  pick: Pick,
  current: Pick | null,
  cost: SwitchCost,
  isClear: boolean,
  costs: Record<string, TurnCost>,
): Promise<Decision> => {
  const typed = (answer: string): Pick => {
    const words = parsePickWords(answer, pick)
    if (!words) $.ui.toast(`Didn't catch “${clip(answer, 30)}”: running on ${label(pick)}.`)

    return words ? { ...words, reason: pick.reason, by: 'you' } : pick
  }
  if (cost.kind === 'costly' && current) {
    const stay: Pick = { model: current.model, effort: pick.effort, reason: pick.reason, by: 'you' }
    const from = MODEL_LABEL[current.model]
    const question = `${label(pick)} fits this better (${pick.reason}), but switching from ${from} re-reads ${cost.tokens} tokens without the cache. Switch?`
    const options = [priced(`Switch to ${label(pick)}`, pick, costs), priced(`Stay on ${label(stay)} (cheapest)`, stay, costs), 'New conversation (with recap)']
    const answer = await askOne($, question, 'Switch model', options)
    if (answer === undefined || answer === options[0]) return { kind: 'run', pick: answer ? { ...pick, by: 'you' } : pick }
    if (answer === options[1]) return { kind: 'run', pick: stay }
    if (answer === options[2]) return { kind: 'new' }

    return { kind: 'run', pick: typed(answer) }
  }
  const { up, down } = neighbours(pick)
  const choices: { pick: { model: ModelName; effort: Effort }; text: string }[] = [{ pick, text: priced(`${label(pick)} (recommended)`, pick, costs) }]
  if (up) choices.push({ pick: up, text: priced(`${label(up)} (stronger)`, up, costs) })
  if (down) choices.push({ pick: down, text: priced(`${label(down)} (lighter)`, down, costs) })
  const notes = [isClear ? '✓ Your prompt is clear.' : '', cost.kind === 'cheap' ? `${cost.short}.` : ''].filter(Boolean).join(' ')
  const answer = await askOne($, `${notes ? `${notes} ` : ''}${cap(pick.reason)}: run it on ${label(pick)}?`, 'Model', choices.map(one => one.text))
  if (answer === undefined) return { kind: 'run', pick }
  const chosen = choices.find(one => one.text === answer || label(one.pick) === answer)
  if (chosen) {
    const isKept = chosen.pick === pick

    return {
      kind: 'run',
      pick: { model: chosen.pick.model, effort: chosen.pick.effort, reason: pick.reason, by: isKept ? pick.by : 'you', ...(pick.kind ? { kind: pick.kind } : {}) },
      agreed: isKept,
    }
  }
  const words = typed(answer)

  return { kind: 'run', pick: words, agreed: samePick(words, pick) }
}

// ── Learning from the person ───────────────────────────────────────────────

const loadTrust = async ($: EngineInterface) => ((await $.store.get('trust')) ?? {}) as Record<string, TrustEntry>
const loadCosts = async ($: EngineInterface) => ((await $.store.get('turnCost')) ?? {}) as Record<string, TurnCost>

/** Records whether the person kept the recommendation for this kind; says so the moment the chooser stops asking. */
const learnAnswer = async ($: EngineInterface, pick: Pick, kept: boolean) => {
  const kind = kindKey(pick)
  const now = await $.clock.now()
  const trust = recordAnswer(await loadTrust($), kind, kept, now)
  await $.store.set('trust', trust)
  if (kept && trust[kind]?.streak === TRUST_AFTER)
    $.ui.toast(`You kept my pick ${TRUST_AFTER} times in a row for “${pick.reason}”: I'll stop asking for that kind of task (/chooser reset to undo).`)
}

/** A pick forced with a tag on a kind of task the chooser no longer asks about: the question comes back. */
const forgetTrust = async ($: EngineInterface, kind: string) => {
  const trust = await loadTrust($)
  if (!trust[kind]) return
  await $.store.set('trust', recordAnswer(trust, kind, false, await $.clock.now()))
}

// ── Clipboard, box, new conversation ──────────────────────────────────────

const copyText = async ($: EngineInterface, text: string, surface?: RenderSurface) => {
  try {
    const copied = await $.ui.copy({ text, surface })
    if (copied.isCopied) return true
  } catch {
    // no surface clipboard: the machine's below
  }
  try {
    return (await $.process.run(['pbcopy'], { stdin: text, timeoutMs: 5000 })).exitCode === 0
  } catch {
    return false
  }
}

/** Puts text in the prompt box, else on the clipboard: where it went. */
const fillBox = async ($: EngineInterface, text: string, surface?: RenderSurface): Promise<'box' | 'clipboard' | 'nowhere'> => {
  try {
    if ((await $.prompt.fill({ text })).isFilled) return 'box'
  } catch {
    // no box: the clipboard below
  }

  return (await copyText($, text, surface)) ? 'clipboard' : 'nowhere'
}

/** A short recap of this conversation plus the prompt, on the clipboard for a fresh session. */
const handOffToNewConversation = async ($: EngineInterface, text: string, surface?: RenderSurface) => {
  await setBusy($, 'Writing a recap for the new conversation…')
  try {
    const fork = await $.model.fork({ prompt: RECAP_PROMPT })
    const recap = fork.isAnswered ? fork.text.trim() : ''
    const whole = recap ? `Context from an earlier session:\n${recap}\n\n---\n\n${text}` : text
    const isCopied = await copyText($, whole, surface)

    return {
      isCopied,
      text: isCopied
        ? `Copied your prompt${recap ? ' with a short recap' : ''}: open a new conversation and paste it.`
        : "Couldn't reach the clipboard: nothing was copied.",
    }
  } finally {
    await setBusy($, '')
  }
}

// ── The upgrader in the question dialog (a phone, the web) ─────────────────

/**
 * One batch of questions, one dialog each (the engine's own question dialog, which every surface draws; a mod asks
 * one question at a time). Undefined when the first is dismissed; a later dismissal keeps what was answered.
 */
const askBatch = async ($: EngineInterface, questions: readonly UpgradeQuestion[], answers: Record<string, UpgradeAnswer>) => {
  const got: Record<string, UpgradeAnswer> = {}
  for (const question of questions) {
    const start = answers[question.id]
    const own = start?.text?.trim()
    const first = own ? undefined : start?.choice
    // The starting answer comes first: a remembered one, else the recommendation.
    const ordered = first === undefined ? [...question.options] : [question.options[first] ?? '', ...question.options.filter((_, index) => index !== first)]
    const labels = own ? [clip(own, 48), ...ordered].slice(0, 4) : ordered
    const said = await askOne($, `${question.question}${start?.remembered ? ' (first: your earlier answer)' : ''}`, question.topic.slice(0, 12), labels)
    if (said === undefined) break
    const choice = question.options.indexOf(said)
    got[question.id] =
      choice >= 0
        ? { choice, touched: true }
        : own && clip(own, 48) === said
          ? { ...start, touched: true }
          : { choice: question.recommended, text: said, touched: true }
  }

  return Object.keys(got).length > 0 ? got : undefined
}

/**
 * The upgrader without its panel, for a prompt that came from a phone or the web: the questions three at a time in
 * the dialog, then the rewrite, then one confirm. Undefined: run the prompt as typed (never held, never lost).
 */
const upgradeByDialog = async ($: EngineInterface, original: string, triage: Read, pick: Pick, memory: readonly RememberedAnswer[]) => {
  const answers: Record<string, UpgradeAnswer> = Object.fromEntries(triage.questions.map(question => [question.id, startingAnswer(question, memory)]))
  const asked: UpgradeQuestion[] = []
  const batches = batchCount(triage.questions)
  for (let batch = 0; batch < batches; batch += 1) {
    const group = batchOf(triage.questions, batch)
    const got = await askBatch($, group, answers)
    if (got === undefined) break
    Object.assign(answers, got)
    asked.push(...group.filter(question => got[question.id] !== undefined))
    if (Object.keys(got).length < group.length || batch === batches - 1) break
    // Between groups of three: go on, or write the prompt with what is answered.
    const left = triage.questions.length - (batch + 1) * BATCH_SIZE
    const more = await askOne($, `${left === 1 ? 'One more question' : `${left} more questions`} could sharpen it. Go on?`, 'Upgrader', ['Next questions', 'Improve now'])
    if (more !== 'Next questions') break
  }
  if (asked.length === 0) return undefined
  await saveAnswers($, asked, answers)
  await setBusy($, 'Writing your improved prompt…')
  let written: Awaited<ReturnType<typeof rewritePrompt>>
  try {
    written = await rewritePrompt($, { original, pick, questions: asked, answers, extra: '' })
  } finally {
    await setBusy($, '')
  }
  if (!written.parsed) {
    $.ui.toast("Couldn't write the improved prompt: sending yours as typed.")

    return undefined
  }
  const run = 'Run the improved prompt'
  const answer = await askOne($, `Run the improved prompt?\n\n${clip(written.parsed.prompt, 900)}`, 'Upgrader', [run, 'Send mine as typed'])

  return answer === run ? written.parsed : undefined
}

// ── The upgrader's panel ───────────────────────────────────────────────────

const openUpgrade = async ($: EngineInterface, original: string, triage: Read, pick0: Pick, isForced: boolean, chooser: boolean, conv: Conversation, memory: readonly RememberedAnswer[]) => {
  const now = await $.clock.now()
  const from = (await hasCurrent($, conv)) ? await currentPick($) : null
  const clock = await read($, cache)
  const held = isForced ? pick0 : holdFable(pick0, from)
  const first = switchCost(held, from, conv.contextTokens, clock, now, config.cacheMs)
  const pick = keepIfTooLong(isForced ? held : keepStronger(held, from, first), from, conv.contextTokens)
  const answers = Object.fromEntries(triage.questions.map(question => [question.id, startingAnswer(question, memory)]))
  const state: Upgrade = {
    id: `u${now}`,
    stage: 'questions',
    original,
    intent: triage.intent,
    questions: triage.questions,
    batch: 0,
    answers,
    fields: fieldsOf(answers),
    extra: '',
    improved: '',
    previous: [],
    pick,
    pickTouched: isForced,
    chipsOpen: false,
    chooser,
    from: from && { model: from.model, effort: from.effort },
    contextTokens: conv.contextTokens,
    switch: switchCost(pick, from, conv.contextTokens, clock, now, config.cacheMs),
    error: '',
    notice: '',
  }
  await update($, upgrade, () => state)
  const opened = await $.ui.open({ id: PANE, title: PANE_TITLE, focus: true, closeOnEscape: true })
  if (opened.isPlaced) return true
  await update($, upgrade, () => null)
  await $.ui.close({ id: PANE })

  return false
}

const changeUpgrade = async ($: EngineInterface, change: (up: Upgrade) => Upgrade) => {
  await update($, upgrade, up => (up ? change(up) : up))
}

/** Each question's field as it opens: with the words kept for it so far, under the key it had. */
const fieldsOf = (answers: Record<string, UpgradeAnswer>, before: Record<string, Field> = {}): Record<string, Field> => ({
  ...before,
  ...Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, { text: answer.text ?? '', count: before[id]?.count ?? 0 }])),
})

/** An option wins over typed words: a new, empty field takes the place of the one that held them. */
const choose = async ($: EngineInterface, id: string, choice: number) => {
  await changeUpgrade($, up => ({
    ...up,
    answers: { ...up.answers, [id]: { choice, touched: true } },
    fields: up.answers[id]?.text ? { ...up.fields, [id]: { text: '', count: (up.fields?.[id]?.count ?? 0) + 1 } } : up.fields,
  }))
}

/** Each change of a field: the words are kept for the rewrite, and the field is not drawn again with them. */
const typeOwn = async ($: EngineInterface, id: string, text: string) => {
  await changeUpgrade($, up => ({ ...up, answers: { ...up.answers, [id]: { ...up.answers[id], text, touched: true } } }))
}

const typeExtra = async ($: EngineInterface, text: string) => {
  await changeUpgrade($, up => ({ ...up, extra: text }))
}

/** Enter: the field goes on holding what was sent, on a surface that empties it too. */
const keepField = async ($: EngineInterface, id: string, text: string) => {
  await changeUpgrade($, up => ({ ...up, fields: { ...up.fields, [id]: { text, count: up.fields?.[id]?.count ?? 0 } } }))
}

const keepOwn = async ($: EngineInterface, id: string, text: string) => {
  await typeOwn($, id, text)
  await keepField($, id, text)
}

const keepExtra = async ($: EngineInterface, text: string) => {
  await typeExtra($, text)
  await keepField($, EXTRA_FIELD, text)
}

/** Another group of three questions (the answers so far stay, and their fields open with them). */
const moveBatch = async ($: EngineInterface, by: 1 | -1) => {
  await changeUpgrade($, up => ({ ...up, batch: Math.max(0, Math.min(up.batch + by, batchCount(up.questions) - 1)), fields: fieldsOf(up.answers, up.fields) }))
}
const nextBatch = ($: EngineInterface) => moveBatch($, 1)
const previousBatch = ($: EngineInterface) => moveBatch($, -1)

const repick = async ($: EngineInterface, change: { model?: ModelName; effort?: Effort }) => {
  const now = await $.clock.now()
  const clock = await read($, cache)
  await changeUpgrade($, up => {
    const pick: Pick = { ...up.pick, ...change, by: 'you' }

    return { ...up, pick, pickTouched: true, switch: switchCost(pick, up.from, up.contextTokens, clock, now, config.cacheMs) }
  })
}

const toggleChips = async ($: EngineInterface) => {
  await changeUpgrade($, up => ({ ...up, chipsOpen: !up.chipsOpen }))
}

/** Sonnet writes the improved prompt from the answers to the questions asked (or applies a requested change to it). */
const rewritePrompt = async (
  $: EngineInterface,
  job: { original: string; pick: Pick; questions: UpgradeQuestion[]; answers: Record<string, UpgradeAnswer>; extra: string; improved?: string; change?: string },
) => {
  const rules = await projectRules($)
  const reply = await $.model.complete({
    model: 'sonnet',
    system: REWRITE_SYSTEM(job.pick.model),
    prompt: [
      { text: rules ? `Project rules (start of CLAUDE.md):\n${rules}` : 'This project has no rules file.', cache: true },
      {
        text: [
          `Original prompt:\n<<<\n${job.original}\n>>>`,
          `The developer's answers:\n${answersText(job.questions, job.answers, job.extra)}`,
          job.change ? `Your current rewrite:\n<<<\n${job.improved ?? ''}\n>>>\nApply this change to it: ${job.change}` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    ],
    maxTokens: 3000,
    effort: 'low',
    timeoutMs: WRITE_TIMEOUT_MS,
  })

  return { reply, parsed: reply.isAnswered ? parseRewrite(reply.text, job.pick) : undefined }
}

/** The panel's rewrite: only the questions it has shown count, and the answers given are remembered for this project. */
const writeUpgrade = async ($: EngineInterface, tweak?: string) => {
  const start = await read($, upgrade)
  if (!start || start.stage === 'writing') return
  await update($, upgrade, () => ({ ...start, stage: 'writing' as const, error: '', notice: '' }))
  const change = tweak?.trim()
  const asked = seenQuestions(start.questions, start.batch)
  if (!change) await saveAnswers($, asked, start.answers)
  const { reply, parsed } = await rewritePrompt($, { original: start.original, pick: start.pick, questions: asked, answers: start.answers, extra: start.extra, improved: start.improved, change })
  const now = await $.clock.now()
  const clock = await read($, cache)
  await update($, upgrade, up => {
    if (!up || up.id !== start.id) return up
    if (!parsed) {
      const why = reply.isAnswered
        ? 'the answer came back in an unexpected shape'
        : reply.reason === 'api-error'
          ? `the API answered ${reply.status ?? 'with an error'}`
          : reply.reason === 'aborted'
            ? 'it took too long'
            : 'the model sent back nothing'
      return { ...up, stage: 'failed' as const, error: `Couldn't write the improved prompt: ${why}.` }
    }
    const held = holdFable(parsed.pick, up.from)
    const fresh = up.pickTouched
      ? up.pick
      : keepIfTooLong(keepStronger(held, up.from, switchCost(held, up.from, up.contextTokens, clock, now, config.cacheMs)), up.from, up.contextTokens)

    return {
      ...up,
      stage: 'ready' as const,
      improved: parsed.prompt,
      previous: change && up.improved ? [...up.previous, up.improved].slice(-5) : up.previous,
      pick: fresh,
      switch: switchCost(fresh, up.from, up.contextTokens, clock, now, config.cacheMs),
    }
  })
}

const undoTweak = async ($: EngineInterface) => {
  await changeUpgrade($, up => {
    const last = up.previous[up.previous.length - 1]

    return last === undefined ? up : { ...up, improved: last, previous: up.previous.slice(0, -1), notice: '' }
  })
}

const closePane = async ($: EngineInterface) => {
  await update($, upgrade, () => null)
  await $.ui.close({ id: PANE })
}

/** Runs the improved prompt (or the original) here, on the panel's pick. */
const launch = async ($: EngineInterface, which: 'improved' | 'original') => {
  const up = await read($, upgrade)
  if (!up) return
  const text = which === 'improved' && up.improved ? up.improved : up.original
  if (up.chooser) await setActive($, up.pick)
  await closePane($)
  await $.prompt.submit({ text, asUser: true })
}

const copyImproved = async ($: EngineInterface, surface: RenderSurface) => {
  const up = await read($, upgrade)
  if (!up?.improved) return
  const copied = await copyText($, up.improved, surface)
  await changeUpgrade($, one => ({ ...one, notice: copied ? '✓ Copied: paste it into any session.' : "Couldn't reach the clipboard." }))
}

const editImproved = async ($: EngineInterface, surface: RenderSurface) => {
  const up = await read($, upgrade)
  if (!up?.improved) return
  const now = await $.clock.now()
  const where = await fillBox($, up.improved, surface)
  if (where === 'nowhere') {
    // Nothing took it: the panel stays, with the prompt in it to select.
    await changeUpgrade($, one => ({ ...one, notice: "Couldn't reach the box or the clipboard: select the prompt above to copy it." }))

    return
  }
  if (up.chooser) await update($, handoff, () => ({ pick: up.pick, until: now + HANDOFF_MS }))
  await closePane($)
  $.ui.toast(
    where === 'box'
      ? 'The improved prompt is in the box: edit it, then press Enter.'
      : 'Copied the improved prompt: paste it in the box, edit it, then press Enter.',
  )
}

const newConversation = async ($: EngineInterface, surface: RenderSurface) => {
  const up = await read($, upgrade)
  if (!up) return
  const said = await handOffToNewConversation($, up.improved || up.original, surface)
  await changeUpgrade($, one => ({ ...one, notice: said.isCopied ? said.text : `${said.text} Select the prompt above, or launch it here.` }))
}

/** The person closed the panel without running anything: their prompt goes back where they can use it. */
const cancelUpgrade = async ($: EngineInterface) => {
  const up = await read($, upgrade)
  if (!up) return
  await update($, upgrade, () => null)
  const where = await fillBox($, up.original)
  // Where neither the box nor the clipboard takes it (a phone, a cloud session), the transcript keeps it to select.
  if (where === 'nowhere') $.ui.log(`Prompt upgrader: your prompt, not sent:\n${up.original}`)
  $.ui.toast(
    where === 'box'
      ? 'Upgrade cancelled: your prompt is back in the box.'
      : where === 'clipboard'
        ? 'Upgrade cancelled: your prompt is on the clipboard.'
        : 'Upgrade cancelled: your prompt is in the conversation, to copy.',
  )
}

const cancelFromPane = async ($: EngineInterface) => {
  await cancelUpgrade($)
  await $.ui.close({ id: PANE })
}

// ── Plan usage ─────────────────────────────────────────────────────────────

const WINDOW_NAME: Record<string, string> = { five_hour: '5-hour', seven_day: 'Weekly' }

const resetsIn = (resetsAt: string | undefined, now: number) => {
  if (!resetsAt) return ''
  const ms = Date.parse(resetsAt) - now
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const hours = Math.floor(ms / 3_600_000)
  const minutes = Math.round((ms % 3_600_000) / 60_000)
  if (hours >= 24) return ` · resets in ${Math.round(hours / 24)} d`

  return ` · resets in ${hours ? `${hours} h ` : ''}${minutes} min`
}

const noteUsage = async ($: EngineInterface, limits: readonly { kind: string; percentUsed: number; resetsAt?: string }[]) => {
  const windows: UsageWindow[] = limits
    .filter(one => WINDOW_NAME[one.kind])
    .map(one => ({ kind: one.kind, percent: one.percentUsed, ...(one.resetsAt ? { resetsAt: one.resetsAt } : {}) }))
  await update($, usage, () => windows)
  const now = await $.clock.now()
  for (const window of windows) {
    const level = window.percent >= 95 ? 95 : window.percent >= config.warnAt ? config.warnAt : 0
    if (!level) continue
    const key = `${window.kind}:${window.resetsAt ?? ''}:${level}`
    const warned = ((await $.store.get('warned')) ?? {}) as Record<string, number>
    if (warned[key]) continue
    const kept = Object.fromEntries(Object.entries(warned).filter(([, at]) => now - at < 8 * 24 * 3_600_000))
    await $.store.set('warned', { ...kept, [key]: now })
    $.ui.toast(`⚠ ${WINDOW_NAME[window.kind]} usage at ${Math.round(window.percent)}%${resetsIn(window.resetsAt, now)}`)
  }
}

// ── Switches ───────────────────────────────────────────────────────────────

const setToggle = async ($: EngineInterface, which: 'chooser' | 'upgrader', value: boolean) => {
  await $.store.set(which === 'chooser' ? 'chooserOn' : 'upgraderOn', value)
  if (which === 'chooser') {
    await update($, chooserOn, () => value)
    if (!value) {
      await update($, active, () => null)
      $.ui.status(undefined)
    }
  } else await update($, upgraderOn, () => value)
}

const toggleCommand = async ($: EngineInterface, which: 'chooser' | 'upgrader', args: string) => {
  const word = args.trim().toLowerCase()
  if (which === 'upgrader' && word === 'forget') {
    const kept = (await loadMemory($)).length
    await $.store.set(await memoryKeyOf($), [])

    return `Prompt upgrader: forgot the ${kept === 1 ? 'answer' : `${kept} answers`} kept for this project.`
  }
  if (which === 'chooser' && word === 'reset') {
    await $.store.set('trust', {})

    return 'Model chooser: it will ask again for every kind of task.'
  }
  const now = which === 'chooser' ? await read($, chooserOn) : await read($, upgraderOn)
  const next = word === 'on' ? true : word === 'off' ? false : word === '' ? !now : now
  if (next !== now) await setToggle($, which, next)
  const name = which === 'chooser' ? 'Model chooser' : 'Prompt upgrader'
  const pick = await read($, active)
  const extra = which === 'chooser' && next && pick ? ` Now running on ${label(pick)} (${pick.reason}).` : ''

  return `${name}: ${next ? 'on' : 'off'} in every session.${extra}`
}

// ── The hooks ──────────────────────────────────────────────────────────────

export const register: Register = (on, options) => {
  for (const model of MODELS) {
    const id = options[`${model}Model`]
    if (typeof id === 'string' && id.trim()) config.ids[model] = id.trim()
  }
  if (typeof options.cacheMinutes === 'number' && options.cacheMinutes > 0) config.cacheMs = options.cacheMinutes * 60_000
  if (typeof options.usageWarnPercent === 'number' && options.usageWarnPercent > 0) config.warnAt = options.usageWarnPercent

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'chooser', description: 'Model chooser: picks the model and effort for each prompt (on, off; reset makes it ask again)', argumentHint: '[on|off|reset]', immediate: true })
    await $.command.register({ name: 'upgrader', description: 'Prompt upgrader: improves substantial prompts with a short question panel (on, off; forget drops the answers kept for this project)', argumentHint: '[on|off|forget]', immediate: true })
    const [chooser, upgrader] = [await $.store.get('chooserOn'), await $.store.get('upgraderOn')]
    await update($, chooserOn, () => chooser !== false)
    await update($, upgraderOn, () => upgrader !== false)

    return next(e)
  })

  on('command.run', { command: 'chooser' }, async ($, e) => ({ text: await toggleCommand($, 'chooser', e.args) }))
  on('command.run', { command: 'upgrader' }, async ($, e) => ({ text: await toggleCommand($, 'upgrader', e.args) }))

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'plugin' && e.origin.name === PLUGIN) return next(e)
    if (NOT_THE_PERSON.has(e.origin.kind) || e.turnId !== undefined) return next(e)
    if (e.text.trimStart().startsWith('/') || /^\s*<[a-z-]+>/.test(e.text)) return next(e)
    const tags = parseTags(e.text)
    const pass = () => next(tags.text === e.text ? e : { ...e, text: tags.text })
    const chooser = await read($, chooserOn)
    const upgrader = await read($, upgraderOn)
    if (!chooser && !upgrader) return pass()
    const text = tags.text
    const conv = await conversation($)
    const kind = kindOf(text, conv.lastAssistant)
    const hasAttachments = (e.attachments?.length ?? 0) > 0
    const now = await $.clock.now()
    const current = (await hasCurrent($, conv)) ? await currentPick($) : null

    // An improved prompt the person edited in the box runs on the panel's pick, unasked.
    const handed = await read($, handoff)
    if (handed) await update($, handoff, () => null)
    if (handed && handed.until > now) {
      if (chooser) await setActive($, handed.pick)

      return pass()
    }

    const forced: Pick | undefined =
      tags.model || tags.effort
        ? { model: tags.model ?? current?.model ?? 'opus', effort: tags.effort ?? (tags.model === 'haiku' ? 'medium' : 'high'), reason: 'your choice', by: 'you' }
        : undefined

    // The panel holds a prompt only where someone can see it; a phone or the web gets the dialog; a headless run is never held.
    const mode = holdMode(e.origin.kind, await surfacesOf($))
    let triage: Read | undefined
    if (upgrader && mode !== 'pass' && !tags.skipUpgrade && !hasAttachments && (tags.forceUpgrade || kind === 'substantial')) {
      const memory = await loadMemory($)
      await setBusy($, 'Reading your prompt…')
      try {
        triage = await readPrompt($, text, conv, forced ?? rulePick(text, hasAttachments).pick, memory)
      } finally {
        await setBusy($, '')
      }
      if (triage && (!triage.isClear || tags.forceUpgrade) && triage.questions.length > 0) {
        const opened = mode === 'panel' && (await openUpgrade($, text, triage, forced ?? triage.pick, !!forced, chooser, conv, memory))
        if (opened) return { drop: '✨ Prompt upgrader: answer in its panel, then Launch (or Send as is).' }
        // No panel to hold it in: the dialog asks, and the prompt runs either way.
        const improved = await upgradeByDialog($, text, triage, forced ?? holdFable(triage.pick, current), memory)
        if (improved) {
          const clock = await read($, cache)
          const held = holdFable(improved.pick, current)
          const pick = forced ?? keepIfTooLong(keepStronger(held, current, switchCost(held, current, conv.contextTokens, clock, now, config.cacheMs)), current, conv.contextTokens)
          if (chooser) await setActive($, pick)

          return next({ ...e, text: improved.prompt })
        }
      }
    }
    if (!chooser) return pass()

    // Go-aheads and status replies keep what runs (the upgrader keeps its own reading of `kind`).
    const asked = kind === 'ack' || isContinuation(text, conv.lastAssistant) ? 'ack' : kind
    let pick: Pick
    if (forced) pick = forced
    else if (asked === 'ack' && current) pick = { ...current, by: 'kept' }
    else pick = holdFable(triage?.pick ?? (await choosePick($, text, hasAttachments, conv)), current)
    if (forced) {
      const usual = rulePick(text, hasAttachments).pick
      if (!samePick(forced, usual)) await forgetTrust($, kindKey(usual))
    }
    const clock = await read($, cache)
    const kept = keepIfTooLong(
      forced ? pick : keepStronger(pick, current, switchCost(pick, current, conv.contextTokens, clock, now, config.cacheMs)),
      current,
      conv.contextTokens,
    )
    const cost = switchCost(kept, current, conv.contextTokens, clock, now, config.cacheMs)
    const mustAsk = mode !== 'pass' && !forced && asked !== 'ack' && (asked === 'substantial' || !samePick(kept, current))
    let final = kept
    if (mustAsk && cost.kind !== 'costly' && isTrusted(await loadTrust($), kindKey(kept))) final = { ...kept, by: 'trusted' }
    else if (mustAsk) {
      const decision = await confirmPick($, kept, current, cost, triage?.isClear === true, await loadCosts($))
      if (decision.kind === 'new') {
        const said = await handOffToNewConversation($, text)
        if (said.isCopied) return { drop: said.text }
        // Nothing could be copied: the prompt runs here rather than being lost.
        $.ui.toast(`${said.text} Running your prompt here instead.`)
      } else {
        final = decision.pick
        if (decision.agreed !== undefined) await learnAnswer($, kept, decision.agreed)
      }
    }
    await setActive($, final)

    return pass()
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    const pick = await read($, active)
    if (!pick || !(await read($, chooserOn))) return yield* next(e)
    const model = tierOf(e.model) === pick.model ? e.model : config.ids[pick.model]

    return yield* next({ ...e, model, effort: pick.effort })
  })

  on('turn.start', async ($, e, next) => {
    const started = await next(e)
    const percent = (await $.session.usage()).rateLimits.find(one => one.kind === 'five_hour')?.percentUsed
    const pick = (await read($, active)) ?? (await currentPick($))
    await update($, turnStart, () => (percent === undefined ? null : { key: costKey(pick), percent }))

    return started
  })

  on('turn.complete', async ($, e, next) => {
    const ended = await next(e)
    if (e.agentId === undefined && e.reason === 'answer') {
      const pick = await read($, active)
      const tier = pick?.model ?? tierOf(await $.session.model())
      const now = await $.clock.now()
      if (tier) await update($, cache, clock => ({ ...clock, [tier]: now }))
    }
    if (e.agentId === undefined) {
      const mark = await read($, turnStart)
      await update($, turnStart, () => null)
      const percent = (await $.session.usage()).rateLimits.find(one => one.kind === 'five_hour')?.percentUsed
      if (mark && percent !== undefined && e.reason === 'answer') await $.store.set('turnCost', recordTurnCost(await loadCosts($), mark.key, percent - mark.percent))
    }

    return ended
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) await noteUsage($, e.rateLimits)

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, active, () => null)
      await update($, cache, () => ({}))
      $.ui.status(undefined)
    }

    return next(e)
  })

  on('ui.close', { id: 'prompt-upgrader' }, async ($, e, next) => {
    const closed = await next(e)
    if (e.origin.kind === 'person') await cancelUpgrade($)

    return closed
  })

  // ── The band above the prompt ────────────────────────────────────────────

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const [chooser, upgrader] = [await read($, chooserOn), await read($, upgraderOn)]
    if (!chooser && !upgrader) return next(e)
    const [pick, doing, windows, up] = [await read($, active), await read($, busy), await read($, usage), await read($, upgrade)]
    const { Box, Text } = $.ui.resolve(e)
    const shown = windows.filter(one => one.percent >= 1)
    const usageText = shown.map(one => `${one.kind === 'five_hour' ? '5h' : 'week'} ${Math.round(one.percent)}%`).join(' · ')
    const usageColor = shown.some(one => one.percent >= 95) ? 'error' : shown.some(one => one.percent >= config.warnAt) ? 'warning' : undefined
    // Another mod's band (the Overview's welcome back) stays drawn above this line.
    const beneath = await next(e)

    return (
      <Box key="pilot-stack" flexDirection="column">
        {beneath}
        <Box key="pilot-band" flexDirection="row" justifyContent="space-between" width={e.props.bodyColumns}>
          <Box flexShrink={1}>
            {doing ? (
              <Text color="claude" wrap="truncate-end">
                ✨ {doing}
              </Text>
            ) : up ? (
              <Text color="claude" wrap="truncate-end">
                ✨ Upgrading your prompt: answer in the panel
              </Text>
            ) : chooser && pick ? (
              <Text wrap="truncate-end">
                <Text color={MODEL_COLOR[pick.model]} bold>
                  ◆ {label(pick)}
                </Text>
                <Text color={MODEL_COLOR[pick.model]}> {meter(pick.effort)}</Text>
                <Text dimColor> {pick.reason}</Text>
                {pick.by === 'trusted' ? <Text dimColor> · auto</Text> : null}
              </Text>
            ) : (
              <Text dimColor wrap="truncate-end">
                {[chooser ? '◆ Auto model' : '', upgrader ? '✨ Prompt upgrader' : ''].filter(Boolean).join(' · ')}
              </Text>
            )}
          </Box>
          {usageText ? (
            <Text color={usageColor} dimColor={!usageColor}>
              {' '}
              {usageText}
            </Text>
          ) : null}
        </Box>
      </Box>
    )
  })

  // ── The upgrader's panel ─────────────────────────────────────────────────
  // Its look is the Overview mod's: Claude and a trail at the top, then rounded cards, one colour per section.

  on('ui.render', { component: 'Pane', requestId: 'prompt-upgrader' }, async ($, e) => {
    const up = await read($, upgrade)
    const table = $.ui.resolve(e)
    const { Box, Text, Button, Markdown } = table
    const Input = e.surface === 'mobile' ? undefined : table.Input
    // Drawings go where a surface draws them; the terminal keeps to text and glyphs.
    const Svg = e.surface !== 'terminal' && 'Svg' in table ? table.Svg : undefined
    const hasIconButtons = e.surface === 'desktop' && Svg !== undefined && (await drawsIconButtons($))

    if (!up)
      return (
        <Box flexDirection="row" alignItems="center" columnGap={1}>
          {Svg !== undefined ? (
            <Box key="hero-art" flexShrink={0} height={rowsOf(MASCOT.height)}>
              <Svg source={drawMascot('idle')} alt="Claude: idle" width={MASCOT.width} height={MASCOT.height} />
            </Box>
          ) : null}
          <Box flexGrow={1} flexShrink={1}>
            <Text dimColor wrap="wrap">
              No prompt is being upgraded. Long new prompts open this panel; start one with ?? to ask for it, or with !! to skip it.
            </Text>
          </Box>
        </Box>
      )

    /** The air between lines that belong together, in the apps. */
    const GAP = Svg !== undefined ? 0.35 : 0

    /** An icon where the surface draws them, a glyph elsewhere. */
    const mark = (kind: MarkKind, glyph: string, ink: Ink, color?: Color) =>
      Svg !== undefined ? (
        <Box width={2.25} height={1} flexShrink={0} alignItems="center">
          <Svg source={drawMark(kind, ink)} alt={glyph} width={MARK} height={MARK} />
        </Box>
      ) : (
        <Text color={color}>{glyph} </Text>
      )

    /** A line led by its icon, in the colour of its meaning. */
    const note = (key: string, kind: MarkKind, glyph: string, ink: Ink, words: string) => (
      <Box key={key} flexDirection="row" marginTop={GAP}>
        {mark(kind, glyph, ink, INK_COLOR[ink])}
        <Box flexGrow={1} flexShrink={1}>
          <Text color={INK_COLOR[ink]} dimColor={ink === 'mute'} wrap="wrap">
            {words}
          </Text>
        </Box>
      </Box>
    )

    /** A quiet control: its icon and its words, or its glyph where a button takes no icon. */
    const control = (key: string, kind: MarkKind, glyph: string, words: string, onPress: () => void, options: { ink?: Ink; isBright?: boolean; isBold?: boolean } = {}) => {
      const { ink = 'mute', isBright = false, isBold = false } = options

      return hasIconButtons && Svg !== undefined ? (
        <Button key={key} plain label={words} onPress={onPress}>
          <Box key={`face:${key}`} flexDirection="row" alignItems="center" columnGap={0.6}>
            <Svg source={drawMark(kind, ink)} alt={glyph} width={MARK} height={MARK} />
            <Text bold={isBold} dimColor={!isBright} hover={{ dimColor: false }}>
              {words}
            </Text>
          </Box>
        </Button>
      ) : (
        <Button key={key} plain onPress={onPress}>
          <Text color={ink === 'mute' ? undefined : INK_COLOR[ink]} dimColor={ink === 'mute'}>
            {glyph}
          </Text>{' '}
          <Text bold={isBold} dimColor={!isBright}>
            {words}
          </Text>
        </Button>
      )
    }
    const chip = (key: string, isOn: boolean, text: string, onPress: () => void) =>
      control(key, isOn ? 'on' : 'off', isOn ? '●' : '○', text, onPress, { ink: isOn ? 'claude' : 'mute', isBright: true, isBold: isOn })

    /** A framed button's words: the app draws them alone, the others with their glyph. */
    const act = (glyph: string, words: string) => (hasIconButtons ? words : `${glyph} ${words}`)

    /**
     * A section: a rounded card in its own colour, faint behind it, headed by its icon on a tile. The one
     * that needs the person is the strongest. The terminal frames that one and marks the others.
     */
    const section = (key: string, icon: IconKind, zone: string, title: string, aside: string, body: RenderChildren, isLoud = false) => (
      <Box
        key={`section:${key}`}
        flexDirection="column"
        marginTop={Svg !== undefined ? 0.5 : 1}
        {...(Svg !== undefined
          ? { borderStyle: 'round' as const, borderColor: `${zone}${isLoud ? '8c' : '3d'}`, backgroundColor: `${zone}${isLoud ? '1a' : '0f'}`, paddingX: 1.25, paddingY: 0.55 }
          : isLoud
            ? { borderStyle: 'round' as const, borderColor: zone, paddingX: 1 }
            : {})}
      >
        <Box key={`section-head:${key}`} flexDirection="row" alignItems="center">
          {Svg !== undefined ? (
            <Box key={`section-icon:${key}`} marginRight={1} height={rowsOf(TILE_SIZE)} flexShrink={0} alignItems="center">
              <Svg source={drawIcon(icon, zone)} alt={title} width={TILE_SIZE} height={TILE_SIZE} />
            </Box>
          ) : (
            <Text color={zone}>▌ </Text>
          )}
          <Box key={`section-title:${key}`} flexGrow={1} flexShrink={1}>
            <Text bold wrap="wrap">
              {title}
            </Text>
          </Box>
          {aside ? (
            <Box marginLeft={1} flexShrink={0}>
              <Text dimColor>{aside}</Text>
            </Box>
          ) : null}
        </Box>
        {body}
      </Box>
    )

    /**
     * A text field on its own line, the full width of its card and several lines tall. It is drawn with the
     * words it opened with, never with the ones being typed (see `Field`).
     */
    const field = (id: string, key: string, placeholder: string, onType: (value: string) => void, onKeep: (value: string) => void) => {
      const drawn = up.fields?.[id]

      return Input ? (
        <Box key={`field:${id}`} flexDirection="column" width="100%" marginTop={GAP}>
          <Input
            key={drawn?.count ? `${key}:${drawn.count}` : key}
            placeholder={placeholder}
            value={drawn?.text || undefined}
            rows={2}
            submitLabel="keep"
            onInput={onType}
            onSubmit={onKeep}
          />
        </Box>
      ) : null
    }

    // The apps scroll a focused button into view, and these stand at the very bottom: only the terminal, where Enter needs one, starts on it.
    const startsFocused = e.surface === 'terminal' ? { autoFocus: true as const } : {}
    // While a change is being written the prompt stays on screen: a short card in its place would send the scroll back to the top.
    const isRewriting = up.stage === 'writing' && up.improved !== ''

    const [stepText, state, tone, mood] =
      up.stage === 'questions'
        ? [`Step 1 of 2 · ${batchLabel(up.questions.length, up.batch)}`, 'Waiting for you', 'warning', 'waiting' as Mood]
        : up.stage === 'writing'
          ? ['Step 2 of 2 · Writing', 'Working', 'claude', 'working' as Mood]
          : up.stage === 'ready'
            ? ['Step 2 of 2 · Ready', 'Ready', 'success', 'done' as Mood]
            : ['Step 2 of 2', 'Not written', 'error', 'idle' as Mood]
    const trailWidth = Math.round(Math.min(760, Math.max(220, e.props.bodyColumns * 7.8)))
    const trail: TrailInput['goals'] =
      up.stage === 'questions'
        ? [{ status: 'active', progress: Math.round(((up.batch + 0.5) / batchCount(up.questions)) * 100) }, { status: 'planned' }]
        : [{ status: 'done' }, up.stage === 'writing' ? { status: 'active', progress: 50 } : { status: up.stage === 'ready' ? 'done' : 'waiting' }]
    const header = (
      <Box key="head" flexDirection="column">
        <Box key="hero" flexDirection="row" alignItems="center" columnGap={1} {...(Svg !== undefined ? { minHeight: rowsOf(MASCOT.height) } : {})}>
          {Svg !== undefined ? <Svg source={drawMascot(mood)} alt={`Claude: ${state}`} width={MASCOT.width} height={MASCOT.height} /> : null}
          <Box key="hero-words" flexDirection="column" flexGrow={1} flexShrink={1}>
            <Text {...(Svg !== undefined ? { size: 'heading' as const, weight: 'semibold' as const } : { bold: true })} wrap="wrap">
              {up.intent ? cap(up.intent) : 'Prompt upgrader'}
            </Text>
            <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
              <Text bold color={tone}>
                {state}
              </Text>
              <Text dimColor>{stepText}</Text>
            </Box>
          </Box>
        </Box>
        {Svg !== undefined ? (
          <Box key="trail" marginTop={0.75} marginBottom={0.4} height={rowsOf(TRAIL_HEIGHT)}>
            <Svg source={drawTrail({ width: trailWidth, goals: trail })} alt={stepText} width={trailWidth} height={TRAIL_HEIGHT} />
          </Box>
        ) : null}
      </Box>
    )
    const original = section(
      'prompt',
      'prompt',
      PALETTE.recent,
      'Your prompt',
      `${wordCount(up.original)} words`,
      <Box key="original" marginTop={GAP}>
        <Text dimColor wrap="wrap">
          {clip(up.original.replace(/\s+/g, ' '), up.stage === 'questions' ? 360 : 160)}
        </Text>
      </Box>,
    )

    const chips = (key: string, name: string, choices: RenderChildren) => (
      <Box key={key} flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={GAP} marginTop={GAP}>
        <Text dimColor>{name}</Text>
        {choices}
      </Box>
    )
    const isPickOpen = up.stage === 'ready' || isRewriting || up.chipsOpen
    const runsOn = up.chooser
      ? section(
          'runs',
          'runs',
          PALETTE.crew,
          'Runs on',
          meter(up.pick.effort),
          <Box key="runs-body" flexDirection="column">
            <Box key="pick-line" flexDirection="row" flexWrap="wrap" columnGap={1} marginTop={GAP}>
              <Text color={MODEL_COLOR[up.pick.model]} bold>
                ◆ {label(up.pick)}
              </Text>
              <Text dimColor>
                {up.pick.reason}
                {up.pick.by === 'you' ? ' · your choice' : ''}
              </Text>
              {up.stage === 'questions' ? control('chips', up.chipsOpen ? 'open' : 'closed', up.chipsOpen ? '▾' : '▸', up.chipsOpen ? 'hide' : 'change', () => void toggleChips($), { isBright: true }) : null}
            </Box>
            {isPickOpen ? chips('models', 'Model', MODELS.map(model => chip(`model:${model}`, up.pick.model === model, MODEL_LABEL[model], () => void repick($, { model })))) : null}
            {isPickOpen ? chips('efforts', 'Effort', EFFORTS.map(effort => chip(`effort:${effort}`, up.pick.effort === effort, EFFORT_LABEL[effort], () => void repick($, { effort })))) : null}
            {isPickOpen && up.switch.kind !== 'none'
              ? up.switch.kind === 'costly'
                ? note('switch', 'late', '⚠', 'warn', up.switch.note)
                : note('switch', 'help', 'ⓘ', 'mute', up.switch.note)
              : null}
          </Box>,
        )
      : null
    const actions = (buttons: RenderChildren) => (
      <Box key="actions" flexDirection="row" flexWrap="wrap" columnGap={Svg !== undefined ? 1 : 2} rowGap={GAP} marginTop={Svg !== undefined ? 0.75 : 1}>
        {buttons}
      </Box>
    )

    if (up.stage === 'questions') {
      const nextCount = batchOf(up.questions, up.batch + 1).length
      const hasMore = up.batch < batchCount(up.questions) - 1

      return (
        <Box flexDirection="column">
          {header}
          {original}
          {section(
            'ask',
            'ask',
            PALETTE.move,
            'Questions for you',
            '',
            <Box key="questions" flexDirection="column">
              {batchOf(up.questions, up.batch).map((question: UpgradeQuestion, offset: number) => {
                const index = up.batch * BATCH_SIZE + offset
                const answer = up.answers[question.id] ?? {}
                const ownWords = answer.text?.trim() ?? ''

                return (
                  <Box key={`q:${question.id}`} flexDirection="column" marginTop={offset === 0 ? GAP : 1}>
                    {/* The memory's note stands on this line, so the field beneath does not move when typing takes it away. */}
                    <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                      <Text dimColor>
                        {index + 1} · {question.topic}
                      </Text>
                      {answer.remembered && !answer.touched ? (
                        <Text key={`remembered:${question.id}`} dimColor>
                          ↺ Your earlier answer in this project
                        </Text>
                      ) : null}
                    </Box>
                    <Text bold wrap="wrap">
                      {question.question}
                    </Text>
                    <Box flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={GAP} marginTop={GAP}>
                      {question.options.map((option, choice) =>
                        chip(`opt:${question.id}:${choice}`, !ownWords && answer.choice === choice, option, () => void choose($, question.id, choice)),
                      )}
                    </Box>
                    {field(question.id, `own:${question.id}`, 'Or type your own answer…', value => void typeOwn($, question.id, value), value => void keepOwn($, question.id, value))}
                  </Box>
                )
              })}
              {Input ? (
                <Box key="extra" flexDirection="column" marginTop={1}>
                  <Text bold>Anything to add?</Text>
                  {field(EXTRA_FIELD, 'extra-input', 'Optional: a detail, a constraint…', value => void typeExtra($, value), value => void keepExtra($, value))}
                </Box>
              ) : null}
            </Box>,
            true,
          )}
          {runsOn}
          {actions([
            up.batch > 0 ? <Button key="back" label="← Previous" hotkey="b" onPress={() => void previousBatch($)} /> : null,
            hasMore ? (
              <Button key="more" label={`Next ${nextCount === 1 ? 'question' : `${nextCount} questions`} →`} variant="primary" hotkey="m" {...startsFocused} onPress={() => void nextBatch($)} />
            ) : null,
            hasMore ? (
              <Button key="improve" label={act('✨', 'Improve now')} hotkey="i" onPress={() => void writeUpgrade($)} />
            ) : (
              <Button key="improve" label={act('✨', 'Improve prompt')} variant="primary" hotkey="i" {...startsFocused} onPress={() => void writeUpgrade($)} />
            ),
            <Button key="as-is" label="Send as is" hotkey="s" onPress={() => void launch($, 'original')} />,
            <Button key="cancel" label="Cancel" hotkey="x" onPress={() => void cancelFromPane($)} />,
          ])}
          <Box key="cancel-note" marginTop={GAP}>
            <Text dimColor wrap="wrap">
              Cancel or Esc puts your prompt back in the box.
            </Text>
          </Box>
        </Box>
      )
    }

    if (up.stage === 'writing' && !isRewriting)
      return (
        <Box flexDirection="column">
          {header}
          {original}
          {section(
            'improved',
            'improved',
            PALETTE.claude,
            'Writing your improved prompt…',
            '',
            <Box key="answers" flexDirection="column" marginTop={GAP}>
              {seenQuestions(up.questions, up.batch).map(question => (
                <Text key={`a:${question.id}`} dimColor wrap="wrap">
                  {question.topic}: {answerWords(question, up.answers[question.id]) || '—'}
                </Text>
              ))}
              {up.extra.trim() ? (
                <Text key="a:extra" dimColor wrap="wrap">
                  Also: {up.extra.trim()}
                </Text>
              ) : null}
            </Box>,
          )}
          {actions(<Button key="as-is" label="Send as is" hotkey="s" onPress={() => void launch($, 'original')} />)}
        </Box>
      )

    if (up.stage === 'failed')
      return (
        <Box flexDirection="column">
          {header}
          {original}
          {section('improved', 'improved', PALETTE.bad, 'Improved prompt', '', note('error', 'late', '⚠', 'bad', up.error), true)}
          {actions([
            <Button key="retry" label="Try again" variant="primary" hotkey="r" {...startsFocused} onPress={() => void writeUpgrade($)} />,
            <Button key="as-is" label="Send as is" hotkey="s" onPress={() => void launch($, 'original')} />,
            <Button key="cancel" label="Cancel" hotkey="x" onPress={() => void cancelFromPane($)} />,
          ])}
        </Box>
      )

    const isGoodNews = up.notice.startsWith('✓') || up.notice.startsWith('Copied')

    return (
      <Box flexDirection="column">
        {header}
        {section(
          'improved',
          'improved',
          isRewriting ? PALETTE.claude : PALETTE.ok,
          isRewriting ? 'Writing your change…' : 'Improved prompt',
          `${wordCount(up.original)} → ${wordCount(up.improved)} words`,
          <Box key="improved" flexDirection="column" marginTop={GAP}>
            <Markdown key="improved-text" text={up.improved} />
            {up.previous.length > 0 ? <Box marginTop={GAP}>{control('undo', 'undo', '↶', 'Undo the last change', () => void undoTweak($))}</Box> : null}
            {Input ? (
              <Box key="tweak" flexDirection="column" width="100%" marginTop={Svg !== undefined ? 0.75 : 1}>
                {isRewriting ? (
                  // As tall as the field it stands in for, which comes back empty.
                  <Box key="tweak-wait" height={2}>
                    <Text color={INK_COLOR.claude}>Writing your change…</Text>
                  </Box>
                ) : (
                  <Input
                    key="tweak-input"
                    placeholder="Ask for a change: shorter, add tests…"
                    rows={2}
                    submitLabel="rewrite"
                    onSubmit={value => void (value.trim() ? writeUpgrade($, value) : undefined)}
                  />
                )}
              </Box>
            ) : null}
          </Box>,
          true,
        )}
        {runsOn}
        {up.notice ? note('notice', isGoodNews ? 'done' : 'late', isGoodNews ? '✓' : '⚠', isGoodNews ? 'ok' : 'warn', up.notice.replace(/^✓ /, '')) : null}
        {actions([
          <Button key="launch" label={act('▶', up.chooser ? `Launch on ${label(up.pick)}` : 'Launch')} variant="primary" hotkey="l" {...startsFocused} onPress={() => void launch($, 'improved')} />,
          <Button key="copy" label="Copy" hotkey="c" onPress={press => void copyImproved($, press.surface)} />,
          <Button key="edit" label="Edit in box" hotkey="e" onPress={press => void editImproved($, press.surface)} />,
          <Button key="original" label="Send original" hotkey="o" onPress={() => void launch($, 'original')} />,
          up.switch.kind === 'costly' ? <Button key="new" label="New conversation" hotkey="n" onPress={press => void newConversation($, press.surface)} /> : null,
        ])}
      </Box>
    )
  })
}
