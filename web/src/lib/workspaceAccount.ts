/**
 * Whose work this page shows and stores. Every account has lists of its own in this browser; work made
 * with nobody signed in is the browser's own. One is open at a time, and changing it remounts the workspace.
 */
export interface WorkspaceAccount {
  /** The account's number in Hafa Code. */
  id: number
  /** Who that is for the sign-in service. Null until it has said so in this browser. */
  person: string | null
}

export const LAST_ACCOUNT_STORAGE_KEY = 'hafa-code-last-account-v1'

let open: { account: WorkspaceAccount | null } = { account: null }

/** A new value each time another account's workspace opens, so a late reply can tell that it is late. */
export const openWorkspace = () => open

export function setOpenWorkspace(account: WorkspaceAccount | null) {
  if (open.account?.id !== account?.id) open = { account }
  else open.account = account
}

/** Where the open workspace, or the one of `id`, keeps what it stores under this key. The browser's own keeps the plain key. */
export function storageKey(key: string, id = open.account?.id ?? null) {
  return id === null ? key : `${key}:${id}`
}

/** The last account that was signed in here and has not been signed out since. */
export function readLastAccount(): WorkspaceAccount | null {
  try {
    const stored = JSON.parse(localStorage.getItem(LAST_ACCOUNT_STORAGE_KEY) ?? 'null') as Partial<WorkspaceAccount> | null
    if (!Number.isInteger(stored?.id)) return null
    return { id: stored!.id!, person: typeof stored!.person === 'string' ? stored!.person : null }
  } catch {
    return null
  }
}

const signOutKey = (id: number) => `hafa-code-signed-out-v1:${id}`

/**
 * Another value each time this account signs out here. A page that is still asking who is signed in compares it with the
 * one it found on arrival, and so knows whether the account was here. An older version of the site leaves no mark, only
 * nobody noted, so that counts as a sign-out too.
 */
export function signOutMark(id: number) {
  try {
    return localStorage.getItem(LAST_ACCOUNT_STORAGE_KEY) === null ? 'signed out' : localStorage.getItem(signOutKey(id))
  } catch {
    return null
  }
}

/** Another tab has noted that nobody, or someone else, is signed in. */
export const accountLeft = () => open.account !== null && readLastAccount()?.id !== open.account.id

/** `signedOut`: the account that was here until now. Without it, the one noted turned out not to be here. */
export function rememberLastAccount(account: WorkspaceAccount | null, signedOut?: number) {
  try {
    const noted = readLastAccount()
    if (signedOut !== undefined) {
      // First, so that a full storage leaves nobody noted.
      localStorage.removeItem(LAST_ACCOUNT_STORAGE_KEY)
      localStorage.setItem(signOutKey(signedOut), crypto.randomUUID())
    }
    if (account || (noted && signedOut === undefined)) localStorage.setItem(LAST_ACCOUNT_STORAGE_KEY, JSON.stringify(account))
  } catch {
    // Without storage every page starts with nobody and waits for the sign-in service.
  }
}
