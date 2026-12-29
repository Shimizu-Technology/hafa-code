import { useMediaQuery } from './useMediaQuery'

/** The same condition as the phone shell in App.css: an upright phone, or one turned sideways. */
const PHONE_LAYOUT_QUERY = '(max-width: 640px), (max-height: 500px) and (max-width: 950px) and (orientation: landscape)'

export function usePhoneLayout() {
  return useMediaQuery(PHONE_LAYOUT_QUERY)
}
