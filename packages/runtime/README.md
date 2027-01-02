# `@shimizu/hafa-runtime`

Shared browser language runtime package for Hafa Code and Hafa Class.

## Distribution

This package is marked `"private": true` and is never published to public npm. Tagged releases (`engine-v*`) are built from `packages/runtime/package.json`, inspected against a strict contents allowlist and secret/config scanner, and published as GitHub Release tarballs with their `sha512` integrity digest.

## Entrypoints

- `@shimizu/hafa-runtime`: pure protocol types and `RUNTIME_VERSIONS` metadata (no worker or runtime engine imports).
- `@shimizu/hafa-runtime/protocol`: shared runtime protocol types and version metadata.
- `@shimizu/hafa-runtime/workers/python`: Python worker entrypoint.
- `@shimizu/hafa-runtime/workers/ruby`: Ruby worker entrypoint.
- `@shimizu/hafa-runtime/workers/javascript`: JavaScript worker entrypoint.
