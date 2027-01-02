import { loadPyodide, type PyodideInterface } from 'pyodide'
import { parentDirectory, stageProjectFiles } from '../fileStaging.js'
import { createRunOutput, type RunOutput } from '../limits.js'
import {
  installRunner,
  postRunnerMessage,
  RunnerValidationError,
  type RunRequest,
  type RunnerResponse,
  type RunnerResult,
  type RuntimeFile,
} from '../protocol.js'
import { cleanPythonTraceback, PYTHON_PROJECT_ROOT } from '../pythonTraceback.js'
import { createStdinBridge } from '../stdinBridge.js'

const pyodideCache = new Map<string, Promise<PyodideInterface>>()

export interface PythonLoadOptions {
  indexURL: string
  /** Defaults to a null-prototype empty object so learner code cannot reach worker globals. */
  jsglobals?: Record<string, unknown>
}

export function loadPythonRuntime({ indexURL, jsglobals }: PythonLoadOptions): Promise<PyodideInterface> {
  if (!indexURL) {
    return Promise.reject(new RunnerValidationError('Python runtime requires an explicit indexURL.'))
  }
  const existing = pyodideCache.get(indexURL)
  if (existing) return existing
  const promise = loadPyodide({
    indexURL,
    packages: [],
    stdin: () => null,
    jsglobals: jsglobals ?? Object.create(null),
  }).catch((error) => {
    pyodideCache.delete(indexURL)
    throw error
  })
  pyodideCache.set(indexURL, promise)
  return promise
}

export function resetPythonRuntimeCache() {
  pyodideCache.clear()
}

/**
 * Wipes the project root directory, stages all files (creating nested parent folders),
 * clears cached project modules from `sys.modules`, and updates `sys.path` + `cwd`.
 */
export function stagePythonProject(
  pyodide: PyodideInterface,
  files: RuntimeFile[],
  entryPath: string,
  entryCode?: string,
  projectRoot = PYTHON_PROJECT_ROOT,
): { entryPath: string; entryFile: string; entryDir: string; stagedPaths: string[] } {
  const { entryPath: safeEntry, files: staged } = stageProjectFiles(files, entryPath, entryCode)
  const entryFile = `${projectRoot}/${safeEntry}`
  const entryDirRel = parentDirectory(safeEntry)
  const entryDir = entryDirRel ? `${projectRoot}/${entryDirRel}` : projectRoot

  pyodide.runPython(`
import linecache, os, shutil, sys
project_root = ${JSON.stringify(projectRoot)}
entry_file = ${JSON.stringify(entryFile)}
entry_dir = ${JSON.stringify(entryDir)}
os.chdir("/home/pyodide")
shutil.rmtree(project_root, ignore_errors=True)
os.makedirs(project_root, exist_ok=True)
linecache.clearcache()
for module_name, module in list(sys.modules.items()):
    module_file = getattr(module, "__file__", None)
    if module_file and os.path.abspath(module_file).startswith(project_root + os.sep):
        del sys.modules[module_name]
sys.path[:] = [p for p in sys.path if p not in (entry_dir, project_root) and not p.startswith(project_root + os.sep)]
sys.path.insert(0, entry_dir)
if project_root != entry_dir:
    sys.path.insert(0, project_root)
os.chdir(project_root)
sys.argv = [entry_file]
`)

  const stagedPaths: string[] = []
  for (const file of staged) {
    const dir = parentDirectory(file.path)
    if (dir) pyodide.FS.mkdirTree(`${projectRoot}/${dir}`)
    pyodide.FS.writeFile(`${projectRoot}/${file.path}`, file.content)
    stagedPaths.push(file.path)
  }

  return { entryPath: safeEntry, entryFile, entryDir, stagedPaths }
}

function streamWriter(output: RunOutput, stream: 'stdout' | 'stderr') {
  const decoder = new TextDecoder()
  return {
    isatty: true,
    write: (buffer: Uint8Array) => {
      output.write(stream, decoder.decode(buffer, { stream: true }))
      return buffer.length
    },
  }
}

export interface InteractivePythonRunContext {
  post?: (message: RunnerResponse) => void
  onInputBridge?: (id: string, bridge: ReturnType<typeof createStdinBridge> | null) => void
}

/**
 * Runs a Python multi-file program interactively using Pyodide JSPI (`run_sync`)
 * for `input()`, keeping `jsglobals` isolated (closures are passed directly into Python
 * and never attached to `globalThis`).
 */
