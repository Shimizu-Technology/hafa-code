# `@shimizu/hafa-runtime`

Shared browser language runtime package for Hafa Code and Hafa Class (`python`, `ruby`, and `javascript`).

This package is marked `"private": true` and is distributed only as inspected `engine-v*` GitHub Release tarballs. It is never published to npm.

## Subpath exports

- `.` — protocol types, `RUNTIME_VERSIONS`, and pure non-worker helpers (never pulls in workers, `acorn`, or runtime engines)
- `./protocol` — `RunRequest`, `RunEvent`, `CheckVerdict`, `RUNTIME_VERSIONS`, and shared types
- `./limits` — `createExecutionTimer`, `createRunOutput`
- `./file-staging` — `safeProjectPath`, `validateProjectFiles`, `stageProjectFiles`, `analyzeJavaScriptProject`, `bundleJavaScriptProject`, `RUBY_REQUIRE_RELATIVE_RESOLVER`
- `./stdin` — `createStdinBridge`, `createAuthoredStdinReader`, `NeedsInputError`
- `./traceback` — `cleanPythonTraceback`, `locateError`
- `./frame-protocol` — opaque-frame envelope types, `validateHostMessage`, `validateFrameMessage`
- `./workers/python` — `loadPythonRuntime`, `runPython`, `runPythonHarness`
- `./workers/ruby` — `loadRubyModule`, `runRubyInteractive`, `runRubyOneShot`, `runRubyHarness`
- `./workers/javascript` — `loadQuickJs`, `runJavaScript`, `runJavaScriptHarness`

## Binary integrity and `preverified`

Each runtime loader (`loadPythonRuntime`, `loadRubyModule`, `loadQuickJs`) accepts pre-fetched binary bytes (`ArrayBuffer | Uint8Array`) paired with a pinned SRI/hex integrity digest (such as `sha512-...`), or a fallback fetch URL:

- **Default (bytes supplied without `preverified: true`):** the loader hashes and verifies the supplied bytes against the pinned digest before consulting its cache or compiling/instantiating the runtime, throwing `IntegrityMismatchError` on mismatch.
- **`preverified: true` (bytes supplied by a host frame that already verified them):** pass `preverified: true` (on the load options or on `{ bytes, integrity, preverified: true }`) when the host frame document has already verified the bytes with native `crypto.subtle` before forwarding them into an opaque worker without `crypto.subtle` (avoiding the pure-JS SHA-512 overhead on large WASM binaries such as `ruby.wasm`). `preverified: true` accepts SHA-512 integrity strings (`sha512-...` or `sha512:...`) only — shorter digests (`sha256`, `sha384`) are rejected with `RunnerValidationError`. With `preverified: true`, the loader validates the SHA-512 format, clones the bytes, and skips re-hashing.
- **Fetch paths (`wasmUrl` / `indexURL` without supplied bytes):** `preverified` is always ignored whenever the loader fetches bytes itself. If an integrity digest is supplied on a fetch path, the loader fetches, verifies before instantiating, and never caches unverified bytes.

## Limits and runtime behavior

- **JavaScript stack limit (QuickJS):** QuickJS runs with a 96 KB maximum stack size (`maxStackSize = 96 * 1024`), which supports roughly 500–555 levels of simple recursion (depending on frame size) before throwing a catchable `InternalError: stack overflow` instead of exhausting WebKit's 512 KB worker thread stack or the browser's WASM C stack. Deeper recursive algorithms — for example, a recursive flood fill of a 25×25 grid (up to 625 cells) — will overflow and should be written iteratively. `loadQuickJs` warms the QuickJS WASM module at boot so WebKit's JIT tiers up before the first student run; if a host `RangeError` still occurs on stack exhaustion, it is reported as a learner `program_error` (`InternalError: stack overflow`).
- **JavaScript memory limit (QuickJS):** QuickJS enforces an 8 MB heap cap (`memoryLimit = 8 * 1024 * 1024`). For uncaught out-of-memory errors, the runner temporarily lifts the cap while formatting the error so it reports `InternalError: out of memory (8 MB limit exceeded)` rather than `null`. Note that if learner code catches an out-of-memory error inside `try { ... } catch (e) {}`, QuickJS itself passes `null` to `e` because the VM cannot allocate an `Error` object at the 8 MB limit.
- **JavaScript async rejection tracking:** Learner semantics take priority over rejection detection. `globalThis.Promise` and `async` functions stay native (preserving exact `await`/`.then` microtask ordering, `(async () => 1)() instanceof Promise === true`, `f.constructor.name === 'AsyncFunction'`, `new f()` throwing `TypeError`, parameter/`var` scoping, and exact `Function.prototype.toString()` output). Purely synchronous code is not instrumented (zero overhead on sync hot loops: a 1,000,000-call sync loop runs in ~69 ms median). Unhandled rejections are tracked via a bounded host-inspected set (4,096 active entries) for `Promise.reject`, `.then()`/`.catch()`/`.finally()`, combinators, `new Promise(...)`, `async` declarations, arrows, anonymous expressions, and non-computed class/object async methods; `await`, `for await`, and async-generator `yield`/`yield*` operands are marked handled. Known limits (dropped rather than changing JS semantics): dynamically generated code via `eval()` / `new Function()`, custom non-`Promise` thenables, named `async` function expressions that reference their own name inside their body, `async function` declarations directly inside `switch` cases, and computed/private async methods are not wrapped for rejection tracking.
- **Output cap (`outputChars`) and host termination:** In Python and Ruby Run mode, exceeding `outputChars` emits `finished` with `outcome: 'output_limit'` immediately from `onLimit`, suppresses any further events, and raises an error (`OSError` / `Errno::EFBIG`) into the guest. Host frames **must** terminate the worker upon receiving `finished{outcome: 'output_limit'}` so a program that catches `OSError`/`Errno::EFBIG` cannot keep running in the background. In Check harnesses, `onLimit` raises into the guest without posting Run events.
- **Interactive prompts (`input_request`):** Prompts longer than 2,000 characters are truncated to the frame-protocol cap before posting `input_request`.

## Interpreter reuse notes

When a Pyodide interpreter instance is reused across calls to `runPython` or `runPythonHarness`, staged project files (`/home/pyodide/project`), `builtins`, `sys.modules` keys, `sys.path`, and `linecache` are reset between runs. However, in-place mutations to attributes of pre-loaded standard-library module objects (for example `math.pi = 3`) persist within that interpreter instance. Callers that require full process-level isolation between runs should instantiate a fresh worker/interpreter per run.
