import { useState } from 'react'
import { X } from 'lucide-react'
import { useModalFocus } from '../hooks/useModalFocus'
import { projectKindDefinition, type SavedProject } from '../lib/codeRunner'

type BrowserProjectsDialogProps = {
  projects: readonly SavedProject[]
  onAdd: (ids: ReadonlySet<string>) => void
  /** Closing the question is the same answer. */
  onLeave: () => void
}

/** Asked once after signing in: whose are the projects that were made here with nobody signed in? */
export function BrowserProjectsDialog({ projects, onAdd, onLeave }: BrowserProjectsDialogProps) {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(projects.map(({ id }) => id)))
  const dialogRef = useModalFocus<HTMLElement>(true, onLeave)
  const toggle = (id: string) => setChosen((current) => {
    const next = new Set(current)
    if (!next.delete(id)) next.add(id)
    return next
  })
  const one = projects.length === 1

  return (
    <div className="modal-backdrop" role="presentation" onClick={onLeave}>
      <section ref={dialogRef} tabIndex={-1} className="modal-sheet browser-projects-sheet" role="dialog" aria-modal="true" aria-labelledby="browser-projects-title" onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <div>
            <p className="eyebrow">On this computer</p>
            <h2 id="browser-projects-title">{one ? 'Is this project yours?' : 'Are these projects yours?'}</h2>
          </div>
          <button className="ghost icon-button" type="button" aria-label="Close and leave them here" onClick={onLeave}><X size={18} /></button>
        </div>
        <p className="helper-text">{one ? 'It was' : 'They were'} made here without signing in. Add only your own. The rest stays on this computer.</p>
        <ul className="browser-projects-list">
          {projects.map((project) => (
            <li key={project.id}>
              <label>
                <input type="checkbox" checked={chosen.has(project.id)} onChange={() => toggle(project.id)} />
                <span>{project.title}</span>
                <small>{projectKindDefinition(project.kind).shortLabel}</small>
              </label>
            </li>
          ))}
        </ul>
        <div className="modal-actions">
          <button className="secondary" type="button" onClick={onLeave}>Leave {one ? 'it' : 'them'} here</button>
          <button className="primary" type="button" disabled={chosen.size === 0} onClick={() => onAdd(chosen)}>Add to my account</button>
        </div>
      </section>
    </div>
  )
}
