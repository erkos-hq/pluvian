import { CheckReport, Unevaluable, Violation, Waived } from '../engine/evaluate'
import { EngineError } from '../result/errors'
import { Effect } from '../vocabulary'
import { isExactPin } from '../version/pin'
import {
  breakJobCommands,
  escapeInJson,
  sanitizeForTerminal,
  showHiddenInJson,
} from './sanitize'

const assertNever = (x: never): never => {
  throw new Error(`unhandled: ${JSON.stringify(x)}`)
}

/** The findings with this effect, or with none. */
const withEffect = <T extends { readonly effect?: Effect }>(
  findings: readonly T[],
  effect?: Effect,
): T[] => findings.filter((f) => f.effect === effect)

/** Also a check that could not be evaluated, if its rule says so. */
const hasEffect = (r: CheckReport, effect: Effect): boolean =>
  [...r.violations, ...r.couldNotEvaluate].some((f) => f.effect === effect)

// Tiny ANSI helper — no dependency (stay pure-JS, minimal deps).
const ANSI = {
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  magenta: '\x1b[35m',
  bold: '\x1b[1m',
  reset: '\x1b[0m',
}

/** What could not be evaluated, by what its rule wants done: most severe first. */
const UNKNOWN_SECTIONS: readonly {
  readonly effect?: Effect
  readonly marker: string
  readonly tone: string
}[] = [
  { effect: Effect.Block, marker: '✗', tone: ANSI.red },
  { effect: Effect.RequireApproval, marker: '⏸', tone: ANSI.yellow },
  { marker: '?', tone: ANSI.magenta },
]

type Painter = (text: string, ...codes: string[]) => string
const makePaint =
  (color: boolean): Painter =>
  (text, ...codes) =>
    color ? codes.join('') + text + ANSI.reset : text

/** A blocking finding fired (only Block fails the build). */
export const hasBlocking = (r: CheckReport): boolean =>
  hasEffect(r, Effect.Block)

/** A require_approval finding fired — the pipeline must pause for sign-off. */
export const requiresApproval = (r: CheckReport): boolean =>
  hasEffect(r, Effect.RequireApproval)

/**
 * Only BLOCK findings fail the build (exit 1): violations, and what could not be
 * evaluated if the rule has `onCouldNotEvaluate(Effect.Block)`. Warnings and
 * require_approval do not hard-fail — the pipeline proceeds (to a manual
 * approval gate when approval is required). See doc 04.
 */
export function reportExitCode(report: CheckReport): 0 | 1 {
  return hasBlocking(report) ? 1 : 0
}

const effectName = (effect: Effect): string => {
  switch (effect) {
    case Effect.Block:
      return 'blocking'
    case Effect.RequireApproval:
      return 'approval required'
    case Effect.Warn:
      return 'warning'
    default:
      return assertNever(effect)
  }
}

/** What a finding that could not be evaluated is called, with its effect. */
const unknownName = (effect?: Effect): string =>
  ['could not evaluate', ...(effect ? [effectName(effect)] : [])].join(', ')

/** What a waived finding would be without the comment. */
const waivedAs = (w: Waived): string =>
  w.kind === 'couldNotEvaluate' ? unknownName(w.effect) : effectName(w.effect)

// A reason is a comment of any length. In the terminal a long one would push the
// verdict out of sight, and a run of spaces could move what follows it to the
// start of a line. The whole text is in the JSON.
const MAX_REASON = 500
const reasonText = (w: Waived): string => {
  const text = (w.waiver.reason ?? 'no reason given').replace(/\p{Zs}+/gu, ' ')
  if (text.length <= MAX_REASON) return text
  // Not half a character at the end.
  return `${text.slice(0, MAX_REASON).replace(/\p{Cs}$/u, '')}…`
}

