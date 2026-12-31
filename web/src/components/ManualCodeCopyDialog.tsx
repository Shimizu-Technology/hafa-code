import { useRef } from 'react'
import { useModalFocus } from '../hooks/useModalFocus'
import { REPLAY_MASK_OUTPUT_CLASSES } from '../lib/analytics'

/** Plain text stays selectable when an in-app browser denies clipboard access. */
export function ManualCodeCopyDialog({ text, returnFocusTo, onClose }: { text: string; returnFocusTo: HTMLElement; onClose: () => void }) {
  const dialogRef = useModalFocus<HTMLElement>(true, onClose, returnFocusTo)
  const textRef = useRef<HTMLTextAreaElement>(null)
  const selectCode = () => {
    const textarea = textRef.current
    if (!textarea) return
    textarea.focus()
    textarea.select()
    textarea.setSelectionRange(0, textarea.value.length)
  }

  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <section ref={dialogRef} className="modal-sheet manual-code-copy" role="dialog" aria-modal="true" aria-labelledby="manual-copy-title" tabIndex={-1} onClick={(event) => event.stopPropagation()}>
        <h2 id="manual-copy-title">Copy your code</h2>
        <p id="manual-copy-help">This browser blocked automatic copying. Select all code below, then use your device’s Copy command. Paste it into Learn or your GitHub file.</p>
        <textarea ref={textRef} className={REPLAY_MASK_OUTPUT_CLASSES} aria-label="Code to copy" aria-describedby="manual-copy-help" readOnly value={text} spellCheck={false} />
        <div className="workspace-transfer-actions">
          <button className="secondary" type="button" data-modal-initial-focus onClick={selectCode}>Select all code</button>
          <button className="secondary" type="button" onClick={onClose}>Done</button>
        </div>
      </section>
    </div>
  )
}
