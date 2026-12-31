/* eslint-disable react-refresh/only-export-components, react-hooks/set-state-in-effect */
import { Component, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, setAuthTokenGetter, type CloudOrganization, type CloudUser } from '../lib/api'
import {
  currentClerkStartup,
  rememberSignedIn,
  rememberSignInIntent,
  type ClerkStartup,
} from '../lib/clerkSessionHint'
import { createLazyModule } from '../lib/lazyModule'
import { holdOptionalDownloadsUntil, runAfterEditor } from '../lib/startupScheduler'
import { accountOfOlderList } from '../lib/accountLists'
import { accountLeft, nobodyNoted, noteSignOut, openWorkspace, readLastAccount, rememberLastAccount, signOutMark, type WorkspaceAccount } from '../lib/workspaceAccount'
import { noteDeparture, passOnTyped } from '../lib/workspaceOpening'
import type { ClerkSnapshot } from './ClerkBridge'

/**
 * - `off`: no Clerk key; the app is a local-only playground.
 * - `signed-out`: Clerk has not been needed yet, or it loaded and nobody is signed in.
 * - `checking`: this browser probably has a session; Clerk is loading in the background.
 * - `opening`: the learner pressed Sign in and Clerk is downloading.
 * - `ready`: Clerk is loaded (signed in or out).
 * - `unavailable`: Clerk could not load, or could not reach its server (offline, blocked, or a bad key).
 */
export type CloudAuthStatus = 'off' | 'signed-out' | 'checking' | 'opening' | 'ready' | 'unavailable'

export interface CloudAuthControls {
  status: CloudAuthStatus
  /**
   * Clerk's own script failed after loading started. Clerk keeps that failed instance for
   * the page, so a retry reloads the page (projects autosave locally on every change).
   */
  retryReloadsPage: boolean
  openSignIn: () => void
  openSignUp: () => void
  /** Mounts Clerk's account menu; null until Clerk is loaded. */
  mountUserButton: ((node: HTMLDivElement) => () => void) | null
}

/**
 * Someone is signed in, but the server has not said whose account that is: it could not confirm their email
 * address, it failed, or it takes long. The page asks again by itself; `retry` asks now. After `signOut` no answer opens the account.
 */
export interface UnconfirmedSignIn {
  message: string
  signOutFailed?: boolean
  retry: () => Promise<void>
  signOut: () => Promise<void>
}

interface AuthContextType {
  /**
   * Whose workspace to show: the last account signed in here, until Clerk answers that nobody or someone
   * else is. Null is the browser's own. `isSignedIn` is true only for this account.
   */
  account: WorkspaceAccount | null
  isSignedIn: boolean
  isLoading: boolean
  user: CloudUser | null
  organizations: CloudOrganization[]
  syncSession: () => Promise<void>
  unconfirmed?: UnconfirmedSignIn | null
  cloudAuth: CloudAuthControls
}

const OFFLINE_CLOUD_AUTH: CloudAuthControls = {
  status: 'off',
  retryReloadsPage: false,
  openSignIn: () => {},
  openSignUp: () => {},
  mountUserButton: null,
}

const AuthContext = createContext<AuthContextType>({
  account: null,
  isSignedIn: false,
  isLoading: false,
  user: null,
  organizations: [],
  syncSession: async () => {},
  cloudAuth: OFFLINE_CLOUD_AUTH,
})

export function useAuthContext() {
  return useContext(AuthContext)
}

const NO_ORGANIZATIONS: CloudOrganization[] = []

const clerkBridge = createLazyModule(() => import('./ClerkBridge'))

