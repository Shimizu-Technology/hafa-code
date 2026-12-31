import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { RunnerResponse } from '../workers/runnerProtocol'
import { useQuickRun } from './useQuickRun'

type Reply = Omit<RunnerResponse, 'id'>
const workers = vi.hoisted(() => [] as Array<EventTarget & { terminate: () => void; replies: unknown[]; ended: boolean }>)
const blocked = vi.hoisted(() => ({ now: false }))

vi.mock('../lib/codeRunner', async (original) => ({
  ...await original<typeof import('../lib/codeRunner')>(),
  projectKindDefinition: () => ({
    runner: {
      createWorker: () => {
        if (blocked.now) throw new DOMException('Not allowed', 'SecurityError')
        const worker = Object.assign(new EventTarget(), {
          replies: [] as Reply[],
          ended: false,
          terminate: () => { worker.ended = true },
          postMessage: ({ id }: { id: string }) => queueMicrotask(() => {
            for (const reply of worker.replies) worker.dispatchEvent(new MessageEvent('message', { data: { id, ...reply } }))
          }),
        })
        workers.push(worker)
        return worker
      },
    },
  }),
}))

afterEach(() => {
  cleanup()
  workers.length = 0
})

it('starts a new worker after one that never got JavaScript loaded', async () => {
  const { result } = renderHook(() => useQuickRun())
  act(() => { result.current.warm() })
  // What the worker sends when its download was cut off: a result, and no "started" before it.
  workers[0].replies = [{ type: 'result', stdout: '', stderr: 'both async and sync fetching of the wasm failed', exitCode: 1 }]
  expect((await result.current.run('route.js', '')).stderr).toContain('Check your connection')
  expect(workers[0].ended).toBe(true)

  act(() => { result.current.warm() })
  expect(workers).toHaveLength(2)
  workers[1].replies = [{ type: 'started' }, { type: 'output', stream: 'stdout', text: 'ok' }, { type: 'result', exitCode: 0 }]
  const started = vi.fn()
  expect(await result.current.run('route.js', '', started)).toEqual({ stdout: 'ok', stderr: '', finished: true })
  expect(started).toHaveBeenCalledTimes(1)
})

it('keeps the worker after a program that ran and failed', async () => {
  const { result } = renderHook(() => useQuickRun())
  act(() => { result.current.warm() })
  workers[0].replies = [{ type: 'started' }, { type: 'result', stdout: '', stderr: 'SyntaxError', exitCode: 1 }]
  expect((await result.current.run('route.js', '')).stderr).toBe('SyntaxError')
  expect(workers[0].ended).toBe(false)
})

it('says so when the browser will not start a worker', async () => {
  blocked.now = true
  const { result } = renderHook(() => useQuickRun())
  expect((await result.current.run('route.js', '')).stderr).toContain('could not load')
  blocked.now = false
})
