import type { ReactNode } from 'react'
import { ArrowRight, BookOpen, Dumbbell, Globe, Play, Plus } from 'lucide-react'
import { PROJECT_KINDS, projectKindDefinition, type ProjectFile, type ProjectKind, type SavedProject } from '../lib/codeRunner'
import { REPLAY_MASK_OUTPUT_CLASSES } from '../lib/analytics'
import { usePhoneLayout } from '../hooks/usePhoneLayout'
import { formatCheckpointTime } from '../lib/workspace'
import { TintedCode } from './CodeField'
import { LabDestinationLinks } from './LabDestinationLinks'

type MobileHomeProps = {
  /** Sign in, for someone whose work is only in this browser. */
  account?: ReactNode
  /** Where their work is meanwhile. */
  note: string
  /** The Home tab is the one open. */
  active: boolean
  file: ProjectFile
  project: SavedProject
  onContinue: () => void
  onNewProject: (kind: ProjectKind) => void
  onOpenGuide: () => void
  onOpenPractice: () => void
  onRun: () => void
}

const PREVIEW_LINES = 7
/** More than a phone shows across; the rest of a very long line isn't worth coloring. */
const PREVIEW_COLUMNS = 200

/** The phone's Home tab: the learner's own code first, then what else they can do. */
export function MobileHome({ account, note, active, file, project, onContinue, onNewProject, onOpenGuide, onOpenPractice, onRun }: MobileHomeProps) {
  const definition = projectKindDefinition(project.kind)
  const isWeb = project.kind === 'web'
  // The panel stays in the page on every layout; the code is only copied into it where it shows.
  const showing = usePhoneLayout() && active
  const lines = showing ? file.content.split('\n', PREVIEW_LINES) : []
  return (
    <section className="mobile-home-panel panel" aria-labelledby="mobile-home-title">
      <h2 id="mobile-home-title">Pick up where you left off</h2>
      <button className="mobile-home-resume" type="button" aria-label={`Continue coding ${project.title || 'your project'}`} onClick={onContinue}>
        <span className="mobile-home-resume-title">{project.title || 'Untitled Project'}</span>
        <small>{file.path} · {formatCheckpointTime(project.updatedAt)}</small>
        <code className={REPLAY_MASK_OUTPUT_CLASSES}>
          {lines.map((line, index) => (
            <span key={index}><i>{index + 1}</i><TintedCode source={line.slice(0, PREVIEW_COLUMNS) || ' '} language={file.language} /></span>
          ))}
        </code>
        <strong>Continue coding <ArrowRight size={18} aria-hidden="true" /></strong>
      </button>
      <div className="mobile-home-actions">
        <button className="primary" type="button" onClick={onRun}>
          {isWeb ? <Globe size={18} aria-hidden="true" /> : <Play size={18} aria-hidden="true" />} {isWeb ? 'Open preview' : 'Run project'}
        </button>
        <button type="button" onClick={onOpenGuide}><BookOpen size={18} aria-hidden="true" /> {definition.shortLabel} guide</button>
        <button type="button" onClick={onOpenPractice}><Dumbbell size={18} aria-hidden="true" /> Practice</button>
      </div>
      <div className="mobile-home-create" role="group" aria-label="Create new project">
        <h3>New project</h3>
        <div>
          {PROJECT_KINDS.map((kind) => (
            <button key={kind} className="compact" type="button" onClick={() => onNewProject(kind)}>
              <Plus size={14} aria-hidden="true" /> {projectKindDefinition(kind).shortLabel}
            </button>
          ))}
          <LabDestinationLinks className="compact" />
        </div>
      </div>
      {showing && account && (
        <div className="mobile-home-account">
          <p>{note}</p>
          {account}
        </div>
      )}
    </section>
  )
}
