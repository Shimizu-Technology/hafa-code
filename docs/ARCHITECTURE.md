# Hafa Code Architecture

## High-Level Shape

```txt
Rails API + React SPA
  ├─ api/ Rails API-only backend
  │   ├─ Clerk JWT authentication
  │   ├─ Users
  │   ├─ Projects
  │   └─ ProjectFiles
  └─ web/ React + Vite frontend
      ├─ Monaco editors
      ├─ Componentized workspace shell
      ├─ Language-specific runner workers
      │   ├─ Ruby WASM
      │   ├─ QuickJS WASM for JavaScript
      │   ├─ TypeScript compiler + QuickJS WASM
      │   ├─ Pyodide Python WASM
      │   ├─ CheerpJ Java runtime
      │   ├─ go/types + Yaegi Go WebAssembly
      │   └─ SQLite WASM in-memory database
      ├─ HTML preview iframe
      ├─ Experimental Rust Lab page (/labs/rust/, separate build)
      │   └─ rustc WASM + wasi-threads workers, program worker
      └─ Project storage adapter
          ├─ localStorage anonymous fallback
          └─ Rails cloud sync when signed in
```

See [Frontend structure](FRONTEND_STRUCTURE.md) for the current React file layout and cleanup rules.

## Why Browser-Side Execution

Running arbitrary student code on a backend is the expensive and dangerous part of Replit. For CSG/FD beginner use cases, browser-side execution is enough and dramatically safer.

Benefits:

- no container fleet
- no server RCE risk
- cheap static hosting
- works well for snippets and web pages
- easy for OSS contributors to run locally

This boundary is also a product decision. Hafa Code is optimized for the short beginner loop, not for packages, shell access, deployment, or arbitrary backend frameworks. A future remote advanced workspace would be a separate authenticated system with its own isolation, cost, and operations model; it must not weaken the Learn workspace.

## Runners

### Ruby

Use `@ruby/3.3-wasm-wasi` with `@ruby/wasm-wasi`.

Caveat: Ruby WASM is large. Lazy-load it only when the Ruby playground is opened.

### JavaScript

Use `quickjs-emscripten` in a Web Worker.

- capture `console.log/info/warn/error`
- set memory limit
- interrupt after timeout

### TypeScript

Use the official TypeScript compiler API and QuickJS in a dedicated Web Worker.

- load only the ES2020 declaration-library closure needed by the configured compiler target
- type-check all project `.ts` and `.d.ts` files together so relative imports receive semantic diagnostics
- reject unsafe paths, missing entries, more than 50 files, or more than 2,000,000 UTF-8 source bytes before compilation
- compile strict Node16-style modules to CommonJS without packages, DOM declarations, Node declarations, or ambient host APIs
- execute only the emitted project modules inside QuickJS with memory, stack, output, and time limits
- keep the compiler and runner worker out of the service-worker application shell so they load only for TypeScript work

The TypeScript worker never executes emitted JavaScript in the browser worker itself. Its small trusted module loader is part of the string evaluated inside QuickJS. See [TypeScript runtime](TYPESCRIPT_RUNTIME.md) for the exact learner-facing boundary.

### Python

Use the pinned Pyodide npm runtime in a Web Worker. Core runtime files are
self-hosted under the app origin so the runner remains compatible with the
production CSP and can be cached after first use. They are served from
`/assets/pyodide/<content hash>/`, so a Pyodide upgrade gets new URLs and the
files can be cached as immutable like the rest of `/assets/`.

- mount every project file into an in-memory project directory
- execute the configured entry file with normal local Python imports
- capture stdout and stderr in the browser terminal
- bridge Python `input()` to the terminal on browsers with WebAssembly JSPI support
- include the Python standard library, but do not auto-download packages
- terminate the worker when the UI timeout expires
- retain an idle worker after successful runs so pinned language runtimes can be reused; project files and module state are reset before each run

### Java