export function renderTerminal(
  report: CheckReport,
  opts: { color?: boolean } = {},
): string {
  const paint = makePaint(opts.color ?? false)
  const lines: string[] = []
  // Resource names, file paths, module sources and messages come from the
  // repository: print them as text, never as terminal commands. (Only our own
  // colors — `paint` — may emit escape sequences.)
  const t = (text: string): string => sanitizeForTerminal(text)

  const section = (
    title: string,
    marker: string,
    tone: string,
    vs: Violation[],
  ) => {
    if (vs.length === 0) return
    lines.push(paint(`── ${title.toUpperCase()} ──`, tone, ANSI.bold))
    for (const v of vs) {
      lines.push(
        `${paint(marker, tone)} ${t(v.resource)}  (${t(v.file)}:${v.line})`,
      )
      lines.push(`    ${t(v.message)}`)
      // The specifics, when the check gives them (the open port and CIDR,
      // the word a variable name matched).
      if (v.detail) lines.push(`    ${t(v.detail)}`)
      if (v.rationale) lines.push(`    ↳ ${t(v.rationale)}`)
      if (v.approvers?.length)
        lines.push(`    approvers: ${v.approvers.map(t).join(', ')}`)
    }
  }

  // Most severe first.
  section(
    'blocking',
    '✗',
    ANSI.red,
    withEffect(report.violations, Effect.Block),
  )
  section(
    'approval required',
    '⏸',
    ANSI.yellow,
    withEffect(report.violations, Effect.RequireApproval),
  )
  section(
    'warnings',
    '‼',
    ANSI.yellow,
    withEffect(report.violations, Effect.Warn),
  )

  let unknownSections = 0
  const unknownEffects: string[] = []
  for (const { effect, marker, tone } of UNKNOWN_SECTIONS) {
    const found = withEffect(report.couldNotEvaluate, effect)
    if (found.length === 0) continue
    unknownSections++
    if (effect) unknownEffects.push(`${effectName(effect)}: ${found.length}`)
    const title = unknownName(effect).toUpperCase()
    lines.push(paint(`── ${title} ──`, tone, ANSI.bold))
    for (const u of found) {
      lines.push(
        `${paint(marker, tone)} ${t(u.resource)}  (${t(u.file)}:${u.line}): ${t(u.reason)} (${t(u.ruleId)})`,
      )
      if (u.detail) lines.push(`    ${t(u.detail)}`)
      if (u.approvers?.length)
        lines.push(`    approvers: ${u.approvers.map(t).join(', ')}`)
    }
  }

  if (report.waived.length > 0) {
    lines.push(paint('── WAIVED ──', ANSI.yellow, ANSI.bold))
    for (const w of report.waived) {
      const what = w.kind === 'violation' ? w.message : w.reason
      lines.push(
        `${paint('○', ANSI.yellow)} ${t(w.resource)}  (${t(w.file)}:${w.line}): ${t(what)} (${t(w.ruleId)}, ${waivedAs(w)})`,
      )
      if (w.detail) lines.push(`    ${t(w.detail)}`)
      lines.push(`    ↳ ${t(reasonText(w))}`)
    }
  }

  if (report.ungoverned.length > 0) {
    lines.push(
      paint('── NOT GOVERNED (vocabulary gap) ──', ANSI.yellow, ANSI.bold),
    )
    for (const r of report.ungoverned) {
      lines.push(
        `${paint('•', ANSI.yellow)} ${t(r.type)}.${t(r.name)}  (${t(r.file)}:${r.line})`,
      )
    }
  }

  // On the same line as the verdict, so that no pass looks like one without it.
  const waived =
    report.waived.length > 0 ? `, ${report.waived.length} waived` : ''

  const cne = report.couldNotEvaluate.length
  const unknown = paint(
    `${cne} could not be evaluated` +
      (unknownEffects.length > 0 ? ` (${unknownEffects.join(', ')})` : ''),
    ANSI.magenta,
  )

  lines.push('')
  if (report.violations.length === 0) {
    if (cne === 0) {
      // Reserve the unqualified green check for a truly complete pass.
      lines.push(
        `${paint('✓ passed', ANSI.green)} (${report.passed} checks)${waived}`,
      )
    } else {
      // No violations, but some checks couldn't be evaluated — those are
      // gaps to review, not successes, so don't show a clean green ✓.
      const none = hasBlocking(report)
        ? paint('✗ no violations', ANSI.red)
        : paint('⚠ no violations', ANSI.magenta)
      lines.push(
        `${none}, but ${unknown} — review the section${unknownSections > 1 ? 's' : ''} above (${report.passed} passed)${waived}`,
      )
    }
  } else {
    const count = `${report.violations.length} violation(s)`
    const vmark = hasBlocking(report)
      ? paint(`✗ ${count}`, ANSI.red)
      : paint(`⚠ ${count}`, ANSI.yellow)
    lines.push(
      `${vmark}, ${paint(`${report.passed} passed`, ANSI.green)}, ${unknown}${waived}`,
    )
  }
  if (requiresApproval(report))
    lines.push(
      paint(
        '⏸ approval required before apply (PLUVIAN_REQUIRES_APPROVAL)',
        ANSI.yellow,
      ),
    )
  return lines.join('\n')
}

