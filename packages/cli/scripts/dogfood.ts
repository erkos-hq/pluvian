/**
 * Run the shipped presets on the pinned public repositories.
 *
 *   npm run dogfood               check every repo, print the summary
 *   npm run dogfood -- --record   also save it as the baseline
 *   npm run dogfood -- --compare  list every finding that changed since
 *
 * Exits 1 on a move toward unsafe or a repository that did not run.
 *
 * Run by hand before a release, not in CI (DECISIONS 2026-12-03). Clones are
 * kept in ~/.cache/pluvian-dogfood (or $PLUVIAN_DOGFOOD_CACHE). The committed
 * baseline.json holds counts only; the per-finding detail stays in
 * dogfood/results/, which Git ignores.
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { check } from '../src/cli/check'
import { parseTf } from '../src/hcl/parse'
import { importSpecModule, loadSpec } from '../src/spec/load'
import { sanitizeForTerminal } from '../src/report/sanitize'
import type { Rule } from '../src/spec/rule'
import type { NormalizedResource } from '../src/hcl/model'
import {
  DOGFOOD_DIR,
  compareRuns,
  copyTerraform,
  exitCode,
  expandRoots,
  gitEnv,
  labelRules,
  parseMode,
  readRepoList,
  secretAttributes,
  specFor,
  summarize,
  withoutGitSettings,
  type Repo,
  type RepoMove,
  type Run,
  type Summary,
} from './dogfood-lib'
import { toVerdicts, type CaseResult } from './verdicts'

const SLOW_MS = 10_000
const RESULTS = path.join(DOGFOOD_DIR, 'results')
const BASELINE = path.join(DOGFOOD_DIR, 'baseline.json')
const BASELINE_DETAIL = path.join(RESULTS, 'baseline.json')

interface Detail {
  readonly state: 'violation' | 'could-not-evaluate'
  readonly rule: string
  readonly resource: string
  readonly file: string
  readonly line: number
  readonly text: string
}

interface RepoRun extends Summary {
  readonly repo: string
  readonly sha: string
  readonly roots: number
  readonly terraformFiles: number
  readonly ms: number
  readonly passed: number
  readonly secretAttributes: number
  readonly error?: string
}

const git = (cwd: string, home: string, args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.symlinks=false',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'credential.helper=',
      ...args,
    ],
    {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnv(process.env, home),
    },
  )

/** The pinned commit, fetched once: a finished clone's folder names its SHA. */
function clone(cache: string, home: string, repo: Repo): string {
  const dir = path.join(cache, `${repo.repo.replace('/', '__')}@${repo.sha}`)
  if (fs.existsSync(path.join(dir, '.complete'))) return dir
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  git(dir, home, ['init', '--quiet'])
  git(dir, home, [
    'fetch',
    '--quiet',
    '--depth',
    '1',
    '--no-tags',
    '--',
    `https://github.com/${repo.repo}.git`,
    repo.sha,
  ])
  git(dir, home, ['checkout', '--quiet', 'FETCH_HEAD'])
  fs.writeFileSync(path.join(dir, '.complete'), '')
  return dir
}

