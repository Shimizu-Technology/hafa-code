import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  FRAME_PROTOCOL_VERSION,
  validateFrameMessage,
  validateHostMessage,
} from '../dist/frame-protocol.js'
import {
  isTerminalRunEvent,
  MAX_CHECK_MESSAGE_CHARS,
  MAX_OUTPUT_EVENT_CHARS,
  MAX_PROMPT_CHARS,
  MAX_STDIN_CHARS,
} from '../dist/protocol.js'

const sampleRequest = {
  id: 'req-1',
  language: 'python',
  mode: 'interactive',
  entryPath: 'main.py',
  files: [{ path: 'main.py', content: 'print(1)' }],
  limits: { executionMs: 5000, startupMs: 120000, outputChars: 100000 },
}

describe('frame-protocol: validateHostMessage(value, kind)', () => {
  it('returns the validated message for each valid host envelope', () => {
    assert.deepEqual(
      validateHostMessage({ v: FRAME_PROTOCOL_VERSION, t: 'warmup', id: 'w1' }, 'python'),
      { v: 1, t: 'warmup', id: 'w1' },
    )
    assert.deepEqual(validateHostMessage({ v: 1, t: 'stop', id: 'req-1' }, 'python'), {
      v: 1,
      t: 'stop',
      id: 'req-1',
    })
    assert.deepEqual(
      validateHostMessage({ v: 1, t: 'stdin', id: 'req-1', value: 'hello' }, 'python'),
      { v: 1, t: 'stdin', id: 'req-1', value: 'hello' },
    )
    const runMsg = validateHostMessage({ v: 1, t: 'run', id: 'req-1', request: sampleRequest }, 'python')
    assert.ok(runMsg && runMsg.t === 'run' && runMsg.request.entryPath === 'main.py')

    const checkMsg = validateHostMessage(
      {
        v: 1,
        t: 'check',
        id: 'req-1',
        request: { ...sampleRequest, mode: 'oneshot' },
        checkId: 'c1',
        check: { code: 'assert True', readsError: false },
      },
      'python',
    )
    assert.ok(checkMsg && checkMsg.t === 'check' && checkMsg.checkId === 'c1')
  })

  it('returns null for host-sent assets, extra keys, wrong version, mismatched ids, and kind violations', () => {
    // Host-sent assets rejected
    assert.equal(
      validateHostMessage(
        {
          v: 1,
          t: 'run',
          id: 'req-1',
          request: { ...sampleRequest, assets: { indexURL: 'https://evil.example/' } },
        },
        'python',
      ),
      null,
    )

    // Extra envelope key
    assert.equal(validateHostMessage({ v: 1, t: 'warmup', id: 'w1', extra: true }, 'python'), null)

    // Wrong version
    assert.equal(validateHostMessage({ v: 2, t: 'warmup', id: 'w1' }, 'python'), null)

    // Mismatched request.id vs envelope id
    assert.equal(
      validateHostMessage({ v: 1, t: 'run', id: 'other', request: sampleRequest }, 'python'),
      null,
    )

    // ruby-run forbids check messages and oneshot runs
    assert.equal(
      validateHostMessage(
        {
          v: 1,
          t: 'check',
          id: 'req-1',
          request: {
            ...sampleRequest,
            language: 'ruby',
            mode: 'oneshot',
            entryPath: 'main.rb',
            files: [{ path: 'main.rb', content: 'puts 1' }],
          },
          checkId: 'c1',
          check: { code: 'assert true', readsError: false },
        },
        'ruby-run',
      ),
      null,
    )

    // ruby-check forbids stdin messages
    assert.equal(
      validateHostMessage({ v: 1, t: 'stdin', id: 'req-1', value: 'hi' }, 'ruby-check'),
      null,
    )

    // stdin length limit
    assert.equal(
      validateHostMessage(
        { v: 1, t: 'stdin', id: 'req-1', value: 'x'.repeat(MAX_STDIN_CHARS + 1) },
        'python',
      ),
      null,
    )
  })
})

