import type { CaptureResult } from 'posthog-js'

type PostHogClient = typeof import('posthog-js').default

const PLACEHOLDER_KEYS = new Set(['', 'YOUR_POSTHOG_KEY', 'phc_xxxxxxxxxxxxx'])
const POSTHOG_KEY = (import.meta.env.VITE_PUBLIC_POSTHOG_KEY as string | undefined)?.trim()
const POSTHOG_HOST =
  (import.meta.env.VITE_PUBLIC_POSTHOG_HOST as string | undefined)?.trim() ||
  'https://us.i.posthog.com'
const ENABLE_IN_DEV = import.meta.env.VITE_ENABLE_ANALYTICS_IN_DEV === 'true'

export const isAnalyticsEnabled =
  Boolean(POSTHOG_KEY && !PLACEHOLDER_KEYS.has(POSTHOG_KEY)) &&
  (import.meta.env.PROD || ENABLE_IN_DEV)

/** What stays in a page's address. Everything else in the query, and all after `#`, is left out. */
const SENT_PARAMS = new Set(['about', 'lang', 'utm_campaign', 'utm_content', 'utm_medium', 'utm_source', 'utm_term'])
const NESTED_URL_KEYS = /^(href|url|name)$|pathname$/
/** A Get a hint hand-off URL or fragment. The page never holds one; this is a backstop. */
const HINT_HANDOFF_PATTERN = /handoff=|\/hint-handoff/i
export const REDACTED_HINT_HANDOFF = '[REDACTED]'

/**
 * The one switch for session replay. Page views and clicks are counted either way.
 * public/privacy/index.html says what we send, so change "How we count visits" there first.
 */
const RECORD_SESSIONS = false
/** The only events that are sent. A click says which kind of element it was on, and nothing about it. */
const SENT_EVENTS = new Set(['$autocapture', '$pageleave', '$pageview', ...(RECORD_SESSIONS ? ['$snapshot'] : [])])
/**
 * Replay hides all text: the pages show the names of students and their projects, and teacher feedback.
 * Attributes can hold the same, so replay keeps only those that lay out the page and draw icons, and stars out the rest.
 * e2e/analytics.spec.ts reads what is really sent.
 */
export const REPLAY_MASK_TEXT_SELECTOR = '*'
const REPLAY_ATTRIBUTES = new Set([
  'class', 'style', '_csstext', 'type', 'rel', 'media', 'width', 'height',
  'viewbox', 'd', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'transform', 'points',
  'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry',
])
/** A share link or an invitation opens for whoever has the code in its address. */
const LINK_CODES = /\/(shares|invitations)\/[^/]+/

/**
 * Shared privacy markers for containers that display learner run output, errors,
 * tracebacks, query results, or fallback code previews.
 * `ph-mask-output` names them, and `ph-no-capture` is PostHog's built-in class that excludes elements from autocapture
 * (`$elements_chain`) and blocks them in session replay.
 */
export const REPLAY_MASK_OUTPUT_CLASS = 'ph-mask-output'
export const POSTHOG_NO_CAPTURE_CLASS = 'ph-no-capture'
export const REPLAY_MASK_OUTPUT_CLASSES = `${REPLAY_MASK_OUTPUT_CLASS} ${POSTHOG_NO_CAPTURE_CLASS}`

