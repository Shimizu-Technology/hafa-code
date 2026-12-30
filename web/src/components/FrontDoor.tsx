import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, FlaskConical, Minus, Play, Plus } from 'lucide-react'
import { PROJECT_KINDS, projectKindDefinition, type ProjectFile, type ProjectKind } from '../lib/codeRunner'
import { coachRunnerError } from '../lib/errorCoach'
import { REPLAY_MASK_OUTPUT_CLASSES } from '../lib/analytics'
import { LAB_DESTINATIONS, LAB_LINK_SUFFIX } from '../lib/labDestinations'
import {
  FIRST_PROGRAM,
  GOAL_NAME,
  MOST_MILES,
  explainSailError,
  plotVoyage,
  readSailCalls,
  reportVoyage,
  sailNumbers,
  sailProgram,
  sailProjectFiles,
  type VoyageReport,
} from '../lib/sailGuam'
import { PRACTICE_CHALLENGE_COUNT } from '../lib/practiceTotals'
import { useQuickRun } from '../hooks/useQuickRun'
import { CodeField, TintedCode } from './CodeField'
import { GuamChart, type GuamChartHandle } from './GuamChart'
import './frontDoor.css'

export interface DoorProject { title: string; kind: ProjectKind; files: ProjectFile[]; entryPath: string; openPath: string }

type FrontDoorProps = {
  account: ReactNode
  /** Someone with saved work came back to read this page. */
  returning: boolean
  onLeave: () => void
  onNewProject: (kind: ProjectKind) => void
  onOpenPractice: () => void
  onOpenProject: (project: DoorProject) => void
}

/** Edits last as long as the tab, so signing in or opening the editor doesn't lose them. */
const DRAFT_KEY = 'hafa-code-front-page-program'

function savedProgram() {
  try {
    return sessionStorage.getItem(DRAFT_KEY) ?? FIRST_PROGRAM.trimEnd()
  } catch {
    return FIRST_PROGRAM.trimEnd()
  }
}

const START: VoyageReport = {
  tone: 'idle',
  title: 'Press Run.',
  detail: `The boat follows your code from Hagåtña. Can you get it to ${GOAL_NAME}?`,
}

/** What beginners ask for first comes first; a language added later still shows up. */
const DOOR_ORDER: readonly ProjectKind[] = ['python', 'javascript', 'java', 'web']
const DOOR_KINDS = [...DOOR_ORDER, ...PROJECT_KINDS.filter((kind) => !DOOR_ORDER.includes(kind))]
const SAMPLE_LINES = 5

/** The part of each starter a learner would change first, without its wrapping and imports. */
function starterSample(kind: ProjectKind): { lines: string[]; language: ProjectFile['language'] } {
  const { starterFiles, entryPath } = projectKindDefinition(kind)
  const { content, language } = starterFiles.find(({ path }) => path === entryPath) ?? starterFiles[0]
  const lines = content.replace(/\t/g, '  ').trimEnd().split('\n')
  const hello = lines.findIndex((line) => line.includes('Hafa adai'))
  const start = hello >= 0 ? hello : Math.max(0, lines.findIndex((line) => line.trim() && !/^\s*import\b/.test(line)))
  const indent = lines[start].search(/\S/)
  const inside = lines.slice(start, start + SAMPLE_LINES)
  const end = inside.findIndex((line) => line.trim() && line.search(/\S/) < indent)
  return { lines: inside.slice(0, end < 0 ? undefined : end).map((line) => line.slice(indent)), language }
}

const BUG_SOURCE = 'total = 12 + 8\nprint(totl)\n'
const BUG_ERROR = "NameError: name 'totl' is not defined. Did you mean: 'total'?"

/**
 * The first page a new visitor sees. Its picture is the output of the program beside it: the
 * code runs in the workspace's JavaScript runner and the boat goes where the calls say.
 */
