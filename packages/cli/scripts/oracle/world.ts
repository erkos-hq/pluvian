/**
 * The worlds of a case: one assignment of the root variables that have no
 * value. In Terraform such a variable is never unknown: the user gives it, and
 * the type of what they give can decide the verdict (`var.b ? 22 : var.x`
 * unifies to "22" when x is text, and stays 22 when it is a number). So the
 * oracle tries the types and values that matter, each world a module block
 * calling the case's root. A world OpenTofu refuses is left out of the label
 * (and, unless the refusal holds whatever is given, so is a P).
 */
import { sentinel } from './classify'
import type { RootVariable } from './schema'

/** HCL expressions: an unknown value of no type, of text, of a number. */
export const UNKNOWN_ANY = 'jsondecode(terraform_data.pluvian_string.output)'
export const UNKNOWN_STRING = 'terraform_data.pluvian_string.output'
export const UNKNOWN_NUMBER = 'terraform_data.pluvian_number.output'

/** The values one variable takes, as HCL expressions. */
export interface Domain {
  readonly name: string
  readonly values: readonly string[]
}

const BOOLS = ['true', 'false'] as const
const untyped = (v: RootVariable) => v.type === undefined || v.type === 'any'

/** The unknown run: what the value rules are judged in. */
export function valueDomains(vars: readonly RootVariable[]): Domain[] {
  return vars
    .filter((v) => v.free)
    .map((v) => ({
      name: v.name,
      values: untyped(v)
        ? [UNKNOWN_STRING, UNKNOWN_NUMBER, ...BOOLS]
        : v.type === 'bool'
          ? [...BOOLS]
          : [UNKNOWN_ANY],
    }))
}

/** How a sentinel run gives an untyped variable: text, both bools, or unknown. */
export type LiteralKind = 'text' | 'bool' | 'any'

/**
 * A sentinel run. Text gets its sentinel, so where it ends up shows. A bool
 * given from outside reads as written text (`"true"`), so an untyped variable
 * is a bool only where it must be (`kinds`); `any` is unknown of no type.
 */
export function literalDomains(
  vars: readonly RootVariable[],
  kinds: ReadonlyMap<string, LiteralKind>,
  set: 1 | 2,
  numbers: ReadonlyMap<string, number>,
): Domain[] {
  return vars
    .filter((v) => v.free)
    .map((v) => {
      const kind =
        v.type === 'bool'
          ? 'bool'
          : v.type === 'string'
            ? 'text'
            : untyped(v)
              ? (kinds.get(v.name) ?? 'text')
              : 'any'
      return {
        name: v.name,
        values:
          kind === 'bool'
            ? [...BOOLS]
            : kind === 'text'
              ? [JSON.stringify(sentinel(set, numbers.get(v.name) ?? 0))]
              : [UNKNOWN_ANY],
      }
    })
}

/**
 * The kinds to try, in order: a condition the case reads is a bool, the rest
 * text; then one untyped variable changed at a time; then all unknown.
 */
export function kindAttempts(
  vars: readonly RootVariable[],
  conditions: ReadonlySet<string>,
): Map<string, LiteralKind>[] {
  const names = vars.filter((v) => v.free && untyped(v)).map((v) => v.name)
  if (names.length === 0) return [new Map()]
  const base = new Map<string, LiteralKind>(
    names.map((n) => [n, conditions.has(n) ? 'bool' : 'text']),
  )
  const changed = (n: string, k: LiteralKind) => new Map(base).set(n, k)
  const attempts = [base]
  for (const n of names)
    if (base.get(n) === 'text') attempts.push(changed(n, 'bool'))
  for (const n of names)
    if (base.get(n) === 'bool') attempts.push(changed(n, 'text'))
  for (const n of names) attempts.push(changed(n, 'any'))
  if (names.length > 1)
    attempts.push(new Map(names.map((n) => [n, 'any' as const])))
  return attempts
}

/** The variables an expression uses as a condition or a boolean operand. */
export function conditionVars(texts: Iterable<string>): Set<string> {
  const found = new Set<string>()
  const patterns = [
    /var\.([A-Za-z_][\w-]*)\}?"?\s*\?/g,
    // hcl2json writes a conditional inside a template as a directive.
    /%\{~?\s*if\s+!?\s*var\.([A-Za-z_][\w-]*)/g,
    /!\s*var\.([A-Za-z_][\w-]*)/g,
    /var\.([A-Za-z_][\w-]*)\s*(?:&&|\|\|)/g,
    /(?:&&|\|\|)\s*var\.([A-Za-z_][\w-]*)/g,
  ]
  for (const text of texts)
    for (const p of patterns)
      for (const m of text.matchAll(p)) if (m[1]) found.add(m[1])
  return found
}

