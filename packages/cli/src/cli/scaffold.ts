import * as fs from 'fs'
import * as path from 'path'
import { endsAsTf, isNeverRoot } from '../hcl/tf-files'
import { CODE_EXTENSIONS, isFile } from '../spec/imports'
import {
  CONFIG_PATHS,
  readEngineConfig,
  readTextFile,
  TerraformRoot,
} from '../version/config'
import { Environment } from '../vocabulary'
import {
  composedPresets,
  composeSpec,
  PresetName,
  ProfileName,
} from './profiles'

export interface ScaffoldFile {
  readonly path: string
  readonly content: string
}

/** The spec that `init` makes, named from the project's root. */
const SPEC_PATH = path.join('.pluvian', 'spec.ts')

function pluvianJson(
  version: string,
  terraform: TerraformRoot | TerraformRoot[],
): string {
  return (
    JSON.stringify({ version, spec: '.pluvian/spec.ts', terraform }, null, 2) +
    '\n'
  )
}

/** The files `pluvian init` writes (pure — no filesystem access). The spec.ts
 *  content is composed from the chosen `--profile` / `--presets` by
 *  `profiles.composeSpec` (single source of truth shared with `examples/`). */
export function scaffoldFiles(
  version: string,
  terraform: TerraformRoot | TerraformRoot[] = './terraform',
  specContent: string,
): ScaffoldFile[] {
  return [
    { path: 'pluvian.json', content: pluvianJson(version, terraform) },
    { path: SPEC_PATH, content: specContent },
  ]
}

const ignored = (rel: string): boolean => rel.split(/[\\/]/).some(isNeverRoot)

/**
 * Every directory (relative to `dir`) that has Terraform files *directly* —
 * i.e. every Terraform root module. `env/{dev,stg,prd}` yields three.
 */
export function tfRootDirs(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  const entries = fs.readdirSync(dir, { recursive: true }) as string[]
  const roots = new Set<string>()
  for (const e of entries) {
    if (!endsAsTf(e) || ignored(e)) continue
    const rel = path.dirname(e)
    roots.add(rel === '.' ? '.' : './' + rel.split(/[\\/]/).join('/'))
  }
  return [...roots].sort()
}

// Guess a pluvian Environment from a root folder's leaf name (best-effort;
// the author edits/removes what doesn't fit). Folder names are arbitrary —
// only the mapped value must be a valid Environment.
const ENV_GUESS: Record<string, Environment> = {
  dev: Environment.Development,
  development: Environment.Development,
  sandbox: Environment.Development,
  stg: Environment.Staging,
  stage: Environment.Staging,
  staging: Environment.Staging,
  prd: Environment.Production,
  prod: Environment.Production,
  production: Environment.Production,
}

const withEnvGuess = (rootPath: string): TerraformRoot => {
  const leaf = (rootPath.split('/').pop() ?? '').toLowerCase()
  const environment = ENV_GUESS[leaf]
  return environment ? { path: rootPath, environment } : rootPath
}

/**
 * Detect where a project's existing Terraform lives, so init points
 * `pluvian.json` at the real path(s) instead of a fresh empty `terraform/`.
 * Returns a single path, or an array of roots (multiple, e.g.
 * per-environment) — mapping recognizable env folder names to an
 * `environment` so `.environment(X)` scoping works by folder. Returns
 * undefined for a greenfield project (no .tf yet).
 */
export function detectTerraform(
  dir: string,
): TerraformRoot | TerraformRoot[] | undefined {
  const roots = tfRootDirs(dir)
  if (roots.length === 0) return undefined
  if (roots.length === 1) return roots[0]
  return roots.map(withEnvGuess)
}

export interface InitOptions {
  terraform?: TerraformRoot | TerraformRoot[]
  /** `--profile startup|enterprise|regulated` (a curated bundle + bespoke rules). */
  profile?: ProfileName
  /** `--presets coreSecurity,cisAws,...` (extra presets, unioned + deduped). */
  presets?: readonly string[]
}

export interface InitResult {
  readonly created: string[]
  readonly skipped: string[]
  readonly terraform: TerraformRoot | TerraformRoot[]
  readonly detected: boolean
  /** The spec that counts: the one that `pluvian.json` names. */
  readonly spec: string
  /** `pluvian.json` names a spec that is not there, and `init` did not make it. */
  readonly missingSpec: boolean
  /** If `init` made no spec: the presets asked for that its code has no name of. */
  readonly notAdded: readonly PresetName[]
  /** And those that it has. */
  readonly named: readonly PresetName[]
  readonly namesCoreSecurity: boolean
}

