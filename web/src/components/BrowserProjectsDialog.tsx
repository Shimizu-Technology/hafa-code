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
  const one = projects.length === 1
  const all = () => new Set(projects.map(({ id }) => id))
  // Several may be the work of several students, so the quick answer takes none of them along.
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => one ? all() : new Set())
  const dialogRef = useModalFocus<HTMLElement>(true, onLeave)
  const toggle = (id: string) => setChosen((current) => {
    const next = new Set(current)
    if (!next.delete(id)) next.add(id)
    return next
  })
  const them = one ? 'it' : 'them'

  return (
    <div className="modal-backdrop" role="presentation">
      <section ref={dialogRef} tabIndex={-1} className="modal-sheet copy-project-sheet" role="dialog" aria-modal="true" aria-labelledby="browser-projects-title" aria-describedby="browser-projects-help">
        <div className="modal-header">
          <div><p className="eyebrow">On this computer</p><h2 id="browser-projects-title">{one ? 'Is this project yours?' : 'Are these projects yours?'}</h2></div>
          <button className="ghost icon-button" type="button" aria-label="Close" onClick={onLeave}><X size={18} /></button>
        </div>
        <p id="browser-projects-help" className="helper-text">{one ? 'It was' : 'They were'} made here without signing in. Add only your own work. {one ? 'If you leave it, it' : 'The rest'} stays on this computer.</p>
        {!one && <div className="copy-destination-head"><span aria-hidden="true">Projects</span><button className="ghost" type="button" onClick={() => setChosen(all())}>Choose all</button></div>}
        <fieldset className="copy-destination-list">
          <legend className={one ? undefined : 'sr-only'}>{one ? 'Project' : 'Projects'}</legend>
          {projects.map((project) => (
            <label key={project.id} className={chosen.has(project.id) ? 'copy-destination active' : 'copy-destination'}>
              <input type="checkbox" checked={chosen.has(project.id)} onChange={() => toggle(project.id)} />
              <span><strong>{project.title}</strong><small>{projectKindDefinition(project.kind).shortLabel} · changed {new Date(project.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small></span>
            </label>
          ))}
        </fieldset>
        <div className="confirm-actions">
          <button className="secondary" type="button" onClick={onLeave}>Leave {them} here</button>
          <button className="primary" type="button" disabled={chosen.size === 0} onClick={() => onAdd(chosen)}>Add to my account</button>
        </div>
      </section>
    </div>
  )
}
