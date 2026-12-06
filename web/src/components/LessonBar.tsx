import { ArrowLeft, Check, ClipboardCopy, Lightbulb } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { LessonReturn } from '../lib/starterLinks'

type LessonBarProps = {
  lesson: LessonReturn
  /** Copies the project's code; resolves false when the clipboard is blocked. */
  onCopyForLearn: (opener: HTMLButtonElement) => Promise<boolean>
  /** Shown only when the lesson link allows the hint helper. Builds and opens the hand-off at the tap. */
  onGetHint?: () => void
}

const COPIED_RESET_MS = 2_000

/**
 * Shown above the code when the project came from a CSG Learn lesson link:
 * a quiet school badge, the lesson name, "Copy code for Learn", "Back to your lesson", and,
 * when the lesson allows it, "Get a hint". Run stays the only primary action in the workspace.
 */
export function LessonBar({ lesson, onCopyForLearn, onGetHint }: LessonBarProps) {
  const [copied, setCopied] = useState(false)
  const resetTimerRef = useRef<number | null>(null)

  useEffect(() => () => {
    if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current)
  }, [])

  const copy = async (opener: HTMLButtonElement) => {
    const ok = await onCopyForLearn(opener)
    if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current)
    setCopied(ok)
    if (ok) resetTimerRef.current = window.setTimeout(() => setCopied(false), COPIED_RESET_MS)
  }

  const lessonName = lesson.label ?? 'Your lesson'

  return (
    <section className={onGetHint ? 'lesson-bar has-hint' : 'lesson-bar'} aria-label="Lesson">
      <a className="lesson-back" href={lesson.url} title={`Back to ${lessonName}`}>
        <ArrowLeft size={16} aria-hidden="true" />
        <span className="lesson-label-long">Back to your lesson</span>
        <span className="lesson-label-short">Lesson</span>
      </a>
      <p className="lesson-context">
        <span className="school-badge">Code School of Guam</span>
        <span className="lesson-name" title={lessonName}>{lessonName}</span>
      </p>
      <div className="lesson-submit">
        {onGetHint && (
          <button className="secondary lesson-get-hint" type="button" onClick={onGetHint}>
            <Lightbulb size={16} aria-hidden="true" />
            <span>Get a hint</span>
          </button>
        )}
        <small className="lesson-hint" id="lesson-copy-hint">Paste it into the lesson’s submission box.</small>
        <button className="secondary lesson-copy" type="button" onClick={(event) => { event.currentTarget.focus(); void copy(event.currentTarget) }} aria-describedby="lesson-copy-hint">
          {copied ? <Check size={16} aria-hidden="true" /> : <ClipboardCopy size={16} aria-hidden="true" />}
          {copied
            ? <span>Copied</span>
            : <><span className="lesson-label-long">Copy code for Learn</span><span className="lesson-label-short">Copy for Learn</span></>}
        </button>
      </div>
    </section>
  )
}