Use CheerpJ 4.3 in a classic Web Worker with its Java 8 runtime. On the first
run, the worker downloads the hosted CheerpJ runtime, and the page hands it the
OpenJDK 8 compiler from Hafa Code itself (`web/vendor/openjdk-8/tools.jar`, under
a content-hashed address, checked by SHA-256 on every use and saved in the
browser after the first good download). The compiler is copied into CheerpJ's
transient `/str` filesystem.

- compile `Main.java` and default-package helper classes with `javac`
- isolate each run's class output in its own browser filesystem directory
- load compiled classes through a run-scoped class loader
- stream stdout and stderr through a small trusted Java-to-JavaScript bridge
- bridge line-oriented `System.in` reads to the browser terminal
- keep the initialized worker warm for repeat runs
- terminate the entire worker for Stop or timeout
- permit connections only to the CheerpJ host in the Java worker's production CSP

The first release targets Java 8 language and library behavior. It does not
provide packages, Maven/Gradle, external JARs, desktop GUI support, or a general
network client. See [Java runtime](JAVA_RUNTIME.md) for the exact boundary.

### Go

Use one self-hosted WebAssembly module, built from `web/runtimes/go` with the Go toolchain pinned in its `go.mod`, inside a dedicated module worker.

- validate paths, the shared file and byte limits, a `.go` entry, top-level `.go` files only, and the absence of `go.mod`, `go.sum`, and `go.work` before loading the runtime
- report syntax errors from the Go compiler's own parser and type errors from `go/types`, using gc export data for a curated standard-library allowlist embedded at build time, so messages match `go build`
- interpret programs that pass the check with Yaegi, whose bindings are generated for exactly the same allowlist
- instantiate a fresh copy of the compiled module for each run, so goroutines, globals, and `os.Exit` end with the run; keep the compiled module warm in the worker
- route stdout, stderr, and stdin through a `wasm_exec.js` `fs` replacement with no file or directory access
- report Go's deadlock error when the instance idles with no pending timer or stdin read
- terminate the worker for Stop or the shared execution deadline
- keep the runtime out of the service-worker application shell and enforce a module size budget in the production-build check

The build script runs before `dev`, `build`, `test`, and `test:e2e`, so Netlify and CI need Go 1.21+ available. See [Go runtime](GO_RUNTIME.md) for the learner boundary, measured sizes, and the documented differences between Yaegi and compiled Go.

### SQL

Use the official `@sqlite.org/sqlite-wasm` distribution and its object-oriented API inside a dedicated Web Worker.

- create only a transient `:memory:` database; do not initialize OPFS or expose database filenames
- execute `schema.sql` and `seed.sql` in that order when the project worker starts, after an explicit Reset database, or when either file changes
- keep query changes in the living project worker between Runs so learners can observe `INSERT`, `UPDATE`, and `DELETE`; Stop, timeout, worker termination, or a `schema.sql`/`seed.sql` edit causes the next Run to rebuild from those files and discard unexported database changes
- render the first result-producing statement as a semantic HTML table, capped at 500 visible rows and 50 columns; report changes and statement counts when no table is returned
- terminate the worker for Stop or the three-second query deadline
- keep SQLite JavaScript and WebAssembly out of the service-worker application shell so other languages do not pay its startup cost

Rails stores SQL source exactly like other project files and never receives or executes the in-memory database. See [SQL runtime](SQL_RUNTIME.md) for the learner-facing lifecycle and limits.

### HTML/CSS/JS

Use a sandboxed iframe with `srcDoc`.

Recommended sandbox flags for MVP:

```html
<iframe sandbox="allow-scripts" />
```

Do not allow same-origin unless there is a specific reason.

### Rust Lab (experimental)

The Rust Lab is a separate page, not a project kind. It is built by `vite.lab.config.ts`
after the main app so the workspace bundle and service-worker shell do not change.

