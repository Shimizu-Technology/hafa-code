import { RunnerValidationError } from './protocol.js'

export type BinarySource = ArrayBuffer | Uint8Array

export interface BinaryAsset {
  bytes: BinarySource
  integrity: string
  /**
   * Set to `true` ONLY when the caller (for example, a host frame document with
   * `crypto.subtle`) has already verified `bytes` against `integrity` and passes
   * them into a worker where `crypto.subtle` is absent. When `true`, the loader
   * validates the integrity format and skips re-hashing the bytes.
   */
  preverified?: boolean
}

export class IntegrityMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IntegrityMismatchError'
  }
}

type DigestAlgorithm = 'SHA-256' | 'SHA-384' | 'SHA-512'

// ─── Pure-JS FIPS 180-4 SHA-256 fallback (for opaque origin: null contexts without crypto.subtle) ───

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function sha256Fallback(data: Uint8Array): Uint8Array {
  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  const w = new Uint32Array(64)
  const bitLenHi = Math.floor((data.length * 8) / 0x100000000) >>> 0
  const bitLenLo = (data.length * 8) >>> 0
  const fullBlocks = Math.floor(data.length / 64)

  const processBlock = (buf: Uint8Array, offset: number) => {
    for (let i = 0; i < 16; i += 1) {
      const o = offset + i * 4
      w[i] = ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0
    }
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15]
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)
      const y = w[i - 2]
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  for (let b = 0; b < fullBlocks; b += 1) {
    processBlock(data, b * 64)
  }

  const rem = data.length - fullBlocks * 64
  const padLen = rem < 56 ? 64 : 128
  const tail = new Uint8Array(padLen)
  tail.set(data.subarray(fullBlocks * 64), 0)
  tail[rem] = 0x80
  const view = new DataView(tail.buffer)
  view.setUint32(padLen - 8, bitLenHi, false)
  view.setUint32(padLen - 4, bitLenLo, false)
  processBlock(tail, 0)
  if (padLen === 128) processBlock(tail, 64)

  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  outView.setUint32(0, h0, false)
  outView.setUint32(4, h1, false)
  outView.setUint32(8, h2, false)
  outView.setUint32(12, h3, false)
  outView.setUint32(16, h4, false)
  outView.setUint32(20, h5, false)
  outView.setUint32(24, h6, false)
  outView.setUint32(28, h7, false)
  return out
}

// ─── Pure-JS FIPS 180-4 SHA-384 / SHA-512 fallback (32-bit hi/lo arithmetic, zero BigInt in loop) ───

const SHA512_K_HI = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  0xca273ece, 0xd186b8c7, 0xeada7dd6, 0xf57d4f7f, 0x06f067aa, 0x0a637dc5, 0x113f9804, 0x1b710b35,
  0x28db77f5, 0x32caab7b, 0x3c9ebe0a, 0x431d67c4, 0x4cc5d4be, 0x597f299c, 0x5fcb6fab, 0x6c44198c,
])

const SHA512_K_LO = new Uint32Array([
  0xd728ae22, 0x23ef65cd, 0xec4d3b2f, 0x8189dbbc, 0xf348b538, 0xb605d019, 0xaf194f9b, 0xda6d8118,
  0xa3030242, 0x45706fbe, 0x4ee4b28c, 0xd5ffb4e2, 0xf27b896f, 0x3b1696b1, 0x25c71235, 0xcf692694,
  0x9ef14ad2, 0x384f25e3, 0x8b8cd5b5, 0x77ac9c65, 0x592b0275, 0x6ea6e483, 0xbd41fbd4, 0x831153b5,
  0xee66dfab, 0x2db43210, 0x98fb213f, 0xbeef0ee4, 0x3da88fc2, 0x930aa725, 0xe003826f, 0x0a0e6e70,
  0x46d22ffc, 0x5c26c926, 0x5ac42aed, 0x9d95b3df, 0x8baf63de, 0x3c77b2a8, 0x47edaee6, 0x1482353b,
  0x4cf10364, 0xbc423001, 0xd0f89791, 0x0654be30, 0xd6ef5218, 0x5565a910, 0x5771202a, 0x32bbd1b8,
  0xb8d2d0c8, 0x5141ab53, 0xdf8eeb99, 0xe19b48a8, 0xc5c95a63, 0xe3418acb, 0x7763e373, 0xd6b2b8a3,
  0x5defb2fc, 0x43172f60, 0xa1f0ab72, 0x1a6439ec, 0x23631e28, 0xde82bde9, 0xb2c67915, 0xe372532b,
  0xea26619c, 0x21c0c207, 0xcde0eb1e, 0xee6ed178, 0x72176fba, 0xa2c898a6, 0xbef90dae, 0x131c471b,
  0x23047d84, 0x40c72493, 0x15c9bebc, 0x9c100d4c, 0xcb3e42b6, 0xfc657e2a, 0x3ad6faec, 0x4a475817,
])

