import { useCallback, useEffect, useImperativeHandle, useRef, type Ref } from 'react'
import { AS_DRAWN, fitChart, type Box } from '../lib/chartFit'
import { PAPER_MAP } from '../lib/guamCoast'
import { GOAL, GOAL_NAME, HARBOR, type Point } from '../lib/sailGuam'

export interface GuamChartHandle {
  /** Sails the route and resolves when the boat stops; a new call replaces the one under way. */
  sail: (points: readonly Point[]) => Promise<boolean>
}

/** The part of the map on the page, in miles. The paper picture runs past it on every side. */
const VIEW = { left: 1.5, top: 0.8, width: 29.5, height: 32.6 }
/** How far the boat and the goal's name reach from their points, in miles. */
const BOAT = { side: 1.45, up: 2.8, down: 0.9 }
const GOAL_LABEL = { side: 0.4, right: 7, up: 3, down: 0.6 }
/** Open water to leave around the words, and to the edge of the picture. */
const GAP = 6
const SECONDS_PER_MILE = 0.12
const MAX_SECONDS = 5

function boatTransform([x, y]: Point, east: boolean) {
  return `translate(${x.toFixed(2)} ${y.toFixed(2)}) scale(${east ? -1 : 1} 1)`
}

/** The map of Guam with the boat the learner's program moves. */
export function GuamChart({ ref }: { ref: Ref<GuamChartHandle> }) {
  const boatRef = useRef<SVGGElement>(null)
  const wakeRef = useRef<SVGPolylineElement>(null)
  const voyageRef = useRef(0)
  const chartRef = useRef<HTMLDivElement>(null)
  const routeRef = useRef<readonly Point[]>([HARBOR])

  /** Slides or shrinks the map until the route is clear of everything marked `data-over-chart`. */
  const fit = useCallback(() => {
    const chart = chartRef.current
    const frame = chart?.closest('section')?.getBoundingClientRect()
    if (!chart || !frame || !chart.offsetWidth) return
    // Where the chart sits before any fit, from its layout box instead of the moving picture.
    const parent = chart.offsetParent!.getBoundingClientRect()
    const originX = parent.left + chart.offsetLeft - frame.left
    const originY = parent.top + chart.offsetTop - frame.top
    const mile = chart.offsetWidth / VIEW.width
    const box = (left: number, top: number, right: number, bottom: number): Box => ({
      left: (left - VIEW.left) * mile, top: (top - VIEW.top) * mile, right: (right - VIEW.left) * mile, bottom: (bottom - VIEW.top) * mile,
    })
    const route = routeRef.current
    const parts = route.map(([x, y], leg) => {
      const [fromX, fromY] = route[Math.max(0, leg - 1)]
      return box(Math.min(x, fromX) - BOAT.side, Math.min(y, fromY) - BOAT.up, Math.max(x, fromX) + BOAT.side, Math.max(y, fromY) + BOAT.down)
    })
    parts.push(box(GOAL[0] - GOAL_LABEL.side, GOAL[1] - GOAL_LABEL.up, GOAL[0] + GOAL_LABEL.right, GOAL[1] + GOAL_LABEL.down))
    const words = [...chart.closest('section')!.parentElement!.querySelectorAll('[data-over-chart]')].map((element) => {
      const { left, top, right, bottom } = element.getBoundingClientRect()
      return { left: left - frame.left - originX - GAP, top: top - frame.top - originY - GAP, right: right - frame.left - originX + GAP, bottom: bottom - frame.top - originY + GAP }
    })
    const { x, y, scale } = route.length > 1 ? fitChart(parts, { left: -originX, top: -originY, right: frame.width - originX, bottom: frame.height - originY }, words) : AS_DRAWN
    chart.style.transform = scale === 1 && !x && !y ? '' : `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) scale(${scale.toFixed(4)})`
    chart.style.setProperty('--chart-scale', scale.toFixed(4))
    // The names keep their size, so the scale bar gives up its place to them, or to the page's edge.
    chart.toggleAttribute('data-no-scale', scale < 0.8 || y > 12)
  }, [])

  useEffect(() => {
    window.addEventListener('resize', fit)
    // A long answer makes the program taller, which can bring it over the route.
    const grown = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null
    grown?.observe(chartRef.current!.closest('section')!)
    return () => {
      window.removeEventListener('resize', fit)
      grown?.disconnect()
    }
  }, [fit])

  const place = useCallback((at: Point, trail: readonly Point[], east: boolean) => {
    boatRef.current?.setAttribute('transform', boatTransform(at, east))
    wakeRef.current?.setAttribute('points', [...trail, at].map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' '))
  }, [])

  useImperativeHandle(ref, () => ({
    sail(points) {
      const voyage = ++voyageRef.current
      routeRef.current = points
      fit()
      const last = points.length - 1
      const miles = points.reduce((sum, [x, y], leg) => (leg ? sum + Math.hypot(x - points[leg - 1][0], y - points[leg - 1][1]) : 0), 0)
      const goesEast = (leg: number) => leg > 0 && points[leg][0] > points[leg - 1][0]
      const still = typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches
      if (still || miles === 0) {
        place(points[last], points.slice(0, last), goesEast(last))
        return Promise.resolve(true)
      }
      const speed = miles / Math.min(MAX_SECONDS, Math.max(0.6, miles * SECONDS_PER_MILE)) / 1000
      return new Promise((resolve) => {
        let started: number | null = null
        const frame = (now: number) => {
          if (voyage !== voyageRef.current || !boatRef.current) return resolve(false)
          started ??= now
          let left = (now - started) * speed
          let leg = 1
          let length = 0
          for (; leg <= last; leg += 1) {
            length = Math.hypot(points[leg][0] - points[leg - 1][0], points[leg][1] - points[leg - 1][1])
            if (left < length) break
            left -= length
          }
          if (leg > last) {
            place(points[last], points.slice(0, last), goesEast(last))
            return resolve(true)
          }
          const share = left / length
          const [fromX, fromY] = points[leg - 1]
          place([fromX + (points[leg][0] - fromX) * share, fromY + (points[leg][1] - fromY) * share], points.slice(0, leg), goesEast(leg))
          window.requestAnimationFrame(frame)
        }
        window.requestAnimationFrame(frame)
      })
    },
  }), [fit, place])

  const { left, top, width, height } = PAPER_MAP
  return (
    <div ref={chartRef} className="guam-chart">
      <img
        className="chart-paper"
        src="/images/guam-paper-1116.webp"
        srcSet="/images/guam-paper-1116.webp 1116w, /images/guam-paper-1860.webp 1860w"
        sizes="(min-width: 900px) 1100px, 480px"
        width="1116"
        height="1185"
        alt=""
        fetchPriority="high"
        style={{
          left: `${((left - VIEW.left) / VIEW.width) * 100}%`,
          top: `${((top - VIEW.top) / VIEW.height) * 100}%`,
          width: `${(width / VIEW.width) * 100}%`,
          height: `${(height / VIEW.height) * 100}%`,
        }}
      />
      <svg viewBox={`${VIEW.left} ${VIEW.top} ${VIEW.width} ${VIEW.height}`} role="img" aria-label={`Map of Guam. The boat starts at Hagåtña, and ${GOAL_NAME} is at the south end of the island.`}>
        <polyline ref={wakeRef} className="chart-wake" />
        <g className="chart-place"><circle cx="15.5" cy="15.5" r=".2" /><text x="16.1" y="16.35">Hagåtña</text></g>
        <g className="chart-place"><circle cx="9.5" cy="21.7" r=".2" /><text x="10.1" y="22.1">Hågat</text></g>
        <g className="chart-place"><path className="chart-flag" d="M10.15 29.6V26.9L12.3 27.65 10.15 28.4" /><text x="10.85" y="29.8">{GOAL_NAME}</text></g>
        <g className="chart-scale"><path d="M19.5 31v.4h5V31" /><text x="22" y="30.6" textAnchor="middle">5 miles</text></g>
        <g ref={boatRef} transform={boatTransform(HARBOR, false)}>
          <g className="chart-boat">
            <path className="chart-shade" d="M-1.45.5Q0 1.15 1.55.5Q.9.95 0 .95T-1.45.5Z" />
            <path className="chart-hull" d="M-1.5-.08Q0 .3 1.5-.08Q1.1.66 0 .66T-1.5-.08Z" />
            <path className="chart-sail" d="M-1.15-.24 1-2.95Q1.42-1.35 1.12-.2Q0-.02-1.15-.24Z" />
            <path className="chart-spar" d="M-1.3-.05 1.08-3.05" />
          </g>
        </g>
      </svg>
    </div>
  )
}
