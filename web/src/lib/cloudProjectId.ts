/** The server numbers its projects; a project that was never saved there has a random ID. */
export function isCloudProjectId(id: string) {
  return /^\d+$/.test(id)
}
