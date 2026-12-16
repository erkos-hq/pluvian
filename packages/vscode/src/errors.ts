// Operational failures (a file that does not parse, a broken pluvian.json,
// an unloadable spec) as something the editor can pin to a place. Pure: no
// `vscode` import, so the mapping is tested outside the extension host.
import * as path from 'path'
import type { EngineError } from '@erkos/pluvian'
import { inert } from './inert'

/** A 1-based, end-exclusive source range, as HCL reports it. */
export interface SourceRange {
  readonly line: number
  readonly column: number
  readonly endLine: number
  readonly endColumn: number
}

/** One failure, located: which file to mark, where in it, and what to say. */
export interface ErrorItem {
  /** Absolute path of the file the failure belongs to. */
  readonly file: string
  readonly range: SourceRange
  readonly message: string
}

/** Where a project's own files are, when the config could be read. */
export interface ErrorContext {
  readonly projectRoot: string
  readonly configPath?: string
  readonly specPath?: string
}

// What a person reads in a diagnostic: bounded, and repository text inert.
const MAX_MESSAGE = 1000
// So that what to do, at the end of a message, is not cut off.
const MAX_PATH = 300

/** Whether a "not found" is the spec file (named by pluvian.json's "spec"). */
const isSpecPath = (p: string, ctx: ErrorContext | undefined): boolean =>
  ctx?.specPath !== undefined && path.resolve(p) === path.resolve(ctx.specPath)

/** A text in one line. The name of a file or a folder can have line breaks in it. */
const inLine = (name: string, max = 200): string =>
  inert(name, max, { singleLine: true })

/** Cut once more: a character that is not shown as such takes up to nine. */
const fileName = (file: string): string => {
  const name = inLine(file, MAX_PATH)
  return name.length > MAX_PATH ? `${name.slice(0, MAX_PATH)}…` : name
}

/**
 * The wording of a failure (output channel, diagnostics). With the project's
 * paths it can tell a missing spec file from a missing pluvian.json — the
 * engine reports both as `ConfigNotFound`.
 */
export function describeError(e: EngineError, ctx?: ErrorContext): string {
  switch (e.kind) {
    case 'ConfigNotFound':
      return isSpecPath(e.path, ctx)
        ? `pluvian: spec file not found at ${e.path} — check "spec" in pluvian.json`
        : `pluvian.json not found at ${e.path}`
    case 'ConfigInvalid':
      return `pluvian: invalid pluvian.json (${e.path}): ${e.detail}`
    case 'VersionMismatch':
      return `pluvian: spec pins engine ${e.required}, this extension bundles ${e.running}`
    case 'SpecLoadFailed':
      return `pluvian: could not load spec (${e.path}): ${e.detail}`
    case 'SpecInvalid':
      return `pluvian: spec is invalid:\n${e.errors
        .map(
          (x) =>
            `  rule ${x.ruleIndex + 1}${x.ruleId ? ` (${x.ruleId})` : ''}: ${x.problem}`,
        )
        .join('\n')}`
    case 'PathNotFound':
      return `pluvian: path not found: ${e.path}`
    case 'NoTerraformFiles':
      return (
        `pluvian: no Terraform files in ${inLine(e.path)}. pluvian reads only ` +
        'the .tf and .tf.json files directly in that folder, not in its subfolders.' +
        (e.subfolders.length === 0
          ? e.more
            ? ' They may have some: pluvian did not look in all of them.'
            : ''
          : ` These subfolders have some. In pluvian.json, replace "${inLine(e.path)}" ` +
            `with those you want checked: ${e.subfolders.map((name) => inLine(name)).join(', ')}` +
            (e.more ? ' (there may be more)' : ''))
      )
    case 'ParseFailed':
      return `pluvian: failed to parse ${fileName(e.file)}: ${e.detail}`
    case 'DataFolderInvalid':
      return `pluvian: ${fileName(e.file)}: ${e.detail}`
  }
}

// HCL prints a location as `file:line,col-line,col` (spans lines) or
// `file:line,col-col` (one line). Bounded digit runs keep this linear on
// whatever a repository can put in an error message.
const HCL_LOCATION = /:(\d{1,9}),(\d{1,9})-(\d{1,9})(?:,(\d{1,9}))?/

