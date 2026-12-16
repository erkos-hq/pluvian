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
  readonly pinnedVersion?: string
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
        pinnedVersion,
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