/**
 * The JSON output schema version. Frozen for 1.0 — external tooling (CI
 * dashboards, PR annotators) can depend on this shape. Bumped only on a
 * breaking change to the JSON contract (a removed/renamed field); additive
 * fields (a new violation attribute) do NOT bump it (consumers must ignore
 * unknown fields per robust JSON handling). See doc 09.
 */
export const JSON_SCHEMA_VERSION = 1

export function renderJson(report: CheckReport): string {
  return jsonText({
    schemaVersion: JSON_SCHEMA_VERSION,
    ...report,
    requiresApproval: requiresApproval(report),
  })
}

// Both kinds of escape are JSON's own: whoever parses it gets the same values.
const jsonText = (value: unknown): string =>
  breakJobCommands(
    showHiddenInJson(JSON.stringify(value, null, 2)),
    escapeInJson,
  )

/**
 * Tool identity for the SARIF `runs[].tool.driver`. The renderer is pure
 * (no fs/env reads) so it is unit-testable; the CLI passes the engine
 * version (read from package.json) and the package informationUri.
 */
export interface SarifToolInfo {
  readonly version: string
  readonly informationUri: string
}

/** SARIF 2.1.0 schema URI (the OASIS standard). */
const SARIF_SCHEMA =
  'https://docs.oasis-open.org/sarif/sarif/v2.1.0/cs01/schemas/sarif-schema-2.1.0.json'

/**
 * The raw `file` pluvian carries may embed a module-trace annotation from
 * `followModules` — e.g. `modules/rds/main.tf (db_bad)`. That suffix (spaces,
 * parens) is NOT a valid RFC 3986 URI reference, and GitHub/GitLab code-
 * scanning deep-links by `uri`, so a trace-laden uri would 404 the annotation.
 * Strip the annotation for the SARIF `artifactLocation.uri` (the clean
 * filesystem path — what a dashboard opens) and surface the full trace via
 * `properties.moduleTrace` so the pluvian-specific context round-trips.
 */
const TRACE_SUFFIX = /\s*\([^)]*\)\s*$/
const cleanUri = (file: string): string => file.replace(TRACE_SUFFIX, '')
const moduleTraceOf = (file: string): string | undefined => {
  const m = TRACE_SUFFIX.exec(file)
  return m ? file : undefined
}

/**
 * Project-level findings (`requireResource` conditions like the IAM Access
 * Analyzer presence check) carry the synthetic location `<project>:0` — there
 * is no real file or line. SARIF requires `region.startLine >= 1` and a valid
 * URI, so emitting a physical location would fail schema validation (and a
 * bogus deep-link). SARIF permits a result with zero locations (§3.27.5), so
 * these findings carry their context in the message + properties instead.
 */
const isProjectFinding = (file: string, line: number): boolean =>
  file === '<project>' || line <= 0

/**
 * Map a pluvian `Effect` to a SARIF result `level` (none | note | warning |
 * error). `Block` → `error` (fails the build); `Warn` and `RequireApproval`
 * → `warning` (RequireApproval needs human action, not a silent note). A
 * could-not-evaluate entry without an effect and an ungoverned one use `note`.
 */
const effectToSarifLevel = (e: Effect): 'error' | 'warning' =>
  e === Effect.Block ? 'error' : 'warning'

const unknownToSarifLevel = (
  u: Unevaluable,
): ReturnType<typeof effectToSarifLevel> | 'note' =>
  u.effect ? effectToSarifLevel(u.effect) : 'note'