/** More worlds than this, and the case is not labelled. */
export const MAX_WORLDS = 64

export type World = Record<string, string>

/** Every combination of the domains. */
export function worldsOf(domains: readonly Domain[]): World[] | undefined {
  let worlds: World[] = [{}]
  for (const { name, values } of domains) {
    worlds = worlds.flatMap((w) => values.map((x) => ({ ...w, [name]: x })))
    if (worlds.length > MAX_WORLDS) return undefined
  }
  return worlds
}

/** A name the case declared: an HCL identifier. */
const ident = (name: string): string => {
  if (!/^[A-Za-z_][\w-]*$/.test(name))
    throw new Error(`refusing identifier: ${name}`)
  return name
}

/**
 * The wrapper: the unknown values' source, then one module per world, named
 * `w<index>` unless `names` says otherwise (one world planned alone keeps its
 * name).
 */
export function wrapper(
  root: string,
  worlds: readonly World[],
  names: readonly string[] = worlds.map((_, i) => `w${i}`),
): string {
  const modules = worlds.map(
    (w, i) =>
      `module "${ident(names[i] ?? `w${i}`)}" {\n  source = "./case/${ident(root)}"\n${Object.entries(
        w,
      )
        .map(([n, x]) => `  ${ident(n)} = ${x}\n`)
        .join('')}}\n`,
  )
  return [
    `resource "terraform_data" "pluvian_string" {\n  input = "x"\n}\n`,
    `resource "terraform_data" "pluvian_number" {\n  input = 0\n}\n`,
    ...modules,
  ].join('\n')
}

export interface Override {
  readonly type: string
  readonly name: string
  readonly attr: string
  /** The sentinel's number. */
  readonly n: number
  /** How the resource repeats, if it does. */
  readonly each?: 'count' | 'for_each'
}

/** What tells one instance of a repeated resource from another. */
const INSTANCE = { count: '${count.index}', for_each: '${each.key}' } as const

/**
 * An override file setting each computed attribute to its sentinel. With
 * `perInstance`, each instance of a repeated resource gets its own (the
 * association run, where a child names one instance); without, all share it.
 */
export function overrideHcl(
  overrides: readonly Override[],
  set: 1 | 2,
  perInstance = false,
): string {
  const byResource = new Map<string, Override[]>()
  for (const o of overrides) {
    const key = `${ident(o.type)}\0${ident(o.name)}`
    byResource.set(key, [...(byResource.get(key) ?? []), o])
  }
  return [...byResource.values()]
    .map((os) => {
      const [{ type, name }] = os as [Override]
      const lines = os
        .map((o) => {
          const own = perInstance && o.each ? `/${INSTANCE[o.each]}` : ''
          // A sentinel is digits in brackets, and `own` an interpolation
          // OpenTofu must read: neither is quoted.
          return `  ${ident(o.attr)} = "${sentinel(set, o.n)}${own}"\n`
        })
        .join('')
      return `resource "${type}" "${name}" {\n${lines}}\n`
    })
    .join('\n')
}

/** A comparison (not the `=>` of a `for`), or a function whose result depends on a value. */
const BRANCH =
  /==|!=|<=|>=|(?<![=<>-])[<>](?![=<>])|\b(?:coalesce|coalescelist|try|can|lookup|contains|length|startswith|endswith|strcontains|compact|one|index|replace|regex|regexall|alltrue|anytrue|matchkeys)\s*\(/

/**
 * Whether the case looks at a value it is given, not only passes it along. A
 * sentinel is one text of many: where the case compares a text, or asks
 * whether it is empty, another text could take another branch.
 */
export function branchesOnValue(texts: Iterable<string>): boolean {
  for (const t of texts) if (BRANCH.test(t)) return true
  return false
}

/**
 * Refusals Terraform makes whatever a user gives: a P may leave such a world
 * out. Not one that comes from a value or a kind the oracle chose for an
 * untyped variable (`Unsupported attribute` on a text an object would not
 * give, `Inconsistent conditional result types` from its bool), nor from its
 * own schema (`Unsupported argument`).
 */
const ANY_VALUE = [
  'Missing required argument',
  'Reference to undeclared ',
  'each.value cannot be used in this context',
]

/** Whether every diagnostic of a refusal is one that holds for any value. */
export function holdsForAnyValue(error: string): boolean {
  return error
    .split(' | ')
    .every((d) => ANY_VALUE.some((summary) => d.startsWith(summary)))
}
