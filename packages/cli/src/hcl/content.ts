/**
 * What is in the blocks of a resource, as they are nested. A block can be there
 * more than once, and one that a `dynamic` block makes may not be there: a rule
 * is asked of each of them (`engine/each-block.ts`). `attributes` and `lists` of a
 * resource do not say which value is of which block.
 */
import type {
  ArgumentValue,
  ListInfo,
  NestedBlock,
  NormalizedResource,
  NormalizedValue,
} from './model'

type About = Pick<NestedBlock, 'made' | 'maybe' | 'unread'>

/** The content of a block, or of a resource, that is being read. */
export class Content implements NestedBlock {
  readonly values = new Map<string, ArgumentValue>()
  readonly blocks = new Map<string, Content[]>()
  readonly made: NestedBlock['made']
  readonly maybe: NestedBlock['maybe']
  readonly unread: NestedBlock['unread']
  constructor({ made, maybe, unread }: About = {}) {
    this.made = made
    this.maybe = maybe
    this.unread = unread
  }

  /** Adds a block, and gives it back to be filled. */
  add(name: string, about: About = {}): Content {
    const block = new Content(about)
    const had = this.blocks.get(name)
    if (had) had.push(block)
    else this.blocks.set(name, [block])
    return block
  }

  /** Whether each block in it is there, and once. */
  get isPlain(): boolean {
    return [...this.blocks.values()].every(
      ([only, ...more]) =>
        more.length === 0 && only !== undefined && !only.maybe && only.isPlain,
    )
  }
}

/** The values of an argument: one, or each item of a list. */
export const valuesOf = (
  value: ArgumentValue | undefined,
): readonly NormalizedValue[] =>
  value?.kind === 'resolved' ? value.items : value ? [value] : []

/**
 * The values of each path, in the order that they are found in. One that is there
 * once is as it is read, an attribute or a list. All values of a path that more
 * than one block has are the items of one list.
 */
export class Found {
  private readonly of = new Map<string, ArgumentValue[]>()

  has(path: string): boolean {
    return this.of.has(path)
  }

  add(path: string, value: ArgumentValue): void {
    const had = this.of.get(path)
    if (had) had.push(value)
    else this.of.set(path, [value])
  }

  flat(): Required<Pick<NormalizedResource, 'attributes' | 'lists'>> {
    const attributes: [string, NormalizedValue][] = []
    const lists: [string, ListInfo][] = []
    for (const [path, values] of this.of) {
      const [only, ...more] = values
      if (more.length > 0)
        lists.push([
          path,
          { kind: 'resolved', items: values.flatMap(valuesOf) },
        ])
      else if (only?.kind === 'resolved') lists.push([path, only])
      else if (only) attributes.push([path, only])
    }
    // fromEntries defines own properties: a `__proto__` key stays a key.
    return {
      attributes: Object.fromEntries(attributes),
      lists: Object.fromEntries(lists),
    }
  }
}
