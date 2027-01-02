import { newQuickJSWASMModule, newVariant, RELEASE_SYNC, shouldInterruptAfterDeadline, type QuickJSHandle, type QuickJSWASMModule } from 'quickjs-emscripten'
import { bundleJavaScriptProject } from '../fileStaging.js'
import { createRunOutput } from '../limits.js'
import {
  installRunner,
  postRunnerMessage,
  RunnerValidationError,
  type RunRequest,
  type RunnerResponse,
  type RunnerResult,
} from '../protocol.js'

const quickJsCache = new Map<string, Promise<QuickJSWASMModule>>()

export function loadQuickJsRuntime(wasmUrl: string): Promise<QuickJSWASMModule> {
  if (!wasmUrl) {
    return Promise.reject(new RunnerValidationError('JavaScript runtime requires an explicit wasmUrl.'))
  }
  const existing = quickJsCache.get(wasmUrl)
  if (existing) return existing
  const promise = newQuickJSWASMModule(
    newVariant(RELEASE_SYNC, { wasmLocation: wasmUrl }),
  ).catch((error) => {
    quickJsCache.delete(wasmUrl)
    throw error
  })
  quickJsCache.set(wasmUrl, promise)
  return promise
}

export function stringifyQuickJsValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'undefined') return 'undefined'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export async function runJavaScriptInteractive(
  quickjs: QuickJSWASMModule,
  request: RunRequest,
  post: (message: RunnerResponse) => void = postRunnerMessage,
): Promise<RunnerResult> {
  const { id, code, timeoutMs, files, entryPath } = request
  const runtime = quickjs.newRuntime({
    interruptHandler: shouldInterruptAfterDeadline(Date.now() + timeoutMs),
    memoryLimitBytes: 8 * 1024 * 1024,
    maxStackSizeBytes: 512 * 1024,
  })
  const vm = runtime.newContext()
  const output = createRunOutput(id, post)

  const writeConsole = (stream: 'stdout' | 'stderr', values: QuickJSHandle[]) => {
    if (output.limited) return
    const line = values.map((value) => stringifyQuickJsValue(vm.dump(value))).join(' ')
    output.write(stream, `${line}\n`)
  }

  try {
    const consoleHandle = vm.newObject()
    const logHandle = vm.newFunction('log', (...args) => {
      writeConsole('stdout', args)
      return vm.undefined
    })
    const warnHandle = vm.newFunction('warn', (...args) => {
      writeConsole('stderr', args)
      return vm.undefined
    })
    const printHandle = vm.newFunction('print', (...args) => {
      writeConsole('stdout', args)
      return vm.undefined
    })

    vm.setProp(consoleHandle, 'log', logHandle)
    vm.setProp(consoleHandle, 'info', logHandle)
    vm.setProp(consoleHandle, 'warn', warnHandle)
    vm.setProp(consoleHandle, 'error', warnHandle)
    vm.setProp(vm.global, 'console', consoleHandle)
    vm.setProp(vm.global, 'print', printHandle)

    logHandle.dispose()
    warnHandle.dispose()
    printHandle.dispose()
    consoleHandle.dispose()

    post({ id, type: 'started' })

    const bundled = bundleJavaScriptProject(files, entryPath, code)
    const result = vm.evalCode(bundled.code, bundled.entryPath)
    if (result.error) {
      if (!output.limited) output.write('stderr', `${stringifyQuickJsValue(vm.dump(result.error))}\n`)
      result.error.dispose()
    } else {
      result.value.dispose()
    }
  } finally {
    vm.dispose()
    runtime.dispose()
    output.flush()
  }

  return {
    stdout: output.stdout(),
    stderr: output.stderr(),
    exitCode: output.hasStderr() || output.limited ? 1 : 0,
  }
}

export function installJavaScriptRunner(defaultWasmUrl?: string) {
  installRunner(async (request) => {
    const wasmUrl = request.wasmUrl ?? defaultWasmUrl
    if (!wasmUrl) throw new RunnerValidationError('Missing QuickJS wasmUrl.')
    const quickjs = await loadQuickJsRuntime(wasmUrl)
    return runJavaScriptInteractive(quickjs, request)
  }, {
    onWarmup: async ({ wasmUrl }) => {
      const resolved = wasmUrl ?? defaultWasmUrl
      if (resolved) await loadQuickJsRuntime(resolved)
    },
  })
}
