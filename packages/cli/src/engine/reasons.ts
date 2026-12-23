import type { Unresolved } from '../hcl/model'

/** Why a finding could not be evaluated, in words for its detail: which values are
 *  not known, and why. */

/** A value of which nothing is known. */
export const NOT_KNOWN: Unresolved = {
  kind: 'unresolved',
  expr: '${var.unknown}',
}

/** How many values that are not known a finding names. */
const MOST_REASONS = 5

/** The first few of them, each once: one more than are named, if there is one. */
export function firstOf(reasons: Iterable<string>): readonly string[] {
  const first = new Set<string>()
  for (const reason of reasons) {
    first.add(reason)
    if (first.size > MOST_REASONS) break
  }
  return [...first]
}

/** Adds one to those that `firstOf` would give: a set that does not grow. */
export function addTo(first: Set<string>, reason: string): void {
  if (first.size <= MOST_REASONS) first.add(reason)
}

/** Several of them as one text. */
export function inWords(reasons: Iterable<string>): string {
  const first = firstOf(reasons)
  const named = first.slice(0, MOST_REASONS).join('; ')
  return first.length > MOST_REASONS ? `${named}; and more` : named
}

export const lastPart = (via: string): string =>
  via.slice(via.lastIndexOf('.') + 1)

/** Why a value of a resource is not known, with the name of the attribute. The name
 *  of a key in a file is free text, so not one that no attribute has. */
export function reasonOf(
  address: string,
  via: string,
  value: Unresolved,
): string {
  const attr = /^[\w.-]+$/.test(via) ? via : lastPart(via)
  const of = `${attr} of ${address}`
  return value.because ? `${of}: ${value.because}` : `${of} is not known`
}

/** A block that may not be there, by its path, with why that is not known. */
export interface MaybeBlock {
  readonly path: string
  readonly because?: string
}

/** Why what a block of a resource says may not be so: the block may not be there. */
export const whetherThere = (
  address: string,
  { path, because }: MaybeBlock,
): string =>
  `whether ${address} has this ${path} block is not known${because ? `: ${because}` : ''}`
