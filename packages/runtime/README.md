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
