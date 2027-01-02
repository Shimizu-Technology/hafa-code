import { DefaultRubyVM } from '@ruby/wasm-wasi/dist/browser'
import { buildRubyFileTable, RUBY_REQUIRE_RELATIVE_RESOLVER, rubyStringLiteral } from '../fileStaging.js'
import { createRunOutput, type RunOutput } from '../limits.js'
import {
  installRunner,
  postRunnerMessage,
  RunnerValidationError,
  type RunRequest,
  type RunnerResponse,
  type RunnerResult,
} from '../protocol.js'
import { createStdinBridge } from '../stdinBridge.js'

const rubyModuleCache = new Map<string, Promise<WebAssembly.Module>>()

export function loadRubyWasmModule(wasmUrl: string): Promise<WebAssembly.Module> {
  if (!wasmUrl) {
    return Promise.reject(new RunnerValidationError('Ruby runtime requires an explicit wasmUrl.'))
  }
  const existing = rubyModuleCache.get(wasmUrl)
  if (existing) return existing
  const promise = fetch(wasmUrl, { credentials: 'omit' })
    .then((response) => {
      if (!response.ok) throw new Error(`Could not load Ruby runtime (HTTP ${response.status}).`)
      return response.arrayBuffer()
    })
    .then((buffer) => WebAssembly.compile(buffer))
    .catch((error) => {
      rubyModuleCache.delete(wasmUrl)
      throw error
    })
  rubyModuleCache.set(wasmUrl, promise)
  return promise
}

function captureRubyOutput(output: RunOutput, args: unknown[], streamName: 'stdout' | 'stderr', ensureNewline = false) {
  const text = args.map(String).join(' ')
  if (!text) return
  output.write(streamName, ensureNewline && !text.endsWith('\n') ? `${text}\n` : text)
}

export interface InteractiveRubyRunContext {
  post?: (message: RunnerResponse) => void
  onInputBridge?: (id: string, bridge: ReturnType<typeof createStdinBridge> | null) => void
}

/**
 * Runs a Ruby multi-file program interactively using `DefaultRubyVM` (with JS bridge
 * for async `gets` via `JS.global.__hafa_gets.await`). Keep this separate from check mode,
 * which strips `rb-js-abi-host` and uses one-shot authored input.
 */
export async function runRubyInteractive(
  module: WebAssembly.Module,
  request: RunRequest,
  context: InteractiveRubyRunContext = {},
): Promise<RunnerResult> {
  const post = context.post ?? postRunnerMessage
  const { id, code, files, entryPath, stdin = '' } = request
  const output = createRunOutput(id, post)
  const stdinQueue = (stdin.match(/[^\n]*\n|[^\n]+/g) ?? [])[Symbol.iterator]()
  const originalLog = console.log
  const originalWarn = console.warn
  const globalTarget = globalThis as { __hafa_gets?: () => Promise<string> }
  const previousGets = globalTarget.__hafa_gets

  const inputBridge = createStdinBridge(() => {
    output.flush()
    post({ id, type: 'input_request' })
  })
  context.onInputBridge?.(id, inputBridge)

  const readLine = () => {
    const queuedLine = stdinQueue.next()
    if (!queuedLine.done) return Promise.resolve(queuedLine.value)
    return inputBridge.read().then((value) => (value.endsWith('\n') ? value : `${value}\n`))
  }

  globalTarget.__hafa_gets = readLine
  console.log = (...args: unknown[]) => captureRubyOutput(output, args, 'stdout', false)
  console.warn = (...args: unknown[]) => captureRubyOutput(output, args, 'stderr', false)

  try {
    const { vm } = await DefaultRubyVM(module, { consolePrint: true })
    post({ id, type: 'started' })

    try {
      const { entryPath: safeEntry, fileMap } = buildRubyFileTable(files, entryPath, code)
      const rubyHash = Object.entries(fileMap)
        .map(([path, content]) => `${rubyStringLiteral(path)} => ${rubyStringLiteral(content)}`)
        .join(', ')

      await vm.evalAsync(`
        require 'js'
        STDOUT.sync = true
        STDERR.sync = true
        $hafa_code_files = { ${rubyHash} }
        $hafa_code_loaded = {}
        ${RUBY_REQUIRE_RELATIVE_RESOLVER}

        module Kernel
          def gets(*)
            STDOUT.flush
            JS.global.__hafa_gets.await.to_s
          end

          def require_relative(path)
            caller_path = caller_locations(1, 1)&.first&.path.to_s
            candidate = $hafa_code_resolve_path.call(caller_path, path)
            source = $hafa_code_files[candidate]
            raise LoadError, "cannot load such file -- #{path}" unless source
            return false if $hafa_code_loaded[candidate]

            $hafa_code_loaded[candidate] = true
            TOPLEVEL_BINDING.eval(source, candidate, 1)
            true
          end
        end

        class << STDIN
          def gets(*)
            STDOUT.flush
            JS.global.__hafa_gets.await.to_s
          end
        end

        TOPLEVEL_BINDING.eval($hafa_code_files.fetch(${rubyStringLiteral(safeEntry)}), ${rubyStringLiteral(safeEntry)}, 1)
        STDOUT.flush
      `)
    } catch (error) {
      if (!output.limited) {
        captureRubyOutput(output, [error instanceof Error ? error.message : String(error)], 'stderr', true)
      }
    }
  } finally {
    console.log = originalLog
    console.warn = originalWarn
    globalTarget.__hafa_gets = previousGets
    inputBridge.abort()
    context.onInputBridge?.(id, null)
    output.flush()
  }

  return {
    stdout: output.stdout(),
    stderr: output.stderr(),
    exitCode: output.hasStderr() || output.limited ? 1 : 0,
  }
}

export function installRubyRunner(defaultWasmUrl?: string) {
  const inputBridges = new Map<string, ReturnType<typeof createStdinBridge>>()
  installRunner(
    async (request) => {
      const wasmUrl = request.wasmUrl ?? defaultWasmUrl
      if (!wasmUrl) throw new RunnerValidationError('Missing Ruby wasmUrl.')
      const module = await loadRubyWasmModule(wasmUrl)
      return runRubyInteractive(module, request, {
        onInputBridge: (id, bridge) => {
          if (bridge) inputBridges.set(id, bridge)
          else inputBridges.delete(id)
        },
      })
    },
    {
      onStdin: ({ id, value }) => inputBridges.get(id)?.write(value),
      onAbort: ({ id }) => inputBridges.get(id)?.abort(),
      onWarmup: async ({ wasmUrl }) => {
        const resolved = wasmUrl ?? defaultWasmUrl
        if (resolved) await loadRubyWasmModule(resolved)
      },
    },
  )
}