- requires cross-origin isolation (COEP is sent only for `/labs/rust/*` and the lab workers)
- downloads a pinned, self-hosted rustc + `wasm32-wasip1` standard library (38.7 MB) only after the learner agrees, verifying every chunk's SHA-256 and keeping it in Cache Storage
- compiles one `main.rs` in a wasi-threads worker group and runs the program in its own worker; Stop and the time limit terminate that worker
- keeps projects in `localStorage` with import/export; nothing is sent to Rails

See [Rust Lab](RUST_LAB.md) for measurements, limits, and graduation criteria.

## Data Model Draft

```ts
type ProjectKind = 'ruby' | 'javascript' | 'typescript' | 'python' | 'java' | 'go' | 'sql' | 'web'

type Project = {
  id: string
  ownerId?: string
  title: string
  description?: string
  kind: ProjectKind
  files: ProjectFile[]
  visibility: 'private' | 'organization' | 'unlisted' | 'public'
  forkedFromId?: string
  createdAt: string
  updatedAt: string
}

type ProjectFile = {
  path: string
  language: 'ruby' | 'javascript' | 'typescript' | 'python' | 'java' | 'go' | 'sql' | 'html' | 'css'
  content: string
}
```

`ProjectKind` and file-language behavior are implemented through the frontend language registry. New language work must extend that registry, runner protocol, guide, Practice Lab, error coaching, storage validation, import/export behavior, and documentation together rather than adding component-specific switches.

## Backend Choice

Hafa Code uses the same broad shape as other Shimizu/CSG apps: Rails API + React frontend.

Why this instead of Supabase/Convex:

- CSG students are already learning Rails + React.
- Alumni can contribute using familiar app patterns.
- The backend remains portable and open-source friendly.
- Rails is a great fit for users, projects, files, forks, visibility, and classroom metadata.

Important: Rails does **not** execute student code. It only stores source files and metadata. Any future server-side execution should be a separate sandbox service with quotas, filesystem isolation, network isolation, and abuse monitoring.

## Current API Shape

```txt
POST   /api/v1/sessions
GET    /api/v1/projects
POST   /api/v1/projects
GET    /api/v1/projects/:id
PATCH  /api/v1/projects/:id
DELETE /api/v1/projects/:id
POST   /api/v1/projects/:id/duplicate
GET    /api/v1/organizations/:id/projects
GET    /api/v1/organizations/:id/students/:student_id/projects
```

The organization project endpoints return paginated metadata summaries, including file and unresolved-feedback counts, but never file contents. The teacher Review Work surface filters those summaries and requests `GET /api/v1/projects/:id` only when an instructor opens one project. Instructor workspace sync also sends `owned_only=true`, so ordinary editor loading does not materialize every student's private source. Reviewed source stays in transient React state rather than the teacher's local workspace backup.

Auth follows the CSG LMS Clerk pattern: frontend gets a Clerk JWT, API verifies it against Clerk JWKS, and Rails finds or creates the local `User`. The email address comes only from Clerk's user record, and only once Clerk has verified it, so the API needs `CLERK_SECRET_KEY`. The API keeps that answer for a minute in memory (`ClerkProfiles`), only when it holds a verified address and per Clerk issuer; the token is checked on every request. Accepting an invitation, linking or creating an account, and giving the owner's role always ask Clerk again. For people who have an account, one request in the process asks at a time and the others go on without an answer, so a slow Clerk doesn't hold up a class. A sign-in that is not linked yet and has no such address gets a 503 with the code `email_unconfirmed`: no account is matched or created, and the page asks again. While the server can't open an account, or takes longer than five seconds, the page offers Sign out in place of Clerk's account menu, and no answer opens the account after that. If signing out fails, the page says so and stops asking until Sign out or Retry sign-in is pressed. An address or Clerk ID that another account holds changes nothing: the sign-in is not linked, and an invitation to that address stays pending.

## Classroom browser-test boundary