async function dogfoodRules(source: string): Promise<Rule[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-dogfood-spec-'))
  try {
    const spec = path.join(dir, 'spec.ts')
    fs.writeFileSync(spec, source)
    const builders = await importSpecModule(spec)
    if (!builders.ok) throw new Error(JSON.stringify(builders.error))
    const rules = loadSpec(builders.value)
    if (!rules.ok) throw new Error(JSON.stringify(rules.error))
    return rules.value
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function checkRepo(
  source: string,
  repo: Repo,
  rules: Rule[],
): Promise<{ run: RepoRun; result: Run[string]; details: Detail[] }> {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-dogfood-'))
  try {
    const files = copyTerraform(source, path.join(project, 'repo'))
    const roots = expandRoots(path.join(project, 'repo'), repo.roots)
    const rootPaths = roots.map((r) => path.posix.join('repo', r))
    fs.mkdirSync(path.join(project, '.pluvian'))
    fs.writeFileSync(
      path.join(project, '.pluvian', 'spec.ts'),
      specFor(repo.cloud),
    )
    fs.writeFileSync(
      path.join(project, 'pluvian.json'),
      JSON.stringify({ spec: '.pluvian/spec.ts', terraform: rootPaths }),
    )
    const labels = labelRules(rules)
    const label = (id: string) => labels.get(id) ?? id

    const started = Date.now()
    let result: CaseResult
    const details: Detail[] = []
    const report = await check(project, '0.0.0', { enforcePin: false })
    const ms = Date.now() - started
    if (!report.ok) {
      result = { error: report.error.kind, passed: 0, findings: {} }
    } else {
      result = toVerdicts(report.value, label)
      const add = (
        state: Detail['state'],
        f: Omit<Detail, 'state' | 'rule' | 'text'> & { ruleId: string },
        text: string,
      ) =>
        details.push({
          state,
          rule: label(f.ruleId),
          resource: f.resource,
          file: f.file,
          line: f.line,
          text: text.slice(0, 200),
        })
      for (const v of report.value.violations)
        add('violation', v, v.detail ?? v.message)
      for (const u of report.value.couldNotEvaluate)
        add('could-not-evaluate', u, u.reason)
    }

    const resources: NormalizedResource[] = []
    for (const root of rootPaths) {
      const parsed = await parseTf(path.join(project, root), project)
      if (parsed.ok) for (const r of parsed.value.resources) resources.push(r)
    }

    return {
      result: { sha: repo.sha, roots, ...result },
      details,
      run: {
        repo: repo.repo,
        sha: repo.sha,
        roots: roots.length,
        terraformFiles: files,
        ms,
        passed: result.passed,
        secretAttributes: secretAttributes(rules, resources),
        ...(result.error ? { error: result.error } : {}),
        ...summarize(result),
      },
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true })
  }
}

const engineCommit = (): string => {
  const at = (args: string[]) =>
    execFileSync('git', args, {
      cwd: __dirname,
      env: withoutGitSettings(process.env),
    })
      .toString()
      .trim()
  const dirty = at(['status', '--porcelain', '--', '../src']) !== ''
  return `${at(['rev-parse', '--short', 'HEAD'])}${dirty ? '-dirty' : ''}`
}

function printTable(runs: RepoRun[]): void {
  console.log(
    `${'repository'.padEnd(66)} roots   ms  passed  viol  cne  secrets`,
  )
  for (const r of runs)
    console.log(
      `${r.repo.padEnd(66)} ${String(r.roots).padStart(5)} ${String(r.ms).padStart(5)} ${String(r.passed).padStart(6)} ${String(r.violations).padStart(5)} ${String(r.couldNotEvaluate).padStart(4)} ${String(r.secretAttributes).padStart(8)}${r.error ? `  ERROR ${r.error}` : ''}${r.ms > SLOW_MS ? '  SLOW' : ''}`,
    )
  const sum = (f: (r: RepoRun) => number) => runs.reduce((n, r) => n + f(r), 0)
  console.log(
    `total: ${runs.length} repos, ${sum((r) => r.roots)} roots, ${sum((r) => r.violations)} violations, ${sum((r) => r.couldNotEvaluate)} could-not-evaluate, ${sum((r) => r.secretAttributes)} secret attributes`,
  )
}

/** What changed since the recorded run. Names in it come from other repositories. */
function compare(findings: Run): RepoMove[] | undefined {
  if (!fs.existsSync(BASELINE_DETAIL)) {
    console.error(`no ${BASELINE_DETAIL}: run --record on the base commit`)
    return undefined
  }
  const base = JSON.parse(fs.readFileSync(BASELINE_DETAIL, 'utf8')) as {
    engine: string
    findings: Run
  }
  const committed = JSON.parse(fs.readFileSync(BASELINE, 'utf8')) as {
    engine: string
  }
  if (base.engine !== committed.engine)
    console.error(
      `warning: your results/baseline.json is from engine ${base.engine}, the committed baseline.json from ${committed.engine}`,
    )
  const moves = compareRuns(base.findings, findings)
  console.log(
    `\nchanged since ${base.engine}: ${moves.length} (${moves.filter((m) => m.unsafe).length} toward unsafe)`,
  )
  for (const m of moves)
    console.log(
      sanitizeForTerminal(
        `  ${m.unsafe ? 'UNSAFE ' : ''}${m.repo} ${m.key}: ${m.before} -> ${m.after}`,
      ),
    )
  return moves
}

async function main(): Promise<number> {
  const mode = parseMode(process.argv.slice(2))
  const cache =
    process.env.PLUVIAN_DOGFOOD_CACHE ??
    path.join(os.homedir(), '.cache', 'pluvian-dogfood')
  const rules: Partial<Record<Repo['cloud'], Rule[]>> = {}
  const runs: RepoRun[] = []
  const findings: Run = {}
  const details: Record<string, Detail[]> = {}
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-dogfood-home-'))
  try {
    for (const repo of readRepoList()) {
      const cloudRules = (rules[repo.cloud] ??= await dogfoodRules(
        specFor(repo.cloud),
      ))
      const source = clone(cache, home, repo)
      const checked = await checkRepo(source, repo, cloudRules)
      runs.push(checked.run)
      findings[repo.repo] = checked.result
      details[repo.repo] = checked.details
      process.stderr.write(`checked ${repo.repo} (${checked.run.ms} ms)\n`)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
  printTable(runs)
  const engine = engineCommit()
  fs.mkdirSync(RESULTS, { recursive: true })
  const detail = JSON.stringify({ engine, findings, details }, null, 1)
  fs.writeFileSync(path.join(RESULTS, 'latest.json'), detail)

  const errored = runs.filter((r) => r.error).map((r) => r.repo)
  if (mode === 'record') {
    fs.writeFileSync(BASELINE_DETAIL, detail)
    fs.writeFileSync(
      BASELINE,
      `${JSON.stringify({ engine, repos: runs }, null, 2)}\n`,
    )
    console.log(`baseline recorded for engine ${engine}`)
  }
  if (mode !== 'compare') return exitCode([], errored)
  const moves = compare(findings)
  return moves ? exitCode(moves, errored) : 1
}

main().then(
  (code) => process.exit(code),
  // A failed fetch carries what the server and git printed.
  (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error)
    console.error(sanitizeForTerminal(text, { multiline: true }))
    process.exit(2)
  },
)