/** Also a link that leads to nothing: writing to it would make a file there. */
const isThere = (file: string): boolean =>
  fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined

/** The same for a name from `pluvian.json`, which can be one that no file has. */
function isSpecThere(file: string): boolean {
  try {
    return isThere(file)
  } catch {
    return false
  }
}

/** The `pluvian.json` of a project, if it has one: `init` changes none. */
export const configIn = (dir: string): string | undefined =>
  CONFIG_PATHS.find((p) => isThere(path.join(dir, p)))

/** The spec that the project's `pluvian.json` names, if there is one to read. */
function specNamedIn(dir: string): string | undefined {
  const loaded = readEngineConfig(dir)
  if (!loaded.ok) return undefined
  const { baseDir, config } = loaded.value
  return path.relative(dir, path.resolve(baseDir, config.spec)) || '.'
}

// Also one that does not end, so that no text is gone through twice.
const COMMENT_OR_STRING =
  /\/\*[\s\S]*?(?:\*\/|$)|\/\/.*|'(?:[^'\\\n]|\\[\s\S])*'?|"(?:[^"\\\n]|\\[\s\S])*"?|`(?:[^`\\]|\\[\s\S])*`?/g

/** The code of a spec without its comments and strings. */
function codeOf(spec: string): string {
  const index = CODE_EXTENSIONS.map((e) => path.join(spec, 'index' + e))
  const file = [spec, ...index].find(isFile)
  if (file === undefined) return ''
  try {
    return readTextFile(file).replace(COMMENT_OR_STRING, ' ')
  } catch {
    return ''
  }
}

/**
 * Scaffold a new pluvian project into `dir`. Never overwrites an existing
 * file (fail-safe), and makes no spec that the project's `pluvian.json` does not
 * name. Adapts `terraform` to an existing layout: an explicit
 * `opts.terraform` wins; otherwise it is auto-detected; a greenfield
 * project falls back to `./terraform` (and that dir is created). The
 * generated spec.ts is composed from `opts.profile` / `opts.presets`
 * (default: `[...coreSecurity]`).
 */
export function initProject(
  dir: string,
  version: string,
  opts: InitOptions = {},
): InitResult {
  const detected = opts.terraform ?? detectTerraform(dir)
  const terraform = detected ?? './terraform'
  const greenfield = detected === undefined

  const created: string[] = []
  const skipped: string[] = []

  const config = configIn(dir)
  const spec = specNamedIn(dir) ?? SPEC_PATH
  const hadSpec = isSpecThere(path.join(dir, spec))
  const code = codeOf(path.join(dir, spec))
  const names = (preset: string): boolean =>
    new RegExp(`\\b${preset}\\b`).test(code)
  const specContent = composeSpec({
    profile: opts.profile,
    presets: opts.presets,
  })
  for (const f of scaffoldFiles(version, terraform, specContent)) {
    if (f.path === SPEC_PATH && spec !== SPEC_PATH) {
      if (hadSpec) skipped.push(spec)
      continue
    }
    const target = path.join(dir, f.path)
    const isConfig = CONFIG_PATHS.includes(f.path)
    const there = isConfig ? config : isThere(target) ? f.path : undefined
    if (there !== undefined) {
      skipped.push(there)
      continue
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, f.content)
    created.push(f.path)
  }

  // Only scaffold an empty terraform/ dir for a greenfield project: a
  // pluvian.json that was there says where its Terraform is.
  if (greenfield && config === undefined) {
    const tf = path.join(dir, 'terraform')
    if (!isThere(tf)) {
      fs.mkdirSync(tf, { recursive: true })
      created.push('terraform/')
    }
  }

  const isAsked = opts.profile !== undefined || opts.presets !== undefined
  const asked =
    isAsked && !created.includes(spec)
      ? composedPresets(opts.profile, opts.presets)
      : []
  return {
    created,
    skipped,
    terraform,
    detected: !greenfield,
    spec,
    missingSpec: !hadSpec && spec !== SPEC_PATH,
    notAdded: asked.filter((p) => !names(p)),
    named: asked.filter(names),
    namesCoreSecurity: names('coreSecurity'),
  }
}
