import { createContext, runInContext } from 'node:vm'
import { describe, expect, test, vi } from 'vitest'
import {
  FIRST_PROGRAM, GOAL, GOAL_NAME, HARBOR, explainSailError, isLand, plotVoyage, readSailCalls, reportVoyage, sailNumbers, sailProgram, sailProjectFiles, suggestFix,
  type Leg,
} from './sailGuam'

const route = (...legs: Array<[string, number]>): Leg[] => legs.map(([direction, miles]) => ({ direction, miles }))
const source = (legs: readonly Leg[]) => legs.map(({ direction, miles }) => `sail("${direction}", ${miles})`).join('\n')
const report = (...legs: Array<[string, number]>) => {
  const plan = route(...legs)
  return reportVoyage(source(plan), plan, plotVoyage(plan))
}

describe('the map', () => {
  test('is in true miles: Guam is about 32 miles from Ritidian Point to Malesso’', () => {
    // 13.654°N 144.861°E and 13.2666°N 144.6647°E.
    expect(isLand([23, 3.6])).toBe(true)
    expect(Math.hypot(23 - GOAL[0], 3.2 - GOAL[1])).toBeGreaterThan(29)
    expect(Math.hypot(23 - GOAL[0], 3.2 - GOAL[1])).toBeLessThan(31)
  })

  test('starts and ends in the water', () => {
    expect(isLand(HARBOR)).toBe(false)
    expect(isLand([17, 20])).toBe(true)
    expect(isLand([8.9, 31.7])).toBe(true)
  })

  test('the route to the goal clears Orote and Facpi', () => {
    const { points } = plotVoyage(route(['west', 10], ['south', 15], ['east', 4]))
    expect(points[1][0]).toBeCloseTo(5.2)
    for (let y = HARBOR[1]; y <= 29.5; y += 0.1) expect(isLand([6.4, y])).toBe(false)
  })
})

describe('voyages', () => {
  test('the first program runs aground at Hågat and one number fixes it', () => {
    const legs = route(['west', 10], ['south', 8], ['east', 4])
    const result = reportVoyage(FIRST_PROGRAM, legs, plotVoyage(legs))
    expect(result.title).toBe('Aground near Hågat.')
    expect(result.detail).toBe(`${GOAL_NAME} is 7 miles south.`)
    expect(result.fix).toMatchObject({ from: 8, to: 15 })
    expect(FIRST_PROGRAM.slice(result.fix!.start, result.fix!.end)).toBe('8')
    expect(report(['west', 10], ['south', 15], ['east', 4]).tone).toBe('arrived')
  })

  test('stops the hull off the beach, short of where the code hit land', () => {
    const { points, course } = plotVoyage(route(['west', 10], ['south', 8], ['east', 4]))
    expect(course[course.length - 1][0]).toBeLessThan(points[points.length - 1][0] - 0.5)
  })

  test('stops in open water at the goal, clear of the beach and the flag', () => {
    const { course } = plotVoyage(route(['west', 10], ['south', 15], ['east', 4]))
    const [x, y] = course[course.length - 1]
    for (let ahead = 0; ahead <= 1.9; ahead += 0.1) expect(isLand([x + ahead, y])).toBe(false)
    expect(x).toBeGreaterThan(5.5)
  })

  test.each<[string, Array<[string, number]>, RegExp]>([
    ['too short a west leg', [['west', 8], ['south', 8], ['east', 4]], /^Aground near Orote Point/],
    ['off the west edge', [['west', 20]], /^Off the map, heading west/],
    ['off the north edge', [['north', 30]], /^Off the map, heading north/],
    ['off the south edge', [['west', 10], ['south', 28]], /^Off the map, heading south/],
    ['off the east edge', [['north', 13], ['east', 30]], /^Off the map, heading east/],
    ['stopping early', [['west', 10], ['south', 3]], /^Still at sea/],
    ['Cocos Island', [['west', 10], ['south', 17], ['east', 4]], /^Aground near Cocos Island/],
    ['going nowhere', [['west', 0]], /didn’t move/],
  ])('%s gets its own message and a way on', (_name, legs, title) => {
    const result = report(...legs)
    expect(result.title).toMatch(title)
    expect(result.tone).toBe('missed')
    expect(Boolean(result.fix) || result.restart).toBe(true)
  })

  test('a loop of small steps draws the same line as one long step', () => {
    const inSteps = plotVoyage([...Array.from({ length: 100 }, () => ({ direction: 'west', miles: 0.1 })), ...route(['south', 15], ['east', 4])])
    const inOne = plotVoyage(route(['west', 10], ['south', 15], ['east', 4]))
    expect(inSteps.ending).toBe('arrived')
    expect(inSteps.points).toHaveLength(inOne.points.length)
    inSteps.points.forEach(([x, y], index) => {
      expect(x).toBeCloseTo(inOne.points[index][0], 6)
      expect(y).toBeCloseTo(inOne.points[index][1], 6)
    })
  })

  test('knows when someone sails all the way round', () => {
    const result = report(['west', 10], ['south', 18], ['east', 25], ['north', 31], ['west', 20], ['south', 12])
    expect(result.title).toBe('You sailed all the way round Guam.')
  })

  test.each([['west', 0], ['south', 1], ['east', 2]])('every number a learner could pick for %s gives a finished voyage with a next step', (_way, leg) => {
    for (let miles = 0; miles <= 30; miles += 1) {
      const numbers = [10, 8, 4]
      numbers[leg] = miles
      const result = report(['west', numbers[0]], ['south', numbers[1]], ['east', numbers[2]])
      expect(result.title).not.toBe('')
      if (result.tone === 'missed') expect(Boolean(result.fix) || result.restart).toBe(true)
    }
  })
})