/** Where HCL says the first syntax error is, if its message says. */
export function hclRange(detail: string): SourceRange | undefined {
  const m = HCL_LOCATION.exec(detail)
  if (!m) return undefined
  const line = Math.max(1, Number(m[1]))
  const column = Math.max(1, Number(m[2]))
  const spansLines = m[4] !== undefined
  return {
    line,
    column,
    endLine: spansLines ? Math.max(1, Number(m[3])) : line,
    endColumn: Math.max(1, Number(spansLines ? m[4] : m[3])),
  }
}

const START_OF_FILE: SourceRange = {
  line: 1,
  column: 1,
  endLine: 1,
  endColumn: 1,
}

// `parse config: [broken.tf:2,12-3,1: Invalid expression; …]` -> the part a
// person reads. The file is already the diagnostic's own file.
const tidyParseDetail = (detail: string): string =>
  detail
    .replace(/^parse config:\s*/, '')
    .replace(/^\[/, '')
    .replace(/\]$/, '')

/** Resolve a path the engine may have reported relative to the project. */
const absolute = (root: string, p: string): string =>
  path.isAbsolute(p) ? p : path.resolve(root, p)

/**
 * Whatever was thrown, as text — and never a second exception: a value with a
 * null prototype, a throwing `toString`, a throwing `stack` getter.
 */
export function describeThrown(e: unknown): string {
  try {
    const t = e instanceof Error ? (e.stack ?? e.message) : String(e)
    return typeof t === 'string' ? t : 'unprintable error'
  } catch {
    return 'unprintable error'
  }
}

/** A check that threw: the engine's Result contract was broken, so say so on pluvian.json. */
export function unexpectedError(projectRoot: string): ErrorItem {
  return {
    file: path.join(projectRoot, 'pluvian.json'),
    range: START_OF_FILE,
    message:
      'pluvian: unexpected error while checking this project — see the pluvian output.',
  }
}

/** Pin an engine failure to the file the person has to fix. */
export function mapError(error: EngineError, ctx: ErrorContext): ErrorItem {
  const config = ctx.configPath ?? path.join(ctx.projectRoot, 'pluvian.json')
  switch (error.kind) {
    case 'ParseFailed': {
      const range = hclRange(error.detail)
      return {
        file: absolute(ctx.projectRoot, error.file),
        range: range ?? START_OF_FILE,
        message: range
          ? inert(
              'Terraform syntax error — pluvian cannot check this project until ' +
                `this file parses. ${tidyParseDetail(error.detail)}`,
              MAX_MESSAGE,
            )
          : inLine(describeError(error, ctx), MAX_MESSAGE),
      }
    }
    case 'DataFolderInvalid':
      return {
        file: absolute(ctx.projectRoot, error.file),
        range: START_OF_FILE,
        message: inert(describeError(error, ctx), MAX_MESSAGE),
      }
    case 'ConfigInvalid':
    case 'SpecLoadFailed':
      return {
        file: absolute(ctx.projectRoot, error.path),
        range: START_OF_FILE,
        message: inert(describeError(error, ctx), MAX_MESSAGE),
      }
    case 'SpecInvalid':
      return {
        file: ctx.specPath ?? config,
        range: START_OF_FILE,
        message: inert(describeError(error, ctx), MAX_MESSAGE),
      }
    case 'ConfigNotFound':
      return {
        // A missing spec is fixed in pluvian.json ("spec" names it) — marking
        // the file that is not there would put the Error nowhere.
        file: isSpecPath(error.path, ctx)
          ? config
          : absolute(ctx.projectRoot, error.path),
        range: START_OF_FILE,
        message: inert(describeError(error, ctx), MAX_MESSAGE),
      }
    case 'PathNotFound':
    case 'NoTerraformFiles':
    case 'VersionMismatch':
      return {
        file: config,
        range: START_OF_FILE,
        message: inert(describeError(error, ctx), MAX_MESSAGE),
      }
  }
}
