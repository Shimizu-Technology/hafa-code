import {
  ConsoleStdout,
  Directory,
  Fd,
  File,
  OpenFile,
  PreopenDirectory,
  WASI,
  wasi as wasiDefs,
  type Inode,
} from '@bjorn3/browser_wasi_shim'
import { RubyVM } from '@ruby/wasm-wasi'
import {
  verifyBinaryIntegrity,
  type BinaryAsset,
  type BinarySource,
} from '../integrity.js'
import { createRunOutput } from '../limits.js'
import {
  buildRubyFileTable,
  RUBY_REQUIRE_RELATIVE_RESOLVER,
  rubyStringLiteral,
  safeProjectPath,
  stageProjectFiles,
} from '../project-files.js'
import {
  MAX_STDIN_CHARS,
  randomHex,
  RUNTIME_VERSIONS,
  RunnerValidationError,
  type RunEvent,
  type RunOutcome,
  type RunRequest,
  type RuntimeFile,
  type RuntimeLanguage,
} from '../protocol.js'
import {
  createStdinBridge,
  RunStoppedError,
  splitAuthoredInputLines,
  type StdinBridge,
} from '../stdin.js'
import { locateError } from '../traceback.js'

export const WORKER_LANGUAGE: RuntimeLanguage = 'ruby'
export const WORKER_RUNTIME_VERSION = RUNTIME_VERSIONS.ruby

const JS_BRIDGE_DISABLED = 'JavaScript access is turned off in the code runner.'
const RUBY_WASI_ARGS = ['ruby.wasm', '--disable-gems', '-EUTF-8', '-W0', '-e_=0']

const rubyModuleCache = new Map<string, Promise<WebAssembly.Module>>()
const utf8Encoder = new TextEncoder()

export interface RubyLoadOptions {
  /** Fallback fetch URL when `wasmBytes` / `wasm` is not supplied. */
  wasmUrl?: string
  /** Optional pre-fetched `ruby.wasm` bytes handed in by the host (verified before compiling). */
  wasmBytes?: BinarySource
  /** Pinned SRI/hex integrity digest (required whenever `wasmBytes` is supplied; also checked on fetch if set). */
  integrity?: string
  /** Optional `{ bytes, integrity }` bundle alternative to `wasmBytes` + `integrity`. */
  wasm?: BinaryAsset
  /** Called once the Ruby WebAssembly module has finished loading/compiling. */
  onReady?: () => void
}

export interface RubyRunContext {
  post(event: RunEvent): void
  onInputBridge?(bridge: StdinBridge): void
}

export interface RubyHarnessOptions {
  source: string
  nonce: string
  extraFiles: Record<string, string>
  /** Called once the fresh Ruby WASI VM has finished booting, right before `vm.eval(h.source)`. */
  onReady?: () => void
}

export interface RubyHarnessResult {
  stdout: string
  fd2Raw: string
  outcome: RunOutcome | 'timeout'
}

/** A WASI stdin fd that yields its bytes once and then returns EOF. */
class OneShotStdin extends Fd {
  private data: Uint8Array

  constructor(text: string) {
    super()
    this.data = utf8Encoder.encode(text)
  }

  fd_fdstat_get() {
    return { ret: 0, fdstat: new wasiDefs.Fdstat(wasiDefs.FILETYPE_CHARACTER_DEVICE, 0) }
  }

  fd_read(size: number) {
    const slice = this.data.slice(0, size)
    this.data = this.data.subarray(slice.length)
    return { ret: 0, data: slice }
  }
}

function buildDirectoryTree(files: readonly RuntimeFile[]): Directory {
  const rootMap = new Map<string, Inode>()
  for (const file of files) {
    const segments = file.path.split('/')
    let current = rootMap
    for (let i = 0; i < segments.length - 1; i += 1) {
      const dirName = segments[i]
      const existing = current.get(dirName)
      if (existing instanceof Directory) {
        current = existing.contents
      } else {
        const nextDir = new Directory(new Map<string, Inode>())
        current.set(dirName, nextDir)
        current = nextDir.contents
      }
    }
    const fileName = segments[segments.length - 1]
    current.set(fileName, new File(utf8Encoder.encode(file.content), { readonly: true }))
  }
  return new Directory(rootMap)
}

