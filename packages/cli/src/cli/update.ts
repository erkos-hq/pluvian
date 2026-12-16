import * as fs from 'fs'
import * as path from 'path'
import { renderError } from '../report/report'
import { sanitizeForTerminal } from '../report/sanitize'
import { Result, err, ok } from '../result/result'
import { isFile } from '../spec/imports'
import { readEngineConfig } from '../version/config'
import { commandOf, pinStatus } from '../version/pin'
import { quoted, runIn } from './text'

/** A string (written so that it cannot backtrack), or a character of the layout. */
const TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:,]/g

/**
 * The text of a `pluvian.json` with another version, and nothing else changed: it
 * is a file that people write, so it is not written again from its values. `text`
 * has to be a JSON object with something in it.
 */
export function withVersion(text: string, version: string): string {
  const value = JSON.stringify(version)
  let depth = 0
  let key: unknown
  let at: { start: number; end: number } | undefined
  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    if (token === '{' || token === '[') depth++
    else if (token === '}' || token === ']') depth--
    if (depth !== 1) continue
    if (token === ',') key = undefined
    else if (!token.startsWith('"')) continue
    else if (key === undefined) key = JSON.parse(token)
    // With the same key twice, the last one counts: so no stop here.
    else if (key === 'version') at = { start: index, end: index + token.length }
  }
  if (at !== undefined)
    return text.slice(0, at.start) + value + text.slice(at.end)
  const first = text.indexOf('{') + 1
  const space = /^\s*/.exec(text.slice(first))?.[0] ?? ''
  return `${text.slice(0, first)}${space}"version": ${value},${text.slice(first)}`
}

export interface PinUpdate {
  /** The `pluvian.json`, named from where the command runs. */
  readonly file: string
  readonly from: string | undefined
  readonly changed: boolean
}

/** The version to raise to is a decision of people, so it is not looked up. */
export const toNewer = (dir: string): string =>
  `For a newer version x.y.z, ${runIn(dir, commandOf('x.y.z', 'update'))}`

/** What to do about a pin that is older than the version that runs, or no version. */
export function toRaise(
  dir: string,
  pinned: string,
  running: string,
): string | undefined {
  const status = pinStatus(pinned, running)
  if (status !== 'older' && status !== 'not exact') return undefined
  const what = status === 'older' ? 'To raise the pin' : 'To write one'
  return `${what}, ${runIn(dir, commandOf(running, 'update'))}`
}

/**
 * Write the version that runs as the pin of the project in `dir`. It looks for no
 * newer one, never lowers a pin, and writes through no link in the project, which
 * does not choose a file elsewhere (`dir` itself may be a link). The error is the
 * text to print.
 */
export function updatePin(
  dir: string,
  running: string,
): Result<PinUpdate, string> {
  const loaded = readEngineConfig(dir)
  if (!loaded.ok)
    return err(
      renderError(loaded.error) +
        (loaded.error.kind === 'ConfigNotFound'
          ? `\n  If the project is in another folder, run update there.` +
            `\n  To start a new one, run in its folder: ${commandOf(running, 'init')}`
          : ''),
    )
  const target = path.join(loaded.value.baseDir, 'pluvian.json')
  const file = path.normalize(target)
  const shown = quoted(file)
  const from = loaded.value.config.version
  const status = from === undefined ? 'not exact' : pinStatus(from, running)
  if (status === 'same') return ok({ file, from, changed: false })
  if (status === 'newer')
    return err(
      `✗ ${shown} pins ${from}, which is newer than this pluvian (${running}), and update never lowers a pin.\n` +
        `  ${toNewer(dir)}\n` +
        `  To go back to an older one, edit "version" in ${shown}.`,
    )
  try {
    const real = fs.realpathSync(target)
    if (real !== path.join(fs.realpathSync(dir), path.relative(dir, target)))
      return err(
        `✗ ${shown} leads to ${quoted(real)} by a link, and update writes through none.\n` +
          `  Edit "version" in that file.`,
      )
    const bytes = fs.readFileSync(target)
    const text = bytes.toString()
    if (!Buffer.from(text).equals(bytes))
      return err(
        `✗ ${shown} is not all UTF-8, so update cannot leave the rest of it as it is.\n` +
          `  Edit "version" in that file.`,
      )
    fs.writeFileSync(target, withVersion(text, running))
  } catch (e) {
    return err(
      `✗ cannot write ${shown}: ${sanitizeForTerminal(e instanceof Error ? e.message : String(e))}`,
    )
  }
  return ok({ file, from, changed: true })
}

/**
 * The version of pluvian that `package.json` names, if it is older than the one
 * that runs: 2.5.8 for `^2.5.8`. Of another range, such as `>=2.0.0` or
 * `workspace:*`, nobody can tell from here what it gives.
 */
export function olderInPackageJson(
  dir: string,
  running: string,
): string | undefined {
  const file = path.join(dir, 'package.json')
  if (!isFile(file)) return undefined
  try {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
      string,
      Record<string, unknown> | null
    > | null
    return ['dependencies', 'devDependencies']
      .map((group) => pkg?.[group]?.['@erkos/pluvian'])
      .map((range) => String(range).replace(/^[\^~=v]{1,2}/, ''))
      .find((version) => pinStatus(version, running) === 'older')
  } catch {
    return undefined
  }
}
