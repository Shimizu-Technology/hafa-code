import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import posthog, { type CaptureResult } from 'posthog-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LessonBar } from './LessonBar'
import { REDACTED_HINT_HANDOFF, sanitizeAnalyticsEvent } from '../lib/analytics'
import { buildHintHandoffUrl, openHintHandoff, parseHintTarget } from '../lib/hintHandoff'

const LESSON = { url: 'https://learn.codeschoolofguam.com/lessons/42?cohort_id=7#block-9', label: 'Expense summary' }
const CANARY = 'CANARY-CODE-5d1e'

describe('Get a hint in the lesson bar', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('stays hidden without the hint handler', () => {
    render(<LessonBar lesson={LESSON} onCopyForLearn={async () => true} />)
    expect(screen.queryByRole('button', { name: 'Get a hint' })).toBeNull()
    expect(document.querySelector('.lesson-bar.has-hint')).toBeNull()
  })

  it('gives PostHog autocapture nothing from the hand-off', async () => {
    // Real PostHog with autocapture on, as in production; events stop in before_send instead of being sent.
    // The raw events are checked, before the analytics cleaner's backstop could hide a leak.
    const captured: CaptureResult[] = []
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {})
    posthog.init('phc_test_hint_handoff', {
      api_host: 'https://posthog.invalid',
      persistence: 'memory',
      autocapture: true,
      capture_pageview: false,
      disable_session_recording: true,
      before_send: (event) => {
        if (event) captured.push(structuredClone(event))
        return null
      },
    })
    // PostHog starts autocapture once its remote config arrives, which loads as a script that jsdom
    // never runs. Hand it the config a project with autocapture allowed returns.
    const autocapture = (posthog as unknown as { autocapture?: { onRemoteConfig: (response: unknown) => void } }).autocapture
    autocapture?.onRemoteConfig({ ok: true, config: { autocapture_opt_out: false } })
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const target = parseHintTarget(LESSON.url)!
    const onGetHint = () => {
      const { url } = buildHintHandoffUrl({ target, files: [{ path: 'main.py', content: `print("${CANARY}")` }], entryPath: 'main.py', run: null })
      openHintHandoff(url)
    }
    const user = userEvent.setup()
    render(<LessonBar lesson={LESSON} onCopyForLearn={async () => true} onGetHint={onGetHint} />)
    await user.click(screen.getByRole('button', { name: 'Get a hint' }))

    expect(open).toHaveBeenCalledOnce()
    const handoff = String(open.mock.calls[0][0])
    expect(handoff).toContain('#handoff=')
    expect(captured.filter((event) => event.event === '$autocapture').length).toBeGreaterThan(0)
    const serialized = JSON.stringify(captured)
    expect(serialized).toContain('Get a hint')
    expect(serialized).not.toMatch(/hint-handoff|handoff=/i)
    expect(serialized).not.toContain(new URL(handoff).hash.slice(1, 40))
    expect(serialized).not.toContain(CANARY)
  })

  it('redacts any hand-off address that reaches an analytics or replay field', () => {
    const handoff = 'https://learn.codeschoolofguam.com/hint-handoff?lesson=42&block=9#handoff=z.abc'
    const cleaned = sanitizeAnalyticsEvent({
      uuid: '1',
      event: '$autocapture',
      properties: {
        $el_text: handoff,
        $elements: [{ attr__href: handoff, $el_text: 'Get a hint' }],
        $snapshot_data: [{ type: 3, data: { attributes: { 'data-x': '#HANDOFF=z.abc' }, texts: [{ value: handoff }] } }],
      },
    })
    const serialized = JSON.stringify(cleaned)
    expect(serialized).not.toMatch(/handoff/i)
    expect(cleaned?.properties.$el_text).toBe(REDACTED_HINT_HANDOFF)
    expect(cleaned?.properties.$elements).toEqual([{ attr__href: REDACTED_HINT_HANDOFF, $el_text: 'Get a hint' }])
  })
})
