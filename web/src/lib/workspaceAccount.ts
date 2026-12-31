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
 * A random value that changes each time this account signs out here. A page that is still asking who is signed in
 * compares it with the one it found on arrival: the same one means that the account was not here. Null when it can't
 * tell. While nobody is noted that is so too: an older version of the site signs out without changing the mark.
 */
export function signOutMark(id: number) {
  try {
    return localStorage.getItem(LAST_ACCOUNT_STORAGE_KEY) && localStorage.getItem(signOutKey(id))
  } catch {
    return null
  }
}

/** The account was here until now. */
export function noteSignOut(id: number) {
  try {
    localStorage.removeItem(LAST_ACCOUNT_STORAGE_KEY)
    localStorage.setItem(signOutKey(id), crypto.randomUUID())
  } catch {
    // With nobody noted, no page takes the account for one that was not here.
  }
}

/** It was noted that nobody is signed in, so nothing may guess whose list this is. */
export function nobodyNoted() {
  try {
    return localStorage.getItem(LAST_ACCOUNT_STORAGE_KEY) !== null && !readLastAccount()
  } catch {
    return false
  }
}

/** Another tab has noted that nobody, or someone else, is signed in. */
export const accountLeft = () => open.account !== null && readLastAccount()?.id !== open.account.id

/**
 * `mistaken`: the account noted until now turned out not to be here. Only tabs that still run the version of
 * December 31, 2026 read that. It can go once those are closed.
 */
export function rememberLastAccount(account: WorkspaceAccount | null, mistaken = false) {
  try {
    if (account || mistaken) localStorage.setItem(LAST_ACCOUNT_STORAGE_KEY, JSON.stringify({ ...account, ...(mistaken ? { mistaken } : {}) }))
    else if (readLastAccount()) localStorage.removeItem(LAST_ACCOUNT_STORAGE_KEY)
    // Written now, so that a full storage has room to replace it.
    if (account && !localStorage.getItem(signOutKey(account.id))) localStorage.setItem(signOutKey(account.id), crypto.randomUUID())
  } catch {
    // Without storage every page starts with nobody and waits for the sign-in service.
  }
}