function sha512FamilyFallback(data: Uint8Array, is384: boolean): Uint8Array {
  const hHi = new Uint32Array(
    is384
      ? [0xcbbb9d5d, 0x629a292a, 0x9159015a, 0x152fecd8, 0x67332667, 0x8eb44a87, 0xdb0c2e0d, 0x47b5481d]
      : [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19],
  )
  const hLo = new Uint32Array(
    is384
      ? [0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939, 0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4]
      : [0xf3bcc908, 0x84caa73b, 0xfe94f82b, 0x5f1d36f1, 0xade682d1, 0x2b3e6c1f, 0xfb41bd6b, 0x137e2179],
  )

  const wHi = new Uint32Array(80)
  const wLo = new Uint32Array(80)
  const fullBlocks = Math.floor(data.length / 128)

  const processBlock = (buf: Uint8Array, offset: number) => {
    for (let i = 0; i < 16; i += 1) {
      const o = offset + i * 8
      wHi[i] = ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0
      wLo[i] = ((buf[o + 4] << 24) | (buf[o + 5] << 16) | (buf[o + 6] << 8) | buf[o + 7]) >>> 0
    }
    for (let i = 16; i < 80; i += 1) {
      const xh = wHi[i - 15]
      const xl = wLo[i - 15]
      // s0 = rotr(1) ^ rotr(8) ^ shr(7)
      const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7)
      const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25))

      const yh = wHi[i - 2]
      const yl = wLo[i - 2]
      // s1 = rotr(19) ^ rotr(61) ^ shr(6)
      const s1h = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6)
      const s1l = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26))

      const loSum = (wLo[i - 16] >>> 0) + (s0l >>> 0) + (wLo[i - 7] >>> 0) + (s1l >>> 0)
      const carry = Math.floor(loSum / 0x100000000)
      wLo[i] = loSum >>> 0
      wHi[i] = (wHi[i - 16] + s0h + wHi[i - 7] + s1h + carry) >>> 0
    }

    let ah = hHi[0], al = hLo[0]
    let bh = hHi[1], bl = hLo[1]
    let ch = hHi[2], cl = hLo[2]
    let dh = hHi[3], dl = hLo[3]
    let eh = hHi[4], el = hLo[4]
    let fh = hHi[5], fl = hLo[5]
    let gh = hHi[6], gl = hLo[6]
    let hh = hHi[7], hl = hLo[7]

    for (let i = 0; i < 80; i += 1) {
      // S1 = rotr(14) ^ rotr(18) ^ rotr(41)
      const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23))
      const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23))
      const chH = (eh & fh) ^ (~eh & gh)
      const chL = (el & fl) ^ (~el & gl)

      const t1Lo = (hl >>> 0) + (S1l >>> 0) + (chL >>> 0) + (SHA512_K_LO[i] >>> 0) + (wLo[i] >>> 0)
      const t1Carry = Math.floor(t1Lo / 0x100000000)
      const t1l = t1Lo >>> 0
      const t1h = (hh + S1h + chH + SHA512_K_HI[i] + wHi[i] + t1Carry) >>> 0

      // S0 = rotr(28) ^ rotr(34) ^ rotr(39)
      const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25))
      const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25))
      const majH = (ah & bh) ^ (ah & ch) ^ (bh & ch)
      const majL = (al & bl) ^ (al & cl) ^ (bl & cl)

      const t2Lo = (S0l >>> 0) + (majL >>> 0)
      const t2Carry = Math.floor(t2Lo / 0x100000000)
      const t2l = t2Lo >>> 0
      const t2h = (S0h + majH + t2Carry) >>> 0

      hh = gh; hl = gl
      gh = fh; gl = fl
      fh = eh; fl = el
      const eLo = (dl >>> 0) + t1l
      el = eLo >>> 0
      eh = (dh + t1h + Math.floor(eLo / 0x100000000)) >>> 0
      dh = ch; dl = cl
      ch = bh; cl = bl
      bh = ah; bl = al
      const aLo = t1l + t2l
      al = aLo >>> 0
      ah = (t1h + t2h + Math.floor(aLo / 0x100000000)) >>> 0
    }

    const add = (idx: number, xh: number, xl: number) => {
      const lo = (hLo[idx] >>> 0) + (xl >>> 0)
      hLo[idx] = lo >>> 0
      hHi[idx] = (hHi[idx] + xh + Math.floor(lo / 0x100000000)) >>> 0
    }
    add(0, ah, al); add(1, bh, bl); add(2, ch, cl); add(3, dh, dl)
    add(4, eh, el); add(5, fh, fl); add(6, gh, gl); add(7, hh, hl)
  }

  for (let b = 0; b < fullBlocks; b += 1) {
    processBlock(data, b * 128)
  }

  const rem = data.length - fullBlocks * 128
  const padLen = rem < 112 ? 128 : 256
  const tail = new Uint8Array(padLen)
  tail.set(data.subarray(fullBlocks * 128), 0)
  tail[rem] = 0x80
  const bitLenHi = Math.floor((data.length * 8) / 0x100000000) >>> 0
  const bitLenLo = (data.length * 8) >>> 0
  const view = new DataView(tail.buffer)
  view.setUint32(padLen - 8, bitLenHi, false)
  view.setUint32(padLen - 4, bitLenLo, false)
  processBlock(tail, 0)
  if (padLen === 256) processBlock(tail, 128)

  const words = is384 ? 6 : 8
  const out = new Uint8Array(words * 8)
  const outView = new DataView(out.buffer)
  for (let i = 0; i < words; i += 1) {
    outView.setUint32(i * 8, hHi[i], false)
    outView.setUint32(i * 8 + 4, hLo[i], false)
  }
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

