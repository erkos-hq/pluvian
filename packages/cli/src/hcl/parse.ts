import * as fs from 'fs'
import * as path from 'path'
import { parse as hcl2json } from '@cdktf/hcl2json'
import { Result, ok, err } from '../result/result'
import { EngineError } from '../result/errors'
import { traceLabel, tracePath, traceRootDir, traceRootPath } from './trace'
import { bindCallArguments, callFromOutside } from './call-args'
import { ROOT_SCOPE } from './unwritten'
import { ALL_READ, NOT_ALL_READ } from './why-unknown'
import { SharedTexts, TEXTS } from './outside'
import { Blocks, LineFinder, linesOf, readBlocks } from './block-lines'
import { DataFolder, isInData, linkInto, wrongFile } from './data-folder'
import { Installed, installedCall, installedModules } from './installed-modules'
import {
  isLocalSource,
  ModuleFolder,
  moduleFolder,
  oneForm,
  unknownSource,
} from './module-folder'
import { checkName, follow, isBelow } from './paths'
import {
  findTfFiles,
  hasTofuFiles,
  isOverrideFile,
  isTfJson,
  subfoldersWithTf,
} from './tf-files'
import { readTfJson } from './tf-json'
import { bindVarFiles, findVarFiles, readVarFile } from './var-files'
import { derived, setWithoutFiles, withoutFiles } from './without-files'
import {
  NormalizedResource,
  NormalizedOutput,
  NormalizedBinding,
  NormalizedRootSettings,
  NormalizedTerraformSettings,
  NormalizedModuleCall,
  PolicyInfo,
} from './model'
import {
  normalize,
  normalizeOutputs,
  normalizeBindings,
  normalizeSettings,
  collectUngoverned,
  buildScope,
  countIsZero,
  elementIn,
  expandForEach,
  providerDefaults,
  providerBlocks,
  mergeProviderDefaults,
  givenProviderDefaults,
  providerRegions,
  givenProviderRegions,
  mergeProviderRegions,
  buildDataPolicies,
  buildGcpPolicies,
  buildModuleOutputPolicies,
  ProviderDefaults,
  ProviderRegionMap,
  Hcl2JsonRoot,
  Scope,
} from './normalize'
import { withProviderNames } from './provider-names'
import { providersIn } from './providers'
import { withPlainReferences } from './references'

const toPosix = (p: string): string => p.split(path.sep).join('/')

/** A root with nothing to read. It is named from the folder that `pluvian.json`
 *  is in, as that file would name it. */
function noTerraformFiles(dir: string, projectRoot: string): EngineError {
  const fromProject = path.relative(projectRoot, dir)
  const rel = toPosix(fromProject)
  const root = rel === '' ? '.' : isBelow(fromProject) ? `./${rel}` : rel
  const { names, more } = subfoldersWithTf(dir)
  return {
    kind: 'NoTerraformFiles',
    path: root,
    subfolders: names.map((name) => `${root}/${name}`),
    more,
  }
}

interface ParsedFile {
  file: string
  parsed: Hcl2JsonRoot
  lineOf: LineFinder
  override: boolean
  /** Its ignore directives, not yet filed: a module's file is read once, and
   *  its directives are filed under the trace of every instance (`filed`). */
  directives: readonly Omit<IgnoreDirective, 'file'>[]
}

/** The files of a directory, in the order that Terraform reads them in. */
const overridesLast = (files: readonly ParsedFile[]): ParsedFile[] =>
  [...files].sort((a, b) => Number(a.override) - Number(b.override))

/**
 * A `module {}` call pluvian did NOT follow (doc 08 DoD: never silently pass).
 * Surfaced as `couldNotEvaluate` (ruleId `pluvian.module-following`) by the
 * CLI so the user knows a gap exists — remote sources, paths that do not tell
 * what is planned, escapes, missing dirs.
 */
export interface ModuleSkip {
  /** Module block label — the `"x"` in `module "x" {}`. */
  readonly label: string
  /** Raw `source` value, for the reason string. */
  readonly source: string
  /** Caller file path relative to projectRoot. */
  readonly file: string
  /** 1-based line of the `module "x"` block in the caller file. */
  readonly line: number
  /** Why it was not followed. */
  readonly reason: string
}

/** `parseTf` success payload: followed resources + skipped module calls +
 * normalized outputs (a separate surface governed by output rules) +
 * normalized bindings (variables/locals, governed by binding rules). */
export interface ParseOutput {
  readonly resources: NormalizedResource[]
  readonly skips: ModuleSkip[]
  readonly outputs: NormalizedOutput[]
  readonly bindings: NormalizedBinding[]
  readonly settings: NormalizedRootSettings
  readonly moduleCalls: NormalizedModuleCall[]
  readonly ignores: IgnoreDirective[]
  /** Resources pluvian saw but could NOT govern (type not in the vocabulary).
   *  Surfaced as informational telemetry so users know what's NOT covered —
   *  a silent skip is worse than an honest gap. */
  readonly ungoverned: UngovernedResource[]
  /** Cross-level index of `<moduleLabel>.<outputName>` → parsed PolicyInfo,
   *  for followed DIRECT child modules' `output`s whose value is a policy (a
   *  document, or JSON). Consumed by the resources and the documents of the
   *  root, so a `policy = module.<label>.<output>` there resolves.
   *  Parse-internal — the engine ignores it. */
  readonly moduleOutputPolicies: Map<string, PolicyInfo>
}

