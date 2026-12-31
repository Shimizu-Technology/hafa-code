import { COCOS_COAST, GUAM_COAST } from './guamCoast'
import type { ProjectFile } from './projectTypes'

/**
 * The front page's first program. A learner writes `sail("south", 15)`; the JavaScript runner
 * executes it, and this module turns the calls it made into a route around Guam.
 */
export type Point = readonly [x: number, y: number]
export interface Leg { direction: string; miles: number }

/** Off the Hagåtña boat basin, outside the reef. */
export const HARBOR: Point = [15.2, 14.5]
export const GOAL: Point = [9.65, 29.75]
export const GOAL_NAME = 'Malesso’'
const GOAL_RADIUS = 1.35
/** Half the length and half the beam of the boat as drawn, in map miles. */
const HULL = { long: 1.3, deep: 0.55 }
/** Open water between the hull and the beach once the boat has arrived, so the flag and its name stay clear. */
const MOORING = 0.7
const MIDDLE: Point = [17, 18]
const CHART = { left: 1, right: 31.5, top: 0, bottom: 33.6 }
export const MOST_MILES = 30

export const FIRST_PROGRAM = `// Sail to Malesso'
sail("west", 10)
sail("south", 8)
sail("east", 4)
`

export const DIRECTIONS: Record<string, Point> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
}

/** Shore places, with villages spelled as the Mayors’ Council of Guam spells them. */
const PLACES: ReadonlyArray<readonly [string, number, number]> = [
  ['Hagåtña', 15.3, 15.4], ['Asan', 13.3, 15.4], ['Piti', 11.6, 16], ['Orote Point', 6.8, 17.4], ['Hågat', 9.3, 21.6],
  ['Humåtak', 9.5, 27.6], [GOAL_NAME, 10.2, 29.8], ['Cocos Island', 8.9, 31.7], ['Inalåhan', 15.4, 29.2], ['Talo’fo’fo’', 17, 24.6],
  ['Yona', 18.4, 20.4], ['Mangilao', 21.4, 17], ['Tamuning', 17.2, 13.7], ['Tumon', 18.8, 12.8], ['Dededo', 20.4, 9.2],
  ['Ritidian Point', 23, 3.2], ['Yigo', 27.8, 10.4],
]

/**
 * What lies beyond each edge of the map. Distances are great circles from Hagåtña to the nearest
 * hundred miles: Manila 1,594, Ifalik 431, Ujelang (the closest of the Marshall Islands) 1,121 and
 * Enewetak 1,194. Rota is 36 miles from Ritidian Point and 53 from Hagåtña to its harbor.
 */
const BEYOND: Record<string, string> = {
  north: 'Rota is about 40 miles northeast of Guam.',
  south: 'Ifalik atoll is about 400 miles that way.',
  east: 'The Marshall Islands are about 1,200 miles that way.',
  west: 'Manila is about 1,600 miles that way.',
}

interface Shore { ring: Point[]; box: { left: number; right: number; top: number; bottom: number } }

function shore(coast: string): Shore {
  const ring = coast.split(' ').map((pair) => pair.split(',').map(Number) as unknown as Point)
  const xs = ring.map(([x]) => x)
  const ys = ring.map(([, y]) => y)
  return { ring, box: { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) } }
}

const LAND = [shore(GUAM_COAST), shore(COCOS_COAST)]

export function isLand([x, y]: Point) {
  return LAND.some(({ ring, box }) => {
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) return false
    let inside = false
    for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
      const [ax, ay] = ring[index]
      const [bx, by] = ring[previous]
      if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside
    }
    return inside
  })
}

/** How far a boat can go north, south, east or west before it meets the coast. */
function milesToShore([x, y]: Point, [wayX, wayY]: Point) {
  let nearest = Infinity
  for (const { ring } of LAND) {
    for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
      const [ax, ay] = ring[index]
      const [bx, by] = ring[previous]
      const [across, fromA, fromB] = wayX ? [y, ay, by] : [x, ax, bx]
      if (fromA > across === fromB > across) continue
      const share = (across - fromA) / (fromB - fromA)
      const ahead = wayX ? (ax + share * (bx - ax) - x) * wayX : (ay + share * (by - ay) - y) * wayY
      if (ahead >= 0 && ahead < nearest) nearest = ahead
    }
  }
  return nearest
}

