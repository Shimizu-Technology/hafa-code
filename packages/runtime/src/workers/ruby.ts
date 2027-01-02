import {
  ConsoleStdout,
  Directory,
  Fd,
  File,
  Inode,
  OpenFile,
  PreopenDirectory,
  WASI,
  wasi as wasiDefs,
} from '@bjorn3/browser_wasi_shim'
import { RubyVM } from '@ruby/wasm-wasi'
import {
  assertValidIntegrityFormat,
  cloneBinarySource,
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
  type StdinBridge,
} from '../stdin.js'
import { locateError } from '../traceback.js'

export const WORKER_LANGUAGE: RuntimeLanguage = 'ruby'
export const WORKER_RUNTIME_VERSION = RUNTIME_VERSIONS.ruby

const JS_BRIDGE_DISABLED = 'JavaScript access is turned off in the code runner.'
const RUBY_WASI_ARGS = ['ruby.wasm', '--disable-gems', '-EUTF-8', '-W0', '-e_=0']
const RUBY_NONCE_RE = /^[0-9a-f]{64}$/i

const rubyModuleCache = new Map<string, Promise<WebAssembly.Module>>()
const utf8Encoder = new TextEncoder()

export interface RubyLoadOptions {
  /** Fallback fetch URL when `wasmBytes` / `wasm` is not supplied. */
  wasmUrl?: string
  /** Optional pre-fetched `ruby.wasm` bytes handed in by the host (verified before compiling unless `preverified: true`). */
  wasmBytes?: BinarySource
  /** Pinned SRI/hex integrity digest (required whenever `wasmBytes` is supplied; also checked on fetch if set). */
  integrity?: string
  /**
   * Set to `true` ONLY when the host frame document already verified `wasmBytes` against `integrity`
   * (for example via `crypto.subtle`) before passing them into a worker. Ignored on fetch paths.
   */
  preverified?: boolean
  /** Optional `{ bytes, integrity, preverified? }` bundle alternative to `wasmBytes` + `integrity`. */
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
  /** 64-character hex nonce generated inside the frame worker via `crypto.getRandomValues`. */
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

/**
 * Character-device WASI stdout/stderr fd that stops writes once the output cap is hit,
 * returning `ERRNO_FBIG` so Ruby immediately raises `Errno::EFBIG` out of runaway loops.
 */
class BoundedConsoleFd extends Fd {
  private readonly ino: bigint
  private readonly onWrite: (data: Uint8Array) => boolean

  constructor(onWrite: (data: Uint8Array) => boolean) {
    super()
    this.ino = Inode.issue_ino()
    this.onWrite = onWrite
  }

  fd_filestat_get() {
    return {
      ret: 0,
      filestat: new wasiDefs.Filestat(this.ino, wasiDefs.FILETYPE_CHARACTER_DEVICE, 0n),
    }
  }

  fd_fdstat_get() {
    const fdstat = new wasiDefs.Fdstat(wasiDefs.FILETYPE_CHARACTER_DEVICE, 0)
    fdstat.fs_rights_base = BigInt(wasiDefs.RIGHTS_FD_WRITE)
    return { ret: 0, fdstat }
  }

  fd_write(data: Uint8Array) {
    const accepted = this.onWrite(data)
    if (!accepted) {
      return { ret: wasiDefs.ERRNO_FBIG, nwritten: 0 }
    }
    return { ret: 0, nwritten: data.byteLength }
  }
}

/**
 * File-backed WASI stdout fd for `runRubyHarness` (`/csg/stdout.txt`) that enforces the
 * output character cap live during `fd_write`, truncating at the limit and returning
 * `ERRNO_FBIG` so runaway Ruby loops raise `Errno::EFBIG` immediately into the harness.
 */
class BoundedStdoutFile extends OpenFile {
  private readonly maxChars: number
  private readonly decoder = new TextDecoder()
  private charsWritten = 0
  private _limited = false

  constructor(file: File, maxChars: number) {
    super(file)
    this.maxChars = Math.max(0, Math.floor(maxChars))
  }

  get limited(): boolean {
    return this._limited
  }

