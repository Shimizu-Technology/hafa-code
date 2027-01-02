import {
  buildRubyFileTable,
  randomHex,
  RUBY_REQUIRE_RELATIVE_RESOLVER,
  splitAuthoredInputLines,
} from '@hafa-runtime/index'
import {
  loadRubyModule,
  resetRubyModuleCache,
  runRubyHarness,
  runRubyInteractive,
  runRubyOneShot,
  WORKER_LANGUAGE,
  WORKER_RUNTIME_VERSION,
} from '@hafa-runtime/workers/ruby'

const MINIMAL_RUBY_HARNESS = `
->() {
  nonce = STDIN.read(64)
  STDIN.close
  report_io = IO.new(2, "w", autoclose: false)
  out_io = STDOUT
  syswrite = IO.instance_method(:syswrite)
  flush = IO.instance_method(:flush)
  pack = Array.instance_method(:pack)
  report = ->(word, detail = "") {
    syswrite.bind_call(report_io, "\\n#{nonce} #{word} #{pack.bind_call([detail], "m0")}\\n")
  }

  require "json"
  entry_path = File.read("/csg/entry.txt", encoding: "UTF-8")
  hafa_files = JSON.parse(File.read("/csg/files.json", encoding: "UTF-8"))
  check_source = File.read("/csg/check.rb", encoding: "UTF-8")
  authored_lines = JSON.parse(File.read("/csg/authored_stdin.json", encoding: "UTF-8"))
  authored_cursor = 0
  hafa_loaded = {}
  needs_input_error = Class.new(Exception)
  ${RUBY_REQUIRE_RELATIVE_RESOLVER}
  resolve_rel = $hafa_code_resolve_path
  $hafa_code_resolve_path = nil

  read_authored_line = -> {
    if authored_cursor >= authored_lines.length
      Kernel.instance_method(:raise).bind_call(nil, needs_input_error, "Needs input")
    end
    line = authored_lines[authored_cursor]
    authored_cursor += 1
    "#{line}\\n"
  }

  Kernel.module_eval do
    define_method(:gets) { |*| read_authored_line.call }
    define_method(:require_relative) do |rel_path|
      caller_path = caller_locations(1, 1)&.first&.path.to_s
      candidate = resolve_rel.call(caller_path, rel_path)
      source = candidate ? hafa_files[candidate] : nil
      Kernel.instance_method(:raise).bind_call(nil, LoadError, "cannot load such file -- #{rel_path}") unless source
      return false if hafa_loaded[candidate]
      hafa_loaded[candidate] = true
      begin
        Binding.instance_method(:eval).bind_call(TOPLEVEL_BINDING, source, candidate, 1)
      rescue Exception => __hafa_err
        hafa_loaded.delete(candidate)
        ::Kernel.instance_method(:raise).bind_call(nil, __hafa_err)
      end
      true
    end
    module_function :gets, :require_relative
  end
  STDIN.singleton_class.define_method(:gets) { |*| read_authored_line.call }
  STDIN.singleton_class.freeze

  read_output = File.method(:binread)
  force_encoding = String.instance_method(:force_encoding)
  string_eq = String.instance_method(:==)
  integer_eq = Integer.instance_method(:==)
  same = BasicObject.instance_method(:equal?)
  class_of = Kernel.instance_method(:class)
  raise_error = Kernel.instance_method(:raise)
  binding_eval = Binding.instance_method(:eval)
  instance_eval = BasicObject.instance_method(:instance_eval)
  exception_message = Exception.instance_method(:message)
  failure = Class.new(StandardError)

  context_class = Class.new do
    define_method(:initialize) { |output| @output = output }
    define_method(:output) { @output }
    define_method(:assert_equal) do |expected, actual|
      ok = if same.bind_call(class_of.bind_call(expected), String) && same.bind_call(class_of.bind_call(actual), String)
        string_eq.bind_call(expected, actual)
      elsif same.bind_call(class_of.bind_call(expected), Integer) && same.bind_call(class_of.bind_call(actual), Integer)
        integer_eq.bind_call(expected, actual)
      else
        expected == actual
      end
      raise_error.bind_call(nil, failure, "Expected #{expected.inspect}, got #{actual.inspect}") unless ok
      nil
    end
  end

  [BasicObject, Kernel, Object, String, Integer, Array, Hash, IO, File, Dir, failure, context_class, needs_input_error].each(&:freeze)

  student_error = nil
  needs_input = false
  begin
    binding_eval.bind_call(TOPLEVEL_BINDING, hafa_files.fetch(entry_path), entry_path, 1)
  rescue needs_input_error
    needs_input = true
  rescue Exception => err
    student_error = "#{err.class}: #{exception_message.bind_call(err)}"
  end
  flush.bind_call(out_io) rescue nil

  if needs_input
    report.("NEEDS_INPUT", "Needs input")
    return nil
  end
  if student_error
    report.("STUDENT_ERROR", student_error)
    return nil
  end

  output = force_encoding.bind_call(read_output.call("/csg/stdout.txt"), "UTF-8") rescue ""
  begin
    instance_eval.bind_call(context_class.new(output), check_source, "check.rb", 1)
    report.("PASS", "Passed")
  rescue failure => err
    report.("FAIL", exception_message.bind_call(err))
  rescue Exception => err
    report.("FAIL", "#{err.class}: #{exception_message.bind_call(err)}")
  end
  nil
}.call
nil
`