function hullTouchesLand([x, y]: Point, room: number) {
  const long = HULL.long + room
  return [-1, -0.5, 0, 0.5, 1].some((share) => isLand([x + share * long, y]) || isLand([x + share * long * 0.7, y + HULL.deep]))
}

function nearestPlace([x, y]: Point) {
  return PLACES.reduce((best, place) => (
    Math.hypot(place[1] - x, place[2] - y) < Math.hypot(best[1] - x, best[2] - y) ? place : best
  ))[0]
}

export type Ending = 'arrived' | 'ashore' | 'at-sea' | 'off-chart'
export interface Voyage {
  /** Where the code went. */
  points: Point[]
  /** The same route, ending where the hull floats off the beach instead of lying across it. */
  course: Point[]
  miles: number
  ending: Ending
  place: string
  /** The last way the boat was heading. */
  heading: string
  /** The route went once around the whole island. */
  rounded: boolean
}

/** Backs the boat up along its last leg until the hull is clear of the shore, with room to spare. */
function berth(points: readonly Point[], room: number): Point[] {
  if (points.length < 2) return [...points]
  const [fromX, fromY] = points[points.length - 2]
  const [toX, toY] = points[points.length - 1]
  const length = Math.hypot(toX - fromX, toY - fromY)
  for (let back = 0; back <= length; back += 0.1) {
    const at: Point = [toX + ((fromX - toX) * back) / length, toY + ((fromY - toY) * back) / length]
    if (!hullTouchesLand(at, room)) return [...points.slice(0, -1), at]
  }
  return points.slice(0, -1)
}

function goesAround(points: readonly Point[]) {
  let turned = 0
  for (let index = 1; index < points.length; index += 1) {
    const [ax, ay] = points[index - 1]
    const [bx, by] = points[index]
    const turn = Math.atan2(by - MIDDLE[1], bx - MIDDLE[0]) - Math.atan2(ay - MIDDLE[1], ax - MIDDLE[0])
    turned += Math.atan2(Math.sin(turn), Math.cos(turn))
  }
  return Math.abs(turned) >= Math.PI * 1.9
}

/** Follows the legs until the boat meets the shore, leaves the chart, or runs out of program. */
export function plotVoyage(legs: readonly Leg[]): Voyage {
  const points: Point[] = [HARBOR]
  let [x, y] = HARBOR
  let miles = 0
  let heading = ''
  let drawn = ''
  const finish = (ending: Ending): Voyage => {
    const arrived = Math.hypot(x - GOAL[0], y - GOAL[1]) <= GOAL_RADIUS
    return {
      points,
      course: berth(points, arrived ? MOORING : 0),
      miles,
      ending: arrived ? 'arrived' : ending,
      place: arrived ? GOAL_NAME : nearestPlace([x, y]),
      heading,
      rounded: goesAround(points),
    }
  }

  for (const leg of legs) {
    const way = DIRECTIONS[leg.direction]
    if (!way || leg.miles <= 0) continue
    heading = leg.direction
    const shoreIn = milesToShore([x, y], way) - 0.05
    const edgeIn = way[0] ? (way[0] > 0 ? CHART.right - x : x - CHART.left) : (way[1] > 0 ? CHART.bottom - y : y - CHART.top)
    const sailed = Math.max(0, Math.min(leg.miles, shoreIn, edgeIn))
    const [fromX, fromY] = [x, y]
    x += way[0] * sailed
    y += way[1] * sailed
    miles += sailed
    // A distance too small to change the position is not a line on the map.
    if (x !== fromX || y !== fromY) {
      // Steps that carry on the same way, as a loop makes, are one line on the map.
      if (drawn === heading) points.pop()
      points.push([x, y])
      drawn = heading
    }
    if (sailed < leg.miles) return finish(shoreIn <= edgeIn ? 'ashore' : 'off-chart')
  }
  return finish('at-sea')
}

export interface SailNumber { start: number; end: number; value: number; direction: string }

