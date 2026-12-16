import { commandOf } from '../version/pin'
import { isValidPreset } from './profiles'
import { quoted } from './text'

/** The output format for `pluvian check`. `sarif` emits the SARIF 2.1.0
 *  interchange format for CI security dashboards (GitHub Code Scanning,
 *  GitLab security report artifacts, Azure DevOps, VS Code). */
export type Format = 'terminal' | 'json' | 'sarif'

export interface Args {
  readonly command?: string
  readonly root: string
  readonly format: Format
  readonly terraform?: string
  readonly profile?: string
  readonly presets?: string[]
}

const listOf = (value: string): string[] =>
  value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

export function parseArgs(argv: readonly string[]): Args {
  const [command, ...rest] = argv
  let root = '.'
  let format: Format = 'terminal'
  let terraform: string | undefined
  let profile: string | undefined
  let presets: string[] | undefined
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--format') {
      const v = rest[i + 1]
      format = v === 'json' ? 'json' : v === 'sarif' ? 'sarif' : 'terminal'
      i++
    } else if (a === '--format=json') {
      format = 'json'
    } else if (a === '--format=sarif') {
      format = 'sarif'
    } else if (a === '--terraform') {
      terraform = rest[i + 1]
      i++
    } else if (a?.startsWith('--terraform=')) {
      terraform = a.slice('--terraform='.length)
    } else if (a === '--profile') {
      profile = rest[i + 1]
      i++
    } else if (a?.startsWith('--profile=')) {
      profile = a.slice('--profile='.length)
    } else if (a === '--presets') {
      presets = listOf(rest[i + 1] ?? '')
      i++
    } else if (a?.startsWith('--presets=')) {
      presets = listOf(a.slice('--presets='.length))
    } else if (a && !a.startsWith('--')) {
      root = a
    }
  }
  return { command, root, format, terraform, profile, presets }
}

/** The options of the commands that write files. Each takes a value. */
const OPTIONS: Readonly<Record<string, readonly string[]>> = {
  init: ['--profile', '--presets', '--terraform'],
  update: [],
}

/**
 * What is wrong with the arguments of `init` or `update`, if anything. They write
 * files, so what they do not know is an error: `init --preset soc2` would make a
 * project in a folder named `soc2`. (`check` still leaves out what it does not
 * know, as a build may have such an option.)
 */
export function argProblem(
  argv: readonly string[],
  running: string,
): string | undefined {
  const [command = '', ...rest] = argv
  const options = OPTIONS[command] ?? []
  const given = new Set<string>()
  const folders: string[] = []
  let presets: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? ''
    // As of `update "$DIR"` without a DIR.
    if (arg === '') return 'the name of the folder is empty'
    if (!arg.startsWith('-')) {
      folders.push(arg)
      continue
    }
    const equals = arg.indexOf('=')
    const name = equals < 0 ? arg : arg.slice(0, equals)
    const value = equals < 0 ? (rest[++i] ?? '') : arg.slice(equals + 1)
    if (command === 'update' && name === '--presets') {
      const asked = listOf(value)
      const known = asked.length > 0 && asked.every(isValidPreset)
      const names = known ? asked.join(',') : '<names>'
      return (
        'update raises the version, and adds no presets. ' +
        `For those, run in the project's folder: ${commandOf(running, `init --presets ${names}`)}`
      )
    }
    if (!options.includes(name))
      return (
        `${command} has no option ${quoted(name)}` +
        (options.length > 0 ? `. It has ${options.join(', ')}` : '')
      )
    if (given.has(name)) return `${name} is given twice`
    given.add(name)
    if (value.startsWith('--') || listOf(value).length === 0)
      return `${name} needs a value`
    if (name === '--presets') presets = value
  }
  // As of `--presets coreSecurity, cisAws`: the shell makes two arguments of it.
  const isPreset = (folder: string): boolean =>
    folder.startsWith(',') || isValidPreset(folder)
  if (
    presets !== undefined &&
    folders.length > 0 &&
    (presets.endsWith(',') || folders.some(isPreset))
  )
    return 'the presets go in one list without a space, as in --presets coreSecurity,cisAws'
  if (folders.length > 1) return `${command} takes one folder`
  return undefined
}
