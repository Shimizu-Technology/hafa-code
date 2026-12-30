/** Moves and shrinks the front page's map when a route would run under the words around it. */
export interface Box { left: number; top: number; right: number; bottom: number }
export interface Fit { x: number; y: number; scale: number }

export const AS_DRAWN: Fit = { x: 0, y: 0, scale: 1 }

const overlap = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
const inside = (a: Box, b: Box) => a.left >= b.left && a.top >= b.top && a.right <= b.right && a.bottom <= b.bottom

/** The largest empty rectangles have an obstacle or the frame on every side, so those edges are all there is to try. */
function clearings(frame: Box, obstacles: readonly Box[]): Box[] {
  const between = (values: number[], low: number, high: number) => [...new Set(values)].filter((value) => value >= low && value <= high)
  const lefts = between([frame.left, ...obstacles.map(({ right }) => right)], frame.left, frame.right)
  const tops = between([frame.top, ...obstacles.map(({ bottom }) => bottom)], frame.top, frame.bottom)
  const rights = between([frame.right, ...obstacles.map(({ left }) => left)], frame.left, frame.right)
  const bottoms = between([frame.bottom, ...obstacles.map(({ top }) => top)], frame.top, frame.bottom)
  return lefts.flatMap((left) => tops.flatMap((top) => rights.flatMap((right) => bottoms.map((bottom) => ({ left, top, right, bottom })))))
    .filter((box) => box.right > box.left && box.bottom > box.top && !obstacles.some((obstacle) => overlap(box, obstacle)))
}

/**
 * Where to put the map so `parts` (the boat along each leg, and the goal) stay clear of the
 * obstacles. All boxes are in one coordinate space, and the fit scales from its origin. The map
 * stays as drawn when it can; otherwise it keeps its size if possible and moves as little as it must.
 */
export function fitChart(parts: readonly Box[], frame: Box, obstacles: readonly Box[]): Fit {
  if (parts.every((part) => inside(part, frame) && !obstacles.some((obstacle) => overlap(part, obstacle)))) return AS_DRAWN
  const route: Box = {
    left: Math.min(...parts.map(({ left }) => left)),
    top: Math.min(...parts.map(({ top }) => top)),
    right: Math.max(...parts.map(({ right }) => right)),
    bottom: Math.max(...parts.map(({ bottom }) => bottom)),
  }
  const width = route.right - route.left
  const height = route.bottom - route.top
  const keep = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))
  let best = { fit: AS_DRAWN, moved: Infinity }
  for (const box of clearings(frame, obstacles)) {
    const scale = Math.min(1, (box.right - box.left) / width, (box.bottom - box.top) / height)
    // The middle of the route stays as near to where it was as the clearing allows.
    const left = keep((route.left + route.right - width * scale) / 2, box.left, box.right - width * scale)
    const top = keep((route.top + route.bottom - height * scale) / 2, box.top, box.bottom - height * scale)
    const fit = { x: left - route.left * scale, y: top - route.top * scale, scale }
    const moved = Math.hypot(left + (width * scale) / 2 - (route.left + route.right) / 2, top + (height * scale) / 2 - (route.top + route.bottom) / 2)
    const better = best.moved === Infinity || scale > best.fit.scale + 0.01 || (scale > best.fit.scale - 0.01 && moved < best.moved)
    if (better) best = { fit, moved }
  }
  return best.fit
}