/** Clerk renders beside the app, so an error inside it must never take the editor down with it. */
class ClerkErrorBoundary extends Component<{ children: ReactNode; onError: () => void }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: unknown) {
    console.error('Cloud sign-in stopped working:', error)
    this.props.onError()
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

/**
 * Optional downloads and the neutral "Checking your account" state wait for a returning
 * learner's sign-in, but never longer than this; after it the app shows Sign in.
 */
const SIGN_IN_HOLD_LIMIT_MS = 20_000

let startupPlan: { startup: ClerkStartup; settle: () => void } | null = null

/** The next try to learn from Rails whose account a sign-in is. */
const SESSION_RETRY_MS = 5_000
const NOT_OPENED = "We couldn't open your account right now. Try again in a moment."

/** The account whose workspace is shown, and the one way to change it. */
function useShownAccount(initial: () => WorkspaceAccount | null) {
  const [account, setAccount] = useState(initial)
  const shownRef = useRef(account)
  const [markOnArrival] = useState(() => account && signOutMark(account.id))
  /** `first`: nothing was known before. `noted` keeps what another tab has noted about who is signed in. */
  const show = useCallback((next: WorkspaceAccount | null, first = false, noted = false) => {
    const before = shownRef.current
    const left = before?.id === next?.id ? undefined : before?.id
    const mistaken = first && left !== undefined && markOnArrival !== null && signOutMark(left) === markOnArrival
    if (!noted) {
      if (left !== undefined) passOnTyped()
      if (left !== undefined && !mistaken) noteSignOut(left)
      rememberLastAccount(next, mistaken)
    }
    if (left === undefined && before?.person === next?.person) return
    if (left !== undefined) noteDeparture({ left, signedIn: (noted ? readLastAccount() : next)?.id ?? null, mistaken })
    shownRef.current = next
    setAccount(next)
  }, [markOnArrival])
  // Browser Back can bring this page back from memory after someone signed out or in elsewhere.
  useEffect(() => {
    const shown = (event: PageTransitionEvent) => {
      if (event.persisted && readLastAccount()?.id !== shownRef.current?.id) window.location.reload()
    }
    window.addEventListener('pageshow', shown)
    return () => window.removeEventListener('pageshow', shown)
  }, [])
  return { account, shownRef, show }
}

/** A browser that used an older version of the site has not noted whose list it holds. */
function lastAccountHere(expectingSession: boolean) {
  const last = readLastAccount()
  if (last || !expectingSession || nobodyNoted()) return last
  const id = accountOfOlderList()
  if (id === null) return null
  const account = { id, person: null }
  rememberLastAccount(account)
  return account
}

/** Decided once per page so StrictMode's double render cannot create a second hold. */
function clerkStartupPlan() {
  if (!startupPlan) {
    const startup = currentClerkStartup()
    let settle = () => {}
    if (startup !== 'on-demand') {
      holdOptionalDownloadsUntil(new Promise<void>((resolve) => {
        settle = resolve
        window.setTimeout(resolve, SIGN_IN_HOLD_LIMIT_MS)
      }))
    }
    startupPlan = { startup, settle }
  }
  return startupPlan
}

/** Test-only: forget the per-page startup decision. */
export function resetClerkStartupPlanForTests() {
  startupPlan = null
}

/**
 * Cloud sign-in without putting Clerk on the critical path. Clerk's code downloads
 * when the learner presses Sign in, or after the editor is ready when this browser
 * probably has a session. Until a likely session is confirmed, `isLoading` stays true
 * so the app shows a neutral state instead of flashing signed-out controls.
 */
export function CloudAuthProvider({ publishableKey, children }: { publishableKey: string; children: ReactNode }) {
  const [{ startup, settle }] = useState(clerkStartupPlan)
  const expectingSession = startup !== 'on-demand'
  const [requested, setRequested] = useState(startup === 'immediate')
  const [opening, setOpening] = useState(false)
  const [snapshot, setSnapshot] = useState<ClerkSnapshot | null>(null)
  const snapshotRef = useRef<ClerkSnapshot | null>(null)
  const pendingOpenRef = useRef<'sign-in' | 'sign-up' | null>(null)
  const { module: bridge, state: bridgeState, retry: retryBridge } = clerkBridge.useModule(requested)
  const { account, shownRef, show } = useShownAccount(() => lastAccountHere(expectingSession))
  const [user, setUser] = useState<CloudUser | null>(null)
  const [organizations, setOrganizations] = useState<CloudOrganization[]>([])
  const [unconfirmed, setUnconfirmed] = useState<UnconfirmedSignIn | null>(null)
  const answeredRef = useRef(false)
  const [firstAnswer, setFirstAnswer] = useState(false)
  const [bridgeCrashed, setBridgeCrashed] = useState(false)
  const clerkFailed = bridgeState === 'failed' || bridgeCrashed || Boolean(snapshot?.failed || snapshot?.unsure)
  const isLoaded = Boolean(snapshot?.isLoaded)
  const unsure = Boolean(snapshot?.unsure)
  // Set after a failed first attempt or a stalled one (SIGN_IN_HOLD_LIMIT_MS). The app has then
  // settled as signed out, and a retry from Sign in does not bring back the neutral state.
  const [gaveUpWaiting, setGaveUpWaiting] = useState(false)
  if (clerkFailed && !gaveUpWaiting) setGaveUpWaiting(true)
  const person = isLoaded && snapshot?.isSignedIn ? snapshot.userId : null
  const isSignedIn = person !== null && account?.person === person

  useEffect(() => {
    setAuthTokenGetter(async () => {
      const current = snapshotRef.current
      const { account: open } = openWorkspace()
      if (!open || !current?.isLoaded || !current.isSignedIn) return null
      return current.userId === open.person ? current.getToken() : undefined
    })
  }, [])

  // While this tab can't ask Clerk, another tab's word that the account has left is enough. App asks once more before a save.
  useEffect(() => {
    const heard = () => {
      const current = snapshotRef.current
      // Asked twice: one failed read says so too, and must neither close the workspace nor hand its new work to a visitor.
      if ((!current?.isLoaded || current.unsure) && accountLeft() && accountLeft()) show(null, !answeredRef.current, true)
    }
    window.addEventListener('storage', heard)
    return () => window.removeEventListener('storage', heard)
  }, [show])

  useEffect(() => {
    if (startup !== 'after-editor') return
    return runAfterEditor(() => setRequested(true))
  }, [startup])

  const handleSnapshot = useCallback((next: ClerkSnapshot) => {
    snapshotRef.current = next
    setSnapshot(next)
    const pending = pendingOpenRef.current
    if (pending) {
      pendingOpenRef.current = null
      if (pending === 'sign-in') next.openSignIn()
      else next.openSignUp()
    }
  }, [])

  const handleBridgeCrash = useCallback(() => {
    snapshotRef.current = null
    setSnapshot(null)
    setBridgeCrashed(true)
  }, [])

  const syncSession = useCallback(async () => {
    if (!isSignedIn) return
    const res = await api.createSession()
    if (res.data?.user) setUser(res.data.user)
    if (res.data?.organizations) setOrganizations(res.data.organizations)
    if (res.error) console.error('Session sync failed:', res.error)
  }, [isSignedIn])

  useEffect(() => {
    if (!isLoaded || unsure) return
    const first = !answeredRef.current
    answeredRef.current = true
    if (person === null) {
      rememberSignedIn(false)
      queueMicrotask(() => {
        show(null, first)
        setUnconfirmed(null)
        setUser(null)
        setOrganizations([])
        setFirstAnswer(true)
      })
      return
    }

    rememberSignedIn(true)
    let asking = true
    let request: Promise<void> | null = null
    let retry = 0
    /** One request at a time, however often it is told to ask. An answer that comes after `stop` counts for nothing. */
    const ask = () => {
      window.clearTimeout(retry)
      if (asking && !request) {
        const mine: Promise<void> = openAccount(() => request === mine)
        request = mine
      }
      return request ?? Promise.resolve()
    }
    const stop = () => {
      asking = false
      request = null
      window.clearTimeout(retry)
    }
    const signOut = async () => {
      stop()
      try {
        await snapshotRef.current?.signOut()
      } catch {
        if (snapshotRef.current?.userId !== person) return
        asking = true
        setUnconfirmed({ message: "We couldn't sign you out. Check your connection, then press Sign out again.", signOutFailed: true, retry: ask, signOut })
      }
    }
    const openAccount = async (wanted: () => boolean) => {
      const slow = window.setTimeout(() => { if (wanted()) setUnconfirmed({ message: NOT_OPENED, retry: ask, signOut }) }, SESSION_RETRY_MS)
      const res = await api.createSession(await snapshotRef.current?.getToken() ?? null)
      window.clearTimeout(slow)
      if (!wanted()) return
      request = null
      if (res.data?.user) {
        setUser(res.data.user)
        setOrganizations(res.data.organizations ?? [])
        setUnconfirmed(null)
        show({ id: res.data.user.id, person }, first)
      } else {
        console.error('Session sync failed:', res.error)
        setUnconfirmed({ message: res.code === 'email_unconfirmed' && res.error ? res.error : NOT_OPENED, retry: ask, signOut })
        retry = window.setTimeout(() => { void ask() }, SESSION_RETRY_MS)
      }
      setFirstAnswer(true)
    }
    queueMicrotask(() => {
      const shown = shownRef.current?.person
      if (asking && shown && shown !== person) show(null, first)
    })
    void ask()
    return () => {
      stop()
      // Its buttons act for this person only.
      setUnconfirmed(null)
    }
  }, [isLoaded, person, show, shownRef, unsure])

  useEffect(() => {
    if (isLoaded || clerkFailed) setOpening(false)
    if (clerkFailed) pendingOpenRef.current = null
  }, [clerkFailed, isLoaded])

  useEffect(() => {
    if (firstAnswer || clerkFailed) settle()
  }, [clerkFailed, firstAnswer, settle])

  useEffect(() => {
    if (!expectingSession || firstAnswer || gaveUpWaiting) return
    const timeout = window.setTimeout(() => setGaveUpWaiting(true), SIGN_IN_HOLD_LIMIT_MS)
    return () => window.clearTimeout(timeout)
  }, [expectingSession, firstAnswer, gaveUpWaiting])

  const open = useCallback((intent: 'sign-in' | 'sign-up') => {
    rememberSignInIntent()
    const current = snapshotRef.current
    if (current?.failed || current?.unsure) {
      window.location.reload()
      return
    }
    if (current) {
      if (intent === 'sign-in') current.openSignIn()
      else current.openSignUp()
      return
    }
    pendingOpenRef.current = intent
    setOpening(true)
    setRequested(true)
    setBridgeCrashed(false)
    if (bridgeState === 'failed') retryBridge()
  }, [bridgeState, retryBridge])

  const mountUserButton = useCallback((node: HTMLDivElement) => (
    snapshotRef.current?.mountUserButton(node) ?? (() => {})
  ), [])

  const status: CloudAuthStatus = clerkFailed
    ? 'unavailable'
    : isLoaded
      ? person !== null && !isSignedIn ? 'checking' : 'ready'
      : opening
        ? 'opening'
        : expectingSession && !gaveUpWaiting
          ? 'checking'
          : 'signed-out'

  const retryReloadsPage = Boolean(snapshot?.failed || snapshot?.unsure)
  const cloudAuth = useMemo<CloudAuthControls>(() => ({
    status,
    retryReloadsPage,
    openSignIn: () => open('sign-in'),
    openSignUp: () => open('sign-up'),
    mountUserButton: isLoaded ? mountUserButton : null,
  }), [isLoaded, mountUserButton, open, retryReloadsPage, status])

  const isLoading = expectingSession && !firstAnswer && !clerkFailed && !gaveUpWaiting
  const Bridge = bridge?.default

  return (
    <AuthContext.Provider value={{ account, isSignedIn, isLoading, user: isSignedIn ? user : null, organizations: isSignedIn ? organizations : NO_ORGANIZATIONS, syncSession, unconfirmed, cloudAuth }}>
      {children}
      {Bridge && !bridgeCrashed && (
        <ClerkErrorBoundary onError={handleBridgeCrash}>
          <Bridge publishableKey={publishableKey} onSnapshot={handleSnapshot} />
        </ClerkErrorBoundary>
      )}
    </AuthContext.Provider>
  )
}

const E2E_PERSONA_IDS: Record<string, number> = {
  teacher: 91_001,
  student: 91_002,
  classmate: 91_003,
  invitee: 91_004,
  admin: 91_005,
  instructor: 91_006,
  dualStudent: 91_007,
  outsider: 91_008,
}

function selectedE2EPersonaId() {
  const persona = new URLSearchParams(window.location.search).get('e2e_user')
  return persona ? E2E_PERSONA_IDS[persona] : undefined
}

export function configureE2EAuthToken() {
  const personaId = selectedE2EPersonaId()
  setAuthTokenGetter(async () => personaId ? `test_token_${personaId}` : null)
}

const e2ePerson = (personaId: number | undefined) => personaId ? `e2e_${personaId}` : null

const E2E_CLOUD_AUTH: CloudAuthControls = { ...OFFLINE_CLOUD_AUTH, status: 'ready' }

/** Uses Rails' test-only tokens for deterministic browser tests. Never mount outside the guarded E2E Vite mode. */
export function E2EAuthProvider({ children }: { children: ReactNode }) {
  // Read once. Following a link cleans the address, and that is no sign-out.
  const [personaId] = useState(selectedE2EPersonaId)
  const person = e2ePerson(personaId)
  const { account, show } = useShownAccount(readLastAccount)
  const [user, setUser] = useState<CloudUser | null>(null)
  const [organizations, setOrganizations] = useState<CloudOrganization[]>([])
  const [isLoading, setIsLoading] = useState(true)

  const syncSession = useCallback(async () => {
    if (!personaId) {
      show(null)
      return
    }
    const res = await api.createSession(`test_token_${personaId}`)
    if (res.data?.user) setUser(res.data.user)
    if (res.data?.organizations) setOrganizations(res.data.organizations)
    if (res.data?.user) show({ id: res.data.user.id, person })
    if (res.error) console.error('E2E session sync failed:', res.error)
  }, [person, personaId, show])

  useEffect(() => {
    syncSession().finally(() => queueMicrotask(() => setIsLoading(false)))
  }, [syncSession])

  return (
    <AuthContext.Provider value={{ account, isSignedIn: person !== null && account?.person === person, isLoading, user, organizations, syncSession, cloudAuth: E2E_CLOUD_AUTH }}>
      {children}
    </AuthContext.Provider>
  )
}
