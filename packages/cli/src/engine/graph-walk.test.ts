import { describe, expect, it } from 'vitest'
import { Edges, pathToStart, walk, type Edge } from './graph-walk'

const edge = (from: string, to: string, choice?: object): Edge => ({
  from,
  to,
  via: `${from} to ${to}`,
  edgeType: 'routing',
  choice,
})

describe('the way that a walk went', () => {
  it('ends at a start, also where only two ways together let it go on', () => {
    const [x, y, z] = [{ x: 1 }, { y: 1 }, { z: 1 }]
    const edges = new Edges()
    // It comes to `n` from `a` by `x`, and from `b` by `y`. Then it goes back to
    // `a` by `y`, which each of the two rules out: the one by where it is from, the
    // other by its value. What they have in common rules out nothing.
    for (const e of [
      edge('start', 'a', z),
      edge('a', 'n', x),
      edge('start', 'c'),
      edge('c', 'b'),
      edge('b', 'n', y),
      edge('n', 'a', y),
      edge('a', 'end', z),
    ])
      edges.add(e)
    const went = walk(
      new Map([['start', undefined]]),
      [edges],
      'both',
      () => true,
    )
    expect(pathToStart(went, 'end').map((e) => e.via)).toEqual([
      'a to end',
      'n to a',
      'b to n',
      'c to b',
      'start to c',
    ])
  })
})