The Playwright suite runs the React application and Rails API together against a dedicated PostgreSQL database ending in `_e2e`. A Vite mode named `e2e` selects a fixed classroom persona and sends Rails' existing `test_token_<user-id>` credential. Both sides reject accidental production use: Vite requires development mode plus `VITE_E2E_AUTH=true`, Rails accepts these tokens only in the test environment, and the reset task exits unless the database name ends in `_e2e`.

These tests exercise the real API client, authorization policies, persistence, classroom UI, and browser behavior. They do not replace a production-safe smoke test with real Clerk accounts, deployed Render/Netlify configuration, and a staging or isolated test tenant.

## Storage and accessibility signals

Rails enforces a 2,000,000-byte combined-source limit per project. The frontend measures the same UTF-8 source bytes and shows usage in the project toolbar before the server rejects a save. At 80%, the interface gives cleanup and workspace-backup guidance. This is a source-code limit, not a promise about total browser, student, or organization storage; those broader quotas remain an operational policy decision.

Local project and checkpoint writes treat browser-storage rejection as a recoverable state. The workspace stops claiming that a local backup or checkpoint succeeded, keeps the in-memory project available, and directs the learner to free browser storage or download a backup before closing the tab.

### One list per account

Students share classroom computers. Each account has its own lists in the browser, under the plain key with the account's number at the end: `hafa-code-projects-v2:123`. The same goes for checkpoints, practice progress, lesson links, removed projects and the front page's draft (`lib/workspaceAccount.ts`). Work made with nobody signed in is the browser's own and keeps the plain key.

- **What shows.** The list of the last person signed in (`hafa-code-last-account-v1`), until Clerk says for certain that nobody or someone else is. "Still loading", "can't be reached" and Clerk's status `degraded` are not that answer. When sign-in can't be reached, a notice says whose work it is, and the workspace closes when another tab notes that this account has left. Each account also has a sign-out mark (`hafa-code-signed-out-v1:<account number>`, a random value). It is written with the first sign-in, and every sign-out changes it. A page that opened an account's list before Clerk answered compares the mark with the one it found on arrival. If it is the same, the account was not signed in to begin with, and a project made in the closing workspace goes to the browser's list, back to the visitor who made it. If it changed, is missing or can't be read, everything stays in the account's list.
- **Another account starts afresh.** `App` gives the workspace a key made of the account, so dialogs, output, undo history and caches go with the old one. Don't clear state one by one. A `?lang=` link that the page followed before it knew who is here is followed again for the first account that opens. When there is work to ask about, the link waits for the answer.
- **Unsent is derived, not marked.** The list stores a fingerprint of the text the account last confirmed for each project, in the same write as the text (`lib/accountLibrary.ts`). Any other text is unsent, and so is every text while a save of the project is on its way. The first load never replaces unsent text, and sends it afterwards whichever project is open.
- **Sign-out** deletes the copies whose text the account confirmed to the letter. The rest stays in that account's list, out of sight, until the same account signs in here again. The notice names no project and no person. A session that ends by itself gives the same answer as a sign-out.
- **Into an account only after a yes.** After signing in, `BrowserProjectsDialog` asks about projects made without signing in, once per project and account. Closing it leaves them. One project is ticked. Of several none is, because they may be the work of several students.
- **Moves** (`lib/accountLists.ts`) write the new list first and shorten the old one after that. A move that was cut short leaves two equal copies, and the next load drops the browser's. When storage is full nothing moves, and an account's project that is still in the browser's list is kept there but never shown.
- **Late answers.** A request in `lib/api.ts` belongs to the workspace that made it. It never goes out under another account, and an answer that comes after a change of account reaches no screen. A finished save only settles its own account's stored copy.
- **An answer that never comes** says nothing about what Rails did, so the page asks again. A first save and a duplicate carry a `client_key` (for a project, its random ID in this browser). `projects.client_key` is unique per owner: Rails answers 200 with the project it made before, and 201 for a new one. The tab remembers which texts it sent without hearing back (`lib/sentTexts.ts`). When the account has one of those, newer text goes over it as a normal save. Any other text is someone else's, and both are kept. When a duplicate is asked for again and its original has gone, the page looks for the copy in the account before it says that it failed.
- **Two tabs of one account** merge at every save. When both changed the same project and the other text is unsent, it goes to a Conflict Copy, unless this tab is online and signed in and that text is less than 10 seconds old: the other tab is about to send it. A tab that closes or changes account marks its unsent text as left behind, which always gets its copy, and puts back what was written over.
- **Older versions of the site** kept every account's projects in the browser's list, and a tab that still runs one goes on doing so. Every load sorts them by owner. A copy that nobody can say was sent is kept when the account has saved nothing since, or when it was changed after the account's newest save. Otherwise the account's newer text shows. A cloud project without an owner stays in the browser's list.

