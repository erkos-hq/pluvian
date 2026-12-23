/**
 * What a condition says of an argument in a nested block, where the block can be
 * there more than once, or may not be there.
 *
 * It holds if it holds in each block: one is enough to break it. A block that
 * leaves the argument out is one without it, and so is the resource if there is no
 * block. Of a block that may not be there, both cases are judged, with it and
 * without it. If they differ, nobody can know.
 */
import type {
  ArgumentValue,
  NestedBlock,
  NormalizedResource,
} from '../hcl/model'
import { joinReasons } from '../hcl/why-unknown'
import type { ConditionOutcome, NotKnown } from './outcome'
import type { MaybeBlock } from './reasons'

/** What a condition says of one value of the argument, or where it is left out. */
export type OfValue = (value: ArgumentValue | undefined) => ConditionOutcome

/** What a condition says of an argument in all blocks that can have it, with the block
 *  that breaks it, if that is one of several. */
export function inEachBlock(
  r: NormalizedResource,
  attr: string,
  asks: OfValue,
): ConditionOutcome {
  const ofValue = orLeftOut(attr, asks)
  if (!r.nested) {
    const list = r.lists?.[attr]
    return ofValue(
      r.attributes[attr] ?? (list?.kind === 'resolved' ? list : undefined),
    )
  }
  const { outcome, leftOut, where = [] } = judge(r.nested, attr, 0, ofValue)
  return outcome.kind === 'violation' && where.length > 0
    ? {
        kind: 'violation',
        detail: `${outcome.detail} (${leftOut ? 'left out ' : ''}in ${where.join(' in ')})`,
      }
    : outcome
}

interface Judged {
  readonly outcome: ConditionOutcome
  /** Of a violation: the argument, or a block round it, is not there. */
  readonly leftOut?: boolean
  /** Of a violation: which of several blocks it is in, the innermost first. */
  readonly where?: readonly string[]
}

/** The answer for the part of `path` from `start` on, in one block. */
function judge(
  { values, blocks, unread }: Omit<NestedBlock, 'made' | 'maybe'>,
  path: string,
  start: number,
  ofValue: OfValue,
): Judged {
  if (unread) return { outcome: ofValue(unread) }
  const end = path.indexOf('.', start)
  if (end < 0) {
    const value = values.get(path.slice(start))
    return { outcome: ofValue(value), leftOut: value === undefined }
  }
  const all = blocks.get(path.slice(start, end)) ?? []
  const judged = all.map((b) => judge(b, path, end + 1, ofValue))

  const bad = judged.findIndex((j, i) => !all[i]?.maybe && isBroken(j))
  if (bad >= 0) {
    const { where = [], ...found } = judged[bad]!
    const here = whichOf(all, bad, path.slice(0, end))
    return { ...found, where: here === undefined ? where : [...where, here] }
  }
  const certain = judged.filter((_, i) => !all[i]?.maybe)
  const doubt = certain.find((j) => j.outcome.kind === 'cannotEvaluate')
  if (doubt) return doubt

  // What holds without the blocks that may not be there: `certain` ones all pass.
  const without = certain[0] ?? { outcome: ofValue(undefined), leftOut: true }
  const others = all.filter(
    (_, i) => judged[i]?.outcome.kind !== without.outcome.kind,
  )
  return others.length === 0
    ? without
    : {
        outcome: mayNotBeThere(
          others.map((b) => ({
            path: path.slice(0, end),
            because: b.maybe?.because,
          })),
        ),
      }
}

/** Of a value that may be left out, both cases count too. */
const orLeftOut =
  (attr: string, ofValue: OfValue): OfValue =>
  (value) => {
    const outcome = ofValue(value)
    return value?.kind !== 'unresolved' ||
      !value.mayBeLeftOut ||
      outcome.kind === 'cannotEvaluate' ||
      outcome.kind === ofValue(undefined).kind
      ? outcome
      : {
          kind: 'cannotEvaluate',
          reason: `${attr} is an unresolved reference`,
          detail: value.because,
        }
  }

const isBroken = ({ outcome }: Judged): boolean => outcome.kind === 'violation'

/** With these blocks, a condition says another thing than without them. */
export const mayNotBeThere = (blocks: readonly MaybeBlock[]): NotKnown => ({
  kind: 'cannotEvaluate',
  reason: `${blocks[0]?.path} block is a dynamic block with an unresolvable for_each — presence unknown`,
  detail: joinReasons(blocks.map((b) => b.because)),
})

/** Which one of several blocks of a name it is, in words. The written ones and those
 *  of `dynamic` blocks are counted by themselves: which comes first is not kept. */
function whichOf(
  all: readonly NestedBlock[],
  at: number,
  name: string,
): string | undefined {
  if (all.length === 1) return undefined
  const it = all[at]!
  const alike = all.filter((b) => b.made === it.made && !b.maybe)
  const isMixed = all.some((b) => b.made !== it.made)
  const kind = !isMixed ? name : `${it.made ? 'dynamic' : 'written'} ${name}`
  return alike.length > 1
    ? `the ${ordinal(alike.indexOf(it) + 1)} of ${alike.length} ${kind} blocks`
    : isMixed
      ? `the ${kind} block`
      : `one of the ${name} blocks`
}

const ENDINGS = new Map([
  ['one', 'st'],
  ['two', 'nd'],
  ['few', 'rd'],
])
const ORDINAL = new Intl.PluralRules('en', { type: 'ordinal' })
const ordinal = (n: number): string =>
  `${n}${ENDINGS.get(ORDINAL.select(n)) ?? 'th'}`