/** What the followed modules of a directory give: settings for each call. */
interface FollowedModules extends Omit<ParseOutput, 'settings'> {
  readonly settings: NormalizedTerraformSettings[]
}

/**
 * A resource pluvian parsed but could not govern — its type is not in the
 *  closed vocabulary (`KNOWN_TYPES`). Surfaced as informational telemetry
 *  (not a violation, not could-not-evaluate) so users know coverage gaps.
 */
export interface UngovernedResource {
  readonly type: string
  readonly name: string
  readonly file: string
  readonly line: number
}

/**
 * An inline `# pluvian:ignore` (or `// pluvian:ignore`) directive. Suppresses
 * ALL findings (violations + could-not-evaluate) on the block it precedes (or
 * is on the same line as). The optional `: <reason>` text is a human
 * justification (auditability), not a matcher. Matched by (file, line) where
 * `line` is the block-START line the comment targets.
 */
export interface IgnoreDirective {
  readonly file: string
  readonly line: number
  /** Optional ruleId to suppress ONLY that rule on this block
   *  (`# pluvian:ignore rule-5: <reason>`). Undefined = suppress ALL rules. */
  readonly ruleId?: string
  readonly reason?: string
}

/** An own-line `# pluvian:ignore[: reason]` / `// pluvian:ignore[: reason]`
 *  comment. Supports an optional ruleId: `# pluvian:ignore rule-5: <reason>`
 *  to suppress only that rule. Without a ruleId, suppresses ALL findings.
 *  A rule's `.id()` has no dot; pluvian's own `pluvian.module-following` does.
 *  Nothing but spaces may stand before it. That it is a comment, and not a line
 *  of a string or a heredoc, is for `scanIgnores` to check. */
