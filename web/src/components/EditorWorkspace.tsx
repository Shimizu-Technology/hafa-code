import MonacoEditor, { type BeforeMount, type OnMount } from '@monaco-editor/react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  BookOpen,
  Check,
  Copy,
  Dumbbell,
  FilePlus2,
  Files,
  Globe,
  Loader2,
  Maximize2,
  Minimize2,
  Pencil,
  Play,
  Trash2,
} from 'lucide-react'
import { projectKindDefinition, type ProjectFile, type SavedProject } from '../lib/codeRunner'
import { REPLAY_MASK_OUTPUT_CLASSES } from '../lib/analytics'
import { editorInsertsSpaces, editorTabSize, projectKindCanRun } from '../lib/languageRegistry'
import { defineHafaEditorThemes, type HafaEditorTheme } from '../lib/monacoThemes'
import type { RunnerOutcome } from '../lib/runnerOutcome'
import type { ErrorCoachContext, ErrorPlace } from '../lib/errorCoach'
import { focusOutside, focusRunControl, isApplePlatform } from '../lib/focusNavigation'
import { emptyEntryHint, entryFileIsEmpty, formatFileLanguage, languageForFile, writeClipboardText } from '../lib/workspace'
import { loadEditorRuntime, useEditorRuntime } from '../lib/editorRuntime'
import { useEditorText } from '../lib/useEditorText'
import { RunnerPanel } from './RunnerPanel'
import { SqlRunnerPanel } from './SqlRunnerPanel'
import { WebPreview } from './WebPreview'

type EditorWorkspaceProps = {
  activeFile: ProjectFile
  canEditProject: boolean
  editorExpanded: boolean
  editorFontSize: number
  editorTheme?: HafaEditorTheme
  entryFile: ProjectFile
  project: SavedProject
  /** Stays the same when the first cloud save gives the project a new ID. */
  runnerInstanceKey: string
  /** Goes up when a restore replaces the open project's text. */
  textRevision?: number
  /** A line to show and put the cursor on. Each new object asks again. */
  showPlace?: ErrorPlace | null
  onCreateFile: () => void
  onDeleteFile: (file: ProjectFile) => void
  onDuplicateFile: (file: ProjectFile) => void
  onEditorExpandedChange: (expanded: boolean) => void
  onOpenGuide: () => void
  onOpenSqlFile?: (path: string) => void
  onOpenPractice: () => void
  onErrorAdviceChange?: (context: ErrorCoachContext) => void
  onRenameFile: (file: ProjectFile) => void
  onRunFromMobileCode: () => void
  /** Cmd/Ctrl+Enter inside the editor. */
  onRunShortcut?: () => void
  onSelectFile: (path: string) => void
  onSetEntryPath: (file: ProjectFile) => void
  /** `basedOn` is the text the change was typed on; if the file no longer holds it, newer text came from elsewhere. */
  onUpdateActiveFile: (content: string, basedOn: string) => void
  /** The page closes, and all that was typed has been passed on. */
  onLeavePage?: () => void
  onRunnerCancel?: () => void
  onRunnerStart?: (files: SavedProject['files']) => void
  onRunnerComplete?: (outcome: RunnerOutcome) => void
}

type Monaco = Parameters<OnMount>[1]
type CopyStatus = { state: 'idle' | 'copied' | 'failed'; projectId: string; path: string }

const MODIFIER_KEY_CODES = new Set([4, 5, 6, 57]) // Shift, Ctrl, Alt, Meta
/** One monospace stack for the editor, terminal, and guide code (see --font-mono in App.css). */
export const CODE_FONT_FAMILY = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace'

const defineThemes: BeforeMount = (monaco) => defineHafaEditorThemes(monaco)

function modelUri(instanceKey: string, path: string) {
  const encodedProjectId = encodeURIComponent(instanceKey)
  const encodedPath = path.split('/').map(encodeURIComponent).join('/')
  return `file:///project/${encodedProjectId}/${encodedPath}`
}