function decodeRubyVerdict(fd2Raw, nonce) {
  const lines = fd2Raw
    .split('\n')
    .filter((line) => line.startsWith(`${nonce} `))
    .map((line) => line.slice(nonce.length + 1).split(' '))
  const terminal = lines.filter(([word]) =>
    word === 'PASS' || word === 'FAIL' || word === 'STUDENT_ERROR' || word === 'NEEDS_INPUT',
  )
  if (terminal.length !== 1 || lines.at(-1) !== terminal[0]) {
    return { status: 'error', message: 'The check stopped before it could report a result.' }
  }
  const [word, encoded = ''] = terminal[0]
  let detail = ''
  try {
    const bytes = Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0))
    detail = new TextDecoder().decode(bytes)
  } catch {
    detail = ''
  }
  if (word === 'PASS') return { status: 'pass', message: detail || 'Passed' }
  if (word === 'NEEDS_INPUT') return { status: 'needs_input', message: detail || 'Needs input' }
  if (word === 'STUDENT_ERROR') return { status: 'not_run', message: detail || 'Student error' }
  return { status: 'fail', message: detail || 'Assertion failed' }
}

const bridges = new Map()

self.onmessage = async (event) => {
  const msg = event.data
  if (msg.type === 'meta') {
    self.postMessage({ language: WORKER_LANGUAGE, version: WORKER_RUNTIME_VERSION })
    return
  }
  if (msg.type === 'stdin') {
    bridges.get(msg.id)?.write(msg.value)
    return
  }
  if (msg.type === 'stop') {
    bridges.get(msg.id)?.abort()
    return
  }
  if (msg.type === 'run') {
    try {
      const mod = await loadRubyModule(msg.request.assets.wasmUrl)
      if (msg.request.mode === 'oneshot') {
        await runRubyOneShot(mod, msg.request, {
          post: (ev) => self.postMessage({ type: 'event', id: msg.request.id, event: ev }),
        })
      } else {
        await runRubyInteractive(mod, msg.request, {
          post: (ev) => self.postMessage({ type: 'event', id: msg.request.id, event: ev }),
          onInputBridge: (bridge) => {
            bridges.set(msg.request.id, bridge)
          },
        })
      }
    } catch (error) {
      self.postMessage({
        type: 'worker_error',
        id: msg.request.id,
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      bridges.delete(msg.request.id)
    }
    return
  }
  if (msg.type === 'load_bytes') {
    try {
      if (msg.resetCache !== false) resetRubyModuleCache()
      let onReadyCount = 0
      const mod = await loadRubyModule({
        wasmBytes: msg.wasmBytes,
        integrity: msg.integrity,
        preverified: msg.preverified,
        onReady: () => {
          onReadyCount += 1
        },
      })
      const events = []
      await runRubyOneShot(
        mod,
        {
          id: msg.id,
          language: 'ruby',
          mode: 'oneshot',
          entryPath: 'main.rb',
          files: [{ path: 'main.rb', content: 'puts 21 * 2' }],
          limits: { executionMs: 3000, startupMs: 30000, outputChars: 10000 },
          assets: {},
        },
        { post: (ev) => events.push(ev) },
      )
      self.postMessage({ type: 'load_bytes_result', id: msg.id, ok: true, events, onReadyCount })
    } catch (error) {
      self.postMessage({
        type: 'load_bytes_result',
        id: msg.id,
        ok: false,
        errorName: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return
  }
  if (msg.type === 'load_url_with_integrity') {
    try {
      if (msg.resetCache !== false) resetRubyModuleCache()
      await loadRubyModule({
        wasmUrl: msg.wasmUrl,
        integrity: msg.integrity,
        preverified: msg.preverified,
      })
      self.postMessage({ type: 'load_url_result', id: msg.id, ok: true })
    } catch (error) {
      self.postMessage({
        type: 'load_url_result',
        id: msg.id,
        ok: false,
        errorName: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return
  }
  if (msg.type === 'run_bad_module') {
    const events = []
    const badModule = /** @type {WebAssembly.Module} */ (/** @type {unknown} */ ({}))
    try {
      if (msg.request.mode === 'oneshot') {
        await runRubyOneShot(badModule, msg.request, {
          post: (ev) => events.push(ev),
        })
      } else {
        await runRubyInteractive(badModule, msg.request, {
          post: (ev) => events.push(ev),
        })
      }
      self.postMessage({ type: 'bad_module_result', id: msg.request.id, events, threw: false })
    } catch (error) {
      self.postMessage({
        type: 'bad_module_result',
        id: msg.request.id,
        events,
        threw: true,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return
  }
  if (msg.type === 'harness') {
    try {
      const mod = await loadRubyModule(msg.request.assets.wasmUrl)
      const nonce = msg.nonce !== undefined ? msg.nonce : randomHex(32)
      const { entryPath, fileMap } = buildRubyFileTable(msg.request.files, msg.request.entryPath)
      const authoredLines = splitAuthoredInputLines(msg.request.stdin)
      let readyFired = false
      const res = await runRubyHarness(mod, msg.request, {
        source: msg.harnessSource ?? MINIMAL_RUBY_HARNESS,
        nonce,
        extraFiles: {
          'entry.txt': entryPath,
          'files.json': JSON.stringify(fileMap),
          'check.rb': msg.check.code,
          'authored_stdin.json': JSON.stringify(authoredLines),
        },
        onReady: () => {
          readyFired = true
        },
      })
      const verdict = decodeRubyVerdict(res.fd2Raw, nonce)
      // Return only the decoded verdict and stdout (never the nonce or raw fd2 channel).
      self.postMessage({
        type: 'harness_result',
        id: msg.request.id,
        verdict,
        stdout: res.stdout,
        outcome: res.outcome,
        readyFired,
      })
    } catch (error) {
      self.postMessage({
        type: 'worker_error',
        id: msg.request.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
