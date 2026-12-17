// Pure CheckReport → diagnostic-item mapping. No `vscode` import: the
// mapping is fully unit-testable outside the extension host; extension.ts
// adapts these items to vscode.Diagnostic at the boundary.
import {
  Effect,
  type CheckReport,
  type Unevaluable,
  type Violation,
} from '@erkos/pluvian'
import { inert } from './inert'

export type Severity = 'error' | 'warning' | 'info' | 'hint'

export interface FindingItem {
  /** Physical file, project-root-relative, posix. */
  readonly file: string
  /** 1-based block-start line (the engine reports lines, not columns). */
  readonly line: number
  readonly severity: Severity
  readonly ruleId: string
  /** May be multi-line (message, rationale, approvers, graph detail). */
  readonly message: string
}

export interface MappedReport {
  readonly items: FindingItem[]
  /**
   * Messages for project-level findings (no file:line to attach a squiggle
   * to) — surfaced in the output channel, mirroring the SARIF convention.
   */
  readonly projectLevel: string[]
}

export interface VisibilityOptions {
  readonly showCouldNotEvaluate: boolean
  readonly showUngoverned: boolean
}

/** The rule id shown on an ungoverned type: a note, not a rule's finding. */
export const UNGOVERNED = 'pluvian.ungoverned'

/** Synthetic file for project-level findings (requireResource conditions). */
export const PROJECT_FILE = '<project>'

const HOP = ' › '

/** A file the engine reads, so one a finding can be in. */
export const isTerraformFile = (path: string): boolean =>
  /\.tf(?:\.json)?$/.test(path)

/** A file with the values of variables. No finding is in one. */
export const isVarFile = (path: string): boolean =>
  /\.tfvars(?:\.json)?$/.test(path)

/** A decoded path that is absolute or climbs out with `..` (never a real trace). */
const leavesProject = (p: string): boolean =>
  p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split(/[/\\]/).includes('..')

/**
 * The physical file a finding should squiggle in. Findings inside
 * followed modules carry `<root> › <module file> (label[+key])` — the LAST
 * ` › ` hop is the file the resource lives in, and the label after its last
 * ` (` is not part of the path (the engine keeps labels paren-free, so that
 * split is unambiguous). A root file is a raw project-relative path and a
 * followed-module trace always ends in `)`, so anything else is returned as
 * is. This is for squiggle placement only; the CLI does NOT parse traces to
 * match `pluvian:ignore` directives (it records each module file's
 * directives per call under the exact trace — `cli/ignores.ts`), so the Quick
 * Fix's directive, inserted in this file, covers every call.
 *
 * The engine escapes `%` and `›` in a followed-module path (`hcl/trace.ts`)
 * so traces stay unambiguous; the real directory is what the editor needs,
 * so they are decoded back. Plain string operations, not a regex: the trace
 * is built from repository content, and a lazy label regex is quadratic on
 * a long whitespace run.
 */
export function physicalFile(f: string): string {
  if (!f.endsWith(')')) return f
  const hopAt = f.lastIndexOf(HOP)
  const hop = hopAt === -1 ? f : f.slice(hopAt + HOP.length)
  const at = hop.lastIndexOf(' (')
  if (at === -1) return f
  const path = hop.slice(0, at)
  if (!isTerraformFile(path)) return f
  try {
    const decoded = decodeURIComponent(path)
    // The engine escapes every `%`, so a real trace never decodes to a way
    // out of the project — if one ever did, show the text as printed.
    return leavesProject(decoded) ? path : decoded
  } catch {
    return path
  }
}

/** The module-following trace (raw file string) when one is present. */
export function moduleTrace(f: string): string | undefined {
  return f.includes(' › ') ? f : undefined
}

/**
 * Finding text mixes the spec's wording with repository names: show it inert
 * and bounded. The body is cut ONCE, here; the suffixes (rule id, module
 * trace) are added after, each bounded on its own, so a long message never
 * eats the part that says which rule or which call it was.
 */
const BODY_MAX = 3500
const oneLine = (s: string, max: number): string =>
  inert(s, max, { singleLine: true })

/** What a finding that could not be evaluated is called, with its effect. */
export function unknownName(effect: Unevaluable['effect']): string {
  if (effect === undefined) return 'could not evaluate'
  return effect === Effect.Block
    ? 'could not evaluate, blocking'
    : 'could not evaluate, approval required'
}

function severityOf(effect: Effect): Severity {
  switch (effect) {
    case Effect.Block:
      return 'error'
    case Effect.Warn:
      return 'warning'
    case Effect.RequireApproval:
      return 'info'
  }
}

function violationMessage(v: Violation): string {
  const lines = [v.message]
  if (v.rationale) lines.push(`why: ${v.rationale}`)
  if (v.approvers) lines.push(`approvers: ${v.approvers.join(', ')}`)
  if (v.detail) lines.push(v.detail)
  return lines.join('\n')
}

export function mapReport(
  report: CheckReport,
  opts: VisibilityOptions,
): MappedReport {
  const items: FindingItem[] = []
  const projectLevel: string[] = []

  for (const v of report.violations) {
    const file = physicalFile(v.file)
    const message = inert(violationMessage(v), BODY_MAX)
    if (file === PROJECT_FILE) {
      projectLevel.push(`${message} [${oneLine(v.ruleId, 100)}]`)
      continue
    }
    const trace = moduleTrace(v.file)
    items.push({
      file,
      line: v.line,
      severity: severityOf(v.effect),
      ruleId: v.ruleId,
      message: trace
        ? `${message}\nmodule trace: ${oneLine(trace, 1000)}`
        : message,
    })
  }

  for (const u of report.couldNotEvaluate) {
    // One with an effect changes what CI does: no setting hides it.
    if (!u.effect && !opts.showCouldNotEvaluate) continue
    const file = physicalFile(u.file)
    const message = [
      `${oneLine(u.reason, BODY_MAX)} (${unknownName(u.effect)} — rule ${oneLine(u.ruleId, 100)})`,
      ...(u.approvers
        ? [`approvers: ${oneLine(u.approvers.join(', '), 1000)}`]
        : []),
      ...(u.detail ? [oneLine(u.detail, 1000)] : []),
    ].join('\n')
    if (file === PROJECT_FILE) {
      projectLevel.push(message)
      continue
    }
    items.push({
      file,
      line: u.line,
      severity: u.effect ? severityOf(u.effect) : 'hint',
      ruleId: u.ruleId,
      message,
    })
  }

  if (opts.showUngoverned) {
    for (const g of report.ungoverned) {
      items.push({
        file: physicalFile(g.file),
        line: g.line,
        severity: 'hint',
        ruleId: UNGOVERNED,
        message: `${oneLine(`${g.type}.${g.name}`, 300)} is not in pluvian's vocabulary — no rule can govern it`,
      })
    }
  }

  return { items, projectLevel }
}
