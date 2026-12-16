import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { bundledEngineVersion } from './engine-bridge'
import { activate } from './extension'
import { pinNote, pinNoteMarkdown } from './pin'

// What `activate` does in the editor about a pin of another version. The `vscode`
// module is only there in the editor: this stands in for the part that is needed.
interface Diagnostic {
  range: { start: { line: number } }
  source?: string
}
const editor = vi.hoisted(() => ({
  folder: '',
  popups: [] as string[],
  status: { tooltip: '', show: () => {} },
  diagnostics: new Map<string, unknown[]>(),
  provideHover: undefined as unknown,
}))

vi.mock('vscode', () => {
  const none = { dispose: () => {} }
  const uri = (fsPath: string) => ({
    fsPath,
    scheme: 'file',
    toString: () => fsPath,
  })
  class Range {
    readonly start: { line: number }
    readonly end: { line: number }
    constructor(line: number, _: number, endLine: number) {
      this.start = { line }
      this.end = { line: endLine }
    }
    readonly isEmpty = true
    contains = (at: { line: number }): boolean =>
      at.line >= this.start.line && at.line <= this.end.line
  }
  class Diagnostic {
    constructor(
      readonly range: Range,
      readonly message: string,
    ) {}
  }
  class MarkdownString {
    constructor(readonly value: string) {}
  }
  class Hover {
    constructor(readonly contents: MarkdownString) {}
  }
  const watcher = {
    ...none,
    onDidChange: () => none,
    onDidCreate: () => none,
    onDidDelete: () => none,
  }
  return {
    Range,
    Diagnostic,
    MarkdownString,
    Hover,
    ThemeColor: class {},
    RelativePattern: class {},
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    StatusBarAlignment: { Left: 1 },
    CodeActionKind: { QuickFix: 1 },
    Uri: {
      file: uri,
      joinPath: (base: { fsPath: string }, ...parts: string[]) =>
        uri(path.join(base.fsPath, ...parts)),
    },
    commands: { registerCommand: () => none },
    workspace: {
      get workspaceFolders() {
        return [{ uri: uri(editor.folder) }]
      },
      textDocuments: [],
      getConfiguration: () => ({ get: (_: string, usual: unknown) => usual }),
      createFileSystemWatcher: () => watcher,
      onDidSaveTextDocument: () => none,
      onDidOpenTextDocument: () => none,
    },
    languages: {
      createDiagnosticCollection: () => ({
        clear: () => editor.diagnostics.clear(),
        set: (at: { fsPath: string }, all: unknown[]) =>
          editor.diagnostics.set(at.fsPath, all),
        get: (at: { fsPath: string }) => editor.diagnostics.get(at.fsPath),
      }),
      registerCodeActionsProvider: () => none,
      registerHoverProvider: (_: unknown, p: { provideHover: unknown }) => {
        editor.provideHover = p.provideHover
        return none
      },
    },
    window: {
      createOutputChannel: () => ({ appendLine: () => {}, show: () => {} }),
      createStatusBarItem: () => editor.status,
      showInformationMessage: (text: string) => {
        editor.popups.push(text)
        return Promise.resolve(undefined)
      },
      showErrorMessage: () => Promise.resolve(undefined),
    },
  }
})

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-extension-'))
afterAll(() => fs.rmSync(folder, { recursive: true, force: true }))

describe('a pin of another version', () => {
  const pin = { pinned: '2.5.8', running: bundledEngineVersion }

  beforeEach(() => {
    const demo = path.join(__dirname, '..', '..', '..', 'demo')
    fs.cpSync(demo, folder, { recursive: true })
    const config = path.join(folder, 'pluvian.json')
    fs.writeFileSync(
      config,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(config, 'utf8')),
        version: pin.pinned,
      }),
    )
    editor.folder = folder
  })

  it('is said in the tooltip and on a finding, and in one pop-up', async () => {
    const store: Record<string, unknown> = {}
    const context = {
      subscriptions: [],
      workspaceState: {
        get: (key: string, usual: unknown) => store[key] ?? usual,
        update: (key: string, value: unknown) => {
          store[key] = value
          return Promise.resolve()
        },
      },
    } as unknown as Parameters<typeof activate>[0]

    const start = async () => {
      editor.status.tooltip = ''
      activate(context)
      await vi.waitFor(
        () => expect(editor.status.tooltip).toContain(pinNote(pin)),
        10_000,
      )
      // The pop-up comes after the tooltip, in the same turn.
      await new Promise((done) => setTimeout(done, 0))
    }
    await start()
    expect(editor.popups).toEqual([`pluvian: ${pinNote(pin)}`])

    const [file, found] = [...editor.diagnostics][0] as [string, Diagnostic[]]
    const hover = editor.provideHover as (
      document: unknown,
      position: unknown,
    ) => { contents: unknown } | undefined
    const at = (line: number) =>
      hover({ uri: { fsPath: file, scheme: 'file' } }, { line })?.contents
    const { line } = found[0]!.range.start
    expect(at(line)).toEqual({ value: pinNoteMarkdown(pin) })
    expect(at(line + 1)).toBeUndefined()

    // The editor is opened again.
    await start()
    expect(editor.popups).toHaveLength(1)
  })
})
