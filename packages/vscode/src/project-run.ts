// One project, one check — whatever happens. The unit extension.ts calls per
// project: it never throws, and always hands back the state to show, the lines
// for the output channel (repository text inert and bounded), and whether the
// check failed. Pure (the check is injected), so the failure paths — a file
// that does not parse, an unexpected exception — are tested directly.
import { Effect } from '@erkos/pluvian'
import {
  describeError,
  describeThrown,
  mapError,
  unexpectedError,
} from './errors'
import { mapReport, unknownName, type VisibilityOptions } from './diagnostics'
import type { CheckOutcome } from './engine-bridge'
import { inert } from './inert'
import { pinMismatch } from './pin'
import {
  failed as failedState,
  succeeded,
  type ProjectState,
  type RunReason,
} from './project-state'

export interface ProjectRunDeps {
  readonly runCheck: (projectRoot: string) => Promise<CheckOutcome>
  readonly visibility: VisibilityOptions
}

export interface ProjectRunResult {
  readonly state: ProjectState
  /** The check could not run (or threw): `state.error` says where. */
  readonly failed: boolean
  /** Lines for the output channel. */
  readonly log: readonly string[]
}

const LOG_MAX = 4000

/**
 * Repository text may span lines (an HCL error, a detail). In the log, every
 * continuation line is indented, so it can never start a line of its own and
 * pass for another entry (`[command] 0 violation(s)`).
 */
const block = (s: string): string => s.replace(/\n/g, '\n    ')
const oneLine = (s: string, max: number): string =>
  inert(s, max, { singleLine: true })

export async function runProject(
  root: string,
  previous: ProjectState | undefined,
  label: string,
  reason: RunReason,
  deps: ProjectRunDeps,
): Promise<ProjectRunResult> {
  const prefix = `[${reason}] ${oneLine(label, 100)}:`
  try {
    const outcome = await deps.runCheck(root)
    const pin = pinMismatch(outcome.pinnedVersion, outcome.engineVersion)

    if (!outcome.ok) {
      // The last good findings stay; the file to fix gets an Error.
      const ctx = {
        projectRoot: root,
        configPath: outcome.configPath,
        specPath: outcome.specPath,
      }
      return {
        state: failedState(
          previous,
          mapError(outcome.error, ctx),
          // Without a config to read, what it said last is all there is.
          outcome.configPath === undefined ? previous?.pin : pin,
        ),
        failed: true,
        log: [
          `${prefix} ${block(inert(describeError(outcome.error, ctx), LOG_MAX))}` +
            (previous?.hasResult
              ? '\n  (keeping the last successful results)'
              : ''),
        ],
      }
    }

    const report = outcome.report
    const mapped = mapReport(report, deps.visibility)
    return {
      state: succeeded(
        mapped,
        {
          violations: report.violations.length,
          passed: report.passed,
          couldNotEvaluate: report.couldNotEvaluate.length,
          waived: report.waived.length,
        },
        pin,
      ),
      failed: false,
      log: [
        `${prefix} ${report.violations.length} violation(s), ` +
          `${report.passed} passed, ${report.couldNotEvaluate.length} could ` +
          `not be evaluated, ${report.ungoverned.length} ungoverned` +
          (report.waived.length > 0 ? `, ${report.waived.length} waived` : ''),
        ...mapped.projectLevel.map((line) => `  ${block(line)}`),
        ...report.violations.map(
          (v) =>
            `  ✗ ${oneLine(v.resource, 200)} (${oneLine(v.file, 400)}:${v.line}) — ` +
            block(inert(v.message, LOG_MAX)),
        ),
        ...report.couldNotEvaluate
          .filter((u) => u.effect)
          .map(
            (u) =>
              `  ${u.effect === Effect.Block ? '✗' : '⏸'} ${oneLine(u.resource, 200)} (${oneLine(u.file, 400)}:${u.line}) — ` +
              `${oneLine([u.reason, ...(u.detail ? [u.detail] : [])].join(' — '), LOG_MAX)} ` +
              `(${oneLine(u.ruleId, 100)}), ${unknownName(u.effect)}`,
          ),
        // Here only: a squiggle would put back what the comment took away.
        ...report.waived.map((w) => {
          const what = [
            w.kind === 'violation' ? w.message : w.reason,
            ...(w.detail ? [w.detail] : []),
          ].join(' — ')
          return (
            `  ○ ${oneLine(w.resource, 200)} (${oneLine(w.file, 400)}:${w.line}) — ` +
            `${oneLine(what, LOG_MAX)} (${oneLine(w.ruleId, 100)}), ` +
            `waived: ${oneLine(w.waiver.reason ?? 'no reason given', 1000)}`
          )
        }),
      ],
    }
  } catch (e) {
    // The engine reports through Result, so this is a bug, not a verdict. It
    // must still show: a stale result presented as current is the worse failure.
    return {
      state: failedState(previous, unexpectedError(root), previous?.pin),
      failed: true,
      log: [
        `${prefix} unexpected error: ${block(inert(describeThrown(e), LOG_MAX))}`,
      ],
    }
  }
}
