import { describe, expect, it } from 'vitest'
import { UNKNOWN, sentinel } from '../../scripts/oracle/classify'
import {
  instancesOf,
  leaves,
  pairKey,
  withUnknowns,
} from '../../scripts/oracle/plan'

const change = (after: unknown, afterUnknown: unknown = {}) => ({
  actions: ['create'],
  after,
  after_unknown: afterUnknown,
})

describe('withUnknowns', () => {
  it('marks what after_unknown says is unknown, at any depth', () => {
    expect(
      withUnknowns(
        { a: 'x', b: null, c: [{ d: null }], e: null },
        { b: true, c: [{ d: true }], e: false },
      ),
    ).toEqual({ a: 'x', b: UNKNOWN, c: [{ d: UNKNOWN }], e: null })
  })

  it('reads an attribute that only after_unknown names', () => {
    expect(withUnknowns({}, { id: true })).toEqual({ id: UNKNOWN })
  })
})

describe('instancesOf', () => {
  const plan = {
    resource_changes: [
      {
        address: 'module.w0.module.a["k"].aws_db_instance.x',
        mode: 'managed',
        type: 'aws_db_instance',
        change: change({ password: 'S3cret' }),
      },
      {
        address: 'module.w1.aws_db_instance.y[0]',
        mode: 'managed',
        type: 'aws_db_instance',
        change: change({ password: null }, { password: true }),
      },
      {
        address: 'module.w0.data.aws_x.d',
        mode: 'data',
        type: 'aws_x',
        change: change({}),
      },
      {
        address: 'terraform_data.pluvian_unknown',
        mode: 'managed',
        type: 'terraform_data',
        change: change({ input: 'x' }),
      },
    ],
  }

  it('gives each managed instance in a world module its world and its own address', () => {
    expect(instancesOf(plan)).toEqual([
      {
        world: 'w0',
        address: 'module.a["k"].aws_db_instance.x',
        type: 'aws_db_instance',
        value: { password: 'S3cret' },
      },
      {
        world: 'w1',
        address: 'aws_db_instance.y[0]',
        type: 'aws_db_instance',
        value: { password: UNKNOWN },
      },
    ])
  })
})

describe('pairKey', () => {
  const at = (key: string) => `module.a["pre-${key}"].aws_db_instance.r`

  it('gives an address the same key in both sentinel sets', () => {
    expect(pairKey(at(sentinel(1, 2)))).toBe(pairKey(at(sentinel(2, 2))))
    expect(pairKey(at(sentinel(1, 2)))).not.toBe(pairKey(at(sentinel(1, 3))))
    expect(pairKey('module.a["x"].r')).not.toBe(pairKey('module.a["y"].r'))
  })

  // Two instances with one key: the second would hide the first.
  it('gives a written key another key than any sentinel', () => {
    for (const written of ['⟦2⟧', '2', '\u00002\u0000', '["pre-",2,"]'])
      expect(pairKey(at(written))).not.toBe(pairKey(at(sentinel(1, 2))))
  })

  // A sentinel's number is not written text: digits before it stay apart.
  it('keeps written digits apart from the number of the sentinel after them', () => {
    expect(pairKey(at(`x${sentinel(1, 12)}`))).not.toBe(
      pairKey(at(`x1${sentinel(1, 2)}`)),
    )
  })
})

describe('leaves', () => {
  it('reads a top-level attribute', () => {
    expect(leaves({ password: 'a' }, 'password')).toEqual([['password', 'a']])
  })

  it('reads every element of a block on the way', () => {
    const v = { user: [{ password: 'a' }, { password: UNKNOWN }, {}] }
    expect(leaves(v, 'user.password')).toEqual([
      ['user[0].password', 'a'],
      ['user[1].password', UNKNOWN],
      ['user[2].password', null],
    ])
  })

  it('stops at an unknown block, and reads a missing one as unset', () => {
    expect(leaves({ user: UNKNOWN }, 'user.password')).toEqual([
      ['user', UNKNOWN],
    ])
    expect(leaves({}, 'user.password')).toEqual([['user', null]])
    expect(leaves({ user: [] }, 'user.password')).toEqual([])
  })

  it('keeps a list that is the value itself', () => {
    expect(leaves({ password: ['a'] }, 'password')).toEqual([
      ['password', ['a']],
    ])
  })
})
