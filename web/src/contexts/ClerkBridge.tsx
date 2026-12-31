import { useEffect } from 'react'
import { ClerkProvider, useAuth, useClerk } from '@clerk/clerk-react'

/** What the always-loaded auth provider needs from Clerk, without importing Clerk itself. */
export interface ClerkSnapshot {
  isLoaded: boolean
  isSignedIn: boolean
  userId: string | null
  /** Clerk could not start (script blocked, offline, or a bad key). */
  failed: boolean
  /** Clerk's script runs but its server did not answer. It then says that nobody is signed in, though someone may be. */
  unsure: boolean
  getToken: () => Promise<string | null>
  openSignIn: () => void
  openSignUp: () => void
  /** Rejects when Clerk could not be reached. */
  signOut: () => Promise<void>
  /** Mounts Clerk's account menu into `node`; returns the unmount function. */
  mountUserButton: (node: HTMLDivElement) => () => void
}

export interface ClerkBridgeProps {
  publishableKey: string
  onSnapshot: (snapshot: ClerkSnapshot) => void
}

/**
 * Loaded on demand by CloudAuthProvider. It renders no UI of its own and sits beside the
 * app instead of around it, so the workspace never remounts when Clerk arrives.
 */
export default function ClerkBridge({ publishableKey, onSnapshot }: ClerkBridgeProps) {
  return (
    <ClerkProvider publishableKey={publishableKey} afterSignOutUrl="/">
      <ClerkReporter onSnapshot={onSnapshot} />
    </ClerkProvider>
  )
}

function ClerkReporter({ onSnapshot }: Pick<ClerkBridgeProps, 'onSnapshot'>) {
  const { getToken, isLoaded, isSignedIn, userId } = useAuth()
  const clerk = useClerk()
  const { status } = clerk as { status?: string }
  const failed = !isLoaded && status === 'error'
  const unsure = isLoaded && !isSignedIn && status === 'degraded'

  useEffect(() => {
    onSnapshot({
      isLoaded,
      isSignedIn: Boolean(isSignedIn),
      userId: userId ?? null,
      failed,
      unsure,
      getToken: async () => {
        try {
          return await getToken()
        } catch {
          return null
        }
      },
      // Clerk queues these until its script has loaded, then opens the modal.
      openSignIn: () => clerk.openSignIn(),
      openSignUp: () => clerk.openSignUp(),
      // With a callback Clerk leaves the page where it is, so an invitation stays open for the right person.
      signOut: () => clerk.signOut(() => {}),
      mountUserButton: (node) => {
        clerk.mountUserButton(node)
        return () => clerk.unmountUserButton(node)
      },
    })
  }, [clerk, failed, getToken, isLoaded, isSignedIn, onSnapshot, unsure, userId])

  return null
}
