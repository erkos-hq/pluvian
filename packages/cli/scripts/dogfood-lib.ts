/**
 * Dogfooding: run the shipped presets on real public Terraform, pinned by
 * commit (dogfood/repos.json). A cloned repository is untrusted data: only its
 * Terraform files are copied into the checked project, so none of its
 * configuration or code is ever loaded.
 */
import * as fs from 'fs'
import * as path from 'path'
import { endsAsTf } from '../src/hcl/tf-files'
import type { Rule } from '../src/spec/rule'
import type { NormalizedResource } from '../src/hcl/model'
import {
  diffVerdicts,
  type CaseResult,
  type Count,
  type Move,
} from './verdicts'

export const DOGFOOD_DIR = path.join(__dirname, '..', 'dogfood')

export interface Repo {
  readonly repo: string
  readonly cloud: 'aws' | 'azure' | 'gcp'
  readonly tag: string
  readonly sha: string
  /** Folders to check, relative to the repository; `*` matches within a name. */
  readonly roots: string[]
}

const SHA = /^[0-9a-f]{40}$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/

function isRepo(entry: unknown): entry is Repo {
  if (typeof entry !== 'object' || entry === null) return false
  const r = entry as Partial<Record<keyof Repo, unknown>>
  return (
    typeof r.repo === 'string' &&
    NAME.test(r.repo) &&
    typeof r.sha === 'string' &&
    SHA.test(r.sha) &&
    typeof r.tag === 'string' &&
    typeof r.cloud === 'string' &&
    ['aws', 'azure', 'gcp'].includes(r.cloud) &&
    Array.isArray(r.roots) &&
    r.roots.length > 0 &&
    r.roots.every((root) => typeof root === 'string')
  )
}

/** The pins reach `git` and name cache folders, so their shape is checked. */
export function parseRepoList(text: string): Repo[] {
  const list: unknown = JSON.parse(text)
  if (!Array.isArray(list)) throw new Error('repos.json: expected a list')
  return list.map((entry: unknown, i) => {
    if (!isRepo(entry))
      throw new Error(`repos.json: entry ${i + 1} is not a valid pin`)
    return entry
  })
}

export const readRepoList = (
  file: string = path.join(DOGFOOD_DIR, 'repos.json'),
): Repo[] => parseRepoList(fs.readFileSync(file, 'utf8'))

/** Without the caller's git settings: an inherited GIT_DIR names another repo. */
export const withoutGitSettings = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !name.startsWith('GIT_') && name !== 'SSH_ASKPASS',
    ),
  )

/**
 * The environment `git` fetches with: none of the caller's git settings and an
 * empty home, so no credential, URL rewrite or inherited GIT_DIR applies.
 */
export function gitEnv(
  env: NodeJS.ProcessEnv,
  emptyHome: string,
): NodeJS.ProcessEnv {
  return {
    ...withoutGitSettings(env),
    HOME: emptyHome,
    XDG_CONFIG_HOME: emptyHome,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ASKPASS: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'https',
    GIT_LFS_SKIP_SMUDGE: '1',
  }
}

export type Mode = 'print' | 'record' | 'compare'

/** `--record --compare` would compare a run with itself, so one mode only. */
export function parseMode(args: readonly string[]): Mode {
  if (args.length === 0) return 'print'
  if (args.length === 1 && args[0] === '--record') return 'record'
  if (args.length === 1 && args[0] === '--compare') return 'compare'
  throw new Error('give at most one of --record, --compare')
}

const CIS: Record<Repo['cloud'], string> = {
  aws: 'cisAws',
  azure: 'cisAzure',
  gcp: 'cisGcp',
}

/** The spec a repository is checked with: the core rules and its cloud's CIS. */
export const specFor = (cloud: Repo['cloud']): string =>
  `import { coreSecurity, ${CIS[cloud]} } from '@erkos/pluvian'\nexport const spec = [...coreSecurity, ...${CIS[cloud]}]\n`

const SKIP = new Set(['.git', '.terraform', '.pluvian', 'node_modules'])

/** Copy every Terraform file, never following a link. Returns how many. */
export function copyTerraform(from: string, to: string): number {
  let copied = 0
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) copied += copyTerraform(source, target)
    } else if (entry.isFile() && endsAsTf(entry.name)) {
      fs.mkdirSync(to, { recursive: true })
      fs.copyFileSync(source, target)
      copied += 1
    }
  }
  return copied
}

/** `*` matches any run of characters within one folder name. */
function nameMatches(pattern: string, name: string): boolean {
  const parts = pattern.split('*')
  if (parts.length === 1) return pattern === name
  const first = parts[0] ?? ''
  const last = parts[parts.length - 1] ?? ''
  if (!name.startsWith(first) || !name.endsWith(last)) return false
  let at = first.length
  for (const part of parts.slice(1, -1)) {
    const found = name.indexOf(part, at)
    if (found < 0) return false
    at = found + part.length
  }
  return at <= name.length - last.length
}

