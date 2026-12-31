import { useEffect, useState } from 'react'

/** Below this width a side column would squeeze the editor under ~480px, so the Guide, Practice, and Coach open as a drawer over it. */
export const LEARNING_SIDECAR_OVERLAY_QUERY = '(max-width: 1179px)'

/** Below this width the learning column takes Output's place and Output moves under the code. An error must not do that by itself, so the Coach waits for "Fix this error". */
export const COACH_WAITS_QUERY = '(max-width: 1599px)'

/** The phone layouts in App.css, where the drawer fills the screen. */
const FULL_SCREEN_SIDECAR_QUERY = '(max-width: 640px), (max-height: 500px) and (max-width: 950px) and (orientation: landscape)'

function useMediaQuery(media: string) {
  const [matches, setMatches] = useState(() => (
    typeof window.matchMedia === 'function' && window.matchMedia(media).matches
  ))

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(media)
    const update = () => setMatches(query.matches)
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [media])

  return matches
}

export const useOverlaySidecar = () => useMediaQuery(LEARNING_SIDECAR_OVERLAY_QUERY)
export const useFullScreenSidecar = () => useMediaQuery(FULL_SCREEN_SIDECAR_QUERY)
