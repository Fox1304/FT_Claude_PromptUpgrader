/**
 * The pane's look, shared with the Overview mod (FT_Claude_Overwatch, hooks/draw.ts): the same palette, the
 * same mascot in pixel art, and one set of round-ended line icons on a 16 by 16 grid. A colour or an icon
 * changed there is changed here too. Words stay in the pane's text, where they can be selected.
 */

export type Mood = 'working' | 'waiting' | 'done' | 'idle'
export type Ink = 'claude' | 'ok' | 'warn' | 'bad' | 'mute'

/**
 * The palette. Each colour is a mid-tone that holds at least 3 to 1 against a light and a dark pane,
 * so one drawing serves both; text takes Claude's own theme colours, which change with the theme.
 */
export const PALETTE = {
  /** What a mark means, wherever it stands. */
  claude: '#cc6b49',
  ok: '#4a9168',
  warn: '#b07d2b',
  bad: '#cf5148',
  mute: '#85827a',
  /** Each section's own colour: its tile, its border and the tint behind it. */
  move: '#b07d2b',
  town: '#bb6585',
  crew: '#4c86b8',
  queue: '#8672c4',
  goals: '#cc6b49',
  recent: '#85827a',
  map: '#3a918b',
  elsewhere: '#6b7f96',
} as const

/** Motion that stops for people who asked for less of it. */
const STYLE = `<style>
.bob{animation:bob 1s steps(2,jump-none) infinite alternate}
.blink{animation:blink 4.2s steps(1) infinite}
.nudge{animation:nudge 1.2s steps(2,jump-none) infinite alternate}
.pulse{animation:pulse 1.2s steps(1) infinite}
@keyframes bob{to{transform:translateY(1px)}}
@keyframes blink{0%,100%{opacity:1}94%{opacity:0}}
@keyframes nudge{to{transform:translateY(-1px)}}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.25}}
@media (prefers-reduced-motion: reduce){*{animation:none!important}}
</style>`

/** Drawings already made, by what they show: a pane redraws often, and most of it has not changed. */
const made = new Map<string, string>()
const remember = (key: string, draw: () => string) => {
  const known = made.get(key)
  if (known !== undefined) return known
  const drawn = draw()
  if (made.size >= 120) made.delete(made.keys().next().value as string)
  made.set(key, drawn)

  return drawn
}

