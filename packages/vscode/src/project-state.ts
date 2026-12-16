// What the editor remembers about each project between checks, and what it
// shows for it. Pure (no `vscode` import) so the policy is tested directly.
//
// The rule: a check that FAILS (a half-typed .tf, a broken spec) must not
// erase what the last check that RAN found. Findings only change when a
// check actually produces them.
import * as path from 'path'
import type { ErrorItem } from './errors'
import { inert } from './inert'
import type { FindingItem, MappedReport } from './diagnostics'

export type RunReason = 'startup' | 'file change' | 'command'

export interface Counts {
  readonly violations: number
  readonly passed: number
  readonly couldNotEvaluate: number
  /** Findings that an ignore comment waived. */
  readonly waived: number
}

const NO_COUNTS: Counts = {
  violations: 0,
  passed: 0,
  couldNotEvaluate: 0,
  waived: 0,
}

export interface ProjectState {
  /** Findings from the last check that RAN. */
  readonly items: readonly FindingItem[]
  readonly counts: Counts
  /** Whether any check has ever run for this project. */
  readonly hasResult: boolean
  /** Set when the most recent check failed to run. */
  readonly error?: ErrorItem
}

/** A check ran: its findings replace everything, and any error is gone. */
export function succeeded(mapped: MappedReport, counts: Counts): ProjectState {
  return { items: mapped.items, counts, hasResult: true }
}

/** A check could not run: keep the last good result, record why. */
export function failed(
  previous: ProjectState | undefined,
  error: ErrorItem,
): ProjectState {
  return {
    items: previous?.items ?? [],
    counts: previous?.counts ?? NO_COUNTS,
    hasResult: previous?.hasResult ?? false,
    error,
  }
}

export interface StatusModel {
  readonly text: string
  readonly tooltip: string
  /** True when any project failed to run (the bar should look it). */
  readonly warning: boolean
}

const firstLine = (s: string): string => s.split('\n', 1)[0] ?? ''

export function statusModel(
  states: ReadonlyMap<string, ProjectState>,
  labelOf: (root: string) => string,
): StatusModel {
  let violations = 0
  let passed = 0
  let couldNotEvaluate = 0
  let waived = 0
  const failures: string[] = []
  for (const [root, state] of states) {
    violations += state.counts.violations
    passed += state.counts.passed
    couldNotEvaluate += state.counts.couldNotEvaluate
    waived += state.counts.waived
    if (state.error) {
      failures.push(
        `  ${inert(labelOf(root), 100, { singleLine: true })}: ${inert(firstLine(state.error.message), 200, { singleLine: true })} — ` +
          (state.hasResult
            ? 'showing the last successful results'
            : 'no earlier results to show'),
      )
    }
  }
  const head = [
    `pluvian — ${states.size} project(s) · click to re-check`,
    ...(waived > 0
      ? [
          `${waived} finding(s) waived by an ignore comment: see the pluvian output`,
        ]
      : []),
  ]
  return {
    text:
      `pluvian ✓ ${passed} · ✗ ${violations} · ? ${couldNotEvaluate}` +
      (failures.length > 0 ? ` ⚠ ${failures.length}` : ''),
    tooltip:
      failures.length > 0
        ? [
            ...head,
            `⚠ ${failures.length} project(s) failed to run:`,
            ...failures,
          ].join('\n')
        : head.join('\n'),
    warning: failures.length > 0,
  }
}

/**
 * The error popup, if any. Only a check the person asked for may interrupt
 * them: automatic runs (startup, every save of a half-typed file) report in
 * the status bar and on the file itself, never with a popup per keystroke.
 *
 * Fixed wording, no repository text: a notification renders `[text](command:…)`
 * as a clickable link, and a file or directory name can spell one. The reason
 * is on the file itself and in the output channel.
 */
export function failurePopup(
  reason: RunReason,
  failureCount: number,
): string | undefined {
  if (reason !== 'command' || failureCount < 1) return undefined
  return (
    `pluvian: the check could not run for ${failureCount === 1 ? 'this project' : `${failureCount} projects`}` +
    ' — see the Problems panel or the pluvian output.'
  )
}

const contains = (root: string, file: string): boolean => {
  const rel = path.relative(root, file)
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  )
}

/**
 * Whether the "ignore this rule" Quick Fix may act on a file. While a
 * project's check is failing, the findings on screen are from BEFORE the
 * edit that broke it, so their line numbers may no longer point at the block
 * — an ignore inserted there could silence a different resource. ANY failing
 * project that contains the file vetoes it (overlapping workspace folders can
 * both have findings on one file); a file no project owns is not this
 * function's business.
 */
export function canOfferIgnore(
  states: ReadonlyMap<string, ProjectState>,
  file: string,
): boolean {
  for (const [root, state] of states) {
    if (state.error !== undefined && contains(root, file)) return false
  }
  return true
}
