import { valuesOf } from '../hcl/content'
import type {
  BlockContent,
  ListInfo,
  NestedBlock,
  NormalizedResource,
  NormalizedValue,
} from '../hcl/model'
import { NOT_KNOWN, type MaybeBlock } from './reasons'

type Values = Pick<NormalizedResource, 'attributes' | 'lists'>

/** A value that a resource has for an attribute. */
export interface Held {
  readonly via: string
  readonly value: NormalizedValue
  /** The outermost block round it that may not be there, if there is one. */
  readonly maybe?: MaybeBlock
}

/** The items of a list. One of which nothing is known has one that is not known. */
const itemsOf = (list: ListInfo | undefined): readonly NormalizedValue[] =>
  list?.kind === 'unresolved' ? [NOT_KNOWN] : (list?.items ?? [])

/** Those of all attributes. Real Terraform routes multi-value refs through lists
 *  (vpc_security_group_ids, network_interface_ids). */
export function* attributeValues(
  r: Values,
): Generator<[via: string, value: NormalizedValue]> {
  yield* Object.entries(r.attributes)
  for (const [via, list] of Object.entries(r.lists ?? {}))
    for (const item of itemsOf(list)) yield [via, item]
}

/** The same, each with the block round it that may not be there. */
export function* heldBy(r: NormalizedResource): Generator<Held> {
  if (r.nested) yield* heldIn(r.nested, '')
  else for (const [via, value] of attributeValues(r)) yield { via, value }
}

type Block = Omit<NestedBlock, 'made' | 'maybe'>

function* heldIn(
  { values, blocks, unread }: Block,
  path: string,
  maybe?: MaybeBlock,
): Generator<Held> {
  if (unread) yield { via: path, value: unread, maybe }
  const at = (name: string) => (path ? `${path}.${name}` : name)
  for (const [name, value] of values)
    for (const item of valuesOf(value))
      yield { via: at(name), value: item, maybe }
  for (const [name, all] of blocks)
    for (const block of all)
      yield* heldIn(block, at(name), maybe ?? maybeOf(block, at(name)))
}

const maybeOf = (
  { maybe }: NestedBlock,
  path: string,
): MaybeBlock | undefined => maybe && { path, because: maybe.because }

/** A block of a path, with the outermost one round it, or itself, that may not be
 *  there. One of which nothing is known stands for each that can be in it. */
interface BlockAt {
  readonly block: Block
  readonly maybe?: MaybeBlock
}

export const blocksAt = (r: BlockContent, path: string): readonly BlockAt[] =>
  (path ? path.split('.') : []).reduce<readonly BlockAt[]>(
    (all, name, at, steps) =>
      all.flatMap((round) =>
        round.block.unread
          ? [round]
          : (round.block.blocks.get(name) ?? []).map((block) => ({
              block,
              maybe:
                round.maybe ?? maybeOf(block, steps.slice(0, at + 1).join('.')),
            })),
      ),
    [{ block: r }],
  )

/** The values of an attribute: one, or each item of a list, in each block that has it. */
export function valuesAt(r: NormalizedResource, via: string): readonly Held[] {
  if (!r.nested)
    return [...valuesOf(r.attributes[via]), ...itemsOf(r.lists?.[via])].map(
      (value) => ({ via, value }),
    )
  const end = via.lastIndexOf('.')
  return blocksAt(r.nested, via.slice(0, Math.max(end, 0))).flatMap(
    ({ block, maybe }) =>
      valuesOf(block.unread ?? block.values.get(via.slice(end + 1))).map(
        (value) => ({ via, value, maybe }),
      ),
  )
}
