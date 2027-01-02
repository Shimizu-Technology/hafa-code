import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import {
  assertValidSha512IntegrityFormat,
  computeBinaryIntegrity,
  IntegrityMismatchError,
  RunnerValidationError,
  verifyBinaryIntegrity,
} from '../dist/index.js'

describe('integrity: computeBinaryIntegrity and verifyBinaryIntegrity', () => {
  const samples = [
    new Uint8Array([]),
    new TextEncoder().encode('abc'),
    new TextEncoder().encode('a'.repeat(55)),
    new TextEncoder().encode('a'.repeat(56)),
    new TextEncoder().encode('a'.repeat(111)),
    new TextEncoder().encode('a'.repeat(112)),
    new TextEncoder().encode('Hafa Adai from Code School of Guam! '.repeat(200)),
  ]

  it('matches node:crypto for sha256, sha384, and sha512 in both WebCrypto and pure-JS fallback modes', async () => {
    for (const alg of /** @type {const} */ (['sha256', 'sha384', 'sha512'])) {
      for (const sample of samples) {
        const expectedSri = `${alg}-${createHash(alg).update(sample).digest('base64')}`
        const expectedHex = `${alg}:${createHash(alg).update(sample).digest('hex')}`

        // Native WebCrypto path
        assert.equal(await computeBinaryIntegrity(sample, alg), expectedSri)
        const verified = await verifyBinaryIntegrity(sample.buffer, expectedSri, 'test.wasm')
        assert.deepEqual(verified, sample)
        const verifiedHex = await verifyBinaryIntegrity(sample, expectedHex, 'test.wasm')
        assert.deepEqual(verifiedHex, sample)
      }
    }

    // Pure-JS fallback path (simulating opaque origin: null context without crypto.subtle)
    const originalCrypto = globalThis.crypto
    Object.defineProperty(globalThis, 'crypto', {
      value: { getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto) },
      configurable: true,
    })
    try {
      for (const alg of /** @type {const} */ (['sha256', 'sha384', 'sha512'])) {
        for (const sample of samples) {
          const expectedSri = `${alg}-${createHash(alg).update(sample).digest('base64')}`
          assert.equal(await computeBinaryIntegrity(sample, alg), expectedSri)
          const verified = await verifyBinaryIntegrity(sample, expectedSri, 'opaque.wasm')
          assert.deepEqual(verified, sample)
        }
      }
    } finally {
      Object.defineProperty(globalThis, 'crypto', {
        value: originalCrypto,
        configurable: true,
      })
    }
  })

  it('handles Uint8Array sub-views with non-zero byteOffset and refuses mismatched or malformed digests', async () => {
    const outer = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7])
    const sub = outer.subarray(2, 6)
    const integrity = await computeBinaryIntegrity(sub, 'sha256')
    const verified = await verifyBinaryIntegrity(sub, integrity, 'sub.wasm')
    assert.deepEqual(verified, new Uint8Array([2, 3, 4, 5]))

    // Flip one bit -> IntegrityMismatchError
    const tampered = new Uint8Array([2, 3, 4, 4])
    await assert.rejects(
      () => verifyBinaryIntegrity(tampered, integrity, 'sub.wasm'),
      (err) => err instanceof IntegrityMismatchError,
    )

    // Missing / malformed integrity -> RunnerValidationError
    await assert.rejects(
      () => verifyBinaryIntegrity(sub, '', 'sub.wasm'),
      (err) => err instanceof RunnerValidationError,
    )
    await assert.rejects(
      () => verifyBinaryIntegrity(sub, 'md5-abc', 'sub.wasm'),
      (err) => err instanceof RunnerValidationError,
    )
  })

  it('restricts preverified integrity strings to SHA-512 (assertValidSha512IntegrityFormat)', async () => {
    const sample = new TextEncoder().encode('hello')
    const s512 = await computeBinaryIntegrity(sample, 'sha512')
    const s256 = await computeBinaryIntegrity(sample, 'sha256')
    const s384 = await computeBinaryIntegrity(sample, 'sha384')
    const hex512 = `sha512:${createHash('sha512').update(sample).digest('hex')}`

    assert.doesNotThrow(() => assertValidSha512IntegrityFormat(s512))
    assert.doesNotThrow(() => assertValidSha512IntegrityFormat(hex512))
    assert.throws(() => assertValidSha512IntegrityFormat(s256), (err) => err instanceof RunnerValidationError)
    assert.throws(() => assertValidSha512IntegrityFormat(s384), (err) => err instanceof RunnerValidationError)
    assert.throws(() => assertValidSha512IntegrityFormat(''), (err) => err instanceof RunnerValidationError)
  })
})
