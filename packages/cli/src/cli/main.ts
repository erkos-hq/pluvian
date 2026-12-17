import * as fs from 'fs'
import * as path from 'path'
import { check } from './check'
import {
  renderTerminal,
  renderJson,
  renderSarif,
  renderError,
  renderUnexpected,
  reportExitCode,
  requiresApproval,
} from '../report/report'
import { sanitizeForTerminal } from '../report/sanitize'
import { CheckReport } from '../engine/evaluate'
import { readEngineConfig } from '../version/config'
import { isExactPin } from '../version/pin'
import { writeApprovalFile } from './approval'
import { argProblem, parseArgs } from './args'
import { createOutput } from './output'
import { configIn, initProject, InitResult } from './scaffold'
import { quoted, runIn } from './text'
import { olderInPackageJson, toNewer, toRaise, updatePin } from './update'
import {
  PRESET_NAMES,
  PROFILE_NAMES,
  ProfileName,
  isValidPreset,
  isValidProfile,
} from './profiles'
import {
  CHANGELOG_URL,
  CHECK_COMMAND,
  CI_TEMPLATE_HINT,
  profileUrl,
} from '../templates/ci-templates'
import {
  defaultInstalledBin,
  defaultIsolatedDir,
  defaultSpawn,
  reexec,
} from './reexec'

const output = createOutput(process.stdout, process.stderr)
const { print, printError } = output

/**
 * Emit the approval signal for CI (doc 04), so a later manual-approval job
 * can gate on PLUVIAN_REQUIRES_APPROVAL. CI-agnostic:
 *  - GitLab CI (and any CI): write a dotenv file the pipeline exposes via
 *    `artifacts:reports:dotenv` (path overridable with PLUVIAN_ENV_FILE,
 *    default `pluvian.env`).
 *  - GitHub Actions: also append to $GITHUB_ENV if present.
 * No-op outside CI, so local runs never leave a stray file.
 * False if it could not be written: a later job would go by a wrong signal.
 * Either file can be where stdout leads, such as `/dev/stdout`. Then the line has
 * to come after the report, and not in the middle of it.
 */
async function emitApprovalSignal(
  report: CheckReport,
  project: string,
): Promise<boolean> {
  await output.written()
  const line = `PLUVIAN_REQUIRES_APPROVAL=${requiresApproval(report)}\n`
  const ghEnv = process.env.GITHUB_ENV
  if (ghEnv) fs.appendFileSync(ghEnv, line)
  if (!process.env.GITLAB_CI && !process.env.CI) return true
  const file = process.env.PLUVIAN_ENV_FILE ?? 'pluvian.env'
  const shown = `"${sanitizeForTerminal(file)}"`
  const written = writeApprovalFile(file, line, process.cwd(), project)
  if (!written.ok) {
    printError(
      `✗ cannot write the approval signal to ${shown}: ${sanitizeForTerminal(written.error)}\n`,
    )
  } else if (written.value === 'link replaced') {
    printError(
      `  note: ${shown} was a link. It is a file now, and nothing was written to where it led.\n`,
    )
  }
  return written.ok
}

function engineInfo(): { version: string; informationUri: string } {
  const pkg = path.join(__dirname, '..', '..', 'package.json')
  const j = JSON.parse(fs.readFileSync(pkg, 'utf8')) as {
    version: string
    homepage?: string
  }
  return {
    version: j.version,
    // homepage points at the canonical docs/repo page (package.json homepage).
    informationUri: j.homepage ?? 'https://github.com/erkos-hq/pluvian',
  }
}

/** What to add to a spec by hand, as `init` changes none that is there. */
function howToAdd(res: InitResult): string {
  const presets = res.notAdded
  const lines = [
    `    import { ${presets.join(', ')} } from '@erkos/pluvian'`,
    ``,
    `    export const spec = [`,
    ...(res.missingSpec ? [] : [`      // the rules that are there`]),
    ...presets.map((p) => `      ...${p},`),
    `    ]`,
    ``,
  ]
  const text = res.missingSpec
    ? [
        `pluvian.json names the spec ${quoted(res.spec)}, which is not there.`,
        `  Make that file, with this in it:`,
        ``,
        ...lines,
      ]
    : [
        `${quoted(res.spec)} does not name ${presets.length > 1 ? 'them' : 'it'}, and init changes no spec that is there.`,
        `  If your rules come from another file that has ${presets.length > 1 ? 'them' : 'it'}, there is nothing to do.`,
        `  If not, add this, at the end of the list:`,
        ``,
        ...lines,
        `  Why at the end: a rule without an .id() gets its name from its place in the`,
        `  list, such as rule-12, and an ignore comment uses that name.`,
      ]
  if (!res.namesCoreSecurity && !presets.includes('coreSecurity'))
    text.push(
      res.missingSpec
        ? `  Add coreSecurity too: these presets go on top of it.`
        : `  These presets go on top of coreSecurity, which that spec does not name.`,
    )
  return `✗ NOT added: ${presets.join(', ')}. ${text.join('\n')}\n`
}