/**
 * Render the report as a SARIF 2.1.0 document — the OASIS-standard JSON
 * schema consumed by GitHub Code Scanning (`github/codeql-action/upload-
 * sarif`), GitLab's security report artifacts, Azure DevOps, and VS Code's
 * SARIF viewer. Makes pluvian a first-class CI security stage: findings land
 * in the Security tab / MR widgets with file:line deep-links, alongside
 * semgrep/gitleaks, instead of a CI log.
 *
 * Maps:
 *  - Each violation → a `results[]` entry with ruleId, level (effect→error/
 *    warning), message, file:line `locations`, and a `properties` bag that
 *    round-trips pluvian-specific data (resource, effect, rationale,
 *    approvers) so consumers can filter/group beyond the SARIF baseline.
 *  - Each could-not-evaluate / ungoverned entry → a `note`-level result so
 *    the engine's "gaps must be visible" discipline carries through (they
 *    surface in the dashboard but do NOT gate like violations). One whose rule
 *    has `onCouldNotEvaluate` has the level and properties of that effect.
 *  - What an ignore comment waived → `runs[].properties.waived`, NOT a result.
 *    SARIF has `suppressions` for it, but GitHub does not name that among the
 *    properties it uses, and has an alert for each result: every waived finding
 *    would be back as an open one. GitLab skips a suppressed result.
 *  - The deduplicated rule set → `tool.driver.rules[]` (id, message, default
 *    level) so dashboards can group/suppress by rule.
 *
 * Pure function over CheckReport; the engine version + informationUri come
 * from the caller (the CLI reads package.json; tests pass a stub). Output
 * contract per the engine-dev skill is preserved: every violation carries
 * rule/message/resource/file:line/severity/rationale.
 */
export function renderSarif(report: CheckReport, tool: SarifToolInfo): string {
  // Deduplicate rules by id across violations + could-not-evaluate. A rule
  // that fires as a violation sets its default level from the effect; a rule
  // seen ONLY as could-not-evaluate defaults to what its rule wants done about
  // that, or note.
  const ruleMeta = new Map<
    string,
    { message: string; level: 'error' | 'warning' | 'note' }
  >()
  for (const v of report.violations) {
    if (!ruleMeta.has(v.ruleId))
      ruleMeta.set(v.ruleId, {
        message: v.message,
        level: effectToSarifLevel(v.effect),
      })
  }
  for (const c of report.couldNotEvaluate) {
    if (!ruleMeta.has(c.ruleId))
      ruleMeta.set(c.ruleId, {
        message: `rule ${c.ruleId}`,
        level: unknownToSarifLevel(c),
      })
  }
  const rules = [...ruleMeta.entries()].map(([id, m]) => ({
    id,
    shortDescription: { text: m.message },
    defaultConfiguration: { level: m.level },
  }))

  /**
   * Build a SARIF location array for a finding. Returns `[]` for project-level
   * findings (no valid file:line) so the result carries no physical location
   * (SARIF-permitted) instead of a schema-invalid one. Otherwise emits a
   * clean URI (trace suffix stripped) + startLine, with the pluvian trace
   * annotation surfaced separately via `properties.moduleTrace` by the caller.
   */
  const locationsFor = (
    file: string,
    line: number,
  ): Array<{
    physicalLocation: {
      artifactLocation: { uri: string }
      region: { startLine: number }
    }
  }> => {
    if (isProjectFinding(file, line)) return []
    return [
      {
        physicalLocation: {
          artifactLocation: { uri: cleanUri(file) },
          region: { startLine: line },
        },
      },
    ]
  }

  const violationResults = report.violations.map((v) => ({
    ruleId: v.ruleId,
    level: effectToSarifLevel(v.effect),
    message: { text: v.message },
    locations: locationsFor(v.file, v.line),
    properties: {
      resource: v.resource,
      effect: v.effect,
      ...(v.rationale ? { rationale: v.rationale } : {}),
      ...(v.approvers ? { approvers: v.approvers } : {}),
      ...(moduleTraceOf(v.file) ? { moduleTrace: v.file } : {}),
    },
  }))

  const cneResults = report.couldNotEvaluate.map((c) => ({
    ruleId: c.ruleId,
    level: unknownToSarifLevel(c),
    message: {
      text: [
        'could not evaluate',
        c.reason,
        ...(c.detail ? [c.detail] : []),
      ].join(': '),
    },
    locations: locationsFor(c.file, c.line),
    properties: {
      resource: c.resource,
      kind: 'couldNotEvaluate',
      ...(c.effect ? { effect: c.effect } : {}),
      ...(c.approvers ? { approvers: c.approvers } : {}),
      ...(moduleTraceOf(c.file) ? { moduleTrace: c.file } : {}),
    },
  }))

  const ungovernedResults = report.ungoverned.map((u) => ({
    ruleId: 'pluvian.ungoverned',
    level: 'note' as const,
    message: { text: `resource type not governed by any rule: ${u.type}` },
    locations: locationsFor(u.file, u.line),
    properties: {
      resource: `${u.type}.${u.name}`,
      kind: 'ungoverned',
      ...(moduleTraceOf(u.file) ? { moduleTrace: u.file } : {}),
    },
  }))

  return jsonText({
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: '@erkos/pluvian',
            version: tool.version,
            informationUri: tool.informationUri,
            rules,
          },
        },
        results: [...violationResults, ...cneResults, ...ungovernedResults],
        properties: { waived: report.waived },
      },
    ],
  })
}

