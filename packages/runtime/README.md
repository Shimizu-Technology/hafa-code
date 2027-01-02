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
- **`preverified: true` (bytes supplied by a host frame that already verified them):** pass `preverified: true` (on the load options or on `{ bytes, integrity, preverified: true }`) when the host frame document has already verified the bytes with native `crypto.subtle` before forwarding them into an opaque worker without `crypto.subtle` (avoiding the pure-JS SHA-512 overhead on large WASM binaries such as `ruby.wasm`). With `preverified: true`, the loader still validates the integrity string format and clones the bytes, and skips re-hashing.
- **Fetch paths (`wasmUrl` / `indexURL` without supplied bytes):** `preverified` is always ignored whenever the loader fetches bytes itself. If an integrity digest is supplied on a fetch path, the loader fetches, verifies before instantiating, and never caches unverified bytes.

## Interpreter reuse notes

When a Pyodide interpreter instance is reused across calls to `runPython` or `runPythonHarness`, staged project files (`/home/pyodide/project`), `builtins`, `sys.modules` keys, `sys.path`, and `linecache` are reset between runs. However, in-place mutations to attributes of pre-loaded standard-library module objects (for example `math.pi = 3`) persist within that interpreter instance. Callers that require full process-level isolation between runs should instantiate a fresh worker/interpreter per run.