  override fd_write(data: Uint8Array) {
    if (this._limited) {
      return { ret: wasiDefs.ERRNO_FBIG, nwritten: 0 }
    }
    const decoded = this.decoder.decode(data, { stream: true })
    if (this.charsWritten + decoded.length > this.maxChars) {
      const remaining = Math.max(0, this.maxChars - this.charsWritten)
      const allowed = decoded.slice(0, remaining)
      if (allowed) {
        super.fd_write(utf8Encoder.encode(allowed))
        this.charsWritten += allowed.length
      }
      this._limited = true
      return { ret: wasiDefs.ERRNO_FBIG, nwritten: 0 }
    }
    this.charsWritten += decoded.length
    return super.fd_write(data)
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
 * Generates the Ruby `require_relative` method body using the exported `RUBY_REQUIRE_RELATIVE_RESOLVER`.
 * Falls back to `Kernel.require` for non-project callers outside `/csg/` (such as Ruby stdlib files
 * like `csv.rb` calling `require_relative "csv/fields_converter"`), while keeping project callers
 * strictly confined to staged project files.
 */
function buildRubyRequireRelativeBody(
  filesExpr: string,
  loadedExpr: string,
  resolveExpr: string,
): string {
  return `
    caller_loc = caller_locations(1, 1)&.first
    caller_path = caller_loc ? (caller_loc.absolute_path || caller_loc.path).to_s : ""
    clean_caller = caller_path.sub(%r{\\A/csg/project/}, "")
    if !${filesExpr}.key?(clean_caller) && caller_path.start_with?("/") && !caller_path.start_with?("/csg/")
      resolved_stdlib = File.expand_path(rel_path.to_s, File.dirname(caller_path))
      unless resolved_stdlib.start_with?("/csg/")
        return Kernel.require(resolved_stdlib)
      end
    end
    candidate = ${resolveExpr}.call(caller_path, rel_path)
    source = candidate ? ${filesExpr}[candidate] : nil
    Kernel.instance_method(:raise).bind_call(nil, LoadError, "cannot load such file -- #{rel_path}") unless source
    return false if ${loadedExpr}[candidate]
    ${loadedExpr}[candidate] = true
    Binding.instance_method(:eval).bind_call(TOPLEVEL_BINDING, source, candidate, 1)
    true
  `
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
  const preverified = (options.wasm?.preverified ?? options.preverified) === true

  if (wasmBytes !== undefined) {
    if (!integrity) {
      throw new RunnerValidationError('Ruby wasmBytes require a pinned integrity digest.')
    }
    // Always verify bytes BEFORE touching the cache or compiling, unless explicitly preverified by host.
    let bytesToCompile: Uint8Array<ArrayBuffer>
    if (preverified) {
      assertValidIntegrityFormat(integrity)
      bytesToCompile = cloneBinarySource(wasmBytes)
    } else {
      bytesToCompile = await verifyBinaryIntegrity(wasmBytes, integrity, 'ruby.wasm')
    }
    const cacheKey = `${preverified ? 'preverified:' : ''}bytes:${integrity}`
    const existing = rubyModuleCache.get(cacheKey)
    if (existing) {
      const mod = await existing
      options.onReady?.()
      return mod
    }
    const promise = WebAssembly.compile(bytesToCompile).catch((error) => {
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
  let terminalPosted = false
  const postTerminal = (event: RunEvent) => {
    if (terminalPosted) return
    terminalPosted = true
    ctx.post(event)
  }

  if (req.language !== 'ruby') {
    postTerminal({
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
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }

  const startedAt = performance.now()
  const bootId = randomHex(16)
  const output = createRunOutput(req.id, ctx.post, {
    maxChars: req.limits.outputChars,
    onLimit: () => {
      postTerminal({
        type: 'finished',
        id: req.id,
        outcome: 'output_limit',
        exitCode: 1,
        stdout: output.stdout(),
        stderr: output.stderr(),
        durationMs: Math.round(performance.now() - startedAt),
      })
    },
  })
  const stdoutDecoder = new TextDecoder()
  const stderrDecoder = new TextDecoder()
  const globalTarget = globalThis as { __hafa_gets?: () => Promise<string> }
  const previousGets = globalTarget.__hafa_gets
  let outcome: RunOutcome = 'ok'
  let exitCode = 0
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
    const stdoutFd = new BoundedConsoleFd((bytes: Uint8Array) => {
      if (output.limited) return false
      const text = stdoutDecoder.decode(bytes, { stream: true })
      if (!text) return true
      return output.write('stdout', text)
    })
    const stderrFd = new BoundedConsoleFd((bytes: Uint8Array) => {
      if (output.limited) return false
      const text = stderrDecoder.decode(bytes, { stream: true })
      if (!text) return true
      return output.write('stderr', text)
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

    ctx.post({ type: 'ready', id: req.id, runtime: 'ruby', bootId })
    ctx.post({ type: 'started', id: req.id, bootId })

    const rubyHash = Object.entries(fileTable.fileMap)
      .map(([filePath, content]) => `${rubyStringLiteral(filePath)} => ${rubyStringLiteral(content)}`)
      .join(', ')

    try {
      const evalStatus = await vm.evalAsync(`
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

          def require_relative(rel_path)
            ${buildRubyRequireRelativeBody('$hafa_code_files', '$hafa_code_loaded', '$hafa_code_resolve_path')}
          end
        end

        class << STDIN
          def gets(*)
            STDOUT.flush
            JS.global.__hafa_gets.await.to_s
          end
        end

        hafa_exit_status = 0
        begin
          TOPLEVEL_BINDING.eval($hafa_code_files.fetch(${rubyStringLiteral(fileTable.entryPath)}), ${rubyStringLiteral(fileTable.entryPath)}, 1)
        rescue SystemExit => e
          hafa_exit_status = e.success? ? 0 : e.status
        ensure
          STDOUT.flush rescue nil
          STDERR.flush rescue nil
        end
        hafa_exit_status
      `)
      const numericStatus = Number(evalStatus?.toJS?.() ?? 0)
      if (!output.limited && Number.isInteger(numericStatus) && numericStatus !== 0) {
        outcome = 'program_error'
        exitCode = numericStatus
        traceback = `SystemExit: Program exited with status ${numericStatus}`
        output.write('stderr', `${traceback}\n`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (output.limited) {
        outcome = 'output_limit'
        exitCode = 1
      } else if (inputBridge.isAborted() || error instanceof RunStoppedError) {
        outcome = 'stopped'
        exitCode = 1
      } else {
        outcome = 'program_error'
        exitCode = 1
        traceback = message
        location = locateError(
          'ruby',
          message,
          staged.files.map((file) => file.path),
        )
        output.write('stderr', message.endsWith('\n') ? message : `${message}\n`)
      }
    }

    if (!output.limited) {
      const tailOut = stdoutDecoder.decode()
      if (tailOut) output.write('stdout', tailOut)
      const tailErr = stderrDecoder.decode()
      if (tailErr) output.write('stderr', tailErr)
    }

    if (output.limited) {
      outcome = 'output_limit'
      exitCode = 1
    }
  } finally {
    globalTarget.__hafa_gets = previousGets
    inputBridge.abort()
    output.flush()
  }

  postTerminal({
    type: 'finished',
    id: req.id,
    outcome,
    exitCode,
    stdout: output.stdout(),
    stderr: output.stderr(),
    ...(traceback ? { traceback } : {}),
    ...(location ? { location } : {}),
    durationMs: Math.round(performance.now() - startedAt),
  })
}

/**
 * One-shot Ruby runner with NO JavaScript bridge (`ruby-check` frame / staff runs).
 * Never emits `input_request`. Authored `stdin` is read synchronously (`gets`, `$stdin.read`,
 * `$stdin.readlines`, `readlines`, `readline`); exhausting it on `gets`/`readline` finishes
 * with `outcome: 'needs_input'`.
 */
export async function runRubyOneShot(
  mod: WebAssembly.Module,
  req: RunRequest,
  ctx: { post(event: RunEvent): void },
): Promise<void> {
  let terminalPosted = false
  const postTerminal = (event: RunEvent) => {
    if (terminalPosted) return
    terminalPosted = true
    ctx.post(event)
  }

  if (req.language !== 'ruby') {
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: `runRubyOneShot received language "${req.language}".`,
    })
    return
  }
  if (req.mode !== 'oneshot') {
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: 'runRubyOneShot requires oneshot mode.',
    })
    return
  }
  if (req.stdin !== undefined && req.stdin.length > MAX_STDIN_CHARS) {
    postTerminal({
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
    postTerminal({
      type: 'error',
      id: req.id,
      kind: 'validation',
      message: error instanceof Error ? error.message : String(error),
    })
    return
  }

  const startedAt = performance.now()
  const bootId = randomHex(16)
  const output = createRunOutput(req.id, ctx.post, {
    maxChars: req.limits.outputChars,
    onLimit: () => {
      postTerminal({
        type: 'finished',
        id: req.id,
        outcome: 'output_limit',
        exitCode: 1,
        stdout: output.stdout(),
        stderr: output.stderr(),
        durationMs: Math.round(performance.now() - startedAt),
      })
    },
  })
  const stdoutDecoder = new TextDecoder()
  const stderrDecoder = new TextDecoder()
  const rawStderrChunks: string[] = []
  const normalizedStdin = (req.stdin ?? '').replace(/\r\n/g, '\n')
  const sentinel = randomHex(16)
  const needsInputMarker = `__HAFA_NEEDS_INPUT_${sentinel}__`
  const exitCodeMarker = `__HAFA_EXIT_${sentinel}__`
  const errorMarker = `__HAFA_ERR_${sentinel}__`

  let outcome: RunOutcome = 'ok'
  let exitCode = 0
  let traceback: string | undefined
  let location: { path: string; line: number } | undefined

  try {
    const projectDir = buildDirectoryTree(staged.files)
    const csgDir = new Map<string, Inode>([
      ['project', projectDir],
      ['files.json', new File(utf8Encoder.encode(JSON.stringify(fileTable.fileMap)), { readonly: true })],
      ['entry.txt', new File(utf8Encoder.encode(fileTable.entryPath), { readonly: true })],
      ['authored_stdin.txt', new File(utf8Encoder.encode(normalizedStdin), { readonly: true })],
    ])
    const stdoutFd = new BoundedConsoleFd((bytes: Uint8Array) => {
      if (output.limited) return false
      const text = stdoutDecoder.decode(bytes, { stream: true })
      if (!text) return true
      return output.write('stdout', text)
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

    ctx.post({ type: 'ready', id: req.id, runtime: 'ruby', bootId })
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
        authored_text = File.read('/csg/authored_stdin.txt', encoding: 'UTF-8')
        authored_pos = 0
        needs_input_err = Class.new(Exception)
        ${RUBY_REQUIRE_RELATIVE_RESOLVER}
        resolve_rel = $hafa_code_resolve_path
        $hafa_code_resolve_path = nil

        read_authored_line = -> {
          STDOUT.flush rescue nil
          if authored_pos >= authored_text.length
            Kernel.instance_method(:raise).bind_call(nil, needs_input_err, 'Needs input')
          end
          nl = authored_text.index("\\n", authored_pos)
          if nl
            line = authored_text[authored_pos..nl]
            authored_pos = nl + 1
            line
          else
            line = authored_text[authored_pos..]
            authored_pos = authored_text.length
            "#{line}\\n"
          end
        }

        read_authored_all = ->(length = nil, outbuf = nil) {
          STDOUT.flush rescue nil
          remaining = authored_pos < authored_text.length ? authored_text[authored_pos..] : ""
          if length.nil?
            authored_pos = authored_text.length
            if outbuf
              outbuf.replace(remaining)
              outbuf
            else
              remaining
            end
          else
            n = length.to_i
            if n == 0
              outbuf ? outbuf.replace("") : ""
            elsif remaining.empty?
              nil
            else
              chunk = remaining[0, n]
              authored_pos += chunk.length
              outbuf ? outbuf.replace(chunk) : chunk
            end
          end
        }

        read_authored_lines = -> {
          STDOUT.flush rescue nil
          remaining = authored_pos < authored_text.length ? authored_text[authored_pos..] : ""
          authored_pos = authored_text.length
          remaining.lines
        }

        Kernel.module_eval do
          define_method(:gets) { |*| read_authored_line.call }
          define_method(:readline) { |*| read_authored_line.call }
          define_method(:readlines) { |*| read_authored_lines.call }
          define_method(:require_relative) do |rel_path|
            ${buildRubyRequireRelativeBody('hafa_files', 'hafa_loaded', 'resolve_rel')}
          end
          module_function :gets, :readline, :readlines, :require_relative
        end
        STDIN.singleton_class.define_method(:gets) { |*| read_authored_line.call }
        STDIN.singleton_class.define_method(:readline) { |*| read_authored_line.call }
        STDIN.singleton_class.define_method(:read) { |length = nil, outbuf = nil| read_authored_all.call(length, outbuf) }
        STDIN.singleton_class.define_method(:readlines) { |*| read_authored_lines.call }
        STDIN.singleton_class.define_method(:each_line) do |*, &block|
          lines = read_authored_lines.call
          block ? lines.each(&block) : lines.each
        end

        begin
          TOPLEVEL_BINDING.eval(hafa_files.fetch(hafa_entry), hafa_entry, 1)
        rescue needs_input_err
          STDERR.write(${JSON.stringify(`\n${needsInputMarker}\n`)})
        rescue SystemExit => e
          unless e.success?
            STDERR.write(${JSON.stringify(`\n${exitCodeMarker}:`)} + "#{e.status}\\n")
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
      if (!output.limited) {
        const message =
          error instanceof Error && error.message.includes(JS_BRIDGE_DISABLED)
            ? JS_BRIDGE_DISABLED
            : error instanceof Error
              ? error.message
              : String(error)
        outcome = 'program_error'
        exitCode = 1
        traceback = message
      }
    }

    if (!output.limited) {
      const tailOut = stdoutDecoder.decode()
      if (tailOut) output.write('stdout', tailOut)
    }
    const tailErr = stderrDecoder.decode()
    if (tailErr) rawStderrChunks.push(tailErr)

    let rawStderr = stripRubyCrashNoise(rawStderrChunks.join(''))
    let parsedExitStatus: number | null = null
    const exitPrefix = `${exitCodeMarker}:`
    const exitIdx = rawStderr.indexOf(exitPrefix)
    if (exitIdx !== -1) {
      const afterPrefix = rawStderr.slice(exitIdx + exitPrefix.length)
      const lineEnd = afterPrefix.indexOf('\n')
      const statusText = (lineEnd === -1 ? afterPrefix : afterPrefix.slice(0, lineEnd)).trim()
      const parsed = Number.parseInt(statusText, 10)
      if (Number.isInteger(parsed)) {
        parsedExitStatus = parsed
      }
      const removeEnd = lineEnd === -1 ? rawStderr.length : exitIdx + exitPrefix.length + lineEnd + 1
      rawStderr = rawStderr.slice(0, exitIdx) + rawStderr.slice(removeEnd)
    }

    if (output.limited) {
      outcome = 'output_limit'
      exitCode = 1
    } else if (rawStderr.includes(needsInputMarker)) {
      outcome = 'needs_input'
      exitCode = 1
    } else if (rawStderr.includes(`${errorMarker}:`)) {
      const idx = rawStderr.indexOf(`${errorMarker}:`)
      const before = rawStderr.slice(0, idx).trim()
      const errDetail = rawStderr.slice(idx + errorMarker.length + 1).trim()
      const combinedErr = [before, errDetail].filter(Boolean).join('\n')
      outcome = 'program_error'
      exitCode = parsedExitStatus ?? 1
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
      exitCode = parsedExitStatus ?? 1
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

    if (output.limited) {
      outcome = 'output_limit'
      exitCode = 1
    }
  } finally {
    output.flush()
  }

  postTerminal({
    type: 'finished',
    id: req.id,
    outcome,
    exitCode,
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
 * - fd 0 = `OneShotStdin(h.nonce)` (64-char hex nonce; goes ONLY through fd 0)
 * - fd 1 = bounded `/csg/stdout.txt` (readable by the harness as `output`; raises `Errno::EFBIG` at cap)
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
  if (typeof h.nonce !== 'string' || !RUBY_NONCE_RE.test(h.nonce)) {
    throw new RunnerValidationError('Ruby harness requires a 64-character hex nonce.')
  }

  const staged = stageProjectFiles(req.files, req.entryPath)
  const projectDir = buildDirectoryTree(staged.files)
  const stdoutFile = new File([])
  const maxOutputChars = Math.max(0, Math.floor(req.limits.outputChars))
  const stdoutFd = new BoundedStdoutFile(stdoutFile, maxOutputChars)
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
    stdoutFd,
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
    outcome = stdoutFd.limited ? 'output_limit' : 'program_error'
  }

  const tailErr = stderrDecoder.decode()
  if (tailErr) stderrChunks.push(tailErr)

  let stdout = new TextDecoder().decode(stdoutFile.data)
  if (stdoutFd.limited || stdout.length > maxOutputChars) {
    stdout = stdout.slice(0, maxOutputChars)
    outcome = 'output_limit'
  }

  return {
    stdout,
    fd2Raw: stderrChunks.join(''),
    outcome,
  }
}