function validateExtraFileName(name: string): string {
  const safe = safeProjectPath(name)
  if (safe.includes('/')) {
    throw new RunnerValidationError(`Ruby extraFile must be a top-level name under /csg/: ${name}`)
  }
  if (safe === 'project' || safe === 'stdout.txt') {
    throw new RunnerValidationError(`Ruby extraFile collides with reserved /csg/${safe}`)
  }
  return safe
}

function stripRubyCrashNoise(raw: string): string {
  return raw
    .split('\n-- Control frame information')[0]
    .split('-- Control frame information')[0]
}

function disableJsBridge(imports: WebAssembly.Imports): void {
  const host = imports['rb-js-abi-host'] as Record<string, unknown> | undefined
  if (!host) return
  for (const name of Object.keys(host)) {
    // Raised by Ruby itself for an unsafe VM operation; reaches nothing outside the VM.
    if (name === 'rb_wasm_throw_prohibit_rewind_exception') continue
    host[name] = () => {
      throw new Error(JS_BRIDGE_DISABLED)
    }
  }
}

/**
 * Loads and compiles the Ruby WebAssembly module.
 * - Accepts pre-fetched `ruby.wasm` bytes (`ArrayBuffer | Uint8Array`) with a pinned `integrity`
 *   digest, verifying the integrity BEFORE calling `WebAssembly.compile` (refusing on mismatch).
 * - Falls back to fetching `wasmUrl` when no bytes are provided (and verifies `integrity` if given).
 */
export async function loadRubyModule(
  wasmUrlOrOptions: string | RubyLoadOptions,
): Promise<WebAssembly.Module> {
  const options: RubyLoadOptions =
    typeof wasmUrlOrOptions === 'string' ? { wasmUrl: wasmUrlOrOptions } : wasmUrlOrOptions

  const wasmBytes = options.wasm?.bytes ?? options.wasmBytes
  const integrity = options.wasm?.integrity ?? options.integrity

  if (wasmBytes !== undefined) {
    if (!integrity) {
      throw new RunnerValidationError('Ruby wasmBytes require a pinned integrity digest.')
    }
    // Always verify bytes BEFORE touching the cache or compiling.
    const verified = await verifyBinaryIntegrity(wasmBytes, integrity, 'ruby.wasm')
    const cacheKey = `bytes:${integrity}`
    const existing = rubyModuleCache.get(cacheKey)
    if (existing) {
      const mod = await existing
      options.onReady?.()
      return mod
    }
    const promise = WebAssembly.compile(verified).catch((error) => {
      rubyModuleCache.delete(cacheKey)
      throw error
    })
    rubyModuleCache.set(cacheKey, promise)
    const mod = await promise
    options.onReady?.()
    return mod
  }

  const wasmUrl = options.wasmUrl
  if (!wasmUrl) {
    throw new RunnerValidationError('Ruby runtime requires either wasmBytes or an explicit wasmUrl.')
  }
  const cacheKey = `url:${wasmUrl}|${integrity ?? ''}`
  const existing = rubyModuleCache.get(cacheKey)
  if (existing) {
    const mod = await existing
    options.onReady?.()
    return mod
  }
  const promise = fetch(wasmUrl, { credentials: 'omit' })
    .then((response) => {
      if (!response.ok) {
        throw new Error(`Could not load Ruby runtime (HTTP ${response.status}).`)
      }
      return response.arrayBuffer()
    })
    .then(async (buffer) => {
      if (integrity) {
        const verified = await verifyBinaryIntegrity(buffer, integrity, 'ruby.wasm')
        return WebAssembly.compile(verified)
      }
      return WebAssembly.compile(buffer)
    })
    .catch((error) => {
      rubyModuleCache.delete(cacheKey)
      throw error
    })
  rubyModuleCache.set(cacheKey, promise)
  const mod = await promise
  options.onReady?.()
  return mod
}

export function resetRubyModuleCache(): void {
  rubyModuleCache.clear()
}

/**
 * Interactive Ruby runner (`ruby-run` frame only).
 * Enables `require 'js'` for async `gets` via `JS.global.__hafa_gets.await` and streams
 * stdout/stderr directly from WASI fds without monkey-patching `console.log`.
 */
