import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, FlaskConical, Minus, Play, Plus } from 'lucide-react'
import { PROJECT_KINDS, projectKindDefinition, type ProjectFile, type ProjectKind } from '../lib/codeRunner'
import { coachRunnerError } from '../lib/errorCoach'
import { REPLAY_MASK_OUTPUT_CLASSES } from '../lib/analytics'
import { LAB_DESTINATIONS, LAB_LINK_SUFFIX } from '../lib/labDestinations'
import { WORK_NOT_KEPT, WORK_STAYS_HERE } from '../lib/whereWorkIs'
import {
  FIRST_PROGRAM,
  GOAL_NAME,
  MOST_MILES,
  explainSailError,
  plotVoyage,
  readSailCalls,
  reportVoyage,
  TOO_MANY_COMMANDS,
  mostlySailing,
  sailNumbers,
  sailProgram,
  sailProjectFiles,
  type VoyageReport,
} from '../lib/sailGuam'
import { PRACTICE_CHALLENGE_COUNT } from '../lib/practiceTotals'
import { storageKey } from '../lib/workspaceAccount'
import { useQuickRun } from '../hooks/useQuickRun'
import { CodeField, TintedCode, type CodeFieldHandle } from './CodeField'
import { GuamChart, type GuamChartHandle } from './GuamChart'
import './frontDoor.css'

export interface DoorProject {
  title: string
  kind: ProjectKind
  files: ProjectFile[]
  entryPath: string
  openPath: string
  /** Its program has not run to the end here, so it must not start by itself. */
  unfinished?: boolean
}

type FrontDoorProps = {
  /** This browser takes what is saved in it. */
  keepsWork: boolean
  account: ReactNode
  /** Someone with saved work came back to read this page. */
  returning: boolean
  onLeave: () => void
  onNewProject: (kind: ProjectKind) => void
  onOpenPractice: () => void
  onOpenProject: (project: DoorProject) => void
}

/** An edited program waits in this browser for the next visit. The first program is never stored. */
const DRAFT_KEY = 'hafa-code-front-page-program'
const FIRST = FIRST_PROGRAM.trimEnd()

function savedProgram() {
  try {
    return localStorage.getItem(storageKey(DRAFT_KEY)) ?? FIRST
  } catch {
    return FIRST
  }
}

const START: VoyageReport = {
  tone: 'idle',
  title: 'Press Run.',
  detail: `The boat follows your code from Hagåtña. Can you get it to ${GOAL_NAME}?`,
}

const RUNNING: VoyageReport = { tone: 'idle', title: 'Running your code…', detail: ' ' }

/** What beginners ask for first comes first; a language added later still shows up. */
const DOOR_ORDER: readonly ProjectKind[] = ['python', 'javascript', 'java', 'web']
const DOOR_KINDS = [...DOOR_ORDER, ...PROJECT_KINDS.filter((kind) => !DOOR_ORDER.includes(kind))]

/** Adding up the trip above. What Python and the coach say about it is checked in e2e/learner-first.spec.ts. */
const BUG_SOURCE = "# Miles to Malesso'\nmiles = 10 + 15 + 4\nprint(mils)\n"
const BUG_LINE = 3
const BUG_ERROR = "NameError: name 'mils' is not defined. Did you mean: 'miles'?"

/**
 * The first page a new visitor sees. Its picture is the output of the program beside it: the
 * code runs in the workspace's JavaScript runner and the boat goes where the calls say.
 */