export function sanitizeAnalyticsUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, 'https://app.invalid')
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (!SENT_PARAMS.has(key.toLowerCase())) parsed.searchParams.delete(key)
    }
    // Strip fragments because classroom invitation links carry #invite=TOKEN.
    parsed.hash = ''
    parsed.pathname = parsed.pathname.replace(LINK_CODES, '/$1/[REDACTED]')
    return parsed.origin === 'https://app.invalid'
      ? `${parsed.pathname}${parsed.search}`
      : parsed.toString()
  } catch {
    return rawUrl.split(/[?#]/)[0].replace(LINK_CODES, '/$1/[REDACTED]')
  }
}

/** Dates, Maps and other class instances have no own data to walk; they pass through as they are. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Cleans every address in an event, however deep it sits. */
function sanitizeValue(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    if (HINT_HANDOFF_PATTERN.test(value)) return REDACTED_HINT_HANDOFF
    return /^https?:\/\//i.test(value) || (value.startsWith('/') && NESTED_URL_KEYS.test(key)) ? sanitizeAnalyticsUrl(value) : value
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item))
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {}
    for (const [childKey, child] of Object.entries(value)) copy[childKey] = sanitizeValue(child, childKey)
    return copy
  }
  return value
}

export function sanitizeAnalyticsEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event || !SENT_EVENTS.has(event.event)) return null
  return sanitizeValue(event) as CaptureResult
}

export function maskReplayNetworkRequest<T extends { name?: string }>(request: T): T {
  if (!request?.name) return request
  return {
    ...request,
    name: sanitizeAnalyticsUrl(request.name),
  }
}

let posthogPromise: Promise<PostHogClient | null> | null = null
let initialized = false

export function loadPostHog(): Promise<PostHogClient | null> {
  if (!isAnalyticsEnabled || !POSTHOG_KEY || typeof window === 'undefined') {
    return Promise.resolve(null)
  }
  posthogPromise ||= import('posthog-js')
    .then(({ default: posthog }) => {
      if (!initialized) {
        posthog.init(POSTHOG_KEY, {
          api_host: POSTHOG_HOST,
          person_profiles: 'identified_only',
          capture_pageview: 'history_change',
          capture_pageleave: true,
          autocapture: true,
          mask_all_element_attributes: true,
          mask_all_text: true,
          mask_personal_data_properties: true,
          disable_capture_url_hashes: true,
          // PostHog's own settings page can switch these on for any option we leave out, so each one is off here.
          // Without recordings we don't ask for those settings at all; replay doesn't start without them.
          advanced_disable_flags: !RECORD_SESSIONS,
          advanced_disable_feature_flags: true,
          capture_dead_clicks: false,
          capture_exceptions: false,
          capture_heatmaps: false,
          capture_performance: false,
          disable_conversations: true,
          disable_product_tours: true,
          disable_surveys: true,
          disable_web_experiments: true,
          enable_recording_console_log: false,
          // PostHog's side can switch console logs on even when they are off here, so every line is dropped too.
          logs: { captureConsoleLogs: false, beforeSend: () => null },
          opt_in_site_apps: false,
          rageclick: false,
          disable_session_recording: !RECORD_SESSIONS,
          session_recording: {
            maskAllInputs: true,
            maskTextSelector: REPLAY_MASK_TEXT_SELECTOR,
            maskAttributeFn: (name, value) => REPLAY_ATTRIBUTES.has(name.toLowerCase()) || /^rr_(?!dataurl|src$)/i.test(name) ? value : '*'.repeat(value.length),
            captureCanvas: { recordCanvas: false },
            recordHeaders: false,
            recordBody: false,
            maskCapturedNetworkRequestFn: maskReplayNetworkRequest,
          },
          before_send: sanitizeAnalyticsEvent,
        })
        initialized = true
      }
      return posthog
    })
    .catch(() => {
      posthogPromise = null
      return null
    })
  return posthogPromise
}

export function initAnalytics() {
  if (!isAnalyticsEnabled || typeof window === 'undefined') return
  // Defer analytics loading until after load + idle so it never competes with editor startup.
  const start = () => {
    if ('requestIdleCallback' in window) {
      window.requestIdleCallback(() => {
        void loadPostHog()
      }, { timeout: 3000 })
    } else {
      globalThis.setTimeout(() => {
        void loadPostHog()
      }, 1500)
    }
  }
  if (document.readyState === 'complete') start()
  else window.addEventListener('load', start, { once: true })
}
