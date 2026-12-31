import { describe, expect, it } from 'vitest'
import { AS_DRAWN, fitChart, type Box, type Fit } from './chartFit'

const frame: Box = { left: 8, top: 64, right: 382, bottom: 340 }
const headline: Box = { left: 16, top: 64, right: 210, bottom: 136 }
const move = ({ left, top, right, bottom }: Box, { x, y, scale }: Fit): Box => ({ left: left * scale + x, top: top * scale + y, right: right * scale + x, bottom: bottom * scale + y })
const clear = (box: Box) => {
  expect(box.left).toBeGreaterThanOrEqual(frame.left - 0.01)
  expect(box.top).toBeGreaterThanOrEqual(frame.top - 0.01)
  expect(box.right).toBeLessThanOrEqual(frame.right + 0.01)
  expect(box.bottom).toBeLessThanOrEqual(frame.bottom + 0.01)
  expect(box.left >= headline.right - 0.01 || box.top >= headline.bottom - 0.01).toBe(true)
}

describe('fitChart', () => {
  it('leaves the map as drawn when the route is already clear, even around a corner of the headline', () => {
    expect(fitChart([{ left: 130, top: 140, right: 250, bottom: 170 }, { left: 230, top: 80, right: 250, bottom: 170 }], frame, [headline])).toBe(AS_DRAWN)
  })

  it('only slides a route that fits beside the headline', () => {
    const route = { left: 100, top: 120, right: 260, bottom: 300 }
    const fit = fitChart([route], frame, [headline])
    expect(fit.scale).toBe(1)
    clear(move(route, fit))
  })

  it('shrinks a trip round the island until all of it is in open water', () => {
    const route = { left: 110, top: 20, right: 390, bottom: 330 }
    const fit = fitChart([route], frame, [headline])
    expect(fit.scale).toBeGreaterThan(0.6)
    expect(fit.scale).toBeLessThan(1)
    clear(move(route, fit))
  })

  it('stays as drawn when nothing is free', () => {
    expect(fitChart([headline], frame, [frame])).toBe(AS_DRAWN)
  })
})
