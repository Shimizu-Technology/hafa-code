import { ArrowRight, BookOpen, Dumbbell, Globe, Play, Plus } from 'lucide-react'
import { PROJECT_KINDS, projectKindDefinition, type ProjectFile, type ProjectKind, type SavedProject } from '../lib/codeRunner'
import { formatCheckpointTime } from '../lib/workspace'
import { TintedCode } from './CodeField'
import { LabDestinationLinks } from './LabDestinationLinks'

type MobileHomeProps = {
  file: ProjectFile
  project: SavedProject
  onContinue: () => void
  onNewProject: (kind: ProjectKind) => void
  onOpenGuide: () => void
  onOpenPractice: () => void
  onRun: () => void
}

const PREVIEW_LINES = 7

/** The phone's Home tab: the learner's own code first, then what else they can do. */
export function MobileHome({ file, project, onContinue, onNewProject, onOpenGuide, onOpenPractice, onRun }: MobileHomeProps) {
  const definition = projectKindDefinition(project.kind)
  const isWeb = project.kind === 'web'
  const lines = file.content.split('\n').slice(0, PREVIEW_LINES)
  return (
    <section className="mobile-home-panel panel" aria-labelledby="mobile-home-title">
      <h2 id="mobile-home-title">Pick up where you left off</h2>
      <button className="mobile-home-resume" type="button" aria-label={`Continue coding ${project.title || 'your project'}`} onClick={onContinue}>
        <span className="mobile-home-resume-title">{project.title || 'Untitled Project'}</span>
        <small>{file.path} · {formatCheckpointTime(project.updatedAt)}</small>
        <code className="ph-no-capture">
          {lines.map((line, index) => (
            <span key={index}><i>{index + 1}</i><TintedCode source={line || ' '} language={file.language} /></span>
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
    </section>
  )
}
