import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createAuthoredStdinReader,
  createStdinBridge,
  NeedsInputError,
  RunStoppedError,
  splitAuthoredInputLines,
} from '../dist/stdin.js'

describe('stdin: createStdinBridge', () => {
  it('resolves prompts sequentially and tracks pending state', async () => {
    const prompts = []
    const bridge = createStdinBridge((prompt) => prompts.push(prompt))

    assert.equal(bridge.isPending(), false)
    const p1 = bridge.read('First? ')
    assert.equal(bridge.isPending(), true)
    assert.deepEqual(prompts, ['First? '])
    bridge.write('Ada')
    assert.equal(await p1, 'Ada')
    assert.equal(bridge.isPending(), false)

    const p2 = bridge.read('Second? ')
    bridge.write('Lovelace')
    assert.equal(await p2, 'Lovelace')
    assert.deepEqual(prompts, ['First? ', 'Second? '])
  })

  it('rejects pending and future reads with RunStoppedError when aborted', async () => {
    const bridge = createStdinBridge(() => {})
    const pending = bridge.read('Name? ')
    bridge.abort()
    assert.equal(bridge.isAborted(), true)
    assert.equal(bridge.isPending(), false)
    await assert.rejects(pending, (err) => err instanceof RunStoppedError)
    await assert.rejects(bridge.read('Again? '), (err) => err instanceof RunStoppedError)
  })

  it('supports synchronous write() and abort() inside onRequest (CR #10)', async () => {
    let bridge
    bridge = createStdinBridge((prompt) => {
      bridge.write(`sync:${prompt}`)
    })
    assert.equal(await bridge.read('hi'), 'sync:hi')
    assert.equal(bridge.isPending(), false)

    let abortBridge
    abortBridge = createStdinBridge(() => {
      abortBridge.abort()
    })
    await assert.rejects(abortBridge.read('stop'), (err) => err instanceof RunStoppedError)
    assert.equal(abortBridge.isAborted(), true)
    assert.equal(abortBridge.isPending(), false)
  })
})

describe('stdin: authored one-shot reader', () => {
  it('splits CRLF and LF lines cleanly without adding a phantom trailing line', () => {
    assert.deepEqual(splitAuthoredInputLines(undefined), [])
    assert.deepEqual(splitAuthoredInputLines(''), [])
    assert.deepEqual(splitAuthoredInputLines('one\ntwo\n'), ['one', 'two'])
    assert.deepEqual(splitAuthoredInputLines('one\r\ntwo\r\n'), ['one', 'two'])
    assert.deepEqual(splitAuthoredInputLines('one\n\n'), ['one', ''])
    assert.deepEqual(splitAuthoredInputLines(['a', 'b']), ['a', 'b'])
  })

  it('reads synchronously and throws NeedsInputError when exhausted', () => {
    const reader = createAuthoredStdinReader('Ada\nGuam\n')
    assert.equal(reader.remaining(), 2)
    assert.equal(reader.nextLine(), 'Ada')
    assert.equal(reader.remaining(), 1)
    assert.equal(reader.nextLine({ trailingNewline: true }), 'Guam\n')
    assert.equal(reader.remaining(), 0)
    assert.throws(() => reader.nextLine(), (err) => err instanceof NeedsInputError)
  })
})
