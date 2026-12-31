import { GraduationCap, X } from 'lucide-react'
import { useFullScreenSidecar, useOverlaySidecar } from '../hooks/useOverlaySidecar'

type LearningSidecarHeaderProps = {
  titleId: string
  title: string
  introduction?: string
  closeLabel: string
  onClose: () => void
  /** On a phone the code may be on another tab, so going back to it is more than closing. */
  onBackToCode: () => void
}

/** The top of the learning tools. On a phone they cover the code, so the button there says where it goes. */
export function LearningSidecarHeader({ titleId, title, introduction, closeLabel, onClose, onBackToCode }: LearningSidecarHeaderProps) {
  const coversCode = useFullScreenSidecar()
  const overCode = useOverlaySidecar()
  return (
    <header className="learning-sidecar-header">
      <div className="learning-sidecar-mark" aria-hidden="true"><GraduationCap size={21} /></div>
      <div>
        {!overCode && <p className="eyebrow">Stays beside your code</p>}
        <h2 id={titleId}>{title}</h2>
        {introduction && <p>{introduction}</p>}
      </div>
      {coversCode ? (
        <button className="secondary" type="button" onClick={onBackToCode} data-modal-initial-focus>Back to code</button>
      ) : (
        <button className="ghost icon-button" type="button" onClick={onClose} aria-label={closeLabel} data-modal-initial-focus><X size={19} aria-hidden="true" /></button>
      )}
    </header>
  )
}