export async function runRubyInteractive(
  mod: WebAssembly.Module,
  req: RunRequest,
  ctx: RubyRunContext,
): Promise<void> {
  if (req.language !== 'ruby') {
    ctx.post({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: `runRubyInteractive received language "${req.language}".`,
    })
    return
  }

  let staged: ReturnType<typeof stageProjectFiles>
  let fileTable: ReturnType<typeof buildRubyFileTable>
  try {
    staged = stageProjectFiles(req.files, req.entryPath)
    fileTable = buildRubyFileTable(staged.files, staged.entryPath)
  } catch (error) {
    ctx.post({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }

  const startedAt = performance.now()
  const bootId = randomHex(16)
  const output = createRunOutput(req.id, ctx.post, { maxChars: req.limits.outputChars })
  const stdoutDecoder = new TextDecoder()
  const stderrDecoder = new TextDecoder()
  const globalTarget = globalThis as { __hafa_gets?: () => Promise<string> }
  const previousGets = globalTarget.__hafa_gets
  let outcome: RunOutcome = 'ok'
  let traceback: string | undefined
  let location: { path: string; line: number } | undefined

  const inputBridge = createStdinBridge((prompt) => {
    output.flush()
    ctx.post({ type: 'input_request', id: req.id, prompt })
  })
  ctx.onInputBridge?.(inputBridge)

  globalTarget.__hafa_gets = () =>
    inputBridge.read('').then((value) => (value.endsWith('\n') ? value : `${value}\n`))

  try {
    const projectDir = buildDirectoryTree(staged.files)
    const csgDir = new Map<string, Inode>([['project', projectDir]])
    const stdoutFd = new ConsoleStdout((bytes: Uint8Array) => {
      const text = stdoutDecoder.decode(bytes, { stream: true })
      if (text) output.write('stdout', text)
    })
    const stderrFd = new ConsoleStdout((bytes: Uint8Array) => {
      const text = stderrDecoder.decode(bytes, { stream: true })
      if (text) output.write('stderr', text)
    })
    const fds = [
      new OpenFile(new File([])),
      stdoutFd,
      stderrFd,
      new PreopenDirectory('/csg', csgDir),
    ]
    const wasi = new WASI(RUBY_WASI_ARGS, [], fds, { debug: false })
    const { vm } = await RubyVM.instantiateModule({
      module: mod,
      wasip1: wasi,
      args: RUBY_WASI_ARGS,
    } as Parameters<typeof RubyVM.instantiateModule>[0])

    ctx.post({ type: 'ready', id: req.id, bootId })
    ctx.post({ type: 'started', id: req.id, bootId })

    const rubyHash = Object.entries(fileTable.fileMap)
      .map(([filePath, content]) => `${rubyStringLiteral(filePath)} => ${rubyStringLiteral(content)}`)
      .join(', ')

    try {
      await vm.evalAsync(`
        require 'js'
        STDOUT.sync = true
        STDERR.sync = true
        Dir.chdir('/csg/project') rescue nil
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
            source = candidate ? $hafa_code_files[candidate] : nil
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

        begin
          TOPLEVEL_BINDING.eval($hafa_code_files.fetch(${rubyStringLiteral(fileTable.entryPath)}), ${rubyStringLiteral(fileTable.entryPath)}, 1)
        rescue SystemExit => e
          raise unless e.success?
        ensure
          STDOUT.flush rescue nil
          STDERR.flush rescue nil
        end
      `)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (inputBridge.isAborted() || error instanceof RunStoppedError) {
        outcome = 'stopped'
      } else if (output.limited) {
        outcome = 'output_limit'
      } else {
        outcome = 'program_error'
        traceback = message
        location = locateError(
          'ruby',
          message,
          staged.files.map((file) => file.path),
        )
        output.write('stderr', message.endsWith('\n') ? message : `${message}\n`)
      }
    }

    const tailOut = stdoutDecoder.decode()
    if (tailOut) output.write('stdout', tailOut)
    const tailErr = stderrDecoder.decode()
    if (tailErr) output.write('stderr', tailErr)

    if (outcome === 'ok' && output.limited) {
      outcome = 'output_limit'
    }
  } finally {
    globalTarget.__hafa_gets = previousGets
    inputBridge.abort()
    output.flush()
  }

  ctx.post({
    type: 'finished',
    id: req.id,
    outcome,
    exitCode: outcome === 'ok' ? 0 : 1,
    stdout: output.stdout(),
    stderr: output.stderr(),
    ...(traceback ? { traceback } : {}),
    ...(location ? { location } : {}),
    durationMs: Math.round(performance.now() - startedAt),
  })
}

/**
 * One-shot Ruby runner with NO JavaScript bridge (`ruby-check` frame / staff runs).
 * Never emits `input_request`. Authored `stdin` is read synchronously; exhausting it
 * finishes with `outcome: 'needs_input'`.
 */
export async function runRubyOneShot(
  mod: WebAssembly.Module,
  req: RunRequest,
  ctx: { post(event: RunEvent): void },
): Promise<void> {
  if (req.language !== 'ruby') {
    ctx.post({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: `runRubyOneShot received language "${req.language}".`,
    })
    return
  }
  if (req.mode !== 'oneshot') {
    ctx.post({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: 'runRubyOneShot requires oneshot mode.',
    })
    return
  }
  if (req.stdin !== undefined && req.stdin.length > MAX_STDIN_CHARS) {
    ctx.post({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: `stdin exceeds ${MAX_STDIN_CHARS} characters.`,
    })
    return
  }

  let staged: ReturnType<typeof stageProjectFiles>
  let fileTable: ReturnType<typeof buildRubyFileTable>
  try {
    staged = stageProjectFiles(req.files, req.entryPath)
    fileTable = buildRubyFileTable(staged.files, staged.entryPath)
  } catch (error) {
    ctx.post({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }

  const startedAt = performance.now()
  const bootId = randomHex(16)
  const output = createRunOutput(req.id, ctx.post, { maxChars: req.limits.outputChars })
  const stdoutDecoder = new TextDecoder()
  const stderrDecoder = new TextDecoder()
  const rawStderrChunks: string[] = []
  const authoredLines = splitAuthoredInputLines(req.stdin)
  const sentinel = randomHex(16)
  const needsInputMarker = `__HAFA_NEEDS_INPUT_${sentinel}__`
  const errorMarker = `__HAFA_ERR_${sentinel}__`

  let outcome: RunOutcome = 'ok'
  let traceback: string | undefined
  let location: { path: string; line: number } | undefined

  try {
    const projectDir = buildDirectoryTree(staged.files)
    const csgDir = new Map<string, Inode>([
      ['project', projectDir],
      ['files.json', new File(utf8Encoder.encode(JSON.stringify(fileTable.fileMap)), { readonly: true })],
      ['entry.txt', new File(utf8Encoder.encode(fileTable.entryPath), { readonly: true })],
      ['authored_stdin.json', new File(utf8Encoder.encode(JSON.stringify(authoredLines)), { readonly: true })],
    ])
    const stdoutFd = new ConsoleStdout((bytes: Uint8Array) => {
      const text = stdoutDecoder.decode(bytes, { stream: true })
      if (text) output.write('stdout', text)
    })
    const stderrFd = new ConsoleStdout((bytes: Uint8Array) => {
      const text = stderrDecoder.decode(bytes, { stream: true })
      if (text) rawStderrChunks.push(text)
    })
    const fds = [
      new OneShotStdin(''),
      stdoutFd,
      stderrFd,
      new PreopenDirectory('/csg', csgDir),
    ]
    const wasi = new WASI(RUBY_WASI_ARGS, [], fds, { debug: false })
    const { vm } = await RubyVM.instantiateModule({
      module: mod,
      wasip1: wasi,
      args: RUBY_WASI_ARGS,
      addToImports: disableJsBridge,
    } as Parameters<typeof RubyVM.instantiateModule>[0])

    ctx.post({ type: 'ready', id: req.id, bootId })
    ctx.post({ type: 'started', id: req.id, bootId })

    try {
      vm.eval(`
        require 'json'
        STDOUT.sync = true
        STDERR.sync = true
        Dir.chdir('/csg/project') rescue nil
        hafa_files = JSON.parse(File.read('/csg/files.json', encoding: 'UTF-8'))
        hafa_entry = File.read('/csg/entry.txt', encoding: 'UTF-8')
        hafa_loaded = {}
        authored_lines = JSON.parse(File.read('/csg/authored_stdin.json', encoding: 'UTF-8'))
        authored_cursor = 0
        needs_input_err = Class.new(Exception)
        ${RUBY_REQUIRE_RELATIVE_RESOLVER}
        resolve_rel = $hafa_code_resolve_path
        $hafa_code_resolve_path = nil

        read_authored = -> {
          STDOUT.flush rescue nil
          if authored_cursor >= authored_lines.length
            Kernel.instance_method(:raise).bind_call(nil, needs_input_err, 'Needs input')
          end
          line = authored_lines[authored_cursor]
          authored_cursor += 1
          "#{line}\\n"
        }

        Kernel.module_eval do
          define_method(:gets) { |*| read_authored.call }
          define_method(:require_relative) do |rel_path|
            caller_path = caller_locations(1, 1)&.first&.path.to_s
            candidate = resolve_rel.call(caller_path, rel_path)
            source = candidate ? hafa_files[candidate] : nil
            Kernel.instance_method(:raise).bind_call(nil, LoadError, "cannot load such file -- #{rel_path}") unless source
            return false if hafa_loaded[candidate]
            hafa_loaded[candidate] = true
            Binding.instance_method(:eval).bind_call(TOPLEVEL_BINDING, source, candidate, 1)
            true
          end
          module_function :gets, :require_relative
        end
        STDIN.singleton_class.define_method(:gets) { |*| read_authored.call }

        begin
          TOPLEVEL_BINDING.eval(hafa_files.fetch(hafa_entry), hafa_entry, 1)
        rescue needs_input_err
          STDERR.write(${JSON.stringify(`\n${needsInputMarker}\n`)})
        rescue SystemExit => e
          unless e.success?
            STDERR.write(${JSON.stringify(`\n${errorMarker}:`)})
            STDERR.write("SystemExit: Program exited with status #{e.status}\\n")
          end
        rescue Exception => e
          bt = (e.backtrace || []).join("\\n")
          STDERR.write(${JSON.stringify(`\n${errorMarker}:`)})
          STDERR.write("#{e.class}: #{e.message}\\n#{bt}\\n")
        ensure
          STDOUT.flush rescue nil
          STDERR.flush rescue nil
        end
      `)
    } catch (error) {
      const message =
        error instanceof Error && error.message.includes(JS_BRIDGE_DISABLED)
          ? JS_BRIDGE_DISABLED
          : error instanceof Error
            ? error.message
            : String(error)
      outcome = 'program_error'
      traceback = message
    }

    const tailOut = stdoutDecoder.decode()
    if (tailOut) output.write('stdout', tailOut)
    const tailErr = stderrDecoder.decode()
    if (tailErr) rawStderrChunks.push(tailErr)

    const rawStderr = stripRubyCrashNoise(rawStderrChunks.join(''))
    if (rawStderr.includes(needsInputMarker)) {
      outcome = 'needs_input'
    } else if (rawStderr.includes(`${errorMarker}:`)) {
      const idx = rawStderr.indexOf(`${errorMarker}:`)
      const before = rawStderr.slice(0, idx).trim()
      const errDetail = rawStderr.slice(idx + errorMarker.length + 1).trim()
      const combinedErr = [before, errDetail].filter(Boolean).join('\n')
      outcome = 'program_error'
      traceback = combinedErr
      location = locateError(
        'ruby',
        errDetail,
        staged.files.map((file) => file.path),
      )
      if (!output.limited && combinedErr) {
        output.write('stderr', `${combinedErr}\n`)
      }
    } else if (traceback) {
      const cleanBefore = rawStderr.trim()
      const combinedErr = [cleanBefore, traceback].filter(Boolean).join('\n')
      traceback = combinedErr
      location = locateError(
        'ruby',
        combinedErr,
        staged.files.map((file) => file.path),
      )
      if (!output.limited && combinedErr) {
        output.write('stderr', `${combinedErr}\n`)
      }
    } else if (rawStderr.trim()) {
      output.write('stderr', rawStderr)
    }

    if (outcome === 'ok' && output.limited) {
      outcome = 'output_limit'
    }
  } finally {
    output.flush()
  }

  ctx.post({
    type: 'finished',
    id: req.id,
    outcome,
    exitCode: outcome === 'ok' ? 0 : 1,
    stdout: output.stdout(),
    stderr: output.stderr(),
    ...(traceback ? { traceback } : {}),
    ...(location ? { location } : {}),
    durationMs: Math.round(performance.now() - startedAt),
  })
}

/**
 * Two-phase Ruby harness primitive with the pinned WASI layout:
 * - project files staged under `/csg/project`
 * - `extraFiles` staged at `/csg/<name>` outside `/csg/project`
 * - fd 0 = `OneShotStdin(h.nonce)` (the nonce goes ONLY through fd 0)
 * - fd 1 = `/csg/stdout.txt` (readable by the harness as `output`)
 * - fd 2 = raw stderr returned as `fd2Raw`
 * - `rb-js-abi-host` disabled
 * - harness main script launched with `vm.eval(h.source)`, never mounted under `/csg/project`
 */
export async function runRubyHarness(
  mod: WebAssembly.Module,
  req: RunRequest,
  h: RubyHarnessOptions,
): Promise<RubyHarnessResult> {
  if (req.language !== 'ruby') {
    throw new RunnerValidationError(`runRubyHarness received language "${req.language}".`)
  }
  if (req.mode !== 'oneshot') {
    throw new RunnerValidationError('runRubyHarness requires oneshot mode.')
  }
  if (typeof h.source !== 'string' || !h.source.trim()) {
    throw new RunnerValidationError('Ruby harness source must be a non-empty string.')
  }
  if (typeof h.nonce !== 'string' || h.nonce.length === 0) {
    throw new RunnerValidationError('Ruby harness requires a non-empty nonce.')
  }

  const staged = stageProjectFiles(req.files, req.entryPath)
  const projectDir = buildDirectoryTree(staged.files)
  const stdoutFile = new File([])
  const csgEntries = new Map<string, Inode>([
    ['project', projectDir],
    ['stdout.txt', stdoutFile],
  ])

  for (const [name, content] of Object.entries(h.extraFiles ?? {})) {
    const safeName = validateExtraFileName(name)
    if (typeof content !== 'string') {
      throw new RunnerValidationError(`Ruby extraFile "${safeName}" content must be a string.`)
    }
    csgEntries.set(safeName, new File(utf8Encoder.encode(content), { readonly: true }))
  }

  const stderrDecoder = new TextDecoder()
  const stderrChunks: string[] = []
  const stderrFd = new ConsoleStdout((bytes: Uint8Array) => {
    const text = stderrDecoder.decode(bytes, { stream: true })
    if (text) stderrChunks.push(text)
  })

  const fds = [
    new OneShotStdin(h.nonce),
    new OpenFile(stdoutFile),
    stderrFd,
    new PreopenDirectory('/csg', csgEntries),
  ]
  const wasi = new WASI(RUBY_WASI_ARGS, [], fds, { debug: false })
  const { vm } = await RubyVM.instantiateModule({
    module: mod,
    wasip1: wasi,
    args: RUBY_WASI_ARGS,
    addToImports: disableJsBridge,
  } as Parameters<typeof RubyVM.instantiateModule>[0])

  // Ruby WASI VM has finished booting; signal ready so the host starts the check timer now.
  h.onReady?.()

  let outcome: RunOutcome | 'timeout' = 'ok'
  try {
    vm.eval(h.source)
  } catch {
    outcome = 'program_error'
  }

  const tailErr = stderrDecoder.decode()
  if (tailErr) stderrChunks.push(tailErr)

  let stdout = new TextDecoder().decode(stdoutFile.data)
  const maxOutputChars = Math.max(0, Math.floor(req.limits.outputChars))
  if (stdout.length > maxOutputChars) {
    stdout = stdout.slice(0, maxOutputChars)
    outcome = 'output_limit'
  }

  return {
    stdout,
    fd2Raw: stderrChunks.join(''),
    outcome,
  }
}