### Several tabs, nobody signed in

The browser keeps one project list for work made without signing in, `hafa-code-projects-v2`, and every tab writes all of it with every letter. Signed out, there is no cloud to settle what tabs do, so `lib/tabLibrary.ts` takes in what other tabs saved before each save and whenever one of them saves:

- Text this tab typed that another tab had not seen is never dropped. It stays in the project, or in one Conflict Copy.
- `hafa-code-removed-projects-v1` remembers deleted projects for 30 days, so an open tab does not bring one back. The note names the version that was deleted: a newer one, saved in another tab before or after, stays. For a cloud project it notes only the version that was deleted from this browser, so another tab lets go of that text, and the project still shows for its owner.
- A tab without this logic (an older version of the site) writes over the list. A signed-out tab puts its own work back a second later, or when it closes.
- Hearing another tab's save is never a reason to save. Only new work here is, or a save that failed, or work that was written over (after a quiet second).
- A closing page stores the last typed text first and redraws after that, because a slow computer can be cut off while it redraws. Text is still lost when the browser closes the page before its code runs, or before the last key reaches it.
- Extra fields in the list say who wrote it: `tabs`, `account` and `apart`. Older versions ignore them. A signed-out tab never takes in a cloud project, newer text for one it still shows, or a local project it first saw from a signed-in tab. Its own saves leave out cloud projects it does not hold.
- A cloud project left here by an older version of the site, whose owner is not known, keeps the newest text typed in it: a tab that did not change it saves that text, not its own older one, and still shows the older one. When two tabs both type in it, the second one's text goes to a Conflict Copy, which other open tabs do not show. An old copy coming back is told by its version, never by its text.
- While sign-in is still being checked, a tab does the same for local projects. It shows no new cloud project, takes none off the list, and does not put back one that another tab took off. Learning that nobody is signed in makes it look at the list again, not save it.
- A restored backup gives a project that differs from what is here, or from one in the list that this tab does not show, a new time of change, so other tabs take it for news.
- Every prompt belongs to the project that was open when it opened. It closes, with a notice, when another project takes its place.
- The stored text is compared with what this tab last read or wrote. Only different text is parsed and merged.

### Web pages that did not finish loading

The preview has no time limit, and in some browsers an endless loop in it freezes the whole tab. `lib/unfinishedPreviews.ts` notes a project's ID and the run in `hafa-code-unfinished-previews-v1` before its page starts, and removes that run when the preview bridge reports that its page loaded. A project with a run still noted waits for Run the next time it opens, and pressing Run settles the earlier ones. A loop that starts after the page has loaded is not caught, and a newly written one can freeze the tab once.

The Playwright gate runs axe against personal and classroom workspaces in default and dark color-safe modes. It also checks every mobile destination plus the Guide and Practice overlays in explicit Light and Dark modes, including selected and transient state contrast. Keyboard activation and focus behavior cover sharing, projects, files, history, and classroom tabs; layout checks cover a 640 CSS-pixel viewport as the equivalent of a 1280-pixel display at 200% browser zoom, horizontal overflow at mobile sizes, and 44-pixel primary mobile targets. These checks reduce regressions, but they do not replace hands-on VoiceOver/other screen-reader testing or validation on the school's actual devices and network.
