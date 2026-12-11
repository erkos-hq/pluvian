/**
 * The `.tfvars` files that Terraform loads by itself for a root, and the values
 * they give its variables, in place of the defaults.
 *
 * What is given on the command line or in the environment (`-var`, `-var-file`,
 * `TF_VAR_*`) is not in the project: pluvian does not know it.
 */
import * as fs from 'fs'
import * as path from 'path'
import { parse as hcl2json } from '@cdktf/hcl2json'
import type { Hcl2JsonRoot, Scope } from './normalize'
import { toBool, toNumber } from './scalar'
import { readVarsJson } from './tf-json'
import { RESERVED_UNKNOWN_VARIABLE } from './unwritten'

/** The files of `dir`, in Terraform's order: a later one wins. */
export function findVarFiles(dir: string): string[] {
  const names = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => e.name)
  const always = ['terraform.tfvars', 'terraform.tfvars.json'].filter((name) =>
    names.includes(name),
  )
  const auto = names
    .filter((name) => /\.auto\.tfvars(?:\.json)?$/.test(name))
    // By the bytes of the name. `sort` alone has another order for some.
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  return [...always, ...auto].map((name) => path.join(dir, name))
}

const isMissing = (e: unknown): boolean =>
  (e as NodeJS.ErrnoException).code === 'ENOENT'

/** The values in one file. Throws if it cannot be read or parsed. */
export async function readVarFile(
  file: string,
): Promise<Record<string, unknown>> {
  const name = path.basename(file)
  // Node gives this character for each byte of a name that is no text. Another
  // file can have the same name then, and this one would not be read.
  if (name.includes('\ufffd'))
    throw new Error('The name of this file has a character that is not valid.')
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    // A link that leads nowhere has none: what it is for is often not committed.
    if (isMissing(e) && fs.lstatSync(file).isSymbolicLink()) return {}
    throw e
  }
  return name.endsWith('.json')
    ? readVarsJson(name, text)
    : await hcl2json(name, text)
}

/**
 * A value as one of the variable's type, where that is a simple one: Terraform
 * converts it, and compares it as such. What it would refuse stays as it is.
 */
function converted(value: unknown, type: unknown): unknown {
  const to = String(type).replace(/^\$\{|\}$/g, '')
  if (to === 'number') return toNumber(value)
  if (to === 'bool') return toBool(value)
  const isPlain = typeof value === 'number' || typeof value === 'boolean'
  return to === 'string' && isPlain ? String(value) : value
}

/**
 * Puts the values in the root's scope, for the variables that it declares. Says
 * whether there are any.
 */
export function bindVarFiles(
  scope: Scope,
  roots: readonly Hcl2JsonRoot[],
  values: ReadonlyMap<string, unknown>,
): boolean {
  let any = false
  const declared = new Map(
    roots.flatMap((root) => Object.entries(root.variable ?? {})),
  )
  for (const [name, value] of values) {
    const blocks = declared.get(name)
    if (!blocks || name === RESERVED_UNKNOWN_VARIABLE) continue
    const { type, nullable } = (blocks[0] ?? {}) as Record<string, unknown>
    // Terraform takes the default then.
    if (value === null && nullable === false) continue
    scope.set(`var.${name}`, converted(value, type))
    any = true
  }
  return any
}