/** Exhaustive over EngineError.kind (doc 06). */
/**
 * A detail may span lines (a code frame). Continuation lines are indented under
 * the message so text inside it can never start a line of its own — a forged
 * `  run: …` suggestion stays visibly part of the detail.
 */
const sanitizeDetail = (text: string): string =>
  sanitizeForTerminal(text, { multiline: true }).replace(/\n/g, '\n    ')

export function renderError(error: EngineError): string {
  // Everything echoed below can come from a repository file (a path, a JSON
  // parse message, a pin): print it as text, never as terminal commands.
  const line = (text: string): string => sanitizeForTerminal(text)
  const detail = sanitizeDetail
  switch (error.kind) {
    case 'ConfigNotFound':
      return `✗ pluvian config not found: ${line(error.path)}`
    case 'ConfigInvalid':
      return `✗ invalid pluvian config ${line(error.path)}: ${detail(error.detail)}`
    case 'VersionMismatch':
      return [
        `✗ pluvian version mismatch`,
        `  required: ${line(error.required)} (from pluvian.json)`,
        `  running:  ${line(error.running)}`,
        ``,
        // A copy-paste command is only ever built from an exact version: any
        // other string could be a shell line.
        isExactPin(error.required)
          ? `  run: npx @erkos/pluvian@${error.required} check`
          : `  pluvian.json "version" must be an exact version such as 2.5.0 (no range, tag or URL).`,
      ].join('\n')
    case 'SpecLoadFailed':
      return `✗ could not load spec ${line(error.path)}: ${detail(error.detail)}`
    case 'SpecInvalid':
      return [
        `✗ spec has invalid rules:`,
        ...error.errors.map(
          (e) =>
            `  rule ${e.ruleIndex + 1}${e.ruleId ? ` (${line(e.ruleId)})` : ''}: ${line(e.problem)}`,
        ),
      ].join('\n')
    case 'PathNotFound':
      return `✗ terraform path not found: ${line(error.path)}`
    case 'NoTerraformFiles':
      return [
        `✗ no Terraform files in ${line(error.path)}`,
        `  pluvian reads only the .tf and .tf.json files directly in that folder, not in its subfolders.`,
        ...(error.subfolders.length === 0
          ? error.more
            ? [`  They may have some: pluvian did not look in all of them.`]
            : []
          : [
              `  These subfolders have some. In pluvian.json, replace "${line(error.path)}" with those you want checked:`,
              ...error.subfolders.map((s) => `    ${line(s)}`),
              ...(error.more ? [`    (there may be more)`] : []),
            ]),
      ].join('\n')
    case 'ParseFailed':
      return `✗ failed to parse ${line(error.file)}: ${detail(error.detail)}`
    case 'DataFolderInvalid':
      return `✗ ${line(error.file)}: ${detail(error.detail)}`
    default:
      return assertNever(error)
  }
}

/**
 * The last-resort message for something thrown that no stage turned into an
 * error value. Node's own messages embed file paths, so it goes through the same
 * sanitizer as every other echo of repository text.
 */
export function renderUnexpected(e: unknown): string {
  // Runs inside the last catch: it must not throw (`String(Object.create(null))`
  // does, and so does a throwing `toString`).
  let text: string
  try {
    text = String(e)
  } catch {
    text = Object.prototype.toString.call(e)
  }
  return `✗ unexpected error: ${sanitizeDetail(text)}`
}
