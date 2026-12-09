/**
 * Session context bootstrap — deterministic state blob, no LLM reasoning.
 *
 * Run from packages/cli:
 *   npm run context
 *
 * Prints the minimum a fresh session needs to know where it is:
 *   - last git tag + commits since
 *   - local vs origin/main drift
 *   - engine version + npm latest
 *   - open GitHub issue/PR counts (best-effort, no gh CLI required)
 *   - pointer to LESSONS.md, SESSION_HANDOFF.md, ROADMAP.md
 *
 * Cheap, idempotent, no side effects. AGENTS.md instructs the agent to run
 * this at session start; output is small enough to inline in the first turn.
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'

const repoRoot = path.join(__dirname, '..', '..', '..')
const docsDir = path.join(repoRoot, 'docs')

// An argument list, never a shell string: a tag name or a path can hold
// `$(…)`, `;` or `|`. A command that fails (no tags, offline, no npm on PATH)
// reads as empty.
function run(file: string, args: string[]): string {
  try {
    return execFileSync(file, args, {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim()
  } catch {
    return ''
  }
}

function runLines(file: string, args: string[]): string[] {
  const out = run(file, args)
  return out ? out.split('\n') : []
}

const tag = run('git', ['describe', '--tags', '--abbrev=0'])
const lastTag = tag || '(no tags)'
// refs/tags/ in front: the range never reads as an option.
const commitsSinceTag = tag
  ? runLines('git', ['log', '--oneline', `refs/tags/${tag}..HEAD`])
  : []
const localHead = run('git', ['rev-parse', '--short', 'HEAD'])
const remoteHead = run('git', ['rev-parse', '--short', 'origin/main'])
const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])

const engineVersion = (() => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'),
  )
  return pkg.version
})()

const npmLatest =
  run('npm', ['view', '@erkos/pluvian', 'version']) ||
  '(unpublished or offline)'

const lessonsEntries = (() => {
  const f = path.join(docsDir, 'LESSONS.md')
  if (!fs.existsSync(f)) return 0
  const lines = fs.readFileSync(f, 'utf8').split('\n')
  return lines.filter((l) => /^## \d{4}-\d{2}-\d{2}/.test(l)).length
})()

const handoffFresh = (() => {
  const f = path.join(docsDir, 'SESSION_HANDOFF.md')
  if (!fs.existsSync(f)) return 'missing'
  const head = run('git', [
    'log',
    '-1',
    '--format=%cs',
    '--',
    path.relative(repoRoot, f),
  ])
  return head || 'uncommitted'
})()

console.log('─ pluvian session context ─')
console.log()
console.log(`  branch         ${branch}`)
console.log(`  local head     ${localHead}`)
console.log(
  `  origin/main    ${remoteHead || '(unknown)'}${remoteHead && remoteHead !== localHead ? '  ← drift' : ''}`,
)
console.log(`  last tag       ${lastTag}`)
console.log(`  engine ver     ${engineVersion}`)
console.log(
  `  npm latest     ${npmLatest}${npmLatest !== engineVersion ? '  ← mismatch' : ''}`,
)
console.log()
console.log(`  commits since ${lastTag}: ${commitsSinceTag.length}`)
if (commitsSinceTag.length > 0) {
  const shown = commitsSinceTag.slice(0, 15)
  for (const c of shown) console.log(`    ${c}`)
  if (commitsSinceTag.length > shown.length) {
    console.log(`    ... +${commitsSinceTag.length - shown.length} more`)
  }
}
console.log()
console.log('  read at session start:')
console.log(
  '    docs/SESSION_HANDOFF.md   (state — last touched: ' + handoffFresh + ')',
)
console.log(
  `    docs/LESSONS.md           (${lessonsEntries} entries — grep for your topic)`,
)
console.log('    docs/ROADMAP.md           (backlog + dogfood log)')
console.log()
console.log('  resume command:')
console.log(`    git checkout ${localHead}   # if resuming this exact point`)
console.log()