function runInit(
  dir: string,
  opts: { terraform?: string; profile?: string; presets?: string[] },
): number {
  // Validate --profile / --presets before writing anything.
  if (opts.profile !== undefined && !isValidProfile(opts.profile)) {
    printError(
      `✗ unknown --profile "${sanitizeForTerminal(opts.profile)}". Valid: ${PROFILE_NAMES.join(', ')}\n`,
    )
    return 2
  }
  const badPreset = opts.presets?.find((p) => !isValidPreset(p))
  if (badPreset !== undefined) {
    printError(
      `✗ unknown --presets entry "${sanitizeForTerminal(badPreset)}". Valid: ${PRESET_NAMES.join(', ')}\n`,
    )
    return 2
  }
  // What is in pluvian.json decides which spec counts, and init changes nothing
  // in it: so no spec without reading it, and no option without an effect.
  const config = configIn(dir)
  const loaded = readEngineConfig(dir)
  if (config !== undefined && !loaded.ok) {
    printError(
      loaded.error.kind === 'ConfigNotFound'
        ? `✗ ${quoted(config)} is a link that leads nowhere, so nothing says which spec counts.\n`
        : renderError(loaded.error) + '\n',
    )
    return 2
  }
  if (config !== undefined && opts.terraform !== undefined) {
    printError(
      `✗ --terraform has no effect: ${quoted(config)} is there already, and init does not change it.\n` +
        `  Edit "terraform" in that file.\n`,
    )
    return 2
  }
  const { version } = engineInfo()
  const res = initProject(dir, version, {
    terraform: opts.terraform,
    profile: opts.profile as ProfileName | undefined,
    presets: opts.presets,
  })
  for (const c of res.created) print(`  created  ${quoted(c)}\n`)
  for (const s of res.skipped) {
    const names = s === res.spec && res.named.length > 0
    const also = names ? `, and names ${res.named.join(', ')}` : ''
    print(`  skipped  ${quoted(s)} (already exists${also})\n`)
  }
  // Its own rules cannot be looked for: say where they are.
  const ownRules =
    opts.profile !== undefined && !res.created.includes(res.spec)
      ? `  The profile "${opts.profile}" has rules of its own too: ${profileUrl(opts.profile)}\n`
      : ''
  if (res.notAdded.length > 0) {
    printError(`\n${howToAdd(res)}${ownRules}`)
    return 2
  }
  if (res.missingSpec) {
    print(
      `\nNo spec made: pluvian.json names ${quoted(res.spec)}, which is not there.\n` +
        `Make that file, or name another one in pluvian.json.\n`,
    )
    return 0
  }
  if (ownRules) print(`\n${ownRules}`)

  print(
    `\nFor editor autocomplete + type-checking of ${quoted(res.spec)}, install the\n` +
      `types locally:  npm i -D @erkos/pluvian@${version}   (and add node_modules/ to\n` +
      '.gitignore). Running `check` via npx needs no local install.\n',
  )

  if (!res.created.includes('pluvian.json')) {
    print(
      `\nThe folders to check are those that "terraform" in pluvian.json names.\n` +
        `Then ${runIn(dir, CHECK_COMMAND)}\n`,
    )
  } else if (res.detected) {
    const roots = Array.isArray(res.terraform) ? res.terraform : [res.terraform]
    const fmt = (r: (typeof roots)[number]) =>
      typeof r === 'string'
        ? quoted(r)
        : `${quoted(r.path)} (${sanitizeForTerminal(String(r.environment))})`
    const label =
      roots.length > 1
        ? `${roots.length} Terraform roots: ${roots.map(fmt).join(', ')}`
        : `existing Terraform at ${fmt(roots[0]!)}`
    print(
      `\nUsing ${label} (from pluvian.json).\n` +
        `If that's not right, edit "terraform" in pluvian.json (or re-run with --terraform <path>).\n` +
        `Then ${runIn(dir, CHECK_COMMAND)}\n`,
    )
  } else {
    print(
      `\nNext: add .tf files directly in terraform/, then ${runIn(dir, CHECK_COMMAND)}\n`,
    )
  }
  print(CI_TEMPLATE_HINT)
  return 0
}

