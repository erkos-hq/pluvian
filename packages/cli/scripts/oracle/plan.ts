/**
 * Reading `tofu show -json <plan>`: each managed instance the wrapper module
 * plans, with what OpenTofu does not know yet marked `UNKNOWN`.
 */
import { UNKNOWN, sentinelsIn, type Value } from './classify'

export interface Instance {
  /** The world module (`w3`): one assignment of the free inputs. */
  readonly world: string
  /** The address inside the case: without the wrapper module. */
  readonly address: string
  readonly type: string
  readonly value: Value
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** `after` with every part `after_unknown` marks replaced by `UNKNOWN`. */
export function withUnknowns(after: unknown, unknown: unknown): Value {
  if (unknown === true) return UNKNOWN
  if (Array.isArray(after))
    return after.map((v, i) =>
      withUnknowns(v, Array.isArray(unknown) ? unknown[i] : undefined),
    )
  if (isObject(after) || isObject(unknown)) {
    const a = isObject(after) ? after : {}
    const u = isObject(unknown) ? unknown : {}
    const keys = new Set([...Object.keys(a), ...Object.keys(u)])
    return Object.fromEntries(
      [...keys].map((k) => [k, withUnknowns(a[k] ?? null, u[k])]),
    )
  }
  return after ?? null
}

interface ResourceChange {
  readonly address: string
  readonly mode: string
  readonly type: string
  readonly change: { readonly after: unknown; readonly after_unknown: unknown }
}

/** `module.w3.`: the wrapper's module for one world. */
const WORLD = /^module\.(w\d+)\./

/** Every managed instance inside a world module. */
export function instancesOf(plan: unknown): Instance[] {
  const changes = isObject(plan)
    ? ((plan.resource_changes ?? []) as ResourceChange[])
    : []
  return changes.flatMap((rc) => {
    const m = WORLD.exec(rc.address)
    if (!m || rc.mode !== 'managed') return []
    return [
      {
        world: m[1] as string,
        address: rc.address.slice(m[0].length),
        type: rc.type,
        value: withUnknowns(rc.change.after, rc.change.after_unknown),
      },
    ]
  })
}

/**
 * An address with its sentinels' set left out, to pair the two runs: the
 * written parts and each sentinel's number, so no written key takes the key
 * of a sentinel and hides its instance.
 */
export function pairKey(address: string): string {
  const parts: Array<string | number> = []
  let at = 0
  for (const s of sentinelsIn(address)) {
    parts.push(address.slice(at, s.index), s.n)
    at = s.index + s.text.length
  }
  parts.push(address.slice(at))
  return JSON.stringify(parts)
}

/**
 * The values at a dotted path (`user.password`), through every element of a
 * block on the way. An unknown or missing step ends the path there.
 */
export function leaves(value: Value, path: string): Array<[string, Value]> {
  const walk = (
    v: Value,
    steps: readonly string[],
    at: string,
  ): Array<[string, Value]> => {
    if (steps.length === 0) return [[at, v]]
    if (v === UNKNOWN) return [[at, UNKNOWN]]
    if (Array.isArray(v))
      return v.flatMap((el, i) => walk(el, steps, `${at}[${i}]`))
    const [step, ...rest] = steps as [string, ...string[]]
    const next = `${at}${at ? '.' : ''}${step}`
    if (!isObject(v) || v[step] === undefined || v[step] === null)
      return [[next, null]]
    return walk(v[step], rest, next)
  }
  return walk(value, path.split('.'), '')
}