export async function runPythonInteractive(
  pyodide: PyodideInterface,
  request: RunRequest,
  context: InteractivePythonRunContext = {},
): Promise<RunnerResult> {
  const post = context.post ?? postRunnerMessage
  const { id, code, files, entryPath } = request
  const output = createRunOutput(id, post)
  let fullTraceback: string | undefined

  const originalInput = pyodide.runPython('import builtins\nbuiltins.input')
  pyodide.setStdout(streamWriter(output, 'stdout'))
  pyodide.setStderr(streamWriter(output, 'stderr'))
  pyodide.setStdin({ stdin: () => null })

  const { entryFile } = stagePythonProject(pyodide, files, entryPath, code)
  post({ id, type: 'started' })

  const inputBridge = createStdinBridge(() => {
    output.flush()
    post({ id, type: 'input_request' })
  })
  context.onInputBridge?.(id, inputBridge)

  const flushPythonStreams = () => {
    try {
      pyodide.runPython('import sys\nsys.stdout.flush()\nsys.stderr.flush()')
    } catch {
      // Closed stream has nothing more to flush.
    }
  }

  const makeInput = pyodide.runPython(`
import builtins, sys
from pyodide.ffi import can_run_sync, run_sync

def __hafa_make_input__(readline_fn, write_prompt_fn):
    def __hafa_input(prompt=""):
        if not can_run_sync():
            raise RuntimeError("Interactive input requires a browser with WebAssembly JSPI support.")
        sys.stdout.flush()
        if prompt:
            write_prompt_fn(str(prompt))
        return run_sync(readline_fn())
    return __hafa_input

__hafa_make_input__
`)

  const boundInput = makeInput(
    () => inputBridge.read(),
    (prompt: string) => {
      if (prompt) output.write('stdout', prompt)
    },
  )
  makeInput.destroy()

  try {
    pyodide.globals.set('__hafa_bound_input__', boundInput)
    pyodide.runPython(`
import builtins
builtins.input = __hafa_bound_input__
del __hafa_bound_input__
`)
    const result = await pyodide.runPythonAsync(`
import runpy
runpy.run_path(${JSON.stringify(entryFile)}, run_name="__main__")
`)
    if (result && typeof result === 'object' && 'destroy' in result) result.destroy()
    flushPythonStreams()
  } catch (error) {
    flushPythonStreams()
    if (!output.limited) {
      const message = error instanceof Error ? error.message : String(error)
      const cleaned = cleanPythonTraceback(message)
      if (cleaned.hiddenFrames > 0) fullTraceback = message
      output.write('stderr', cleaned.text.endsWith('\n') ? cleaned.text : `${cleaned.text}\n`)
    }
  } finally {
    try {
      pyodide.globals.set('__hafa_original_input__', originalInput)
      pyodide.runPython('import builtins\nbuiltins.input = __hafa_original_input__')
    } finally {
      pyodide.globals.delete('__hafa_original_input__')
      pyodide.globals.delete('__hafa_make_input__')
      boundInput.destroy()
      if (originalInput && (typeof originalInput === 'object' || typeof originalInput === 'function') && 'destroy' in originalInput) {
        originalInput.destroy()
      }
      inputBridge.abort()
      context.onInputBridge?.(id, null)
      output.flush()
    }
  }

  return {
    stdout: output.stdout(),
    stderr: output.stderr(),
    exitCode: output.hasStderr() || output.limited ? 1 : 0,
    ...(fullTraceback ? { fullTraceback } : {}),
  }
}

export function installPythonRunner(defaultIndexURL?: string) {
  const inputBridges = new Map<string, ReturnType<typeof createStdinBridge>>()
  installRunner(
    async (request) => {
      const indexURL = request.indexURL ?? defaultIndexURL
      if (!indexURL) throw new RunnerValidationError('Missing Pyodide indexURL.')
      const pyodide = await loadPythonRuntime({ indexURL })
      return runPythonInteractive(pyodide, request, {
        onInputBridge: (id, bridge) => {
          if (bridge) inputBridges.set(id, bridge)
          else inputBridges.delete(id)
        },
      })
    },
    {
      onStdin: ({ id, value }) => inputBridges.get(id)?.write(value),
      onAbort: ({ id }) => inputBridges.get(id)?.abort(),
      onWarmup: async ({ indexURL }) => {
        const resolved = indexURL ?? defaultIndexURL
        if (resolved) await loadPythonRuntime({ indexURL: resolved })
      },
    },
  )
}
