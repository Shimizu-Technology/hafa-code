# Frontend Structure

Hafa Code is intentionally open-source friendly: a student should be able to start at the app shell, follow the data flow, and make a small contribution without reading the whole codebase first.

## Current Shape

```txt
web/src/
  App.tsx                     Main workspace orchestration and page composition
  App.css                     App-level styling for the workspace UI
  components/
    AuthControls.tsx          Sign-in button, neutral "checking" state, and Clerk account menu
    CodeField.tsx             Colored code samples and the small editable field outside Monaco
    BottomNav.tsx             Phone bottom bar / sideways-phone rail (workspace and labs)
    DisplaySettings.tsx       Theme and Color-safe controls (workspace settings and labs)
    EditorWorkspace.tsx       File navigation, Monaco editor, and runner/preview composition
    ErrorCoach.tsx            Plain-language error explanation and guide deep link
    FrontDoor.tsx             First page for a browser with no work; its styles are in frontDoor.css
    GuamChart.tsx             The paper map and the boat a program sails
    LanguageGuide.tsx         Searchable, project-aware syntax reference and practice launcher
    LabDestinationLinks.tsx   Experimental lab links listed after the languages (leave the workspace)
    LazyLearningSidecar.tsx   Loads the learning sidecar on first open, with a matching skeleton
    LearningSidecar.tsx       Docked Guide/Practice/Coach shell and responsive mobile drawer (lazy chunk)
    MobileHome.tsx            Phone Home tab: the learner's own code, Run, guide, practice, new project
    MobileWorkspaceNav.tsx    Touch-friendly navigation between mobile workspace sections
    PracticeLab.tsx           All-language challenge browser and progress overview
    PracticeSessionPanel.tsx  Active challenge instructions, hints, and check results
    ProjectSidebar.tsx        Desktop and mobile project navigation
    ProjectToolbar.tsx        Project metadata, visibility, history, and primary actions
    RunnerPanel.tsx           Ruby/JavaScript/TypeScript/Python/Java/Go terminal runner UI
    SqlRunnerPanel.tsx        Persistent in-memory SQLite controls and accessible result tables
    WebPreview.tsx            Sandboxed HTML/CSS/JS preview UI
    WorkspaceDialogs.tsx      Controlled file, share, organization, action, and confirmation dialogs
  contexts/
    AuthContext.tsx           Session sync into Rails; decides when Clerk downloads (no Clerk import)
    ClerkBridge.tsx           Lazy chunk: ClerkProvider beside the app, reporting state to AuthContext
  hooks/
    useOverlaySidecar.ts      Drawer-or-column breakpoint for the learning sidecar
    useQuickRun.ts            One-off JavaScript runs in the workspace's own runner worker
    usePreferences.ts         Theme, color mode, and editor-size hooks
  lib/
    api.ts                    Rails API client and cloud/local data mapping
    clerk.ts                  Clerk env validation
    clerkSessionHint.ts       When to load Clerk: on demand, after the editor, or at once
    editorRuntime.ts          Lazy Monaco loader and its loading/failed state
    lazyModule.ts             Retryable dynamic-import wrapper for sidecar chunks
    codeTint.ts               Colors for short code samples outside Monaco
    codeRunner.ts             Starter-project and web-preview helpers
    errorCoach.ts             Deterministic runtime/preview error classification and next steps
    frontPage.ts              Who sees the front page: only a browser with no work, at the bare address
    guamCoast.ts              Guam's coastline in miles, cut from NOAA data by scripts/guam_map.py
    labDestinations.ts        Experimental lab pages (Rust); never project kinds
    languageGuides.ts         Guide topics and complete practice projects for every project kind
    languageRegistry.ts       Supported languages, starters, editor and runner metadata
    accountLibrary.ts         One tab's side of an account's project list, and what is unsent in it
    accountLists.ts           Each account's lists: moving, sorting, clearing at sign-out
    monacoCallColors.ts       Adds function-call colors to Monaco's tokenizers
    practiceLab.ts            Challenge catalog and deterministic source/output checks
    practiceChallenges/       Per-language challenge catalogs
    practiceProgress.ts       Local challenge completion and project-to-challenge links
    practiceRuntime.ts        Lazy loader for the Practice Lab challenge module
    startupScheduler.ts       Runs optional downloads after the editor (and any sign-in) is ready
    projectTypes.ts           Shared project, file, and language types
    projectStorage.ts         localStorage, import/export, checkpoints
    removedProjects.ts        Which local projects were deleted in the last 30 days
    runnerOutcome.ts          Shared runner completion contract for learning tools
    runnerIdentity.ts         Stable runner identity across local-to-cloud project ID changes
    sailGuam.ts               The front page's first program: routes, endings, messages, and its web project
    tabLibrary.ts             Signed-out tabs take in each other's saves
    typescriptEnvironment.ts  Deliberately narrow learner-facing TypeScript declarations
    unfinishedPreviews.ts     Web projects whose page did not finish loading
    workspace.ts              Workspace labels, guards, formatting, path helpers
    workspaceAccount.ts       Whose workspace is open, and the storage keys that follow from it
    workspaceOpening.ts       What happens when a workspace closes and another account's opens
  workers/
    runnerProtocol.ts         Typed worker request/response contract
    rubyRunner.worker.ts      Browser-side ruby.wasm execution
    javascriptRunner.worker.ts Browser-side QuickJS execution
    typescriptCompiler.ts     In-memory multi-file TypeScript compiler host
    commonJsBundle.ts         Trusted relative-module loader emitted for QuickJS
    typescriptRunner.worker.ts TypeScript compilation and QuickJS execution
    sqlRunnerCore.ts          SQL validation, bootstrap, result bounds, and serialization
    sqlRunnerProtocol.ts      SQL worker request and structured result contract
    sqlRunner.worker.ts       Official SQLite WASM project-session runtime
    pythonRunner.worker.ts    Browser-side Pyodide execution
    javaRunner.worker.ts      Browser-side CheerpJ compiler and runtime bridge
```

