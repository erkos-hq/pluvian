// Extension host glue: the ONLY module that imports `vscode`. Everything
// testable lives in the pure modules (project-run, project-state, errors,
// diagnostics, engine-bridge, serial-runner, inert, debounce, discover).
import * as path from 'path'
import * as vscode from 'vscode'
import { initCommand, runCheck } from './engine-bridge'
import {
  isTerraformFile,
  isVarFile,
  type FindingItem,
  type Severity,
} from './diagnostics'
import { describeThrown, type ErrorItem } from './errors'
import { inert } from './inert'
import { pinNoteMarkdown } from './pin'
import { runProject } from './project-run'
import { serialRunner } from './serial-runner'
import {
  canOfferIgnore,
  failurePopup,
  pinOfFinding,
  pinPopup,
  statusModel,
  type PinsShown,
  type ProjectState,
  type RunReason,
} from './project-state'
import { debounce } from './debounce'
import { discoverProjects } from './discover'
import { ignorable, ignoreEdit } from './codeactions'

const DEBOUNCE_MS = 500
const PINS_SHOWN = 'pluvian.pinsShown'

const SEVERITY: Record<Severity, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
  hint: vscode.DiagnosticSeverity.Hint,
}

export function activate(context: vscode.ExtensionContext): void {
  // P2 multi-root/nested discovery (spec 11): projects are found per
  // workspace folder — either the folder itself is a pluvian project
  // (multi-root) or pluvian projects live nested under it (the "I opened
  // the parent folder" case). Each project checks independently, with
  // isolated scope — exactly how the CLI treats multiple roots.
  const folders = vscode.workspace.workspaceFolders ?? []
  const projects = discoverProjects(folders.map((f) => f.uri.fsPath))
  const dormant = projects.length === 0

  // Display name for output lines: path relative to the enclosing workspace
  // folder (falls back to basename — covers nested projects).
  const displayName = (root: string): string => {
    for (const folder of folders) {
      const rel = path.relative(folder.uri.fsPath, root)
      if (rel && !rel.startsWith('..')) return rel
    }
    return path.basename(root) || root
  }

  // The palette command is ALWAYS registered: VS Code renders statically
  // contributed commands even when activation never wired them, and an
  // unregistered command surfaces as VS Code's raw "command not found".
  // Dormant must explain, not error.
  context.subscriptions.push(
    vscode.commands.registerCommand('pluvian.checkProject', () => {
      if (dormant) {
        void vscode.window.showInformationMessage(
          'pluvian is dormant: no pluvian.json found in this workspace ' +
            '(root or subfolders). Open a pluvian project folder, or ' +
            `scaffold one with \`${initCommand()}\`.`,
        )
        return
      }
      void run('command')
    }),
  )

  if (dormant) return

  const output = vscode.window.createOutputChannel('pluvian')
  const diagnostics = vscode.languages.createDiagnosticCollection('pluvian')
  const status = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    0,
  )
  status.name = 'pluvian'
  status.command = 'pluvian.checkProject'
  status.tooltip = 'pluvian — click to re-check all projects'
  status.text = 'pluvian …'
  status.show()

  // What each project last showed. Survives across checks so a check that
  // FAILS (a half-typed .tf) leaves the last good findings on screen.
  const states = new Map<string, ProjectState>()

  const toDiagnostic = (item: FindingItem, root: string): vscode.Diagnostic => {
    // The engine reports block-start LINES, not columns: squiggle the
    // whole line when the document is open, an empty range otherwise.
    const lineIdx = Math.max(0, item.line - 1)
    const doc = vscode.workspace.textDocuments.find(
      (d) => d.uri.fsPath === path.join(root, item.file),
    )
    const range =
      doc && lineIdx < doc.lineCount
        ? doc.lineAt(lineIdx).range
        : new vscode.Range(lineIdx, 0, lineIdx, 0)
    const diag = new vscode.Diagnostic(
      range,
      item.message,
      SEVERITY[item.severity],
    )
    diag.source = 'pluvian'
    diag.code = item.ruleId
    return diag
  }

  // A failed check marks the file to fix, as an Error — not as a pluvian
  // finding: its source differs so the "ignore this rule" Quick Fix (which
  // only acts on source === 'pluvian') never offers to ignore a syntax error.
  const toErrorDiagnostic = (item: ErrorItem): vscode.Diagnostic => {
    const r = item.range
    let range = new vscode.Range(
      r.line - 1,
      r.column - 1,
      r.endLine - 1,
      r.endColumn - 1,
    )
    if (range.isEmpty) {
      // No usable position: squiggle the whole line when the file is open.
      const doc = vscode.workspace.textDocuments.find(
        (d) => d.uri.fsPath === item.file,
      )
      if (doc && r.line - 1 < doc.lineCount)
        range = doc.lineAt(r.line - 1).range
    }
    const diag = new vscode.Diagnostic(
      range,
      item.message,
      vscode.DiagnosticSeverity.Error,
    )
    diag.source = 'pluvian (check failed)'
    return diag
  }

  // Redraw every diagnostic from the remembered state. One synchronous
  // clear-and-set, so nothing flashes empty between checks.
  const render = (): void => {
    const byUri = new Map<
      string,
      { uri: vscode.Uri; diags: vscode.Diagnostic[] }
    >()
    const add = (uri: vscode.Uri, diag: vscode.Diagnostic): void => {
      const key = uri.toString()
      const entry = byUri.get(key) ?? { uri, diags: [] }
      entry.diags.push(diag)
      byUri.set(key, entry)
    }
    for (const [root, state] of states) {
      for (const item of state.items) {
        add(
          vscode.Uri.joinPath(vscode.Uri.file(root), ...item.file.split('/')),
          toDiagnostic(item, root),
        )
      }
      if (state.error) {
        add(vscode.Uri.file(state.error.file), toErrorDiagnostic(state.error))
      }
    }
    diagnostics.clear()
    for (const { uri, diags } of byUri.values()) diagnostics.set(uri, diags)
  }

  const updateStatus = (): void => {
    const model = statusModel(states, displayName)
    status.text = model.text
    status.tooltip = model.tooltip
    status.backgroundColor = model.warning
      ? new vscode.ThemeColor('statusBarItem.warningBackground')
      : undefined
  }

  const sweep = async (reason: RunReason): Promise<void> => {
    const cfg = vscode.workspace.getConfiguration('pluvian')
    const visibility = {
      showCouldNotEvaluate: cfg.get<boolean>('showCouldNotEvaluate', true),
      showUngoverned: cfg.get<boolean>('showUngoverned', false),
    }

    let failureCount = 0
    try {
      for (const root of projects) {
        // Never throws: a check that cannot run (or breaks) comes back as a
        // failed state that keeps the last good findings.
        const result = await runProject(
          root,
          states.get(root),
          displayName(root),
          reason,
          { runCheck, visibility },
        )
        states.set(root, result.state)
        // Redraw now, not at the end: the Quick Fix guard reads `states`, and
        // what is on screen must never lag behind it.
        render()
        if (result.failed) failureCount++
        for (const line of result.log) output.appendLine(line)
      }
    } finally {
      // Whatever happened above, the status bar says what `states` says.
      updateStatus()
    }

    // Never refuse over a pin of another version: say it once for each project and
    // pair of versions. The tooltip and the hover say it for as long as it is so.
    const pins = pinPopup(
      states,
      context.workspaceState.get<PinsShown>(PINS_SHOWN, {}),
    )
    if (pins) {
      void context.workspaceState.update(PINS_SHOWN, pins.shown)
      void vscode.window.showInformationMessage(pins.message)
    }

    const popup = failurePopup(reason, failureCount)
    if (popup) {
      void vscode.window
        .showErrorMessage(popup, 'Show output')
        .then((choice) => {
          if (choice) output.show(true)
        })
    }
  }

  const runChecks = async (reason: RunReason): Promise<void> => {
    try {
      await sweep(reason)
    } catch (e) {
      // Nothing the sweep does is expected to throw (runProject catches its
      // own); if something does, leave a trace instead of a silent no-op.
      output.appendLine(
        `[${reason}] unexpected error: ${inert(describeThrown(e), 4000)}`,
      )
    }
  }

  // One check at a time; a save made while one runs queues exactly one more.
  const run = serialRunner(runChecks)

  const schedule = debounce(() => void run('file change'), DEBOUNCE_MS)
  const isTf = (doc: vscode.TextDocument): boolean =>
    doc.uri.scheme === 'file' && isTerraformFile(doc.fileName)
  const isVars = (doc: vscode.TextDocument): boolean =>
    doc.uri.scheme === 'file' && isVarFile(doc.fileName)
  const isContract = (doc: vscode.TextDocument): boolean =>
    doc.uri.scheme === 'file' &&
    (path.basename(doc.fileName) === 'pluvian.json' ||
      /\.pluvian[/\\].*\.ts$/.test(doc.fileName))

  // Watchers are per workspace folder; the recursive patterns cover
  // nested projects. `**/pluvian.json` catches nested configs too.
  for (const folder of folders) {
    const tfWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(
        folder,
        '**/*.{tf,tf.json,tfvars,tfvars.json}',
      ),
    )
    const specWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(folder, '**/.pluvian/**'),
    )
    const configWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(folder, '**/pluvian.json'),
    )
    // What is in `.terraform` can stop the check, and deleting that folder is
    // what helps: that gives an event for the folder only.
    const dataWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(
        folder,
        '{**/.terraform,**/.terraform/*,**/.terraform/modules/modules.json}',
      ),
    )
    context.subscriptions.push(
      tfWatcher,
      specWatcher,
      configWatcher,
      dataWatcher,
    )
    tfWatcher.onDidChange(schedule, null, context.subscriptions)
    tfWatcher.onDidCreate(schedule, null, context.subscriptions)
    tfWatcher.onDidDelete(schedule, null, context.subscriptions)
    specWatcher.onDidChange(schedule, null, context.subscriptions)
    specWatcher.onDidCreate(schedule, null, context.subscriptions)
    specWatcher.onDidDelete(schedule, null, context.subscriptions)
    configWatcher.onDidChange(schedule, null, context.subscriptions)
    configWatcher.onDidCreate(schedule, null, context.subscriptions)
    configWatcher.onDidDelete(schedule, null, context.subscriptions)
    dataWatcher.onDidChange(schedule, null, context.subscriptions)
    dataWatcher.onDidCreate(schedule, null, context.subscriptions)
    dataWatcher.onDidDelete(schedule, null, context.subscriptions)
  }
  context.subscriptions.push(
    output,
    diagnostics,
    status,
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (isTf(doc) || isVars(doc) || isContract(doc)) schedule()
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (isTf(doc)) schedule()
    }),
  )

  // Quick Fix (spec 11 P2): on a pluvian finding, offer to insert the
  // rule-scoped ignore directive above the block. The reason placeholder
  // must be filled by the human before the next save — an ignore is a
  // decision with a justification, not a dismiss button.
  const ignoreProvider: vscode.CodeActionProvider = {
    provideCodeActions: (document, range) => {
      // JSON has no comments. There the directive is the block's `"//"`.
      if (document.fileName.endsWith('.json')) return []
      // While a project's check is failing, the findings on screen predate the
      // edit that broke it — their lines may not point at the block any more.
      if (!canOfferIgnore(states, document.uri.fsPath)) return []
      const diags = vscode.languages
        .getDiagnostics(document.uri)
        .filter(
          (d) =>
            d.source === 'pluvian' &&
            d.range.start.line <= range.end.line &&
            d.range.end.line >= range.start.line,
        )
      const actions: vscode.CodeAction[] = []
      for (const { ruleId, diagnostic } of ignorable(diags)) {
        const edit = ignoreEdit(
          document.getText().split('\n'),
          diagnostic.range.start.line + 1,
          ruleId,
        )
        const action = new vscode.CodeAction(
          `pluvian: ignore "${ruleId}" on this block`,
          vscode.CodeActionKind.QuickFix,
        )
        const workspaceEdit = new vscode.WorkspaceEdit()
        workspaceEdit.insert(
          document.uri,
          new vscode.Position(edit.insertBeforeLine - 1, 0),
          edit.text + '\n',
        )
        action.edit = workspaceEdit
        actions.push(action)
      }
      return actions
    },
  }
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      [{ language: 'terraform' }, { pattern: '**/*.tf' }],
      ignoreProvider,
    ),
    // Under a finding, so not in its message: the Problems panel would have it
    // once for each of them.
    vscode.languages.registerHoverProvider(
      { scheme: 'file', pattern: '**/*.{tf,tf.json}' },
      {
        provideHover: (document, position) => {
          for (const d of diagnostics.get(document.uri) ?? []) {
            if (d.source !== 'pluvian' || !d.range.contains(position)) continue
            const pin = pinOfFinding(states, document.uri.fsPath, {
              line: d.range.start.line + 1,
              ruleId: String(d.code),
            })
            if (pin)
              return new vscode.Hover(
                new vscode.MarkdownString(pinNoteMarkdown(pin)),
              )
          }
          return undefined
        },
      },
    ),
  )

  void run('startup')
}

export function deactivate(): void {
  // Disposal rides context.subscriptions.
}
