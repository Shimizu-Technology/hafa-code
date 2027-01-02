import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createExecutionTimer, createRunOutput } from '../dist/limits.js'
import { MAX_OUTPUT_EVENT_CHARS } from '../dist/protocol.js'

describe('limits: createRunOutput', () => {
  it('chunks output events to <= 16,384 chars and enforces host-set outputChars cap', () => {
    const events = []
    let limitTriggered = 0
    const output = createRunOutput('run-1', (event) => events.push(event), {
      maxChars: 20_000,
      onLimit: () => {
        limitTriggered += 1
      },
    })

    const accepted = output.write('stdout', 'a'.repeat(18_000))
    assert.equal(accepted, true)
    output.flush()
    assert.equal(output.limited, false)

    const capped = output.write('stdout', 'b'.repeat(5_000))
    assert.equal(capped, false)
    assert.equal(output.limited, true)
    assert.equal(limitTriggered, 1)

    // Subsequent writes are ignored after cap is reached
    assert.equal(output.write('stdout', 'ignored'), false)
    output.flush()

    assert.equal(output.stdout().length, 20_000)
    assert.equal(output.stdout(), 'a'.repeat(18_000) + 'b'.repeat(2_000))
    assert.ok(events.length >= 2)
    for (const event of events) {
      assert.equal(event.type, 'output')
      assert.equal(event.id, 'run-1')
      assert.ok(event.text.length <= MAX_OUTPUT_EVENT_CHARS)
    }
    assert.equal(events.map((e) => e.text).join(''), output.stdout())
  })

  it('cancels pending flush timer when flush() is called', () => {
    let scheduled = 0
    let cleared = 0
    const output = createRunOutput('run-2', () => {}, {
      now: () => 0,
      schedule: () => {
        scheduled += 1
        return /** @type {any} */ (scheduled)
      },
      clearSchedule: () => {
        cleared += 1
      },
    })

    output.write('stdout', 'hello')
    assert.equal(scheduled, 1)
    output.flush()
    assert.equal(cleared, 1)
  })
})

describe('limits: createExecutionTimer', () => {
  it('pauses execution budget while waiting for input and resumes remaining budget', () => {
    let nowMs = 0
    let nextTimerId = 1
    const timers = new Map()
    let startupTimedOut = 0
    let executionTimedOut = 0

    const timer = createExecutionTimer({
      startupTimeoutMs: 30_000,
      executionTimeoutMs: 5_000,
      onStartupTimeout: () => {
        startupTimedOut += 1
      },
      onExecutionTimeout: () => {
        executionTimedOut += 1
      },
      now: () => nowMs,
      setTimer: (cb, delayMs) => {
        const id = nextTimerId++
        timers.set(id, { cb, fireAt: nowMs + delayMs })
        return /** @type {any} */ (id)
      },
      clearTimer: (id) => {
        timers.delete(id)
      },
    })

    const advance = (ms) => {
      nowMs += ms
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.fireAt <= nowMs) {
          timers.delete(id)
          entry.cb()
        }
      }
    }

    timer.startStartup()
    assert.equal(timer.getState().phase, 'startup')
    advance(1_000)
    assert.equal(startupTimedOut, 0)

    timer.startExecution(true)
    assert.equal(timer.getState().phase, 'executing')
    advance(1_200)

    // Pause for 10 seconds during input (> 5s execution limit)
    timer.pauseForInput()
    assert.equal(timer.getState().phase, 'input')
    assert.equal(timer.getState().remainingMs, 3_800)
    advance(10_000)
    assert.equal(executionTimedOut, 0)

    // Resume and verify remaining 3.8s budget still enforces timeout
    timer.resumeAfterInput()
    assert.equal(timer.getState().phase, 'executing')
    assert.equal(timer.getState().pausedCount, 1)
    assert.equal(timer.getState().totalPausedMs, 10_000)

    advance(3_700)
    assert.equal(executionTimedOut, 0)
    advance(200)
    assert.equal(executionTimedOut, 1)
    assert.equal(startupTimedOut, 0)
  })

  it('fires startup timeout when startup exceeds limit and cancels cleanly on stop()', () => {
    let nowMs = 0
    let startupTimedOut = 0
    const timers = new Map()
    let idSeq = 1

    const timer = createExecutionTimer({
      startupTimeoutMs: 1_000,
      executionTimeoutMs: 3_000,
      onStartupTimeout: () => {
        startupTimedOut += 1
      },
      onExecutionTimeout: () => {
        assert.fail('execution timeout should not fire')
      },
      now: () => nowMs,
      setTimer: (cb, delayMs) => {
        const id = idSeq++
        timers.set(id, { cb, fireAt: nowMs + delayMs })
        return /** @type {any} */ (id)
      },
      clearTimer: (id) => timers.delete(id),
    })

    timer.startStartup()
    nowMs += 1_000
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.fireAt <= nowMs) {
        timers.delete(id)
        entry.cb()
      }
    }
    assert.equal(startupTimedOut, 1)

    timer.startExecution(true)
    timer.stop()
    assert.equal(timers.size, 0)
    assert.equal(timer.getState().phase, 'idle')
  })
})