`web/public/javaRunner.bootstrap.js` is the small classic-worker entry point that loads CheerpJ before importing the bundled Java runner module. It exists because CheerpJ's worker API uses `importScripts`, while the application code is bundled as ES modules.

The experimental Rust Lab is a separate page with its own entry and build:

```txt
web/labs/rust/index.html      Lab page entry (built by vite.lab.config.ts)
web/src/labs/rust/
  main.tsx                    Loads index.css, the workspace App.css, then rustLab.css
  RustLab.tsx                 Page state: projects, runs, toolchain, phone tabs, learning sidecar
  LabAppBar.tsx               Workspace app bar: wordmark back link, lab name, settings, project menu
  LabProjects.tsx             Workspace project sidebar for lab projects
  LabOutputPanel.tsx / runStatus.ts  Runner header, compiler download, terminal, desktop-only state
  LabLearning.tsx             Learning sidecar: Rust guide, practice, and error coach
  LabChallengePanel.tsx       Practice-session panel for the open challenge
  useLabPreferences.ts        Shares the workspace's theme and color-safe preferences
  RustEditor.tsx / rustMonaco.ts  Lean Monaco with Rust highlighting
  rustLabClient.ts            Toolchain and program worker handles
  capability.ts               Run availability: cross-origin isolation, phones and tablets
  diagnostics.ts / errorCoach.ts  rustc JSON diagnostics and coaching
  guide.ts / challenges.ts / starter.ts  Lab content
  storage.ts                  Local projects, import/export
  toolchain.ts / toolchainManifest.json  Pinned toolchain chunks
  workers/                    Toolchain, compiler, thread, program, and editor workers
```

It does not use `languageRegistry.ts`. It reuses the workspace stylesheet and presentational
components, but never `AuthControls`, `contexts/`, `lib/api.ts`, or anything that imports Clerk
or the language registry (`verify-production-build.mjs` checks the built lab). The workspace
links to it through `lib/labDestinations.ts`; see [Rust Lab](RUST_LAB.md).

## Organization Rules

- Add project kinds and file-language behavior through `lib/languageRegistry.ts`; do not add parallel language switches in components.
- Add syntax-reference content through `lib/languageGuides.ts`; every topic needs a stable ID and a complete practice project.
- Add short exercises through `lib/practiceLab.ts`; each supported project kind should keep a Starter, Builder, and Stretch progression.
- Add error patterns through `lib/errorCoach.ts`; advice must remain deterministic, concise, and linked to a real guide topic.
- Route learning entry points through `components/LearningSidecar.tsx`; keep the guide and lab content reusable instead of creating separate desktop and mobile implementations.
- Keep pure project rules in `lib/workspace.ts` or `lib/codeRunner.ts`.
- Keep Rails request/response mapping in `lib/api.ts`; UI components should not know API payload casing.
- Keep browser storage and import/export behavior in `lib/projectStorage.ts`. Save the browser's own project list through `lib/tabLibrary.ts` and an account's through `lib/accountLibrary.ts`, never by writing its entry directly. Build every storage key that holds a learner's work with `storageKey` from `lib/workspaceAccount.ts`.
- Keep reusable visual panes in `components/`.
- Keep hooks that own browser subscriptions or persisted preferences in `hooks/`.
- Let `App.tsx` remain the composition root, but avoid adding new large panels directly to it.
- Keep the first visit editor-first: the entry chunk holds the workspace shell only. Monaco, the learning sidecar, Practice Lab challenges, and Clerk load lazily, and `scripts/verify-production-build.mjs` enforces it. Do not import `@clerk/clerk-react`, `lib/practiceLab.ts`, `lib/languageGuides.ts`, or `components/LearningSidecar.tsx` statically from always-loaded code.

## Next Cleanup Targets

`App.tsx` remains the workspace state machine and composition root. Project navigation, editor/output composition, metadata actions, mobile navigation, and dialogs are controlled presentation components. The next safe extraction steps are:

1. Move the classroom roster/invitation panel into `components/ClassroomPanel.tsx` once that workflow changes again.
2. Extract stateful cloud-sync orchestration into a dedicated hook with focused conflict/retry tests.
3. Split `App.css` by feature after the remaining classroom JSX is split, keeping shared tokens and base controls in one stylesheet.

Keep presentation components controlled: persistence, permissions, and destructive confirmations stay in `App.tsx` or focused state hooks. Each extraction should keep behavior unchanged and pass lint/build before the next step.