export function FrontDoor({ account, keepsWork, returning, onLeave, onNewProject, onOpenPractice, onOpenProject }: FrontDoorProps) {
  const [source, setSource] = useState(savedProgram)
  const [report, setReport] = useState<VoyageReport>(START)
  /** The program a report is about. Its fix and "Keep going" are for that text only. */
  const [reported, setReported] = useState('')
  const [busy, setBusy] = useState(false)
  const [picked, setPicked] = useState<number | null>(null)
  const [hasRun, setHasRun] = useState(false)
  /** The program "Start again" took away, until the next edit. */
  const [replaced, setReplaced] = useState<string | null>(null)
  const fieldRef = useRef<CodeFieldHandle>(null)
  const sliderRef = useRef<HTMLInputElement>(null)
  const chartRef = useRef<GuamChartHandle>(null)
  const runCountRef = useRef(0)
  /** JavaScript has loaded here once. It loads again after a program had to be cut short, only faster. */
  const loadedRef = useRef(false)
  /** The program whose last run here ended by itself. */
  const finishedRef = useRef<string | null>(null)
  const { run, warm } = useQuickRun()
  const advice = useMemo(() => coachRunnerError('python', 'main.py', { status: 'error', stdout: '', stderr: BUG_ERROR, durationMs: 0 }, { path: 'main.py', line: BUG_LINE }), [])

  // Start the small JavaScript runner once the page is quiet, so the first Run answers at once.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (typeof Worker === 'function') warm()
    }, 1_200)
    return () => window.clearTimeout(timer)
  }, [warm])

  useEffect(() => {
    try {
      if (source === FIRST) localStorage.removeItem(storageKey(DRAFT_KEY))
      else localStorage.setItem(storageKey(DRAFT_KEY), source)
    } catch {
      // Storage is blocked: the edits last until the page closes.
    }
  }, [source])

  const runProgram = async () => {
    const count = ++runCountRef.current
    finishedRef.current = null
    const current = () => count === runCountRef.current
    setBusy(true)
    setHasRun(true)
    setPicked(null)
    setReplaced(null)
    let waited = false
    let started = false
    const slow = window.setTimeout(() => {
      waited = true
      if (current()) setReport(started ? RUNNING : { tone: 'idle', title: 'Getting JavaScript ready…', detail: loadedRef.current ? ' ' : 'Only the first run takes this long.' })
    }, 900)
    const { stdout, stderr, limited, finished } = await run('route.js', sailProgram(source), () => {
      loadedRef.current = true
      started = true
      if (waited && current()) setReport(RUNNING)
    })
    window.clearTimeout(slow)
    if (!current()) return
    const { legs, problem } = readSailCalls(stdout)
    if (finished && !stderr && !problem) finishedRef.current = source.trimEnd()
    const voyage = plotVoyage(legs)
    setReport({ ...RUNNING, detail: legs.length ? `${legs.length} ${legs.length === 1 ? 'command' : 'commands'} for the boat.` : ' ' })
    await chartRef.current?.sail(voyage.course)
    if (!current()) return
    setBusy(false)
    const failure = problem ?? (limited && mostlySailing(stdout) ? TOO_MANY_COMMANDS : stderr ? explainSailError(stderr) : null)
    setReported(source)
    setReport(failure ? { tone: 'error', title: 'The code stopped.', detail: failure, restart: true } : reportVoyage(source, legs, voyage))
  }

  const fix = reported === source ? report.fix : null
  // Only a program that ran to the end as it stands now is worth taking along.
  const arrived = report.tone === 'arrived' && !busy && reported === source
  const replace = (start: number, end: number, text: string) => {
    if (!fieldRef.current?.type(start, end, text)) setSource(`${source.slice(0, start)}${text}${source.slice(end)}`)
  }
  const applyFix = () => {
    if (!fix) return
    replace(fix.start, fix.end, String(fix.to))
    setReport({ tone: 'idle', title: `Changed ${fix.from} to ${fix.to}.`, detail: 'Press Run again.' })
  }

  const startAgain = () => {
    replace(0, source.length, FIRST)
    setReplaced(source)
    setReport({ tone: 'idle', title: 'Back to the first program.', detail: 'Press Run, or bring your own code back.' })
  }

  const undoStartAgain = () => {
    if (replaced === null) return
    replace(0, source.length, replaced)
    setReplaced(null)
    setReport({ tone: 'idle', title: 'Your code is back.', detail: 'Press Run when you’re ready.' })
  }

  const openRoute = () => onOpenProject({ title: 'Sail Guam', kind: 'web', files: sailProjectFiles(`${source.trimEnd()}\n`), entryPath: 'index.html', openPath: 'route.js', unfinished: finishedRef.current !== source.trimEnd() })
  /** A new visitor goes on with the program they changed or ran, or starts with Python like the button beside Run. */
  const openEditor = () => {
    if (returning) onLeave()
    else if (hasRun || source !== FIRST) openRoute()
    else onNewProject('python')
  }

  const numbers = useMemo(() => sailNumbers(source), [source])
  const dial = picked === null ? undefined : numbers[picked]
  const turnDial = (miles: number) => {
    if (!dial) return
    setSource(`${source.slice(0, dial.start)}${Math.min(MOST_MILES, Math.max(0, miles))}${source.slice(dial.end)}`)
  }

  return (
    <div className="front-door">
      <header className="door-bar" data-over-chart>
        <span className="door-brand"><img src="/icons/mark.png" alt="" width="36" height="36" />Hafa Code</span>
        <div className="door-bar-actions">
          <button className="door-quiet" type="button" onClick={openEditor}>{returning ? 'Back to my code' : 'Open editor'}</button>
          {!returning && account}
        </div>
      </header>

      <section className="welcome-hero" aria-labelledby="welcome-title">
        <div className="door-chart"><GuamChart ref={chartRef} /></div>
        <h1 id="welcome-title" data-over-chart>Write code.<br />Watch it go.</h1>
        <p className="door-about" data-over-chart>Free coding in your browser, made on Guam.</p>
        <div className={`door-program ${REPLAY_MASK_OUTPUT_CLASSES}`} data-over-chart>
          {source.split('\n', 1)[0].length <= 20 && <span className="door-code-name" aria-hidden="true">JavaScript</span>}
          <CodeField
            ref={fieldRef}
            id="door-code"
            label="Your first program, in JavaScript"
            value={source}
            language="javascript"
            onChange={setSource}
            onRun={() => { void runProgram() }}
            numbers={numbers.map(({ start, end, value, direction }) => ({ start, end, label: `Change ${value} ${value === 1 ? 'mile' : 'miles'} ${direction}` }))}
            pickedNumber={picked}
            onPickNumber={(index, typing) => {
              setPicked(index)
              if (!typing) window.setTimeout(() => sliderRef.current?.focus({ preventScroll: true }), 0)
            }}
          />
          <div className="door-actions">
            <button className="door-run" type="button" aria-busy={busy || undefined} onClick={() => { void runProgram() }}>
              <Play size={18} fill="currentColor" aria-hidden="true" /> Run
            </button>
            <button className="door-second" type="button" onClick={() => onNewProject('python')}>New Python project</button>
          </div>
          <div className="door-slot">
          {dial && (
            <div className="door-dial" role="group" aria-label={`Miles ${dial.direction}`}>
              <label htmlFor="door-miles">Sail {dial.direction} <output>{dial.value}</output> {dial.value === 1 ? 'mile' : 'miles'}</label>
              <button type="button" aria-label="One mile less" disabled={dial.value <= 0} onClick={() => turnDial(Math.ceil(dial.value) - 1)}><Minus size={20} aria-hidden="true" /></button>
              <input ref={sliderRef} id="door-miles" type="range" min={0} max={MOST_MILES} step={1} value={Math.min(MOST_MILES, dial.value)} onChange={(event) => turnDial(Number(event.target.value))} />
              <button type="button" aria-label="One mile more" disabled={dial.value >= MOST_MILES} onClick={() => turnDial(Math.floor(dial.value) + 1)}><Plus size={20} aria-hidden="true" /></button>
            </div>
          )}
          <div className="door-report" data-tone={report.tone} hidden={Boolean(dial)}>
            <p aria-live="polite"><strong>{report.title}</strong> {report.detail}</p>
            {fix && <button className="door-fix" type="button" onClick={applyFix}>Change {fix.from} to {fix.to}</button>}
            {report.restart && <button className="door-second" type="button" onClick={startAgain}>Start again</button>}
            {replaced !== null && source === FIRST && <button className="door-fix" type="button" onClick={undoStartAgain}>Undo</button>}
            {arrived && (
              <button className="door-fix" type="button" onClick={openRoute}>
                Keep going in the editor <ArrowRight size={17} aria-hidden="true" />
              </button>
            )}
          </div>
          </div>
        </div>
      </section>

      <section className="door-languages" aria-labelledby="door-languages-title">
        <h2 id="door-languages-title">Pick a language. Start typing.</h2>
        <p>It all runs in your browser. Nothing to install, no account.</p>
        <ul>
          {DOOR_KINDS.map((kind) => {
            const { label, sample, defaultFileLanguage } = projectKindDefinition(kind)
            return (
              <li key={kind}>
                <button type="button" aria-label={`Open a new ${label} project`} onClick={() => onNewProject(kind)}>
                  <span className="door-language-name">{label} <ArrowRight size={18} aria-hidden="true" /></span>
                  <code><TintedCode source={sample} language={defaultFileLanguage} /></code>
                </button>
              </li>
            )
          })}
        </ul>
        {LAB_DESTINATIONS.map((destination) => (
          <p key={destination.id} className="door-lab">
            <FlaskConical size={17} aria-hidden="true" /> Curious about {destination.shortLabel}? <a href={destination.href}>Try the {destination.title}<span className="sr-only">{LAB_LINK_SUFFIX}</span></a>
          </p>
        ))}
      </section>

      <section className="door-coach" aria-labelledby="door-coach-title">
        <div className="door-coach-copy">
          <h2 id="door-coach-title">When it breaks, it tells you why.</h2>
          <p>Errors come with a plain explanation and what to check next.</p>
          <button className="door-second" type="button" onClick={() => onOpenProject({ title: 'Fix the miles', kind: 'python', files: [{ path: 'main.py', language: 'python', content: BUG_SOURCE }], entryPath: 'main.py', openPath: 'main.py' })}>Fix this one yourself</button>
        </div>
        <div className="door-coach-demo">
          <pre className="door-bug"><code>{BUG_SOURCE.trimEnd().split('\n').map((line, index) => (
            <span key={line} data-bug={index + 1 === BUG_LINE || undefined}><i aria-hidden="true">{index + 1}</i><TintedCode source={line} language="python" /></span>
          ))}</code></pre>
          <p className="door-error">{BUG_ERROR}</p>
          {advice && (
            <div className="door-advice">
              <h3>{advice.title}</h3>
              <p>{advice.explanation}</p>
              <ol>{advice.steps.map((step) => <li key={step}>{step}</li>)}</ol>
            </div>
          )}
        </div>
      </section>

      <section className="door-class" aria-labelledby="door-class-title">
        <h2 id="door-class-title">Made for class. Open to anyone.</h2>
        <dl>
          <div>
            <dt>Practice</dt>
            <dd>{PRACTICE_CHALLENGE_COUNT} short challenges that check your work as you go. <button type="button" onClick={onOpenPractice}>Open practice</button></dd>
          </div>
          <div>
            <dt>Lessons</dt>
            <dd>Code School of Guam lessons open here with the starter code ready. <a href="https://codeschoolofguam.com">See the school</a></dd>
          </div>
          <div>
            <dt>Teachers</dt>
            <dd>Invite a class, read each student’s project and leave a note on a line. <a href="mailto:support@shimizu-technology.com">Ask about a class</a></dd>
          </div>
        </dl>
      </section>

      <footer className="door-footer">
        <span className="door-brand"><img src="/icons/mark.png" alt="" width="36" height="36" loading="lazy" />Hafa Code</span>
        <p>{keepsWork ? WORK_STAYS_HERE : WORK_NOT_KEPT}</p>
        <nav aria-label="About and support">
          <a href="https://github.com/Shimizu-Technology/hafa-code" target="_blank" rel="noreferrer">Code on GitHub</a>
          <a href="https://cheerpj.com/" target="_blank" rel="noreferrer">Java powered by CheerpJ</a>
          <a href="/licenses/java/" target="_blank" rel="noreferrer">Java licenses</a>
          <a href="mailto:support@shimizu-technology.com">support@shimizu-technology.com</a>
        </nav>
      </footer>
    </div>
  )
}