const svg = (width: number, height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${STYLE}${body}</svg>`

const INK: Record<Ink, string> = { claude: PALETTE.claude, ok: PALETTE.ok, warn: PALETTE.warn, bad: PALETTE.bad, mute: PALETTE.mute }
/** The mascot's own orange, a little brighter than the orange of the marks. */
const COAT = '#d97757'

/** What each letter of a pixel drawing paints; `X` is the figure's own colour, `.` nothing. */
const PAINT: Record<string, string> = { e: '#1f1e1b', m: INK.mute, w: '#e0a51b' }

/** Rows of letters as squares, each run of one colour a single rectangle, so no seam shows between cells. */
const pixels = (rows: readonly string[], coat: string, left = 0, top = 0) =>
  rows
    .flatMap((row, y) =>
      [...row.matchAll(/([^.\s])\1*/g)].map(
        run => `<rect x="${left + run.index}" y="${top + y}" width="${run[0].length}" height="1" fill="${run[1] === 'X' ? coat : (PAINT[run[1] as string] ?? coat)}"/>`,
      ),
    )
    .join('')

/** Claude's mascot, 15 cells wide and 9 tall: a square body, an arm on each side, four legs. */
const BODY: Record<Mood, { figure: readonly string[]; eyes: readonly string[] }> = {
  working: {
    figure: ['..XXXXXXXXXXX..', '..XXXXXXXXXXX..', '..XXXXXXXXXXX..', 'XXXXXXXXXXXXXXX', 'XXXXXXXXXXXXXXX', '..XXXXXXXXXXX..', '..XXXXXXXXXXX..', '...X.X...X.X...', '...X.X...X.X...'],
    eyes: ['', '', '....e.....e....', '....e.....e....'],
  },
  waiting: {
    figure: ['..XXXXXXXXXXX..', '..XXXXXXXXXXX.X', '..XXXXXXXXXXX.X', 'XXXXXXXXXXXXXXX', 'XXXXXXXXXXXXX..', '..XXXXXXXXXXX..', '..XXXXXXXXXXX..', '...X.X...X.X...', '...X.X...X.X...'],
    eyes: ['', '....e.....e....', '....e.....e....'],
  },
  done: {
    figure: ['X.XXXXXXXXXXX.X', 'X.XXXXXXXXXXX.X', 'XXXXXXXXXXXXXXX', '..XXXXXXXXXXX..', '..XXXXXXXXXXX..', '..XXXXXXXXXXX..', '..XXXXXXXXXXX..', '...X.X...X.X...', '...X.X...X.X...'],
    eyes: ['', '', '....e.....e....', '...e.e...e.e...'],
  },
  idle: {
    figure: ['', '..XXXXXXXXXXX..', '..XXXXXXXXXXX..', '..XXXXXXXXXXX..', '..XXXXXXXXXXX..', 'XXXXXXXXXXXXXXX', 'XXXXXXXXXXXXXXX', '..XXXXXXXXXXX..', '...X.X...X.X...'],
    eyes: ['', '', '', '', '...eee...eee...'],
  },
}

/** The mascot in its mood, on a grid 19 cells wide and 11 tall: room on the right for « ! » or « z ». */
const mascot = (mood: Mood) => {
  const { figure, eyes } = BODY[mood]
  const isAwake = mood === 'working' || mood === 'waiting'
  const beside =
    mood === 'waiting'
      ? `<g class="nudge">${pixels(['w', 'w', 'w', '.', 'w'], PAINT.w as string, 17, 1)}</g>`
      : mood === 'idle'
        ? `<g class="nudge">${pixels(['mmm', '..m', '.m.', 'm..', 'mmm'], INK.mute, 15, 1)}</g>`
        : ''

  return `<g class="${mood === 'working' ? 'bob' : ''}">${pixels(figure, COAT, 0, 1)}<g class="${isAwake ? 'blink' : ''}">${pixels(eyes, COAT, 0, 1)}</g></g>${beside}`
}

const grid = (scale: number, body: string, left = 0, top = 0) => `<g transform="translate(${left} ${top}) scale(${scale})" shape-rendering="crispEdges">${body}</g>`

/** The size of the head's mascot, in CSS pixels. */
export const MASCOT = { width: 76, height: 44 } as const

/** The pane's head: Claude, as its mood shows it. */
export const drawMascot = (mood: Mood) => remember(`mascot:${mood}`, () => svg(MASCOT.width, MASCOT.height, grid(4, mascot(mood))))

export type TrailInput = {
  /** CSS pixels the drawing may take. */
  width: number
  /** Each goal in order: its status, and the active one's progress, 0 to 100. */
  goals: readonly { status: 'planned' | 'active' | 'waiting' | 'done'; progress?: number }[]
}

export const TRAIL_HEIGHT = 6

/** The task's progress, said once: a segment per goal, full when done, filling while Claude is on it, amber when it waits. */
export const drawTrail = (input: TrailInput) => remember(`trail:${JSON.stringify(input)}`, () => trailOf(input))

const trailOf = ({ width, goals }: TrailInput) => {
  const gap = goals.length > 12 ? 2 : 4
  const span = Math.max(2, (width - gap * (goals.length - 1)) / Math.max(1, goals.length))
  const segments = goals
    .map(({ status, progress }, index) => {
      const x = index * (span + gap)
      const bar = (part: number, fill: string, extra = '') => `<rect x="${x.toFixed(1)}" y="0" width="${(span * part).toFixed(1)}" height="${TRAIL_HEIGHT}" rx="${Math.min(TRAIL_HEIGHT, span * part) / 2}" fill="${fill}"${extra}/>`
      if (status === 'done') return bar(1, INK.ok)
      if (status === 'waiting') return bar(1, INK.warn)
      const rest = bar(1, INK.mute, ' opacity=".32"')

      return status === 'active' ? `${rest}${bar(Math.max(0.08, Math.min(100, progress ?? 0) / 100), INK.claude)}` : rest
    })
    .join('')

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${TRAIL_HEIGHT}" viewBox="0 0 ${width} ${TRAIL_HEIGHT}">${segments}</svg>`
}