/** Renders file navigation, Monaco, and the matching output pane without owning project state. */
export function EditorWorkspace({
  activeFile,
  canEditProject,
  editorExpanded,
  editorFontSize,
  editorTheme = 'hafa-light',
  entryFile,
  project,
  runnerInstanceKey,
  textRevision = 0,
  showPlace = null,
  onCreateFile,
  onDeleteFile,
  onDuplicateFile,
  onEditorExpandedChange,
  onOpenGuide,
  onOpenSqlFile,
  onOpenPractice,
  onErrorAdviceChange,
  onRenameFile,
  onRunFromMobileCode,
  onRunShortcut,
  onSelectFile,
  onSetEntryPath,
  onUpdateActiveFile,
  onLeavePage,
  onRunnerCancel,
  onRunnerStart,
  onRunnerComplete,
}: EditorWorkspaceProps) {
  const monacoRef = useRef<Monaco | null>(null)
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null)
  const shownPlaceRef = useRef<ErrorPlace | null>(null)
  const managedTypeScriptModelsRef = useRef(new Set<string>())
  const onRunShortcutRef = useRef(onRunShortcut)
  const copyResetRef = useRef<number | null>(null)
  const [copyResult, setCopyResult] = useState<CopyStatus>({ state: 'idle', projectId: '', path: '' })
  // Feedback belongs to the file that was copied; switching files or projects clears it.
  const copyStatus = copyResult.projectId === project.id && copyResult.path === activeFile.path ? copyResult.state : 'idle'
  const runnable = projectKindCanRun(project.kind)
  const editorRuntime = useEditorRuntime()
  const entryBlocksRun = runnable && entryFileIsEmpty(entryFile)
  const mobileEmptyHintId = useId()
  // With one file there is nothing to tell apart.
  const showEntry = project.files.length > 1
  const modifierLabel = isApplePlatform() ? '⌘' : 'Ctrl'

  useEffect(() => {
    onRunShortcutRef.current = onRunShortcut
  }, [onRunShortcut])

  useEffect(() => () => {
    if (copyResetRef.current) window.clearTimeout(copyResetRef.current)
    // Monaco keeps every file that was open, with its undo history, for as long as the page lives.
    monacoRef.current?.editor.getModels?.().forEach((model: { dispose: () => void }) => model.dispose())
  }, [])

  useEffect(() => {
    if (editorRuntime === 'loading') loadEditorRuntime().catch(() => {})
  }, [editorRuntime])

  const copyCode = async () => {
    const projectId = project.id
    const path = activeFile.path
    const copied = await writeClipboardText(activeFile.content)
    setCopyResult({ state: copied ? 'copied' : 'failed', projectId, path })
    if (copyResetRef.current) window.clearTimeout(copyResetRef.current)
    copyResetRef.current = window.setTimeout(() => setCopyResult({ state: 'idle', projectId: '', path: '' }), copied ? 2000 : 6000)
  }

  const editorDocument = modelUri(runnerInstanceKey, activeFile.path)
  const { commitTyped, handleChange, handleMount } = useEditorText({ document: editorDocument, content: activeFile.content, revision: textRevision, readOnly: !canEditProject, onType: onUpdateActiveFile, onLeave: onLeavePage })

  const syncTypeScriptModels = useCallback((monaco: Monaco) => {
    const nextUris = new Set<string>()
    if (project.kind === 'typescript') {
      project.files.filter((file) => file.language === 'typescript').forEach((file) => {
        const uri = monaco.Uri.parse(modelUri(runnerInstanceKey, file.path))
        const uriText = uri.toString()
        nextUris.add(uriText)
        const model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(file.content, 'typescript', uri)
        // The open file is the editor's own; useEditorText keeps it current.
        if (file.path !== activeFile.path && model.getValue() !== file.content) model.setValue(file.content)
      })
    }

    managedTypeScriptModelsRef.current.forEach((uriText) => {
      if (!nextUris.has(uriText)) monaco.editor.getModel(monaco.Uri.parse(uriText))?.dispose()
    })
    managedTypeScriptModelsRef.current = nextUris
  }, [activeFile.path, project.files, project.kind, runnerInstanceKey])

  const goToPlace = useCallback((place: ErrorPlace | null) => {
    if (!place || place === shownPlaceRef.current || !editorRef.current) return
    shownPlaceRef.current = place
    // After the code is on screen again and a closing panel has given focus back.
    window.requestAnimationFrame(() => {
      const editor = editorRef.current
      const model = editor?.getModel()
      if (!editor || !model) return
      const lineNumber = Math.min(place.line, model.getLineCount())
      editor.layout()
      editor.setPosition({ lineNumber, column: model.getLineFirstNonWhitespaceColumn(lineNumber) || 1 })
      editor.revealLineInCenter(lineNumber)
      editor.focus()
    })
  }, [])

  // The file it is in is open by now: this runs after the editor has taken it.
  useEffect(() => goToPlace(showPlace), [goToPlace, showPlace])

  const handleEditorMount: OnMount = (editor, monaco) => {
    monacoRef.current = monaco
    editorRef.current = editor
    syncTypeScriptModels(monaco)
    handleMount(editor)
    goToPlace(showPlace)

    // Tab indents code, so Escape then Tab (or Shift+Tab) is the way out for keyboard users.
    const escapeArmed = editor.createContextKey<boolean>('hafaEscapeArmed', false)
    const leaveEditor = (direction: 1 | -1) => {
      escapeArmed.set(false)
      focusOutside(editor.getContainerDomNode(), direction)
    }
    editor.onKeyDown((event) => {
      if (event.keyCode === monaco.KeyCode.Escape) escapeArmed.set(true)
      else if (event.keyCode !== monaco.KeyCode.Tab && !MODIFIER_KEY_CODES.has(event.keyCode)) escapeArmed.set(false)
    })
    editor.onDidBlurEditorText(() => escapeArmed.set(false))
    editor.addCommand(monaco.KeyCode.Tab, () => leaveEditor(1), 'hafaEscapeArmed')
    editor.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.Tab, () => leaveEditor(-1), 'hafaEscapeArmed')
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
      commitTyped()
      onRunShortcutRef.current?.()
    })
  }

  useEffect(() => {
    if (monacoRef.current) syncTypeScriptModels(monacoRef.current)
  }, [syncTypeScriptModels])

  useEffect(() => () => {
    const monaco = monacoRef.current
    if (!monaco) return
    managedTypeScriptModelsRef.current.forEach((uriText) => {
      monaco.editor.getModel(monaco.Uri.parse(uriText))?.dispose()
    })
    managedTypeScriptModelsRef.current.clear()
  }, [])

  return (
    <div className="workspace">
      <section className="panel editor-panel">
        <div className="editor-header">
          <div className="file-tabs">
            <div className="file-tab-list">
              {project.files.map((file) => (
                <button key={file.path} className={file.path === activeFile.path ? 'active' : ''} onClick={() => onSelectFile(file.path)}>
                  <span className="file-tab-name">{file.path}</span>
                  {showEntry && file.path === project.entryPath && <span className="entry-dot">entry</span>}
                </button>
              ))}
            </div>
            <button className="ghost icon-button" type="button" aria-label="Create file" title="Create file" onClick={onCreateFile} disabled={!canEditProject}>
              <FilePlus2 size={17} />
            </button>
            <button
              className="ghost editor-copy-button"
              type="button"
              onClick={copyCode}
              aria-label={copyStatus === 'copied' ? 'Code copied' : 'Copy code'}
              title={`Copy the code in ${activeFile.path}`}
            >
              {copyStatus === 'copied' ? <Check size={16} /> : <Copy size={16} />}
              <span>{copyStatus === 'copied' ? 'Copied' : 'Copy code'}</span>
            </button>
            <button className="secondary mobile-editor-guide-button" type="button" onClick={onOpenGuide} aria-label={`Open ${projectKindDefinition(project.kind).label} language guide`}>
              <BookOpen size={16} /> Guide
            </button>
            <button
              className="ghost icon-button editor-focus-button"
              type="button"
              aria-label={editorExpanded ? 'Exit editor focus mode' : 'Expand code editor'}
              title={editorExpanded ? 'Exit focus' : 'Focus editor'}
              onClick={() => onEditorExpandedChange(!editorExpanded)}
            >
              {editorExpanded ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
            </button>
          </div>
          <details className="file-browser" aria-label="Project files">
            <summary>
              <span><Files size={15} /> Files</span>
              <small>{project.files.length} {showEntry ? `files · entry ${project.entryPath}` : 'file'}</small>
            </summary>
            <div className="file-browser-actions">
              <button className="secondary compact" type="button" onClick={onCreateFile} disabled={!canEditProject}>
                <FilePlus2 size={14} /> New file
              </button>
            </div>
            <div className="file-browser-list">
              {project.files.map((file) => (
                <div key={file.path} className={`file-row ${file.path === activeFile.path ? 'active' : ''}`}>
                  <button type="button" className="file-row-main" onClick={() => onSelectFile(file.path)}>
                    <span>{file.path}</span>
                    <small>{formatFileLanguage(file)}{showEntry && file.path === project.entryPath ? ' · entry' : ''}</small>
                  </button>
                  <div className="file-row-actions">
                    {file.path !== project.entryPath && (
                      <button className="ghost icon-button" type="button" aria-label={`Set ${file.path} as entry`} title="Set as entry" onClick={() => onSetEntryPath(file)} disabled={!canEditProject}>
                        <Check size={15} />
                      </button>
                    )}
                    <button className="ghost icon-button" type="button" aria-label={`Rename ${file.path}`} title="Rename" onClick={() => onRenameFile(file)} disabled={!canEditProject}>
                      <Pencil size={15} />
                    </button>
                    <button className="ghost icon-button" type="button" aria-label={`Duplicate ${file.path}`} title="Duplicate" onClick={() => onDuplicateFile(file)} disabled={!canEditProject}>
                      <Copy size={15} />
                    </button>
                    <button className="ghost icon-button danger-icon" type="button" aria-label={`Delete ${file.path}`} title="Delete" onClick={() => onDeleteFile(file)} disabled={!canEditProject || project.files.length <= 1}>
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </details>
          <div className="mobile-code-runbar" data-kind={project.kind}>
            <button className="secondary" type="button" onClick={onOpenPractice} aria-label={`Open ${projectKindDefinition(project.kind).label} practice lab`}>
              <Dumbbell size={16} /> Practice
            </button>
            <button className="primary" type="button" onClick={onRunFromMobileCode} disabled={entryBlocksRun} aria-describedby={entryBlocksRun ? mobileEmptyHintId : undefined} data-hafa-run-button>
              {project.kind === 'web' ? <Globe size={16} /> : <Play size={16} />}
              {project.kind === 'web' ? 'Open preview' : `Run ${projectKindDefinition(project.kind).shortLabel}`}
            </button>
          </div>
        </div>
        <p className="sr-only" aria-live="polite">{copyStatus === 'copied' ? `${activeFile.path} copied to the clipboard.` : ''}</p>
        {copyStatus === 'failed' && (
          <p className="editor-copy-error" role="alert">
            The code may not have been copied. Paste to check, or click in the code and press {modifierLabel}+A, then {modifierLabel}+C.
          </p>
        )}
        {entryBlocksRun && <p className="mobile-run-empty-hint" id={mobileEmptyHintId}>{emptyEntryHint(entryFile.path)}</p>}
        <button className="skip-to-run" type="button" onClick={() => focusRunControl()}>
          {runnable ? 'Skip the editor and go to Run' : 'Skip the editor and go to the preview'}
        </button>
        {editorRuntime === 'ready' ? (
          <MonacoEditor
            height="var(--editor-height)"
            language={languageForFile(activeFile)}
            path={editorDocument}
            theme={editorTheme}
            beforeMount={defineThemes}
            // Only the first text: from then on useEditorText decides what the editor shows.
            defaultValue={activeFile.content}
            // Monaco needs a moment to build the editor after its code arrives; keep showing the
            // read-only code meanwhile instead of a blank spinner.
            loading={<EditorPlaceholder content={activeFile.content} failed={false} fontSize={editorFontSize} path={activeFile.path} onRetry={() => {}} />}
            onChange={handleChange}
            onMount={handleEditorMount}
            options={{
              readOnly: !canEditProject,
              minimap: { enabled: false },
              fontSize: editorFontSize,
              fontFamily: CODE_FONT_FAMILY,
              lineHeight: 1.6,
              tabSize: editorTabSize(activeFile.language),
              detectIndentation: false,
              insertSpaces: editorInsertsSpaces(activeFile.language),
              wordWrap: 'on',
              automaticLayout: true,
              scrollBeyondLastLine: false,
              padding: { top: 16, bottom: 16 },
              // "Paste as" applies a paste in the background and drops it if the learner types first.
              pasteAs: { enabled: false },
              ariaLabel: `Editor content, ${activeFile.path}. Tab indents. Press Escape, then Tab, to leave the editor.${runnable ? ` Press ${modifierLabel}+Enter to run.` : ''}`,
            }}
          />
        ) : (
          <EditorPlaceholder
            content={activeFile.content}
            failed={editorRuntime === 'failed'}
            fontSize={editorFontSize}
            path={activeFile.path}
            onRetry={() => { loadEditorRuntime().catch(() => {}) }}
          />
        )}
        <p className="editor-keyboard-hint" aria-hidden="true">
          <span><kbd>Esc</kbd> then <kbd>Tab</kbd> leaves the editor</span>
          {runnable && <span><kbd>{modifierLabel}</kbd>+<kbd>Enter</kbd> runs</span>}
        </p>
      </section>

      {project.kind === 'web'
        ? <WebPreview key={runnerInstanceKey} projectId={project.id} files={project.files} entryPath={project.entryPath} onErrorAdviceChange={onErrorAdviceChange} />
        : project.kind === 'sql'
          ? <SqlRunnerPanel key={runnerInstanceKey} project={project} entryFile={entryFile} onOpenFile={onOpenSqlFile} onRunCancel={onRunnerCancel} onRunStart={onRunnerStart} onRunComplete={onRunnerComplete} onErrorAdviceChange={onErrorAdviceChange} />
          : <RunnerPanel key={`${runnerInstanceKey}:${project.entryPath}`} project={project} entryFile={entryFile} onRunCancel={onRunnerCancel} onRunStart={onRunnerStart} onRunComplete={onRunnerComplete} onErrorAdviceChange={onErrorAdviceChange} />}
    </div>
  )
}

const PLACEHOLDER_LINE_LIMIT = 120

/**
 * A read-only view of the file while the editor chunk downloads, laid out like Monaco
 * (gutter, padding, font) so the code is readable at first paint and does not jump.
 */
function EditorPlaceholder({ content, failed, fontSize, path, onRetry }: {
  content: string
  failed: boolean
  fontSize: number
  path: string
  onRetry: () => void
}) {
  const lines = content.split('\n').slice(0, PLACEHOLDER_LINE_LIMIT)
  return (
    <div className="editor-placeholder" style={{ fontSize }} aria-busy={!failed}>
      <pre className={`editor-placeholder-code ${REPLAY_MASK_OUTPUT_CLASSES}`} role="region" aria-label={`${path}, read-only while the editor loads`}>
        {lines.map((line, index) => (
          <span className="editor-placeholder-line" key={index}>
            <span className="editor-placeholder-number" aria-hidden="true">{index + 1}</span>
            <span>{line || ' '}</span>
          </span>
        ))}
      </pre>
      <p className="editor-placeholder-status" role="status">
        {failed ? (
          <>
            The editor did not load. Check your connection.
            <button className="secondary sm" type="button" onClick={onRetry}>Try again</button>
          </>
        ) : (
          <><Loader2 className="spin" size={14} aria-hidden="true" /> Loading the editor…</>
        )}
      </p>
    </div>
  )
}