export function FrontDoor({ account, returning, onLeave, onNewProject, onOpenPractice, onOpenProject }: FrontDoorProps) {
  const [source, setSource] = useState(savedProgram)
  const [report, setReport] = useState<VoyageReport>(START)
  /** The program a report is about. Its fix and "Keep going" are for that text only. */
  const [reported, setReported] = useState('')
  const [busy, setBusy] = useState(false)
  const [picked, setPicked] = useState<number | null>(null)
  const sliderRef = useRef<HTMLInputElement>(null)
  const chartRef = useRef<GuamChartHandle>(null)
  const runCountRef = useRef(0)
  const { run, warm } = useQuickRun()
  const advice = useMemo(() => coachRunnerError('python', 'main.py', { status: 'error', stdout: '', stderr: BUG_ERROR, durationMs: 0 }, { path: 'main.py', line: 2 }), [])

  // Start the small JavaScript runner once the page is quiet, so the first Run answers at once.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (typeof Worker === 'function') warm()
    }, 1_200)
    return () => window.clearTimeout(timer)
  }, [warm])

  useEffect(() => {
    try {
      sessionStorage.setItem(DRAFT_KEY, source)
    } catch {
      // Storage is blocked: the edits last until the page closes.
    }
  }, [source])

  const runProgram = async () => {
    const count = ++runCountRef.current
    const current = () => count === runCountRef.current
    setBusy(true)
    setPicked(null)
    const slow = window.setTimeout(() => {
      if (current()) setReport({ tone: 'idle', title: 'Getting JavaScript ready…', detail: 'Only the first run takes this long.' })
    }, 900)
    const { stdout, stderr } = await run('route.js', sailProgram(source))
    window.clearTimeout(slow)
    if (!current()) return
    const { legs, problem } = readSailCalls(stdout)
    const voyage = plotVoyage(legs)
    setReport({ tone: 'idle', title: 'Running your code…', detail: legs.length ? `${legs.length} ${legs.length === 1 ? 'command' : 'commands'} for the boat.` : ' ' })
    await chartRef.current?.sail(voyage.course)
    if (!current()) return
    setBusy(false)
    const failure = problem ?? (stderr ? explainSailError(stderr) : null)
    setReported(source)
    setReport(failure ? { tone: 'error', title: 'The code stopped.', detail: failure, restart: true } : reportVoyage(source, legs, voyage))
  }

  const fix = reported === source ? report.fix : null
  // Only a program that ran to the end as it stands now is worth taking along.
  const arrived = report.tone === 'arrived' && !busy && reported === source
  const applyFix = () => {
    if (!fix) return
    setSource(`${source.slice(0, fix.start)}${fix.to}${source.slice(fix.end)}`)
    setReport({ tone: 'idle', title: `Changed ${fix.from} to ${fix.to}.`, detail: 'Press Run again.' })
  }

  const startAgain = () => {
    setSource(FIRST_PROGRAM.trimEnd())
    setReport({ tone: 'idle', title: 'Back to the first program.', detail: 'Press Run, or tap a number to change it.' })
  }

  const numbers = useMemo(() => sailNumbers(source), [source])
  const dial = picked === null ? undefined : numbers[picked]
  const turnDial = (miles: number) => {
    if (!dial) return
    setSource(`${source.slice(0, dial.start)}${Math.min(MOST_MILES, Math.max(0, miles))}${source.slice(dial.end)}`)
  }

  return (
    <div className="front-door">
      <header className="door-bar">
        <span className="door-brand"><img src="/icons/mark.png" alt="" width="36" height="36" />Hafa Code</span>
        <div className="door-bar-actions">
          <button className="door-quiet" type="button" onClick={onLeave}>{returning ? 'Back to my code' : 'Open editor'}</button>
          {!returning && account}
        </div>
      </header>

      <section className="welcome-hero" aria-labelledby="welcome-title">
        <div className="door-chart"><GuamChart ref={chartRef} /></div>
        <h1 id="welcome-title">Write code.<br />Watch it go.</h1>
        <div className={`door-program ${REPLAY_MASK_OUTPUT_CLASSES}`}>
          <CodeField
            id="door-code"
            label="Your first program"
            value={source}
            language="javascript"
            onChange={setSource}
            onRun={() => { void runProgram() }}
            numbers={numbers.map(({ start, end, value, direction }) => ({ start, end, label: `Change ${value} miles ${direction}` }))}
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
            {report.restart && <button className="door-fix" type="button" onClick={startAgain}>Start again</button>}
            {arrived && (
              <button className="door-fix" type="button" onClick={() => onOpenProject({ title: 'Sail Guam', kind: 'web', files: sailProjectFiles(`${source.trimEnd()}\n`), entryPath: 'index.html', openPath: 'route.js' })}>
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
            const { lines, language } = starterSample(kind)
            const { label } = projectKindDefinition(kind)
            return (
              <li key={kind}>
                <button type="button" aria-label={`Open a new ${label} project`} onClick={() => onNewProject(kind)}>
                  <span className="door-language-name">{label} <ArrowRight size={18} aria-hidden="true" /></span>
                  <code>{lines.map((line, index) => <span key={index}><TintedCode source={line || ' '} language={language} /></span>)}</code>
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
          <button className="door-second" type="button" onClick={() => onOpenProject({ title: 'Fix the total', kind: 'python', files: [{ path: 'main.py', language: 'python', content: BUG_SOURCE }], entryPath: 'main.py', openPath: 'main.py' })}>Fix this one yourself</button>
        </div>
        <div className="door-coach-demo">
          <pre className="door-bug"><code>{BUG_SOURCE.trimEnd().split('\n').map((line, index) => (
            <span key={line} data-bug={index === 1 || undefined}><i aria-hidden="true">{index + 1}</i><TintedCode source={line} language="python" /></span>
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
        <p>Your work stays in this browser until you sign in or share it.</p>
        <nav aria-label="About and support">
          <a href="https://github.com/Shimizu-Technology/hafa-code" target="_blank" rel="noreferrer">Open source on GitHub</a>
          <a href="https://cheerpj.com/" target="_blank" rel="noreferrer">Java powered by CheerpJ</a>
          <a href="/licenses/java/" target="_blank" rel="noreferrer">Java licenses</a>
          <a href="mailto:support@shimizu-technology.com">support@shimizu-technology.com</a>
        </nav>
      </footer>
    </div>
  )
}
