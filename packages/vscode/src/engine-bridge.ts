// Bridge to the bundled engine. Pure Node (no `vscode` import) — testable
// outside the extension host, including a real in-process `check()` run.
import { createRequire } from 'module'
import * as path from 'path'
import {
  check,
  readEngineConfig,
  type CheckReport,
  type EngineError,
} from '@erkos/pluvian'

const requireFromHere = createRequire(__filename)

/**
 * Version of the engine bundled with this extension. Lockstep with the
 * extension's own version (guarded by version-lockstep.test.ts).
 */
export const bundledEngineVersion: string = requireFromHere(
  '@erkos/pluvian/package.json',
).version

export interface CheckRun {
  readonly ok: true
  readonly report: CheckReport
  /** The `version` pin declared in pluvian.json, if any. */
  readonly pinnedVersion: string | undefined
  readonly engineVersion: string
}

export interface CheckFailure {
  readonly ok: false
  readonly error: EngineError
  readonly engineVersion: string
  /** The project's pluvian.json, when it could be read — where to mark config failures. */
  readonly configPath?: string
  /** The project's spec file, when pluvian.json could be read. */
  readonly specPath?: string
}

export type CheckOutcome = CheckRun | CheckFailure

/**
 * Run the exact check the CLI runs, in-process. A version-pin mismatch
 * never refuses (the editor's policy: notify and run — spec 11); the
 * caller compares `pinnedVersion` with `engineVersion` to surface it.
 */
export async function runCheck(projectRoot: string): Promise<CheckOutcome> {
  const cfg = readEngineConfig(projectRoot)
  const pinnedVersion = cfg.ok ? cfg.value.config.version : undefined
  // baseDir is dirname(pluvian.json), whichever of its two locations won.
  const configPath = cfg.ok
    ? path.join(cfg.value.baseDir, 'pluvian.json')
    : undefined
  const specPath = cfg.ok
    ? path.resolve(cfg.value.baseDir, cfg.value.config.spec)
    : undefined
  const r = await check(projectRoot, bundledEngineVersion, {
    enforcePin: false,
  })
  return r.ok
    ? {
        ok: true,
        report: r.value,
        pinnedVersion,
        engineVersion: bundledEngineVersion,
      }
    : {
        ok: false,
        error: r.error,
        engineVersion: bundledEngineVersion,
        configPath,
        specPath,
      }
}

/**
 * The scaffold command to suggest, pinned to the engine this extension
 * bundles — never an unversioned `npx` (= `latest`), which governance
 * tooling must not float on (doc 03).
 */
export function initCommand(): string {
  return `npx @erkos/pluvian@${bundledEngineVersion.split('.')[0]} init`
}

export interface PinMismatch {
  readonly pinned: string
  readonly running: string
}

// A pin worth quoting: a plain (pre-release) version. Anything else in
// `"version"` is repository text and is not repeated in a notification.
const PLAIN_PIN = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,32})?$/

/**
 * The notification for a pin mismatch. A notification renders
 * `[text](command:…)` as a link, and `pluvian.json` is repository content —
 * so the pin is quoted only when it is a plain version.
 */
export function pinNotice(mm: PinMismatch): string {
  const pinned = PLAIN_PIN.test(mm.pinned) ? mm.pinned : 'a different version'
  return `pluvian: spec pins engine ${pinned}, extension bundles ${mm.running} — align to keep editor and CI verdicts identical`
}

/**
 * Any difference between pin and bundled engine is a mismatch worth
 * surfacing — the engine's own gate is exact-equality, so even a
 * semver-compatible pin gets a nudge to align.
 */
export function pinMismatch(
  pinned: string | undefined,
  running: string,
): PinMismatch | undefined {
  return pinned !== undefined && pinned !== running
    ? { pinned, running }
    : undefined
}
