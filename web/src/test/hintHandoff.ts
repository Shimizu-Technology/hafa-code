import { COMPRESSED_PAYLOAD_PREFIX, decodeCompressedPayload } from '../lib/starterLinks'

/** Reads the payload in a hand-off URL's `#handoff=` fragment, as Learn does. */
export function decodeHintHandoff(url: string) {
  const fragment = new URL(url).hash
  if (!fragment.startsWith('#handoff=')) throw new Error('The URL has no #handoff= fragment')
  const encoded = fragment.slice('#handoff='.length)
  if (encoded.startsWith(COMPRESSED_PAYLOAD_PREFIX)) return JSON.parse(decodeCompressedPayload(encoded))
  const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'))
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))))
}