describe('reading the program', () => {
  test('finds the numbers in sail calls, not in comments', () => {
    const text = '// sail("west", 9)\nsail("west", 10); sail(\'south\', 2.5)\nsail(way, 3)'
    expect(sailNumbers(text).map(({ value, direction, start, end }) => [value, direction, text.slice(start, end)])).toEqual([
      [10, 'west', '10'], [2.5, 'south', '2.5'],
    ])
    expect(sailNumbers('print("sail(\'west\', 3)")\n/* sail("west", 1) */ sail("east", 2)').map(({ value }) => value)).toEqual([2])
    expect(sailNumbers(FIRST_PROGRAM).map(({ value }) => value)).toEqual([10, 8, 4])
  })

  test('offers no fix when the calls came from a loop', () => {
    expect(suggestFix('for (;;) sail("west", 1)', route(['west', 1], ['west', 1]))).toBeNull()
  })

  test('offers no fix when the calls that ran are not the ones written, in that order', () => {
    const legs = route(['west', 10], ['south', 8], ['east', 4])
    expect(suggestFix(source(legs), legs)).toMatchObject({ from: 8, to: 15 })
    expect(suggestFix('sail("south", 8)\nsail("west", 10)\nsail("east", 4)', legs)).toBeNull()
    expect(suggestFix(`function go() { sail("west", 10) }\n${source(legs.slice(1))}`, legs)).toBeNull()
    const skipped = 'false && sail("west", 10)\nsail("west", 5 + 5)\nfalse && sail("south", 8)\nsail("south", 4 + 4)\nsail("east", 4)'
    expect(suggestFix(skipped, legs)).toBeNull()
    expect(suggestFix(source(legs).replace('\n', '\n`${sail = () => {}}`\n'), legs)).toBeNull()
    expect(suggestFix(`// west first, if you can\n${source(legs)}`, legs)).not.toBeNull()
  })

  test('keeps the calls before a cut-off line when a program prints too much', () => {
    expect(readSailCalls('\u0001sail ["west",3]\n\u0001sail ["we')).toEqual({ legs: [{ direction: 'west', miles: 3 }], problem: null })
  })

  test('reads every call a long loop makes', () => {
    const calls = (count: number) => '\u0001sail ["west",0.1]\n'.repeat(count)
    expect(readSailCalls(calls(60)).legs).toHaveLength(60)
    expect(readSailCalls(calls(61)).legs).toHaveLength(61)
    expect(readSailCalls(`${calls(100)}\u0001sail ["south",15]\n`).legs[100]).toEqual({ direction: 'south', miles: 15 })
    expect(readSailCalls(`${calls(60)}\u0001sail ["up",1]\n`).problem).toContain('"north"')
  })

  test('keeps line numbers and explains problems plainly', () => {
    expect(sailProgram('a\nb').split('\n')).toHaveLength(2)
    expect(readSailCalls('\u0001sail ["up",3]\n').problem).toContain('"north"')
    expect(readSailCalls('\u0001sail ["west",-3]\n').problem).toContain('less than zero')
    expect(readSailCalls('\u0001sail ["west",null]\n').problem).toContain('how many miles')
    expect(readSailCalls('hello\n\u0001sail ["west",3]\n')).toEqual({ legs: [{ direction: 'west', miles: 3 }], problem: null })
    expect(explainSailError(JSON.stringify({ name: 'ReferenceError', message: "'west' is not defined", stack: 'at <eval> (route.js:1)' }))).toBe('Line 1: Put quotes around west, like sail("west", 10).')
    expect(explainSailError(JSON.stringify({ name: 'ReferenceError', message: "'sale' is not defined", stack: 'at <eval> (route.js:2)' }))).toMatch(/^Line 2: “sale”/)
    expect(explainSailError(JSON.stringify({ name: 'ReferenceError', message: "'Sail' is not defined", stack: 'at <eval> (route.js:1)' }))).toBe('Line 1: Use a small s: sail.')
    expect(explainSailError(JSON.stringify({ message: 'interrupted' }))).toContain('3 seconds')
  })

  test.each(['{"message":42}', '{"message":{"a":1},"stack":[],"name":7}', '{"stack":5}', 'null', '42', '[1]', '"text"', '{'])('shows what console.error printed when it is not an error: %s', (stderr) => {
    expect(explainSailError(`${stderr}\n`)).toBe(stderr)
  })

  test('opens in the editor as a complete web project with the learner’s own route', () => {
    const files = sailProjectFiles('sail("west", 3)\n')
    expect(files.map(({ path }) => path)).toEqual(['route.js', 'index.html', 'boat.js', 'style.css'])
    expect(files[0].content).toBe('sail("west", 3)\n')
    expect(files[1].content).toContain(`>${GOAL_NAME}</text>`)
  })

  test('stays on the map for a distance too small to move the boat', () => {
    for (const legs of [route(['west', 1e-16]), route(['west', 3], ['west', 1e-16]), route(['west', 3], ['south', 1e-16])]) {
      const { course } = plotVoyage(legs)
      expect(course.flat().every(Number.isFinite), JSON.stringify(course)).toBe(true)
    }
  })

  test.each(['"3"', '-2', 'NaN', 'Infinity', 'undefined'])('the project page refuses %s miles, as the front page does', (miles) => {
    const [, , { content: boat }] = sailProjectFiles('')
    const page: Record<string, unknown> = { addEventListener: () => {}, document: { querySelector: () => null, querySelectorAll: () => [] }, matchMedia: () => ({ matches: true }) }
    page.window = page
    createContext(page)
    runInContext(boat, page)
    expect(() => runInContext(`sail("west", ${miles})`, page)).toThrow('Write the miles as a number')
    expect(() => runInContext('sail("west", 0)', page)).not.toThrow()
    for (const direction of ['"up"', '"toString"', 'undefined', '3']) expect(() => runInContext(`sail(${direction}, 3)`, page)).toThrow('Try north')
  })

  test.each([
    ['the learner’s own names', 'const boat = 3\nlet x = 1\nfunction draw() {}\nsail("west", boat)', route(['west', 3])],
    ['calls after the boat ran aground', 'sail("west", 10)\nsail("south", 8)\nsail("east", 4)\nsail("north", 5)\nsail("west", 3)', route(['west', 10], ['south', 8], ['east', 4])],
    ['steps smaller than its own', 'for (let i = 0; i < 50; i++) sail("west", 0.01)\nsail("west", 9.5)\nsail("south", 15)\nsail("east", 4)', route(['west', 10], ['south', 15], ['east', 4])],
    ['calls after the boat left the map', 'sail("north", 30)\nsail("west", 3)', route(['north', 30])],
  ])('the project page handles %s', (_name, program, legs) => {
    const [, , { content: boat }] = sailProjectFiles(program)
    const attributes: Record<string, string> = {}
    const shape = {
      createSVGPoint: () => ({ x: 0, y: 0 }),
      isPointInFill: ({ x, y }: { x: number; y: number }) => isLand([x, y]),
      setAttribute: (name: string, value: string) => { attributes[name] = value },
    }
    let load = () => {}
    const requestAnimationFrame = vi.fn()
    const page: Record<string, unknown> = {
      addEventListener: (_event: string, listener: () => void) => { load = listener },
      console: { log: vi.fn() },
      document: { querySelector: () => shape, querySelectorAll: () => [shape] },
      matchMedia: () => ({ matches: true }),
      requestAnimationFrame,
    }
    page.window = page
    // Two classic scripts that share one global scope, as on the page.
    createContext(page)
    runInContext(boat, page)
    runInContext(program, page)
    load()
    const [x, y] = attributes.transform.match(/[\d.]+/g)!.map(Number)
    const { points } = plotVoyage(legs)
    const [endX, endY] = points[points.length - 1]
    expect(Math.hypot(x - endX, y - endY)).toBeLessThan(0.15)
    // Reduced motion: the first drawing is the finished trip.
    expect(requestAnimationFrame).not.toHaveBeenCalled()
  })
})