function base64ToBytes(encoded: string): Uint8Array | null {
  try {
    const binary = atob(encoded)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i)
    }
    return out
  } catch {
    return null
  }
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i]
  }
  return diff === 0
}

function parseIntegrity(expectedIntegrity: string): {
  algorithm: DigestAlgorithm
  expectedBytes: Uint8Array
} {
  if (typeof expectedIntegrity !== 'string' || !expectedIntegrity.trim()) {
    throw new RunnerValidationError('Binary integrity digest is required.')
  }
  const trimmed = expectedIntegrity.trim()

  const sriMatch = /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+=*)$/.exec(trimmed)
  if (sriMatch) {
    const prefix = sriMatch[1]
    const decoded = base64ToBytes(sriMatch[2])
    const expectedLen = prefix === 'sha256' ? 32 : prefix === 'sha384' ? 48 : 64
    if (!decoded || decoded.length !== expectedLen) {
      throw new RunnerValidationError(`Malformed ${prefix} SRI integrity digest.`)
    }
    const algorithm: DigestAlgorithm =
      prefix === 'sha256' ? 'SHA-256' : prefix === 'sha384' ? 'SHA-384' : 'SHA-512'
    return { algorithm, expectedBytes: decoded }
  }

  const hexMatch = /^(sha256|sha384|sha512):([0-9a-fA-F]+)$/.exec(trimmed)
  if (hexMatch) {
    const prefix = hexMatch[1]
    const decoded = hexToBytes(hexMatch[2])
    const expectedLen = prefix === 'sha256' ? 32 : prefix === 'sha384' ? 48 : 64
    if (!decoded || decoded.length !== expectedLen) {
      throw new RunnerValidationError(`Malformed ${prefix} hex integrity digest.`)
    }
    const algorithm: DigestAlgorithm =
      prefix === 'sha256' ? 'SHA-256' : prefix === 'sha384' ? 'SHA-384' : 'SHA-512'
    return { algorithm, expectedBytes: decoded }
  }

  throw new RunnerValidationError(
    `Unsupported integrity format "${trimmed}". Expected sha256-/sha384-/sha512- SRI or sha256:/sha512: hex.`,
  )
}