const IGNORE_OWN_LINE_RE =
  /^\s*(#|\/\/)\s*pluvian:ignore(?:\s+([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*))?(?::\s*(.*))?$/i

/** A trailing comment on a block-start line (same semantics as own-line). */
const IGNORE_TRAILING_RE =
  /(#|\/\/)\s*pluvian:ignore(?:\s+([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*))?(?::\s*(.*))?$/i

/** The blocks pluvian reads, and an ignore directive can target. */
const BLOCK_TYPES = [
  'resource',
  'data',
  'output',
  'variable',
  'module',
  'provider',
  'terraform',
  'locals',
]

/** A line that looks like the header of one, also in a block comment or a
 *  heredoc: a directive above such text stops there, it was written for it. */
const BLOCK_START_RE = new RegExp(`^\\s*(?:${BLOCK_TYPES.join('|')})\\b`)

/**
 * A comment line that may stand between a directive and its block. Commented-out
 * code (it has a brace) and the end of a block comment may not: a directive
 * above those was written for something else.
 */
const isPlainComment = (line: string): boolean =>
  /^\s*(?:#|\/\/)/.test(line) &&
  // Followed by a space or nothing: `modules/*/main.tf` in a reason is a path.
  !/\*\/(?:\s|$)/.test(line) &&
  (IGNORE_OWN_LINE_RE.test(line) || !/[{}]/.test(line))

/**
 * Scan raw text for `pluvian:ignore` directives. Two forms:
 *  1. Own-line: `# pluvian:ignore\nresource "x" "y"` → targets the NEXT
 *     block-start line at or after the comment.
 *  2. Trailing: `resource "x" "y" { # pluvian:ignore` → targets THIS line
 *     (the block-start line the comment trails).
 * A `pluvian:ignore` in a string or a heredoc is text, not a comment, and is
 * NOT matched. Returns directives keyed by `fileRel` + targeted line (`parseDir`
 * leaves the file empty, `filed` sets it).
 * Every directive directly above a block (only plain comment lines between) or
 * trailing its first line counts, so each accepted rule keeps its own reason.
 * One further away may be left over from a deleted block, or sit inside the
 * block before: it counts only when nothing else has targeted the block yet, so
 * such leftovers do not add up.
 */
export function scanIgnores(
  text: string,
  fileRel: string,
  { headers, code, exact }: Blocks = readBlocks(text),
): IgnoreDirective[] {
  // Where the lines are a guess, one block's directive could silence another.
  if (!exact || !/pluvian:ignore/i.test(text)) return []
  const lines = text.split(/\r?\n/)
  // The same lines with only their comments left, everything else blank.
  const comments = text
    .replace(/[^\n]/g, (c, at: number) => (code[at] === c ? ' ' : c))
    .split(/\r?\n/)
  // The lines findings are on, and where in them the header starts: it may
  // stand after a comment.
  const columns = new Map(
    headers
      .filter((b) => BLOCK_TYPES.includes(b.keyword))
      .map((b) => [b.line, b.column]),
  )
  const isBlockStart = (i: number): boolean =>
    columns.has(i + 1) || BLOCK_START_RE.test(lines[i] ?? '')
  // The next block below each line, and whether only plain comments stand
  // between. Read from the bottom up, so no line is searched from twice.
  const next: ({ line: number; direct: boolean } | undefined)[] = []
  let below: { line: number; direct: boolean } | undefined
  for (let i = lines.length - 1; i >= 0; i--) {
    next[i] = below
    const line = lines[i] ?? ''
    if (isBlockStart(i)) below = { line: i + 1, direct: true }
    else if (below?.direct && !isPlainComment(line))
      below = { line: below.line, direct: false }
  }

  const out: IgnoreDirective[] = []
  const targeted = new Set<number>()
  const add = (line: number, ruleId?: string, reason?: string): void => {
    out.push({ file: fileRel, line, ruleId, reason })
    // pluvian's own id waives no rule, so it takes no rule's place.
    if (!ruleId?.includes('.')) targeted.add(line)
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const comment = comments[i] ?? ''
    // Own-line: `#`/`//` is the first non-whitespace → targets next block.
    // On a header's line it is the end of a comment before the header: nobody's.
    const own =
      columns.has(i + 1) || comment.search(/\S/) !== line.search(/\S/)
        ? null
        : IGNORE_OWN_LINE_RE.exec(line)
    // Trailing: on a block-start line → targets this line.
    const trailing = isBlockStart(i)
      ? IGNORE_TRAILING_RE.exec(comment.slice(columns.get(i + 1) ?? 0))
      : null
    const m = own ?? trailing
    if (!m) continue
    const ruleId = m[2]?.trim() || undefined
    const reason = m[3]?.trim() || undefined
    if (trailing) {
      add(i + 1, ruleId, reason)
      continue
    }
    const block = next[i]
    if (!block) continue
    // The directive's own line too: it can be the one that ends a block comment.
    const direct = block.direct && isPlainComment(line)
    if (direct || !targeted.has(block.line)) add(block.line, ruleId, reason)
  }
  return out
}

/** A file's directives, under the name its findings carry. */
const filed = (
  directives: ParsedFile['directives'],
  file: string,
): IgnoreDirective[] => directives.map((d) => ({ ...d, file }))

/**
 * What is wrong with a file that has an argument named like a block type
 * outside any block (`resource = 1`), in the parser's own form. hcl2json gives
 * both under one key and keeps the argument only, so every such block of the
 * file would go unchecked. Terraform accepts no argument there.
 */
function hidingArgument(file: string, blocks: Blocks): string | undefined {
  const found = blocks.topLevelArguments.find((a) =>
    BLOCK_TYPES.includes(a.name),
  )
  if (!found) return undefined
  const { name, line, column } = found
  const place = `${path.basename(file)}:${line},${column + 1}-${column + 1 + name.length}`
  return `${place}: Unsupported argument; "${name}" is a block type. As an argument outside any block it would hide the file's ${name} blocks, and Terraform does not accept it.`
}

/** What is the same to Terraform in many forms, in one. The names first: the
 *  parentheses of `provider = (aws.west)`, which it refuses, make it no name. */
const inOneForm = (
  parsed: Hcl2JsonRoot,
  textOf?: (text: string) => string,
): Hcl2JsonRoot => withPlainReferences(withProviderNames(parsed, textOf))

/** What one file says. Throws for a file that cannot be read or parsed. */
async function parseFile(file: string): Promise<ParsedFile> {
  const name = path.basename(file)
  const text = fs.readFileSync(file, 'utf8')
  const override = isOverrideFile(name)
  if (isTfJson(name)) {
    const { parsed, headers, directives } = await readTfJson(name, text)
    return {
      file,
      parsed: inOneForm(parsed, oneForm),
      lineOf: linesOf(headers),
      override,
      directives,
    }
  }
  const parsed = inOneForm((await hcl2json(name, text)) as Hcl2JsonRoot)
  const blocks = readBlocks(text)
  const hiding = hidingArgument(file, blocks)
  if (hiding) throw new Error(hiding)
  return {
    file,
    parsed,
    lineOf: linesOf(blocks.headers),
    override,
    directives: scanIgnores(text, '', blocks),
  }
}

const failed = (file: string, e: unknown): Result<never, EngineError> => {
  const detail = e instanceof Error ? e.message : String(e)
  return err({ kind: 'ParseFailed', file, detail })
}

/** The values that the `.tfvars` files of a root give (`var-files.ts`). */
async function parseVarFiles(
  dir: string,
  data: DataFolder,
): Promise<Result<Map<string, unknown>, EngineError>> {
  const values = new Map<string, unknown>()
  let at = dir
  try {
    for (const file of findVarFiles(dir)) {
      at = file
      const wrong = wrongFile(data, file)
      if (wrong) return err(wrong)
      for (const [name, value] of Object.entries(await readVarFile(file)))
        values.set(name, value)
    }
  } catch (e) {
    return failed(at, e)
  }
  return ok(values)
}

/** Parse the files of `dir` that Terraform reads (no normalization). */
async function parseDir(
  dir: string,
  data: DataFolder,
): Promise<Result<ParsedFile[], EngineError>> {
  if (!fs.existsSync(dir)) return err({ kind: 'PathNotFound', path: dir })
  let names: string[]
  try {
    names = findTfFiles(dir)
  } catch (e) {
    return failed(dir, e)
  }
  const out: ParsedFile[] = []
  for (const file of names) {
    try {
      checkName(file)
      const wrong = wrongFile(data, file)
      if (wrong) return err(wrong)
      // The read rides inside the same guard as the parser: a vanished or
      // unreadable file (TOCTOU/EACCES) is a ParseFailed, never a raw
      // exception escaping the Result contract.
      out.push(await parseFile(file))
    } catch (e) {
      return failed(file, e)
    }
  }
  return ok(out)
}

// Keys on a `module` block that are meta, not `var` inputs (doc 08).
const MODULE_META = new Set([
  'source',
  'version',
  'count',
  'for_each',
  'providers',
  'depends_on',
  'lifecycle',
])

/** Why a `module` block of an override file is not followed as Terraform does. */
const NOT_MERGED = 'what an override file says of the call is not merged'

/** A call of a module that can be followed (doc 08 v1: local sources only). */
interface LocalCall {
  readonly folder: ModuleFolder
  /** What `init` has left of those that it calls. */
  readonly installed: Installed
}

/** Where a call leads, or why that is not known. */
function localCall(
  callerDir: string,
  label: string,
  source: unknown,
  projectRoot: string,
  installed: Installed,
): Result<LocalCall | string, EngineError> {
  if (!isLocalSource(source)) return ok('remote or non-local source')
  const unknown = unknownSource(source)
  if (unknown !== undefined) return ok(unknown)
  const folder = moduleFolder(callerDir, source, projectRoot)
  const way = follow(folder.dir)
  const link = linkInto(installed.data, way)
  if (link) return err(link)
  const below = installedCall(installed, label, source, folder)
  if (!below.ok) return below
  // As with a remote module, what is there depends on `init`.
  if (isInData(installed.data, way))
    return ok('source is in a .terraform folder, which init writes')
  if (!way.isKnown)
    return ok(
      'source leads by a path that is too long, or another one for each program',
    )
  return ok({ folder, installed: below.value })
}

/** False also where the path cannot be followed, such as in a loop of links. */
const isDirectory = (dir: string): boolean =>
  fs.existsSync(dir) && fs.statSync(dir).isDirectory()

/**
 * Reads the settings of a module that is off (`count = 0`), and of those it
 * calls, into `off`: Terraform installs their providers all the same. Nothing
 * else in them counts, but for what the lists of `init` say of them. So one that
 * cannot be found gives no note, and the settings of each directory are taken
 * once, whichever call it is.
 */
async function readWhenOff(
  { folder, installed }: LocalCall,
  projectRoot: string,
  off: Map<string, NormalizedTerraformSettings>,
  /** The real paths of the modules that lead here: a link can lead back to one
   *  by ever longer paths. */
  callers: ReadonlySet<string> = new Set(),
): Promise<Result<void, EngineError>> {
  const { dir, real, inProject } = folder
  if (!inProject || !isDirectory(dir) || callers.has(real)) return ok(undefined)
  // Another call of it has its own place in the lists, for what is below it too.
  if (off.has(dir) && installed.lists.length === 0) return ok(undefined)
  const files = await parseDir(dir, installed.data)
  if (!files.ok) return files
  const rel = (file: string) => toPosix(path.relative(projectRoot, file))
  const settings = normalizeSettings(
    files.value.map((f) => ({ ...f, file: rel(f.file) })),
    { providers: providersIn(files.value), file: rel(dir), line: 1 },
  )
  off.set(dir, { ...settings, off: true })
  const chain = new Set([...callers, real])
  for (const { parsed } of files.value) {
    for (const [label, calls] of Object.entries(parsed.module ?? {})) {
      for (const block of [calls].flat()) {
        const { source } = (block ?? {}) as Record<string, unknown>
        const call = localCall(dir, label, source, projectRoot, installed)
        if (!call.ok) return call
        if (typeof call.value === 'string') continue
        const read = await readWhenOff(call.value, projectRoot, off, chain)
        if (!read.ok) return read
      }
    }
  }
  return ok(undefined)
}

/**
 * Module-following (doc 08). For each local `module { source, <inputs> }`
 * call in the caller's files, parse the module dir and normalize its
 * resources with a scope = the module's own defaults/locals overlaid with
 * the caller's inputs (resolved in the caller's scope) as `var.*`. This is
 * what turns caller-`var` values (cidrs, tags) into concrete verdicts.
 *
 * Local sources only. `count = 0` skips the module silently (no resources), but
 * for its settings (`readWhenOff`).
 * `for_each` (resolvable literal map/var-list) expands per element, with
 * `each.value` / `each.key` threaded into the module scope; an unresolvable
 * `for_each` is followed once (honest; each.* degrades to could-not-evaluate).
 * Non-local sources, paths that do not tell what is planned, escapes, missing
 * dirs, and cycles are recorded as `ModuleSkip` notes per doc 08's DoD (never a
 * silent pass) — the CLI surfaces them as could-not-evaluate.
 *
 * Recursive (doc 08 tranche 5): a followed module's own `module {}` calls
 * are followed too, bounded by a path-stack of resolved module dirs (a cycle
 * yields a skip, not infinite recursion). Per-instantiation isolation is
 * preserved at every level: each call gets its own scope + trace label.
 */
async function followModules(
  callerFiles: ParsedFile[],
  /**
   * Trace prefix accumulated from the chain of enclosing module calls. Each
   * followed call appends `› <module-file> (<label>[<key>])`, so findings on
   * a nested module name every hop — full chain visibility.
   */
  traceRoot: string,
  projectRoot: string,
  callerScope: Scope,
  environmentOverride: string | undefined,
  /** Filled with the settings of the modules that are off, by directory. */
  off: Map<string, NormalizedTerraformSettings>,
  installed: Installed,
  /** The real paths of the dirs on the current follow-path (cycle bound): a
   *  link can lead back to one by ever longer paths. */
  pathStack: Set<string> = new Set(),
  /**
   * Provider default_tags/default_labels inherited from enclosing dirs. A
   * child module with no provider block of its own inherits these (Terraform
   * provider inheritance); a child's own provider defaults merge in (child
   * wins on key conflicts). Threaded to `normalize` and to the recursive
   * `followModules` so deep modules see the full inherited chain.
   */
  inheritedPd?: ProviderDefaults,
  /** Inherited regions of the provider configurations (from enclosing dirs). A child
   *  module with no provider block of its own inherits the root's regions
   *  (Terraform provider inheritance); a child's own provider blocks merge
   *  in (child's aliases override). Threaded to `normalize` and the recursive
   *  `followModules` for GDPR/LGPD residency rules. */
  inheritedRegions?: ProviderRegionMap,
): Promise<Result<FollowedModules, EngineError>> {
  const out: NormalizedResource[] = []
  const skips: ModuleSkip[] = []
  const outputs: NormalizedOutput[] = []
  const bindings: NormalizedBinding[] = []
  const settings: NormalizedTerraformSettings[] = []
  const moduleCalls: NormalizedModuleCall[] = []
  const ignores: IgnoreDirective[] = []
  const ungoverned: UngovernedResource[] = []
  const moduleOutputPolicies = new Map<string, PolicyInfo>()

  const called = new Set(
    callerFiles
      .filter(({ override }) => !override)
      .flatMap(({ parsed }) => Object.keys(parsed.module ?? {})),
  )
  for (const { file, parsed, lineOf, directives, override } of callerFiles) {
    const fileRel = toPosix(path.relative(projectRoot, file))
    // Inline ignore directives in this caller file (a directive on a module
    // block suppresses findings on the module's resources via the block line).
    ignores.push(...filed(directives, fileRel))
    for (const [label, calls] of Object.entries(parsed.module ?? {})) {
      for (const raw of Array.isArray(calls) ? calls : []) {
        const block = (raw ?? {}) as Record<string, unknown>
        const source = block.source
        const line = lineOf('module', [label])
        const note = (reason: string): ModuleSkip => ({
          label,
          source: typeof source === 'string' ? source : String(source ?? '?'),
          file: fileRel,
          line,
          reason,
        })

        // Terraform merges what an override file says into the call. Here the
        // call is read without it, and one with a `source` as a call of its own.
        if (override && called.has(label)) {
          skips.push(note(NOT_MERGED))
          if (source === undefined) continue
        }

        // Capture the call metadata for the module-version-pinning surface
        // (#19) — BEFORE any skip, so registry modules (which are skipped
        // below) still have their `version` constraint governed. Local modules
        // carry no version and are never flagged by the condition.
        if (typeof source === 'string') {
          moduleCalls.push({
            label,
            source,
            version:
              typeof block.version === 'string' ? block.version : undefined,
            registry: !isLocalSource(source),
            file: fileRel,
            line,
          })
        }

        const local = localCall(
          path.dirname(file),
          label,
          source,
          projectRoot,
          installed,
        )
        if (!local.ok) return local
        const call = local.value
        // count = 0 (literal, or a var resolving to it) disables the module
        // — there are no resources to evaluate; skip silently (not a gap).
        if (
          block.count !== undefined &&
          countIsZero(block.count, callerScope)
        ) {
          if (typeof call === 'string') continue
          const read = await readWhenOff(call, projectRoot, off)
          if (!read.ok) return read
          continue
        }

        // v1: local relative paths only. Registry/git/archive, or a path that
        // does not tell what is planned → record + skip.
        if (typeof call === 'string') {
          skips.push(note(call))
          continue
        }

        const { dir: moduleDir, real: realDir, inProject } = call.folder
        // Confine to the scanned project; never escape it.
        if (!inProject) {
          skips.push(note('source resolves outside the scanned project'))
          continue
        }
        // Cycle guard: never re-enter a dir already on the current path.
        if (pathStack.has(realDir)) {
          skips.push(note('module cycle detected'))
          continue
        }
        if (!isDirectory(moduleDir)) {
          skips.push(note('module path not found'))
          continue
        }

        // Expand for_each (or fall back to a single iteration).
        const elements = expandForEach(block.for_each, callerScope) ?? [
          { key: '', value: undefined, unkeyed: true },
        ]
        // An empty resolved collection (e.g. `for_each = toset([])`) →
        // no instances: skip silently (correct, like count=0).
        if (elements.length === 0) {
          const read = await readWhenOff(call, projectRoot, off)
          if (!read.ok) return read
          continue
        }

        const parsedModule = await parseDir(moduleDir, installed.data)
        if (!parsedModule.ok) return parsedModule
        const inOrder = overridesLast(parsedModule.value)
        const allRead = !hasTofuFiles(moduleDir)
        const providers = providersIn(parsedModule.value)
        const args = Object.entries(block).filter(
          ([name]) => !MODULE_META.has(name),
        )
        // What may be set from outside the `.tf` files (`outside.ts`): the
        // same for every element.
        const fromOutside = callFromOutside(args, block.for_each, callerScope)
        const written = elementIn(block.for_each, withoutFiles(callerScope))

        for (const el of elements) {
          const moduleScope = derived(callerScope, (from) => {
            // Module scope: its own defaults/locals, then caller inputs win.
            const own = buildScope(inOrder.map((f) => f.parsed))
            // Arguments are the CALLER's text: their each.* is THIS element and
            // they resolve in the caller's scope, never an enclosing call's
            // element (E1). The element itself is threaded in as each.* when
            // keyed; never when unkeyed (`call-args.ts`).
            const element = from === callerScope ? el : written(el)
            bindCallArguments(own, args, element, from, fromOutside)
            // What is not read of the caller can be in what it gives.
            if (!allRead || from.has(NOT_ALL_READ)) own.set(NOT_ALL_READ, true)
            return own
          })
          // Provider defaults for this module dir, merged with the inherited
          // chain: the child's own provider blocks (resolved against the
          // child's scope) override the inherited defaults on key conflicts.
          // Tags that are read part by part are kept by configuration, as the
          // regions below: a block of the child replaces the caller's of that
          // name, and a configuration that the call gives (`providers`) has
          // the caller's reading.
          const childRoots = parsedModule.value.map((f) => f.parsed)
          const childPd = givenProviderDefaults(
            mergeProviderDefaults(
              inheritedPd,
              providerDefaults(childRoots, moduleScope),
              providerBlocks(childRoots),
            ),
            inheritedPd,
            block.providers,
          )
          // Provider-alias remap from the module call's `providers = { aws =
          // aws.dr }` map: child provider name → parent alias. Applied to the
          // child's DEFAULT-provider resources (no explicit `provider` arg)
          // so a module run under a remapped provider inherits the alias (#13).
          // Explicit `provider = aws.x` on a child resource wins and is NOT
          // remapped; nested-module remaps are relative to the child (one
          // level — a documented limitation).
          const providerAliasRemap = new Map<string, string>()
          const pm = block.providers
          if (pm && typeof pm === 'object' && !Array.isArray(pm)) {
            for (const [childName, ref] of Object.entries(
              pm as Record<string, unknown>,
            )) {
              if (typeof ref === 'string') {
                const dot = ref.indexOf('.')
                if (dot !== -1)
                  providerAliasRemap.set(childName, ref.slice(dot + 1))
              }
            }
          }
          // Provider regions: the child dir's own provider blocks over the
          // inherited chain (child's aliases override parent's), and for each
          // configuration that the call gives the module (`providers`, read
          // whole here, at every depth) the region of the caller's. Threaded
          // to `normalize` so a resource's `providerRegion` resolves. The
          // remap above is for `.providerAlias()` alone, and is as it was.
          const childRegions = givenProviderRegions(
            mergeProviderRegions(
              inheritedRegions,
              providerRegions(childRoots, moduleScope),
            ),
            inheritedRegions,
            block.providers,
          )
          // Per-instance trace. for_each expansions append `[key]`. An
          // `unkeyed` element (no for_each, or an unresolvable one: one
          // iteration, no each bindings) has no tag — decided by the marker,
          // never by the key text, so the real keys `""` and `"?"` stay
          // distinct instances (`[]`, `[?]`).
          const keyTag = el.unkeyed ? '' : `[${traceLabel(el.key)}]`
          // Compute the trace prefix for nested recursion BEFORE normalizing
          // the child. We recurse into nested modules FIRST so that a child
          // resource's `policy = module.inner.x` AND a child output passthrough
          // (`output y = module.inner.x`) can both resolve against the
          // grandchild moduleOutputPolicies.
          let childTraceRoot = ''
          for (const m of parsedModule.value) {
            const modRel = tracePath(
              toPosix(path.relative(projectRoot, m.file)),
            )
            const base = traceRoot ? `${traceRoot} › ${modRel}` : modRel
            if (!childTraceRoot) childTraceRoot = base
          }
          if (!childTraceRoot) {
            const modRel = tracePath(
              toPosix(path.relative(projectRoot, moduleDir)),
            )
            childTraceRoot = traceRoot ? `${traceRoot} › ${modRel}` : modRel
          }
          childTraceRoot = `${childTraceRoot} (${traceLabel(label)}${keyTag})`

          // Recurse: the child's OWN `module {}` calls (nested modules) — FIRST,
          // so the child can consume / re-export their outputs.
          const nested = await followModules(
            parsedModule.value,
            childTraceRoot,
            projectRoot,
            moduleScope,
            environmentOverride,
            off,
            call.installed,
            new Set([...pathStack, realDir]),
            childPd,
            childRegions,
          )
          if (!nested.ok) return nested
          // Grandchild `<label>.<output>` → PolicyInfo (built while following
          // the child's sub-modules). Feeds BOTH the child's normalize
          // (resource-side `policy = module.inner.x`) and the child's output
          // index (passthrough re-export).
          const grandchildPolicies = nested.value.moduleOutputPolicies
          // Cross-file index of the child module's own
          // `data.aws_iam_policy_document` policies (data sources are
          // module-local in Terraform — a child does NOT inherit the
          // parent's). Threaded to normalize so a consuming resource's
          // `policy = data.aws_iam_policy_document.x.json` resolves.
          const childDataPolicies = buildDataPolicies(
            inOrder,
            moduleScope,
            grandchildPolicies,
          )
          const childGcpPolicies = buildGcpPolicies(inOrder, moduleScope)

          // Index the child's `output`s (keyed `<label>.<output>`) so a PARENT
          // resource's `policy = module.<label>.<output>` resolves. Resolves a
          // data-source ref, JSON, and a passthrough (`output x =
          // module.inner.y`) via the grandchild index above.
          for (const [k, v] of buildModuleOutputPolicies(
            inOrder,
            childDataPolicies,
            label,
            grandchildPolicies,
          ))
            moduleOutputPolicies.set(k, v)

          const traceOf = (file: string): string => {
            const modRel = toPosix(path.relative(projectRoot, file))
            const tracedRel = tracePath(modRel)
            const base = traceRoot ? `${traceRoot} › ${tracedRel}` : tracedRel
            return `${base} (${traceLabel(label)}${keyTag})`
          }
          // Settings (terraform blocks) declared in the followed module.
          settings.push(
            normalizeSettings(
              parsedModule.value.map((m) => ({ ...m, file: traceOf(m.file) })),
              { providers, file: traceOf(moduleDir), line: 1 },
            ),
          )
          // Normalize the child's resources — grandchildPolicies lets a child
          // resource consume a nested module's policy output.
          for (const m of parsedModule.value) {
            const trace = traceOf(m.file)
            out.push(
              ...normalize(
                m.parsed,
                trace,
                m.lineOf,
                moduleScope,
                environmentOverride,
                childPd,
                providerAliasRemap,
                childRegions,
                childDataPolicies,
                grandchildPolicies,
                childGcpPolicies,
              ),
            )
            // Outputs declared in the followed module — normalize with the
            // traced file (a leak in a module output names the hop).
            outputs.push(
              ...normalizeOutputs(m.parsed, trace, m.lineOf, moduleScope),
            )
            // Bindings (variables/locals) declared in the followed module.
            bindings.push(...normalizeBindings(m.parsed, trace, m.lineOf))
            // Inline ignores in the module file — keyed by this call's exact
            // TRACE (the same string its findings carry), once per call, so
            // one directive covers every instantiation and matching is plain
            // string equality (never a parse of the display trace).
            ignores.push(...filed(m.directives, trace))
            // Ungoverned resources in the followed module file.
            ungoverned.push(...collectUngoverned(m.parsed, trace, m.lineOf))
          }

          out.push(...nested.value.resources)
          skips.push(...nested.value.skips)
          outputs.push(...nested.value.outputs)
          bindings.push(...nested.value.bindings)
          settings.push(...nested.value.settings)
          moduleCalls.push(...nested.value.moduleCalls)
          ignores.push(...nested.value.ignores)
          ungoverned.push(...nested.value.ungoverned)
        }
      }
    }
  }
  return ok({
    resources: out,
    skips,
    outputs,
    bindings,
    settings,
    moduleCalls,
    ignores,
    ungoverned,
    moduleOutputPolicies,
  })
}

/**
 * Read a terraform directory, parse each .tf via the official parser
 * (hcl2json / WASM) and each .tf.json (`tf-json.ts`), and normalize into
 * pluvian's model. Async because the WASM parser is async. Reported file paths
 * are made relative to `projectRoot` (defaults to `dir`) so output is readable
 * and portable — and, for multi-root layouts, shows which root each finding
 * came from.
 * A single `parseTf` call builds ONE scope, so calling it once per root
 * keeps each root's `var`/`local` values isolated. Local `module {}` calls
 * are followed (doc 08), evaluating the module's resources with the
 * caller's inputs threaded in as `var.*`. Non-followed modules (`ModuleSkip`)
 * are returned as `skips` so the CLI
 * can surface them as could-not-evaluate (doc 08 DoD — never a silent pass).
 */
export async function parseTf(
  dir: string,
  projectRoot: string = dir,
  environmentOverride?: string,
): Promise<Result<ParseOutput, EngineError>> {
  const fromInit = installedModules(dir, projectRoot)
  if (!fromInit.ok) return fromInit
  const installed = fromInit.value
  const parsedFiles = await parseDir(dir, installed.data)
  if (!parsedFiles.ok) return parsedFiles
  // Nothing to check is not a pass: the code may be one level down, in folders
  // that `pluvian.json` does not list.
  if (parsedFiles.value.length === 0)
    return err(noTerraformFiles(dir, projectRoot))

  const values = await parseVarFiles(dir, installed.data)
  if (!values.ok) return values

  // Build the cross-file var/local scope, then normalize direct resources.
  const roots = parsedFiles.value.map((p) => p.parsed)
  const declared = overridesLast(parsedFiles.value).map((p) => p.parsed)
  // What each text names, shared by every scope of this root (`outside.ts`).
  const texts = new SharedTexts()
  const allRead = !hasTofuFiles(dir)
  const rootScope = (): Scope => {
    const scope = buildScope(declared)
      // A root variable with no default is set outside the `.tf` files
      // (`unwritten.ts`).
      .set(ROOT_SCOPE, true)
      .set(TEXTS, texts)
    return scope.set(allRead ? ALL_READ : NOT_ALL_READ, true)
  }
  const scope = rootScope()
  if (bindVarFiles(scope, declared, values.value))
    setWithoutFiles(scope, rootScope())
  // Provider default_tags/default_labels declared in this root dir — every
  // direct resource inherits them, and they're threaded into followed modules
  // (a child with no provider block inherits the root's defaults).
  const pd = providerDefaults(roots, scope)
  // The regions of the provider configurations of this root dir — threaded to `normalize`
  // (for providerRegion on resources) and into `followModules` (children
  // inherit the root's regions for GDPR/LGPD residency rules).
  const regions = providerRegions(roots, scope)
  const rootRel = toPosix(path.relative(projectRoot, dir))

  // Follow local module calls FIRST. A root resource may consume a child
  // module's exposed policy via `policy = module.<label>.<output>`, so the
  // module-output policy index (built while following) must exist before root
  // resources normalize. Order of the returned `resources` array is preserved
  // (root resources appended AFTER followed ones — but evaluate builds its
  // indexes from ALL resources, so order does not affect verdicts).
  const off = new Map<string, NormalizedTerraformSettings>()
  const followed = await followModules(
    parsedFiles.value,
    traceRootPath(rootRel),
    projectRoot,
    scope,
    environmentOverride,
    off,
    installed,
    new Set(),
    pd,
    regions,
  )
  if (!followed.ok) return followed
  // Cross-file index of `data.aws_iam_policy_document` policies — lets a
  // consuming resource's `policy = data.aws_iam_policy_document.x.json`
  // resolve to the data source's parsed statements. Scoped per-directory
  // (data sources are module-local in Terraform).
  const dataPolicies = buildDataPolicies(
    overridesLast(parsedFiles.value),
    scope,
    followed.value.moduleOutputPolicies,
  )
  const gcpPolicies = buildGcpPolicies(overridesLast(parsedFiles.value), scope)

  const resources: NormalizedResource[] = []
  const outputs: NormalizedOutput[] = []
  const bindings: NormalizedBinding[] = []
  const moduleCalls: NormalizedModuleCall[] = []
  const ignores: IgnoreDirective[] = []
  const ungoverned: UngovernedResource[] = []
  const relOf = (file: string): string =>
    toPosix(path.relative(projectRoot, file))
  // The terraform settings of this root: one entry, for all its files and the
  // modules it calls. Without a `terraform {}` block it has the implicit
  // defaults (no backend = local, no required_version = floating). Without an
  // entry the rules on them would silently not fire — a false negative.
  const settings: NormalizedRootSettings = {
    ...normalizeSettings(
      parsedFiles.value.map((f) => ({ ...f, file: relOf(f.file) })),
      // A bare directory name: it must equal neither a followed module's
      // trace (`modules/sg/main.tf (sg)` as a DIR) nor a root file's path
      // (a dir called `y.tf`) — see `traceRootDir`.
      {
        providers: providersIn(parsedFiles.value),
        file: traceRootDir(rootRel),
        line: 1,
      },
    ),
    modules: [...followed.value.settings, ...off.values()],
  }
  for (const { file, parsed, lineOf, directives } of parsedFiles.value) {
    const rel = relOf(file)
    resources.push(
      ...normalize(
        parsed,
        rel,
        lineOf,
        scope,
        environmentOverride,
        pd,
        undefined,
        regions,
        dataPolicies,
        followed.value.moduleOutputPolicies,
        gcpPolicies,
      ),
    )
    // Ungoverned resources in this root file (type not in vocabulary).
    ungoverned.push(...collectUngoverned(parsed, rel, lineOf))
    // Direct outputs in this root (the common case — outputs live at the
    // root, not inside child modules).
    outputs.push(...normalizeOutputs(parsed, rel, lineOf, scope))
    // Direct bindings (variables/locals) in this root.
    bindings.push(...normalizeBindings(parsed, rel, lineOf))
    // Inline ignore directives in this root file.
    ignores.push(...filed(directives, rel))
  }

  resources.push(...followed.value.resources)
  outputs.push(...followed.value.outputs)
  bindings.push(...followed.value.bindings)
  moduleCalls.push(...followed.value.moduleCalls)
  ignores.push(...followed.value.ignores)
  ungoverned.push(...followed.value.ungoverned)

  return ok({
    resources,
    skips: followed.value.skips,
    outputs,
    bindings,
    settings,
    moduleCalls,
    ignores,
    ungoverned,
    moduleOutputPolicies: followed.value.moduleOutputPolicies,
  })
}