/** Comments and text, or a `sail(...)` call with its direction and miles written in it. */
const TEXT_OR_CALL = /\/\/.*|\/\*[\s\S]*?(?:\*\/|$)|\bsail\(\s*(["'])(\w+)\1\s*,\s*(\d+(?:\.\d+)?)(?=\s*\))|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|`(?:\\[\s\S]|[^`\\])*`?/g

/** Every mile count written straight into a `sail(...)` call, with its place in the source. */
export function sailNumbers(source: string): SailNumber[] {
  return [...source.matchAll(TEXT_OR_CALL)].filter((match) => match[3]).map((call) => {
    const end = call.index + call[0].length
    return { start: end - call[3].length, end, value: Number(call[3]), direction: call[2] }
  })
}

/** Only `sail(...)` calls and comments, so each call ran once, in the order it is written. */
function runsTopToBottom(source: string) {
  return /^[\s;)]*$/.test(source.replace(TEXT_OR_CALL, (part) => (/^(?:\/|sail)/.test(part) ? '' : part)))
}

export interface NumberFix { from: number; to: number; start: number; end: number }

/**
 * When one number with a different value would reach the goal, find it in the source, so the page
 * can say "change 8 to 15" about the learner's own line.
 */
export function suggestFix(source: string, legs: readonly Leg[]): NumberFix | null {
  const numbers = sailNumbers(source)
  if (numbers.length !== legs.length || legs.length > 8 || !runsTopToBottom(source)) return null
  if (numbers.some(({ direction, value }, index) => direction !== legs[index].direction || value !== legs[index].miles)) return null
  let best: (NumberFix & { away: number }) | null = null
  numbers.forEach(({ start, end, value }, position) => {
    for (let to = 1; to <= MOST_MILES; to += 1) {
      if (to === value) continue
      const { ending, points } = plotVoyage(legs.map((leg, index) => (index === position ? { ...leg, miles: to } : leg)))
      if (ending !== 'arrived') continue
      const [x, y] = points[points.length - 1]
      const away = Math.hypot(x - GOAL[0], y - GOAL[1])
      if (!best || away < best.away - 0.05) best = { from: value, to, start, end, away }
    }
  })
  return best
}

export interface VoyageReport {
  tone: 'idle' | 'arrived' | 'missed' | 'error'
  title: string
  detail: string
  fix?: NumberFix | null
  /** Offer the first program again when no single number would fix this one. */
  restart?: boolean
}

function miles(count: number) {
  return `${count} ${count === 1 ? 'mile' : 'miles'}`
}

function wayToGoal([x, y]: Point) {
  const south = Math.round(GOAL[1] - y)
  const east = Math.round(GOAL[0] - x)
  // One number points the way better than two when the other is a mile or less.
  const near = (distance: number, other: number) => Math.abs(distance) <= 1 && Math.abs(other) > 2
  const parts = [
    south && !near(south, east) ? `${miles(Math.abs(south))} ${south > 0 ? 'south' : 'north'}` : '',
    east && !near(east, south) ? `${miles(Math.abs(east))} ${east > 0 ? 'east' : 'west'}` : '',
  ].filter(Boolean)
  return parts.length ? `${GOAL_NAME} is ${parts.join(' and ')}.` : `${GOAL_NAME} is right here.`
}

export function reportVoyage(source: string, legs: readonly Leg[], voyage: Voyage): VoyageReport {
  const end = voyage.points[voyage.points.length - 1]
  if (voyage.ending === 'arrived') {
    return voyage.rounded
      ? { tone: 'arrived', title: `All the way round, then ${GOAL_NAME}.`, detail: `${miles(Math.round(voyage.miles))} of open water, and you wrote every turn.` }
      : { tone: 'arrived', title: `You made it to ${GOAL_NAME}.`, detail: `${miles(Math.round(voyage.miles))}. Next, try sailing all the way round the island.` }
  }
  if (voyage.rounded) {
    return { tone: 'arrived', title: 'You sailed all the way round Guam.', detail: `${miles(Math.round(voyage.miles))} in ${legs.length} commands. ${wayToGoal(end)}` }
  }
  if (voyage.miles === 0 && voyage.ending !== 'ashore') {
    return { tone: 'missed', title: 'The boat didn’t move.', detail: 'Add a line like sail("west", 10), then press Run.', restart: true }
  }
  const fix = suggestFix(source, legs)
  const next = { fix, restart: !fix }
  if (voyage.ending === 'ashore') {
    return { tone: 'missed', title: `Aground near ${voyage.place}.`, detail: wayToGoal(end), ...next }
  }
  if (voyage.ending === 'off-chart') {
    return { tone: 'missed', title: `Off the map, heading ${voyage.heading}.`, detail: `${BEYOND[voyage.heading]} ${GOAL_NAME} is behind you.`, ...next }
  }
  return { tone: 'missed', title: 'Still at sea.', detail: wayToGoal(end), ...next }
}

const CALL_MARK = '\u0001sail '
export const TOO_MANY_COMMANDS = 'The boat got too many commands. Check for a loop that never ends.'

/** Whether a program that was stopped for its output was mostly moving the boat, not printing. */
export function mostlySailing(stdout: string) {
  const lines = stdout.split('\n').filter(Boolean)
  return lines.filter((line) => line.startsWith(CALL_MARK)).length > lines.length / 2
}

/** One line with no newline, so error line numbers still match what the learner typed. */
const PRELUDE = `function sail(d,m){print(${JSON.stringify(CALL_MARK)}+JSON.stringify([d,m]))};`

export function sailProgram(source: string) {
  return `${PRELUDE}${source}`
}

export type SailCalls = { legs: Leg[]; problem: string | null }

export function readSailCalls(stdout: string): SailCalls {
  const legs: Leg[] = []
  for (const line of stdout.split('\n')) {
    if (!line.startsWith(CALL_MARK)) continue
    let call: [unknown, unknown]
    try {
      call = JSON.parse(line.slice(CALL_MARK.length)) as [unknown, unknown]
    } catch {
      // Too much output was cut off in the middle of a call. The runner's error says so.
      break
    }
    const [direction, miles] = call
    if (typeof direction !== 'string' || !Object.hasOwn(DIRECTIONS, direction)) {
      return { legs, problem: `The boat knows "north", "south", "east" and "west". It got ${direction === null ? 'nothing' : JSON.stringify(direction)}.` }
    }
    if (typeof miles === 'number' && miles < 0) {
      return { legs, problem: 'Miles can’t be less than zero. To go back, sail the other way.' }
    }
    if (typeof miles !== 'number' || !Number.isFinite(miles)) {
      return { legs, problem: `After "${direction}", write how many miles, like sail("${direction}", 5).` }
    }
    legs.push({ direction, miles })
  }
  return { legs, problem: null }
}

/** Turns the runner's JSON error into one plain sentence about a line. */
export function explainSailError(stderr: string): string {
  let name = ''
  let message = stderr.trim()
  let stack = ''
  try {
    // Usually the runner's error, but console.error can print any value at all.
    const parsed = JSON.parse(stderr) as { name?: unknown; message?: unknown; stack?: unknown }
    if (typeof parsed.message === 'string') {
      message = parsed.message
      if (typeof parsed.name === 'string') name = parsed.name
      if (typeof parsed.stack === 'string') stack = parsed.stack
    }
  } catch {
    // Not JSON: show what the runner said.
  }
  if (message === 'interrupted') return 'The program ran for 3 seconds without finishing, so it was stopped. Check for a loop that never ends.'
  const line = stack.match(/route\.js:(\d+)/)?.[1]
  const at = line ? `Line ${line}: ` : ''
  const missing = message.match(/^'?([\w$]+)'? is not defined$/)
  const direction = missing?.[1].toLowerCase()
  if (direction === 'sail') return `${at}Use a small s: sail.`
  if (direction && Object.hasOwn(DIRECTIONS, direction)) return `${at}Put quotes around ${direction}, like sail("${direction}", 10).`
  if (missing) return `${at}“${missing[1]}” isn’t a word this program knows. The one that moves the boat is sail.`
  if (name === 'SyntaxError') return `${at}something is missing or extra. Check the quotes, the comma and the brackets.`
  return `${at}${message}`
}

const BOAT_JS = `// Everything the page needs to turn sail("west", 10) into a moving boat.
// One unit on the map is one mile. x goes east, y goes south.
// The outer { } keeps these names out of the way of the ones you use in route.js.
{
  const headings = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }
  const boat = document.querySelector("#boat")
  const wake = document.querySelector("#wake")
  const land = [...document.querySelectorAll(".land")]
  const map = document.querySelector("svg")
  let x = ${HARBOR[0]}
  let y = ${HARBOR[1]}
  let stopped = false
  const trip = [[x, y]]

  const onLand = (px, py) => {
    const point = map.createSVGPoint()
    point.x = px
    point.y = py
    return land.some((shape) => shape.isPointInFill(point))
  }
  const offMap = (px, py) => px < ${CHART.left} || px > ${CHART.right} || py < ${CHART.top} || py > ${CHART.bottom}

  window.sail = (direction, miles) => {
    if (!Object.hasOwn(headings, direction)) throw new Error("Try north, south, east or west, not " + direction)
    const heading = headings[direction]
    if (typeof miles !== "number" || !(miles >= 0 && miles < Infinity)) {
      throw new Error("Write the miles as a number that is not less than zero, like 5")
    }
    let left = miles
    while (left > 0 && !stopped) {
      const step = Math.min(left, 0.05)
      const nextX = x + heading[0] * step
      const nextY = y + heading[1] * step
      if (onLand(nextX, nextY) || offMap(nextX, nextY)) {
        stopped = true
        console.log(onLand(nextX, nextY) ? "Land! The trip ends here." : "Off the map. The trip ends here.")
        return
      }
      x = nextX
      y = nextY
      trip.push([x, y])
      left -= step
    }
  }

  // With "reduce motion" on, the boat goes straight to the end.
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches
  let step = 0
  const draw = () => {
    step = still ? trip.length - 1 : Math.min(step + 3, trip.length - 1)
    const [boatX, boatY] = trip[step]
    boat.setAttribute("transform", "translate(" + boatX + " " + boatY + ")")
    wake.setAttribute("points", trip.slice(0, step + 1).join(" "))
    if (step < trip.length - 1) requestAnimationFrame(draw)
  }
  window.addEventListener("load", draw)
}
`

const PAGE_CSS = `body {
  margin: 0;
  background: #0c5a6b;
}

svg {
  display: block;
  width: 100%;
  height: 100vh;
}

.reef {
  fill: none;
  stroke: #45bdb8;
  stroke-width: 1.3;
  stroke-linejoin: round;
}

.land {
  fill: #2f7a4f;
  stroke: #f3dfae;
  stroke-width: 0.2;
}

#wake {
  fill: none;
  stroke: white;
  stroke-width: 0.24;
  stroke-linecap: round;
  stroke-dasharray: 0.05 0.6;
}

text {
  fill: white;
  font: 600 1.5px system-ui, sans-serif;
}
`

/** The same program as a full web project: the map, the boat and the learner's own route. */
export function sailProjectFiles(source: string): ProjectFile[] {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sail Guam</title>
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <svg viewBox="1 0 31 34" role="img" aria-label="A boat sailing around Guam">
      <polygon class="reef" points="${GUAM_COAST}" />
      <polygon class="land" points="${GUAM_COAST}" />
      <polygon class="land" points="${COCOS_COAST}" />
      <polyline id="wake" />
      <text x="16" y="16.6">Hagåtña</text>
      <text x="10.7" y="29.7">${GOAL_NAME}</text>
      <g id="boat">
        <path d="M-1.3 0 Q0 .9 1.3 0 Z" fill="white" />
        <path d="M-.9 -.1 L.65 -2.4 Q1 -.9 .8 -.1 Z" fill="#ff6a47" />
      </g>
    </svg>
    <script src="boat.js"></script>
    <script src="route.js"></script>
  </body>
</html>
`
  return [
    { path: 'route.js', language: 'javascript', content: source },
    { path: 'index.html', language: 'html', content: html },
    { path: 'boat.js', language: 'javascript', content: BOAT_JS },
    { path: 'style.css', language: 'css', content: PAGE_CSS },
  ]
}