/**
 * Validates that an integrity digest string is a well-formed sha256/sha384/sha512 SRI or hex digest.
 * Throws `RunnerValidationError` when missing or malformed.
 */
export function assertValidIntegrityFormat(expectedIntegrity: string): void {
  parseIntegrity(expectedIntegrity)
}

/**
 * Validates that an integrity digest string is a well-formed `sha512-...` SRI or `sha512:...` hex digest.
 * Required whenever `preverified: true` is passed to a runtime loader.
 */
export function assertValidSha512IntegrityFormat(expectedIntegrity: string): void {
  const { algorithm } = parseIntegrity(expectedIntegrity)
  if (algorithm !== 'SHA-512') {
    throw new RunnerValidationError(
      'Preverified binary assets require a sha512 integrity digest.',
    )
  }
}

export function cloneBinarySource(source: BinarySource): Uint8Array<ArrayBuffer> {
  if (source instanceof Uint8Array) {
    const copy = new Uint8Array(new ArrayBuffer(source.byteLength))
    copy.set(source)
    return copy
  }
  if (source instanceof ArrayBuffer) {
    const copy = new Uint8Array(new ArrayBuffer(source.byteLength))
    copy.set(new Uint8Array(source))
    return copy
  }
  throw new RunnerValidationError('Binary asset must be an ArrayBuffer or Uint8Array.')
}

async function digestBytes(
  algorithm: DigestAlgorithm,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array> {
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const digest = await globalThis.crypto.subtle.digest(algorithm, data)
    return new Uint8Array(digest)
  }
  if (algorithm === 'SHA-256') return sha256Fallback(data)
  return sha512FamilyFallback(data, algorithm === 'SHA-384')
}

/**
 * Computes an SRI integrity string (`sha256-...`, `sha384-...`, or `sha512-...`) for binary bytes.
 * Works both in secure contexts (WebCrypto) and opaque `origin: null` frames/workers (pure-JS fallback).
 */
export async function computeBinaryIntegrity(
  source: BinarySource,
  algorithm: 'sha256' | 'sha384' | 'sha512' = 'sha256',
): Promise<string> {
  const copy = cloneBinarySource(source)
  const algName: DigestAlgorithm =
    algorithm === 'sha256' ? 'SHA-256' : algorithm === 'sha384' ? 'SHA-384' : 'SHA-512'
  const digest = await digestBytes(algName, copy)
  return `${algorithm}-${bytesToBase64(digest)}`
}

/**
 * Clones and verifies binary bytes against a pinned integrity digest before instantiation.
 * Refuses with `IntegrityMismatchError` on any mismatch or `RunnerValidationError` on invalid input.
 */
export async function verifyBinaryIntegrity(
  source: BinarySource,
  expectedIntegrity: string,
  label = 'runtime binary',
): Promise<Uint8Array<ArrayBuffer>> {
  const { algorithm, expectedBytes } = parseIntegrity(expectedIntegrity)
  const copy = cloneBinarySource(source)
  const actualBytes = await digestBytes(algorithm, copy)
  if (!constantTimeEqual(actualBytes, expectedBytes)) {
    throw new IntegrityMismatchError(
      `Integrity verification failed for ${label}: bytes do not match pinned digest.`,
    )
  }
  return copy
}