function runUpdate(dir: string): number {
  const running = engineInfo().version
  const updated = updatePin(dir, running)
  if (!updated.ok) {
    printError(updated.error + '\n')
    return 2
  }
  const { file, from, changed } = updated.value
  const shown = quoted(file)
  const older = olderInPackageJson(dir, running)
  const local =
    older === undefined
      ? ''
      : `package.json names an older pluvian, ${older}. To raise that too, ${runIn(dir, `npm i -D @erkos/pluvian@${running}`)}\n`
  if (!changed) {
    print(
      `${shown} pins ${running} already, the version that runs now.\n` +
        `  ${toNewer(dir)}\n` +
        `  The versions: ${CHANGELOG_URL}\n` +
        local,
    )
    return 0
  }
  const old = from ? sanitizeForTerminal(from) : 'no version'
  print(
    `  updated  ${shown}: ${old} → ${running}\n\n` +
      (isExactPin(from)
        ? `Read the notes of each version after ${from}, up to ${running}, and first "Before you upgrade":\n`
        : `What is in each version:\n`) +
      `  ${CHANGELOG_URL}\n` +
      local +
      `Then ${runIn(dir, CHECK_COMMAND)}\n`,
  )
  return 0
}

const USAGE =
  'usage: pluvian check  [projectRoot] [--format json|sarif]\n' +
  '       pluvian init   [projectRoot] [--profile startup|enterprise|regulated]\n' +
  '                      [--presets coreSecurity,cisAws,...] [--terraform <path>]\n' +
  '       pluvian update [projectRoot]\n'

export async function run(argv: string[]): Promise<number> {
  const { command, root, format, terraform, profile, presets } = parseArgs(argv)

  if (command === 'init' || command === 'update') {
    if (argv.includes('--help') || argv.includes('-h')) {
      print(USAGE)
      return 0
    }
    const problem = argProblem(argv, engineInfo().version)
    if (problem !== undefined) {
      printError(`✗ ${problem}\n`)
      return 2
    }
    return command === 'update'
      ? runUpdate(root)
      : runInit(root, { terraform, profile, presets })
  }

  if (command !== 'check') {
    printError(USAGE)
    return 2
  }

  const info = engineInfo()
  const result = await check(root, info.version)
  if (!result.ok) {
    if (result.error.kind === 'VersionMismatch') {
      // pluvian.json is the source of truth for the version: hand the run to
      // the pinned engine instead of refusing (doc 03). Any reason not to —
      // opted out, offline, unknown version, non-exact pin — falls through to
      // the refusal below, with the reason underneath.
      const out = reexec(result.error.required, info.version, argv, {
        spawn: defaultSpawn,
        isolatedDir: defaultIsolatedDir,
        installedBin: defaultInstalledBin,
        env: process.env,
        // Where this engine is installed: tells an engine `npx` just fetched
        // (trusted the repo's .npmrc already) from an installed one.
        enginePath: fs.realpathSync(__dirname),
        cwd: process.cwd(),
        execPath: process.execPath,
        platform: process.platform,
        stderr: printError,
      })
      if (out.ran) return out.code
      printError(renderError(result.error) + '\n')
      const raise = toRaise(root, result.error.required, info.version)
      if (raise !== undefined) printError(`  ${raise}\n`)
      // `why` can quote the pin, which is repository content: print it inert.
      if (out.skip !== 'opted-out')
        printError(`  note: ${sanitizeForTerminal(out.why)}\n`)
      return 2
    }
    printError(renderError(result.error) + '\n')
    return 2
  }

  // SARIF and JSON are machine output: never color. SARIF writes no approval
  // signal (a CI sarif upload reads stdout); JSON and terminal runs do.
  if (format === 'sarif') {
    print(renderSarif(result.value, info) + '\n')
    return reportExitCode(result.value)
  }
  if (format === 'json') {
    print(renderJson(result.value) + '\n')
    return (await emitApprovalSignal(result.value, root))
      ? reportExitCode(result.value)
      : 2
  }
  // Color only a real terminal; honor NO_COLOR.
  const color = process.stdout.isTTY === true && !process.env.NO_COLOR
  print(renderTerminal(result.value, { color }) + '\n')
  return (await emitApprovalSignal(result.value, root))
    ? reportExitCode(result.value)
    : 2
}

// `process.exit` drops what is not written yet. Without it, a timer that the
// spec left running would keep the process from ending.
const leave = (code: number): Promise<void> =>
  output
    .finish(code)
    .catch(() => 2)
    .then((c) => process.exit(c))

// Node leaves with exit code 0 when nothing is left to wait for, also in the
// middle of a check: a parser that stopped working never answers. That must not
// read as a pass. Never reached otherwise: `leave` ends the process.
process.once('beforeExit', () => {
  process.exitCode = 2 // for Node to end with, if this is not written either
  printError(
    renderUnexpected(new Error('it stopped before it was done')) + '\n',
  )
  void leave(2)
})

void run(process.argv.slice(2))
  .catch((e) => {
    printError(renderUnexpected(e) + '\n')
    return 2
  })
  .then(leave)