export type IconKind = 'ask' | 'prompt' | 'runs' | 'improved'

/** The marks and controls of the rows. The filled ones say how a thing stands; the outlined ones are things to press. */
export type MarkKind = 'on' | 'off' | 'done' | 'late' | 'open' | 'closed' | 'undo' | 'pencil' | 'help'

/** Stroked in the icon's colour (`s`), filled with it (`f`), or cut out of a filled shape in white (`w`). */
const s = (d: string) => `<path d="${d}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`
const f = (d: string) => `<path d="${d}" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>`
const w = (d: string) => `<path d="${d}" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`
const ring = '<circle cx="8" cy="8" r="5.75" fill="none" stroke="currentColor" stroke-width="1.5"/>'
const disc = '<circle cx="8" cy="8" r="6.5" fill="currentColor"/>'

const MARKS: Record<MarkKind, string> = {
  on: `${ring}<circle cx="8" cy="8" r="2.75" fill="currentColor"/>`,
  off: ring,
  done: `${disc}${w('M5.2 8.2l2 2 3.7-4.1')}`,
  late: `${disc}${w('M8 4.8v3.6M8 11v.05')}`,
  open: s('M4 6.25L8 10l4-3.75'),
  closed: s('M6.25 4L10 8l-3.75 4'),
  undo: s('M3 6.5h6.25a3.5 3.5 0 0 1 0 7H6M5.75 3.5l-3 3 3 3'),
  pencil: s('M3 13l.6-2.9 6.9-6.9a1.6 1.6 0 0 1 2.3 2.3l-6.9 6.9zM9.3 4.4l2.3 2.3'),
  help: `${ring}${s('M6.4 6.5a1.65 1.65 0 1 1 2.4 1.5c-.5.25-.8.5-.8 1M8 11.1v.05')}`,
}

export const MARK = 15

const framed = (size: number, color: string, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 16 16" color="${color}">${body}</svg>`

/** A row's mark or control, in the colour of its meaning. */
export const drawMark = (kind: MarkKind, ink: Ink) => remember(`mark:${kind}:${ink}`, () => framed(MARK, INK[ink], MARKS[kind]))

/** Each section's icon: a flag for what needs the person, a speech bubble, a small robot, and a spark. */
const ICONS: Record<IconKind, string> = {
  ask: s('M4 14V2.5M4 3.25h8l-1.9 2.9L12 9H4'),
  prompt: s('M3.5 3h9a1.25 1.25 0 0 1 1.25 1.25v5.5A1.25 1.25 0 0 1 12.5 11H8l-3 2.5V11H3.5a1.25 1.25 0 0 1-1.25-1.25v-5.5A1.25 1.25 0 0 1 3.5 3zM5.25 7h5.5'),
  runs: s('M3 5.75h10v7.5H3zM8 5.75V3M1.25 8.5v2M14.75 8.5v2M6 9v.75M10 9v.75'),
  improved: f('M8 2.2l1.4 4.4L13.8 8l-4.4 1.4L8 13.8 6.6 9.4 2.2 8l4.4-1.4z'),
}

export const TILE_SIZE = 22

/** A section's icon, white on a rounded tile of the section's colour. */
export const drawIcon = (kind: IconKind, color: string) =>
  remember(
    `icon:${kind}:${color}`,
    () => `<svg xmlns="http://www.w3.org/2000/svg" width="${TILE_SIZE}" height="${TILE_SIZE}" viewBox="0 0 22 22" color="#fff"><rect width="22" height="22" rx="6.5" fill="${color}"/><g transform="translate(4 4) scale(.875)">${ICONS[kind]}</g></svg>`,
  )
