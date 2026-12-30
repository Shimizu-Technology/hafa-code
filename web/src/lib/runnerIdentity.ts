/**
 * The name a project keeps for as long as this page is open. The first cloud save gives a project
 * a new ID, but its editor document and its running program carry on under the same name.
 */
export function projectInstanceKey(keys: ReadonlyMap<string, string>, projectId: string) {
  const known = keys.get(projectId)
  if (known) return known
  // A restored backup can bring back the old local ID of a project that has moved on to its cloud
  // ID. That is a second project, so it gets a name of its own.
  const taken = new Set(keys.values())
  let key = projectId
  while (taken.has(key)) key += '~'
  return key
}

export function remapRunnerInstanceKey(keys: ReadonlyMap<string, string>, previousProjectId: string, nextProjectId: string) {
  if (previousProjectId === nextProjectId) return keys
  const nextKeys = new Map(keys)
  nextKeys.set(nextProjectId, projectInstanceKey(keys, previousProjectId))
  nextKeys.delete(previousProjectId)
  return nextKeys
}