const folders = (dir: string): string[] =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !SKIP.has(e.name))
    .map((e) => e.name)

const hasTerraform = (dir: string): boolean =>
  fs.existsSync(dir) &&
  fs
    .readdirSync(dir, { withFileTypes: true })
    .some((e) => e.isFile() && endsAsTf(e.name))

/** The folders a repo's `roots` name, relative to it, that hold Terraform. */
export function expandRoots(repoDir: string, patterns: string[]): string[] {
  const found = new Set<string>()
  for (const pattern of patterns) {
    const segments = pattern.split('/').filter((s) => s !== '.' && s !== '')
    if (path.isAbsolute(pattern) || segments.includes('..'))
      throw new Error(`root pattern outside the repository: ${pattern}`)
    let matches = ['.']
    for (const segment of segments)
      matches = matches.flatMap((m) =>
        folders(path.join(repoDir, m))
          .filter((name) => nameMatches(segment, name))
          .map((name) => path.posix.join(m, name)),
      )
    const terraform = matches.filter((m) => hasTerraform(path.join(repoDir, m)))
    if (terraform.length === 0)
      throw new Error(`root pattern matches no Terraform: ${pattern}`)
    for (const m of terraform) found.add(m)
  }
  return [...found].sort()
}

/**
 * A label per rule id that survives reordering a preset: most preset rules have
 * no `.id()`, so their ids are positional (`rule-7`).
 */
export function labelRules(rules: readonly Rule[]): Map<string, string> {
  const seen = new Map<string, number>()
  return new Map(
    rules.map((r) => {
      const name = r.message || r.id
      const n = (seen.get(name) ?? 0) + 1
      seen.set(name, n)
      return [r.id, n === 1 ? name : `${name} #${n}`]
    }),
  )
}

/**
 * How many (resource, attribute) values a `denyLiteral` rule checks — the
 * denominator of the could-not-evaluate bar (DECISIONS 2026-12-07).
 */
export function secretAttributes(
  rules: readonly Rule[],
  resources: readonly NormalizedResource[],
): number {
  let n = 0
  for (const r of rules) {
    for (const c of r.conditions) {
      if (c.kind !== 'denyLiteral') continue
      for (const res of resources) {
        if (r.target.kind === 'resource' && !r.target.types.includes(res.type))
          continue
        n += c.attrs.filter(
          (a) =>
            res.attributes[a] !== undefined || res.lists?.[a] !== undefined,
        ).length
      }
    }
  }
  return n
}

export interface Summary {
  readonly violations: number
  readonly couldNotEvaluate: number
  readonly byRule: Record<string, Count>
}

export function summarize(result: CaseResult): Summary {
  const byRule = new Map<
    string,
    { v?: number; a?: number; w?: number; c?: number }
  >()
  let violations = 0
  let couldNotEvaluate = 0
  for (const [key, n] of Object.entries(result.findings)) {
    const rule = key.slice(0, key.indexOf('|'))
    const total = byRule.get(rule) ?? {}
    if (n.v) total.v = (total.v ?? 0) + n.v
    if (n.a) total.a = (total.a ?? 0) + n.a
    if (n.w) total.w = (total.w ?? 0) + n.w
    if (n.c) total.c = (total.c ?? 0) + n.c
    byRule.set(rule, total)
    violations += (n.v ?? 0) + (n.a ?? 0) + (n.w ?? 0)
    couldNotEvaluate += n.c ?? 0
  }
  const sorted = [...byRule].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return {
    violations,
    couldNotEvaluate,
    byRule: Object.fromEntries(sorted),
  }
}

/** Per repository: what was checked, and what each finding said. */
export type Run = Record<
  string,
  CaseResult & { readonly sha: string; readonly roots: readonly string[] }
>

export interface RepoMove extends Move {
  readonly repo: string
}

export function compareRuns(before: Run, after: Run): RepoMove[] {
  const repos = Object.keys(before).sort()
  if (repos.join() !== Object.keys(after).sort().join())
    throw new Error('the runs cover different repositories')
  return repos.flatMap((repo) => {
    const was = before[repo] as Run[string]
    const is = after[repo] as Run[string]
    if (
      was.sha !== is.sha ||
      JSON.stringify(was.roots) !== JSON.stringify(is.roots)
    )
      throw new Error(
        `${repo}: the runs checked different inputs (commit or roots); record the baseline again`,
      )
    return diffVerdicts(was, is).map((m) => ({ repo, ...m }))
  })
}

/** A move toward unsafe, or a repository that did not run, fails the run. */
export const exitCode = (
  moves: readonly RepoMove[],
  erroredRepos: readonly string[],
): number => (moves.some((m) => m.unsafe) || erroredRepos.length > 0 ? 1 : 0)
