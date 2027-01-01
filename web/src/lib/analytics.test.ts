import { afterEach, describe, expect, it, vi } from 'vitest'

const initMock = vi.fn()

vi.mock('posthog-js', () => ({
  default: {
    init: initMock,
  },
}))

describe('Håfa Code analytics', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
    initMock.mockClear()
  })

  it('keeps only the listed query params and strips fragments', async () => {
    const { sanitizeAnalyticsUrl } = await import('./analytics.ts')

    expect(
      sanitizeAnalyticsUrl('https://code.shimizu-technology.com/?email=learner@example.test&lang=python#invite=SECRET_TOKEN'),
    ).toBe('https://code.shimizu-technology.com/?lang=python')

    expect(sanitizeAnalyticsUrl('/?share=abc&invite=abc&project=abc&__clerk_ticket=abc&about&utm_source=class#invite=tok')).toBe('/?about=&utm_source=class')

    expect(sanitizeAnalyticsUrl('https://hafa-code.onrender.com/api/v1/shares/SECRET_TOKEN')).toBe('https://hafa-code.onrender.com/api/v1/shares/[REDACTED]')
    expect(sanitizeAnalyticsUrl('/api/v1/invitations/SECRET_TOKEN/accept')).toBe('/api/v1/invitations/[REDACTED]/accept')

    expect(sanitizeAnalyticsUrl('http://[::1')).toBe('http://[::1')
    expect(sanitizeAnalyticsUrl('http://[::1/api/v1/shares/SECRET_TOKEN?email=a#invite=tok')).toBe('http://[::1/api/v1/shares/[REDACTED]')
  })

  it('cleans the paths that PostHog sends next to the addresses', async () => {
    const { sanitizeAnalyticsEvent } = await import('./analytics.ts')
    const paths = ['$pathname', '$prev_pageview_pathname', '$session_entry_pathname', '$initial_pathname']
    const sent = sanitizeAnalyticsEvent({ uuid: '1', event: '$pageview', properties: Object.fromEntries(paths.map((key) => [key, '/invitations/SECRET_TOKEN'])) })
    expect(sent?.properties).toEqual(Object.fromEntries(paths.map((key) => [key, '/invitations/[REDACTED]'])))
  })

  it('cleans addresses at the top of an event and deep inside it, and in network requests', async () => {
    const { maskReplayNetworkRequest, sanitizeAnalyticsEvent } = await import('./analytics.ts')

    expect(sanitizeAnalyticsEvent(null)).toBeNull()

    const sanitized = sanitizeAnalyticsEvent({
      uuid: '1',
      event: '$pageview',
      properties: {
        $current_url: 'https://code.shimizu-technology.com/?email=learner@example.test#invite=tok',
        $referrer: 'https://code.shimizu-technology.com/?token=secret',
        $initial_current_url: 'https://code.shimizu-technology.com/?jwt=1',
        $initial_referrer: 'https://code.shimizu-technology.com/?code=2',
        $session_entry_url: 'https://code.shimizu-technology.com/?state=3',
        $session_entry_referrer: 'https://code.shimizu-technology.com/?key=4',
        lang: 'python',
        $snapshot_data: [
          {
            type: 4,
            data: { href: 'https://code.shimizu-technology.com/?email=learner@example.test#invite=tok' },
          },
        ],
      },
    })

    expect(sanitized?.properties.$current_url).toBe('https://code.shimizu-technology.com/')
    expect(sanitized?.properties.lang).toBe('python')
    expect(sanitized?.properties.$snapshot_data).toEqual([
      {
        type: 4,
        data: { href: 'https://code.shimizu-technology.com/' },
      },
    ])

    expect(
      maskReplayNetworkRequest({
        name: 'https://code.shimizu-technology.com/?email=learner@example.test#invite=tok',
      }),
    ).toEqual({
      name: 'https://code.shimizu-technology.com/',
    })
  })

  it('sends page views and clicks, and drops recordings and every other event', async () => {
    const { sanitizeAnalyticsEvent } = await import('./analytics.ts')
    const kept = (event: string) => sanitizeAnalyticsEvent({ uuid: '1', event, properties: {} }) !== null
    expect(['$pageview', '$pageleave', '$autocapture'].map(kept)).toEqual([true, true, true])
    expect(['$snapshot', '$web_vitals', '$$heatmap', '$dead_click', '$rageclick', '$exception', 'survey shown', 'anything new'].some(kept)).toBe(false)
  })

  it('redacts hand-off addresses in captured events and keeps Dates and other non-plain objects as they are', async () => {
    const { REDACTED_HINT_HANDOFF, sanitizeAnalyticsEvent } = await import('./analytics.ts')
    const when = new Date('2026-12-06T10:15:00.000Z')
    const tags = new Set(['a'])
    const sanitized = sanitizeAnalyticsEvent({
      uuid: 'u',
      event: '$pageview',
      properties: {
        when,
        tags,
        nested: { when, links: ['https://learn.codeschoolofguam.com/hint-handoff?lesson=1&block=2#handoff=abc', 'fine'] },
      },
      timestamp: when,
    } as unknown as Parameters<typeof sanitizeAnalyticsEvent>[0])
    expect(sanitized?.properties.when).toBe(when)
    expect(sanitized?.properties.tags).toBe(tags)
    expect(sanitized?.properties.nested.when).toBe(when)
    expect(sanitized?.properties.nested.links).toEqual([REDACTED_HINT_HANDOFF, 'fine'])
  })

  it('initializes PostHog once in production with a valid key and reuses the promise', async () => {
    vi.stubEnv('VITE_PUBLIC_POSTHOG_KEY', 'phc_valid_key')
    vi.stubEnv('PROD', true)

    const { loadPostHog, isAnalyticsEnabled, REPLAY_MASK_TEXT_SELECTOR, REPLAY_MASK_OUTPUT_CLASS, POSTHOG_NO_CAPTURE_CLASS } = await import('./analytics.ts')
    expect(isAnalyticsEnabled).toBe(true)

    const p1 = loadPostHog()
    const p2 = loadPostHog()
    expect(p1).toBe(p2)
    await p1

    expect(initMock).toHaveBeenCalledTimes(1)
    expect(initMock).toHaveBeenCalledWith(
      'phc_valid_key',
      expect.objectContaining({
        disable_session_recording: true,
        advanced_disable_flags: true,
        session_recording: expect.objectContaining({
          maskAllInputs: true,
          maskTextSelector: REPLAY_MASK_TEXT_SELECTOR,
          recordBody: false,
          recordHeaders: false,
        }),
        enable_recording_console_log: false,
        mask_all_text: true,
        mask_all_element_attributes: true,
      }),
    )

    expect(POSTHOG_NO_CAPTURE_CLASS).toBe('ph-no-capture')

    const editorEl = document.createElement('div')
    editorEl.className = 'monaco-editor'
    const outputEl = document.createElement('div')
    outputEl.className = `terminal ${REPLAY_MASK_OUTPUT_CLASS} ${POSTHOG_NO_CAPTURE_CLASS}`
    expect(editorEl.matches(REPLAY_MASK_TEXT_SELECTOR)).toBe(true)
    expect(outputEl.matches(REPLAY_MASK_TEXT_SELECTOR)).toBe(true)
  })

  it('records no names: not in the text on the page, and not in what buttons are called', async () => {
    vi.stubEnv('VITE_PUBLIC_POSTHOG_KEY', 'phc_valid_key')
    vi.stubEnv('PROD', true)

    const { loadPostHog, REPLAY_MASK_TEXT_SELECTOR } = await import('./analytics.ts')
    await loadPostHog()

    const student = document.createElement('option')
    expect(student.matches(REPLAY_MASK_TEXT_SELECTOR)).toBe(true)
    const { maskAttributeFn } = initMock.mock.calls[0][1].session_recording
    expect(maskAttributeFn('aria-label', 'Role for Demo Student')).toBe('*********************')
    expect(maskAttributeFn('data-anything-new', 'Demo Student')).toBe('************')
    expect(maskAttributeFn('rr_src', '/a?b')).toBe('****')
    expect(maskAttributeFn('rr_width', '20px')).toBe('20px')
    expect(maskAttributeFn('class', 'project-card active')).toBe('project-card active')
    expect(maskAttributeFn('viewBox', '0 0 24 24')).toBe('0 0 24 24')
  })

  it('skips loading when key is missing, placeholder, or in dev without opt-in', async () => {
    vi.stubEnv('VITE_PUBLIC_POSTHOG_KEY', 'YOUR_POSTHOG_KEY')
    vi.stubEnv('PROD', true)
    const mod1 = await import('./analytics.ts')
    expect(await mod1.loadPostHog()).toBeNull()
    expect(initMock).not.toHaveBeenCalled()

    vi.resetModules()
    vi.stubEnv('VITE_PUBLIC_POSTHOG_KEY', 'phc_valid_key')
    vi.stubEnv('PROD', false)
    vi.stubEnv('VITE_ENABLE_ANALYTICS_IN_DEV', 'false')
    const mod2 = await import('./analytics.ts')
    expect(await mod2.loadPostHog()).toBeNull()
    expect(initMock).not.toHaveBeenCalled()
  })
})
