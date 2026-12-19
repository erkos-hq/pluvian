import * as fs from 'fs'
import * as path from 'path'
import { Result, ok, err } from '../result/result'
import { EngineError } from '../result/errors'
import {
  ENVIRONMENT_NAMES,
  ENVIRONMENT_SHORT_NAMES,
  environmentNamed,
  oneOf,
} from '../vocabulary/environment-names'

/**
 * A Terraform root: a bare path, or a path with a declared `environment`
 * so `.environment(X)` rule scoping is folder-driven (not tag-dependent).
 * The environment is a name that `environmentNamed` knows.
 */
export type TerraformRoot =
  string | { readonly path: string; readonly environment?: string }

export interface EngineConfig {
  readonly version?: string
  readonly spec: string
  /** One Terraform root, or several (each evaluated with its own scope). */
  readonly terraform: TerraformRoot | TerraformRoot[]
}

/** Resolved config plus the directory it was found in (for relative paths). */
export interface LoadedConfig {
  readonly config: EngineConfig
  readonly baseDir: string
}

/** Where a project's config can be, named from its root. */
export const CONFIG_PATHS: readonly string[] = [
  'pluvian.json',
  path.join('.pluvian', 'pluvian.json'),
]

const typeName = (v: unknown): string =>
  v === null ? 'null' : Array.isArray(v) ? 'list' : typeof v

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const isRoot = (r: unknown): boolean =>
  typeof r === 'string' ||
  (isObject(r) &&
    typeof r.path === 'string' &&
    (r.environment === undefined || typeof r.environment === 'string'))

/**
 * What is wrong with a parsed `pluvian.json`, in the words a person fixing it
 * needs — field and type, never the offending value (it is repository content
 * and gets printed). Empty = the shape is fine. Unknown keys stay allowed.
 */
function configProblems(parsed: unknown): string[] {
  if (!isObject(parsed)) return ['pluvian.json must be a JSON object']
  const problems: string[] = []
  const { version, spec, terraform } = parsed
  if (version !== undefined && typeof version !== 'string')
    problems.push(
      `"version" must be a string such as "2.5.0", got ${typeName(version)}`,
    )
  if (typeof spec !== 'string' || spec === '')
    problems.push(
      `"spec" must be the path of the spec file (a non-empty string), got ${
        spec === '' ? 'an empty string' : typeName(spec)
      }`,
    )
  const terraformOk =
    isRoot(terraform) ||
    (Array.isArray(terraform) &&
      terraform.length > 0 &&
      terraform.every(isRoot))
  if (!terraformOk)
    problems.push(
      `"terraform" must be a path, a { "path", "environment" } object, or a non-empty list of those, got ${typeName(terraform)}`,
    )
  // A text that names no environment would leave every rule with
  // `.environment()` not knowing whether it applies to the root.
  else if (![terraform].flat().every(namesEnvironment))
    problems.push(
      `the "environment" of a root in "terraform" must be ${oneOf(ENVIRONMENT_NAMES)} (or ${ENVIRONMENT_SHORT_NAMES.join(', ')}), in any letter case`,
    )
  return problems
}

/** Whether a root has no environment, or one that pluvian has a name for. */
const namesEnvironment = (root: unknown): boolean =>
  !isObject(root) ||
  root.environment === undefined ||
  (typeof root.environment === 'string' &&
    environmentNamed(root.environment) !== undefined)

/**
 * The text of a regular file. Throws for anything else: a device may have no end,
 * and a pipe waits for a writer (not with `O_NONBLOCK`). What was opened is what
 * is looked at, so it cannot be another file than the one that is read.
 */
export function readTextFile(file: string): string {
  const { O_RDONLY, O_NONBLOCK } = fs.constants as {
    O_RDONLY: number
    O_NONBLOCK?: number // not on Windows
  }
  const fd = fs.openSync(file, O_RDONLY | (O_NONBLOCK ?? 0))
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('it is not a file')
    return fs.readFileSync(fd, 'utf8')
  } finally {
    fs.closeSync(fd)
  }
}

export function readEngineConfig(
  cwd: string,
): Result<LoadedConfig, EngineError> {
  const [p, second] = CONFIG_PATHS.filter((rel) =>
    fs.existsSync(path.join(cwd, rel)),
  ).map((rel) => path.join(cwd, rel))
  if (p === undefined)
    return err({ kind: 'ConfigNotFound', path: path.join(cwd, 'pluvian.json') })
  // Only one of them can count, and nothing says which one is meant.
  if (second !== undefined)
    return err({
      kind: 'ConfigInvalid',
      path: p,
      detail: `there is a ${path.relative(cwd, second)} too, and only one of them can count. Delete the one that is not meant.`,
    })
  // The railway starts here — a malformed or unreadable pluvian.json
  // must ride the Err track like every other operational failure, not
  // escape as a raw SyntaxError/ENOENT past the Result contract.
  try {
    const parsed: unknown = JSON.parse(readTextFile(p))
    const problems = configProblems(parsed)
    if (problems.length > 0)
      return err({
        kind: 'ConfigInvalid',
        path: p,
        detail: problems.join('; '),
      })
    return ok({ config: parsed as EngineConfig, baseDir: path.dirname(p) })
  } catch (e) {
    return err({
      kind: 'ConfigInvalid',
      path: p,
      detail: e instanceof Error ? e.message : String(e),
    })
  }
}

/**
 * Compare the pin with the running engine: a mismatch is a
 * `VersionMismatch` error, never a silent proceed. The CLI then re-runs the
 * pinned engine, or refuses when it cannot (`cli/reexec.ts`, doc 03 §"Pin
 * re-exec"); an embedder may pass `enforcePin: false`. No pin => proceed.
 */
export function enforceVersion<T extends { version?: string }>(
  config: T,
  running: string,
): Result<T, EngineError> {
  if (!config.version) return ok(config)
  if (config.version === running) return ok(config)
  return err({
    kind: 'VersionMismatch',
    required: config.version,
    running,
  })
}
