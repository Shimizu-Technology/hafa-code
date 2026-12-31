# Third-Party Notices

## Fonts

Hafa Code self-hosts the Latin and Latin Extended subsets of two typefaces from
Fontsource in `web/public/fonts/`, with each license file alongside them.

- Schibsted Grotesk (variable, Fontsource 6.0.1): Copyright 2023 The Schibsted-Grotesk Project Authors
- JetBrains Mono (variable, Fontsource 5.3.0): Copyright 2020 The JetBrains Mono Project Authors
- License: SIL Open Font License 1.1

## Map of Guam

The front page's paper map (`web/public/images/guam-paper-*.webp`, `web/public/og.png`) and the
coastline the sailboat meets (`web/src/lib/guamCoast.ts`) are cut from the same elevation grid.

- Source: NOAA National Centers for Environmental Information, Continuously Updated Digital
  Elevation Model (CUDEM), 1/9 arc-second bathymetric-topographic tiles, Guam, 2022, with the
  coarser NCEI mosaic for deep water
- Record: <https://www.ncei.noaa.gov/metadata/geoportal/rest/metadata/item/gov.noaa.ngdc.mgg.dem:599919/html>
- DOI: <https://doi.org/10.25921/ds9v-ky35>
- Terms: "Not subject to copyright protection within the United States." Not for navigation.
- Changes: smoothed, cut into height and depth layers, and shaded by Hafa Code

## SQLite WebAssembly

Hafa Code includes the official SQLite WebAssembly distribution in its on-demand SQL worker.

- Project: <https://sqlite.org/wasm>
- Package source: <https://github.com/sqlite/sqlite-wasm>
- License: Apache License 2.0

The runtime is used only for transient, in-memory learner databases. Hafa Code does not expose OPFS persistence, extension loading, remote database access, or persistent SQLite storage through this integration.

## TypeScript

Hafa Code includes the TypeScript compiler and a focused set of its standard declaration libraries in the on-demand TypeScript worker.

- Project: <https://www.typescriptlang.org/>
- Source: <https://github.com/microsoft/TypeScript>
- License: Apache License 2.0

The compiler is used in the browser to type-check and emit learner projects. Hafa Code does not provide Microsoft support, npm package access, Node APIs, or DOM APIs through this runtime.

## Go

Hafa Code's on-demand Go runner (`/assets/hafago-<hash>.wasm` and its worker) is built from the Go toolchain pinned in `web/runtimes/go/go.mod`. It contains compiled Go standard-library code, including `go/parser` and `go/types`, a copy of the Go compiler's syntax parser (`cmd/compile/internal/syntax`), gc export data for the allowlisted standard-library packages, and the toolchain's `wasm_exec.js` support file.

- Project: <https://go.dev/>
- Source: <https://go.googlesource.com/go>
- License: BSD 3-Clause

```text
Copyright 2009 The Go Authors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of Google LLC nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Yaegi

The Go runner interprets learner programs with Yaegi, built into the same WebAssembly module from commit `fcb76d1ece0c` with symbol bindings generated for the allowlisted standard-library packages. Hafa Code modifies `interp/run.go` at build time so panic frames report the executing statement and goroutine panics reach the runner; the patch is in `web/runtimes/go/cmd/hafagen/main.go`. `web/runtimes/go/symbols/maptypes.go` adapts Yaegi's `stdlib/maptypes.go`.

- Project: <https://github.com/traefik/yaegi>
- Copyright 2019 Containous SAS; Copyright 2020 Traefik Labs SAS
- License: Apache License 2.0 (<https://www.apache.org/licenses/LICENSE-2.0>)

## CheerpJ Core

Hafa Code's Java runner uses CheerpJ Core 4.3 by Leaning Technologies Limited.
CheerpJ is loaded on demand from `https://cjrtnc.leaningtech.com`; it is not
self-hosted or redistributed in this repository.

- Product: <https://cheerpj.com/>
- Documentation: <https://cheerpj.com/docs/>
- Licensing: <https://cheerpj.com/docs/licensing>

CheerpJ is commercial software made available under its own license terms.
Eligibility for the Community License depends on the user and deployment. An
appropriate commercial agreement is required for uses outside that scope.

## OpenJDK 8 compiler (`tools.jar`)

The Java runner's compiler, `web/vendor/openjdk-8/tools.jar`, is redistributed
unmodified from Eclipse Temurin OpenJDK 8, release `jdk8u514-b01`.

- Binary: <https://github.com/adoptium/temurin8-binaries/releases/download/jdk8u514-b01/OpenJDK8U-jdk_x64_linux_hotspot_8u514b01.tar.gz>
  (SHA-256 `27eda854481d20806d918b30cdd417c6bed4fd15882e24f3595dc8ae7fb5d095`), file `lib/tools.jar`
  (SHA-256 `bd5b4704b1e4321f3837b700086c2d1eaad7a9b1f2912e09e537e01093c0da6d`)
- Complete source for that release: <https://github.com/adoptium/temurin8-binaries/releases/download/jdk8u514-b01/OpenJDK8U-jdk-sources_8u514b01.tar.gz>
  (SHA-256 `3c355244f5a06e0eca8fe0d1b63ba200d1491845b907950403b82df9fb27fb58`),
  with our own copy at <https://github.com/Shimizu-Technology/hafa-code/releases/download/openjdk-jdk8u514-b01-source/OpenJDK8U-jdk-sources_8u514b01.tar.gz>
- License: GNU General Public License, version 2, with the Classpath Exception. The full text is in
  [`web/public/licenses/java/LICENSE.txt`](web/public/licenses/java/LICENSE.txt), with OpenJDK's
  [assembly exception](web/public/licenses/java/ASSEMBLY_EXCEPTION.txt),
  [notice](web/public/licenses/java/NOTICE.txt) and
  [third-party notices](web/public/licenses/java/THIRD_PARTY_README.txt) beside it. The site publishes
  all of them, with the source links, at `/licenses/java/`.

OpenJDK is a trademark of Oracle America, Inc. Hafa Code is not affiliated with
Oracle or the Eclipse Foundation.

## Rust Lab toolchain (experimental)

The Rust Lab (`/labs/rust/`) self-hosts, unmodified, two files from the
[oligamiq/rust_wasm](https://github.com/oligamiq/rust_wasm) `v0.2.0-release`:
`rustc_opt.wasm.br` (rustc 1.83.0-dev with lld, built for WebAssembly) and
`wasm32-wasip1.tar.br` (the Rust standard library for `wasm32-wasip1`, including
wasi-libc). They are downloaded at build time, pinned by SHA-256, and not
committed to this repository.

- Rust compiler and standard library: <https://github.com/rust-lang/rust>, MIT OR Apache-2.0
- LLVM and lld: <https://llvm.org/>, Apache-2.0 WITH LLVM-exception
- wasi-libc: <https://github.com/WebAssembly/wasi-libc>, Apache-2.0 WITH LLVM-exception, MIT, and other permissive licenses
- Toolchain builds: <https://github.com/oligamiq/rust_wasm> and <https://github.com/oligamiq/rubrc> by oligami (rubrc: MIT OR Apache-2.0)

The lab's browser runtime includes `@oligami/browser_wasi_shim-threads`,
`@bjorn3/browser_wasi_shim`, and `brotli-dec-wasm`, each MIT OR Apache-2.0.
