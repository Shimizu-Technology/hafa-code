import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  FRAME_PROTOCOL_VERSION,
  validateFrameMessage,
  validateHostMessage,
} from '../dist/frame-protocol.js'
import { MAX_CHECK_MESSAGE_CHARS, MAX_OUTPUT_EVENT_CHARS, MAX_STDIN_CHARS } from '../dist/protocol.js'

const sampleRequest = {
  id: 'req-1',
  language: 'python',
  mode: 'interactive',
  entryPath: 'main.py',
  files: [{ path: 'main.py', content: 'print(1)' }],
  limits: { executionMs: 5000, startupMs: 120000, outputChars: 100000 },
}

describe('frame-protocol: validateHostMessage', () => {
  it('accepts valid host envelopes for each message type', () => {
    assert.equal(
      validateHostMessage({ v: FRAME_PROTOCOL_VERSION, t: 'warmup', id: 'w1' }, { kind: 'python' }).ok,
      true,
    )
    assert.equal(
      validateHostMessage({ v: 1, t: 'stop', id: 'req-1' }, { kind: 'python' }).ok,
      true,
    )
    assert.equal(
      validateHostMessage({ v: 1, t: 'stdin', id: 'req-1', value: 'hello' }, { kind: 'python' }).ok,
      true,
    )
    assert.equal(
      validateHostMessage({ v: 1, t: 'run', id: 'req-1', request: sampleRequest }, { kind: 'python' }).ok,
      true,
    )
    assert.equal(
      validateHostMessage(
        {
          v: 1,
          t: 'check',
          id: 'req-1',
          request: { ...sampleRequest, mode: 'oneshot' },
          checkId: 'c1',
          check: { code: 'assert True', readsError: false },
        },
        { kind: 'python' },
      ).ok,
      true,
    )
  })

  it('rejects host-sent assets, extra keys, wrong version, mismatched ids, and kind violations', () => {
    // Host-sent assets dropped/rejected
    assert.equal(
      validateHostMessage({
        v: 1,
        t: 'run',
        id: 'req-1',
        request: { ...sampleRequest, assets: { indexURL: 'https://evil.example/' } },
      }).ok,
      false,
    )

    // Extra envelope key
    assert.equal(validateHostMessage({ v: 1, t: 'warmup', id: 'w1', extra: true }).ok, false)

    // Wrong version
    assert.equal(validateHostMessage({ v: 2, t: 'warmup', id: 'w1' }).ok, false)

    // Mismatched request.id vs envelope id
    assert.equal(
      validateHostMessage({ v: 1, t: 'run', id: 'other', request: sampleRequest }).ok,
      false,
    )

    // ruby-run forbids check messages and oneshot runs
    assert.equal(
      validateHostMessage(
        {
          v: 1,
          t: 'check',
          id: 'req-1',
          request: { ...sampleRequest, language: 'ruby', mode: 'oneshot', entryPath: 'main.rb', files: [{ path: 'main.rb', content: 'puts 1' }] },
          checkId: 'c1',
          check: { code: 'assert true', readsError: false },
        },
        { kind: 'ruby-run' },
      ).ok,
      false,
    )

    // ruby-check forbids stdin messages and interactive runs
    assert.equal(
      validateHostMessage({ v: 1, t: 'stdin', id: 'req-1', value: 'hi' }, { kind: 'ruby-check' }).ok,
      false,
    )

    // stdin length limit
    assert.equal(
      validateHostMessage(
        { v: 1, t: 'stdin', id: 'req-1', value: 'x'.repeat(MAX_STDIN_CHARS + 1) },
        { kind: 'python' },
      ).ok,
      false,
    )
  })
})

describe('frame-protocol: validateFrameMessage', () => {
  it('accepts valid ready, event, and check_result messages', () => {
    assert.equal(
      validateFrameMessage(
        { v: 1, t: 'ready', id: 'boot', kind: 'python', bootId: 'abc123' },
        { kind: 'python' },
      ).ok,
      true,
    )
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: { type: 'output', id: 'req-1', stream: 'stdout', text: 'hi\n' },
        },
        { kind: 'python' },
      ).ok,
      true,
    )
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'check_result',
          id: 'req-1',
          checkId: 'c1',
          verdict: { status: 'pass', message: 'Passed' },
          stdout: 'hi\n',
        },
        { kind: 'ruby-check', maxOutputChars: 100 },
      ).ok,
      true,
    )
  })

  it('rejects ruby-run check_result, input_request from ruby-check/js, mismatched event.id, and oversized payloads', () => {
    // check_result never from ruby-run
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'check_result',
          id: 'req-1',
          checkId: 'c1',
          verdict: { status: 'pass', message: 'ok' },
          stdout: '',
        },
        { kind: 'ruby-run' },
      ).ok,
      false,
    )

    // input_request only from python and ruby-run
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: { type: 'input_request', id: 'req-1', prompt: '' },
        },
        { kind: 'ruby-check' },
      ).ok,
      false,
    )
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: { type: 'input_request', id: 'req-1', prompt: '' },
        },
        { kind: 'javascript' },
      ).ok,
      false,
    )

    // event.id must equal envelope id
    assert.equal(
      validateFrameMessage({
        v: 1,
        t: 'event',
        id: 'req-1',
        event: { type: 'started', id: 'req-2', bootId: 'b1' },
      }).ok,
      false,
    )

    // output chunk limit
    assert.equal(
      validateFrameMessage({
        v: 1,
        t: 'event',
        id: 'req-1',
        event: {
          type: 'output',
          id: 'req-1',
          stream: 'stdout',
          text: 'x'.repeat(MAX_OUTPUT_EVENT_CHARS + 1),
        },
      }).ok,
      false,
    )

    // verdict message limit
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'check_result',
          id: 'req-1',
          checkId: 'c1',
          verdict: { status: 'fail', message: 'x'.repeat(MAX_CHECK_MESSAGE_CHARS + 1) },
          stdout: '',
        },
        { kind: 'python' },
      ).ok,
      false,
    )

    // check_result stdout limit
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'check_result',
          id: 'req-1',
          checkId: 'c1',
          verdict: { status: 'pass', message: 'ok' },
          stdout: 'x'.repeat(101),
        },
        { kind: 'python', maxOutputChars: 100 },
      ).ok,
      false,
    )
  })
})