describe('frame-protocol: validateFrameMessage(value, kind)', () => {
  it('returns the validated message for ready, event (including ready event), and check_result', () => {
    assert.deepEqual(
      validateFrameMessage(
        { v: 1, t: 'ready', id: 'boot', kind: 'python', bootId: 'abc123' },
        'python',
      ),
      { v: 1, t: 'ready', id: 'boot', kind: 'python', bootId: 'abc123' },
    )
    assert.deepEqual(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: { type: 'ready', id: 'req-1', runtime: 'ruby' },
        },
        'ruby-check',
      ),
      {
        v: 1,
        t: 'event',
        id: 'req-1',
        event: { type: 'ready', id: 'req-1', runtime: 'ruby' },
      },
    )
    assert.deepEqual(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: { type: 'ready', id: 'req-1', runtime: 'ruby', bootId: 'b1' },
        },
        'ruby-check',
      ),
      {
        v: 1,
        t: 'event',
        id: 'req-1',
        event: { type: 'ready', id: 'req-1', runtime: 'ruby', bootId: 'b1' },
      },
    )
    assert.equal(isTerminalRunEvent({ type: 'ready', id: 'req-1', runtime: 'ruby' }), false)
    assert.equal(isTerminalRunEvent({ type: 'started', id: 'req-1', bootId: 'b1' }), false)
    assert.equal(
      isTerminalRunEvent({ type: 'timeout', id: 'req-1', phase: 'execution', limitMs: 3000 }),
      true,
    )
    assert.deepEqual(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: { type: 'output', id: 'req-1', stream: 'stdout', text: 'hi\n' },
        },
        'python',
      ),
      {
        v: 1,
        t: 'event',
        id: 'req-1',
        event: { type: 'output', id: 'req-1', stream: 'stdout', text: 'hi\n' },
      },
    )
    assert.deepEqual(
      validateFrameMessage(
        {
          v: 1,
          t: 'check_result',
          id: 'req-1',
          checkId: 'c1',
          verdict: { status: 'pass', message: 'Passed' },
          stdout: 'hi\n',
        },
        'ruby-check',
        { maxOutputChars: 100 },
      ),
      {
        v: 1,
        t: 'check_result',
        id: 'req-1',
        checkId: 'c1',
        verdict: { status: 'pass', message: 'Passed' },
        stdout: 'hi\n',
      },
    )
  })

  it('returns null for ruby-run check_result, input_request from ruby-check/js, mismatched event.id, and oversized payloads', () => {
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
        'ruby-run',
      ),
      null,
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
        'ruby-check',
      ),
      null,
    )
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: { type: 'input_request', id: 'req-1', prompt: '' },
        },
        'javascript',
      ),
      null,
    )

    // event.id must equal envelope id
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: { type: 'started', id: 'req-2', bootId: 'b1' },
        },
        'python',
      ),
      null,
    )

    // output chunk limit
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: {
            type: 'output',
            id: 'req-1',
            stream: 'stdout',
            text: 'x'.repeat(MAX_OUTPUT_EVENT_CHARS + 1),
          },
        },
        'python',
      ),
      null,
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
        'python',
      ),
      null,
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
        'python',
        { maxOutputChars: 100 },
      ),
      null,
    )

    // ready event requires runtime and must match frame kind
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: { type: 'ready', id: 'req-1', bootId: 'b1' },
        },
        'ruby-check',
      ),
      null,
    )
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: { type: 'ready', id: 'req-1', runtime: 'python', bootId: 'b1' },
        },
        'ruby-check',
      ),
      null,
    )

    // input_request prompt length limit
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: { type: 'input_request', id: 'req-1', prompt: 'p'.repeat(MAX_PROMPT_CHARS + 1) },
        },
        'python',
      ),
      null,
    )

    // finished stdout and stderr length limits
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: {
            type: 'finished',
            id: 'req-1',
            outcome: 'ok',
            exitCode: 0,
            stdout: 'x'.repeat(101),
            stderr: '',
            durationMs: 10,
          },
        },
        'python',
        { maxOutputChars: 100 },
      ),
      null,
    )
    assert.equal(
      validateFrameMessage(
        {
          v: 1,
          t: 'event',
          id: 'req-1',
          event: {
            type: 'finished',
            id: 'req-1',
            outcome: 'program_error',
            exitCode: 1,
            stdout: '',
            stderr: 'e'.repeat(101),
            durationMs: 10,
          },
        },
        'python',
        { maxOutputChars: 100 },
      ),
      null,
    )
  })
})
