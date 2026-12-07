import { describe, it, expect } from 'vitest'
import {
  bindCallArguments,
  callArgument,
  passedConstant,
  UNKNOWN_ARGUMENT,
} from './call-args'
import { withImports } from './imports'
import { MAYBE_CONSTANT_VALUE, buildScope, resolveLiteral } from './normalize'
import type { ForEachElement, Scope } from './normalize'

const el = (key: string, value: unknown): ForEachElement => ({ key, value })
/** `${<expr>}` — built without a template escape (CodeQL reads `\$` as a regexp escape). */
const interp = (expr: string): string => '${' + expr + '}'
const UNKEYED: ForEachElement = { key: '?', value: undefined, unkeyed: true }

// The caller's scope when the caller is itself a for_each instance: it holds
// the ENCLOSING call's element, which a call's own arguments must never read.
const enclosing = (): Scope =>
  new Map<string, unknown>([
    ['each.key', 'outer'],
    ['each.value', 'OUTER'],
    ['var.env', 'prd'],
    ['var.list', ['10.0.0.0/8']],
    ['var.cfg', { protocol: 'HTTP' }],
    ['local.ok', 'HTTPS'],
  ])

describe('callArgument — each.* is this call’s element', () => {
  it('replaces a whole-value each.value / each.key / each.value.<field>', () => {
    const e = el('k', { p: 'HTTP', n: 443 })
    expect(callArgument('${each.key}', e, enclosing())).toBe('k')
    expect(callArgument('${each.value}', e, enclosing())).toEqual({
      p: 'HTTP',
      n: 443,
    })
    expect(callArgument('${each.value.p}', e, enclosing())).toBe('HTTP')
    expect(callArgument('${each.value.n}', e, enclosing())).toBe(443)
  })

  // 7c security gate round 24: a value that may be a constant stays one —
  // as the element, a part of it, or passed on — never the plain unknown,
  // which reads as a reference.
  it('passes on a value that may be a constant as it is', () => {
    const e = el('prod', MAYBE_CONSTANT_VALUE)
    expect(callArgument('${each.value}', e, enclosing())).toBe(
      MAYBE_CONSTANT_VALUE,
    )
    expect(callArgument('${each.value.pw}', e, enclosing())).toBe(
      MAYBE_CONSTANT_VALUE,
    )
    expect(callArgument(MAYBE_CONSTANT_VALUE, UNKEYED, enclosing())).toBe(
      MAYBE_CONSTANT_VALUE,
    )
    const held = new Map<string, unknown>([['local.pw', MAYBE_CONSTANT_VALUE]])
    expect(callArgument('${local.pw}', UNKEYED, held)).toBe(
      MAYBE_CONSTANT_VALUE,
    )
  })

  // 7c security gate round 24 (F1), the user's decision: an argument naming
  // the call's iteration that does not settle, one of whose operands is a
  // constant, may be that constant — never the plain unknown.
  it.each([
    ['each.key == "dev" ? "S3cret" : var.root_pw', el('dev', 1)],
    ['each.value ? "S3cret" : var.root_pw', el('a', false)],
    ['count.index == 0 ? "hunter2" : var.pw', el('0', 0)],
    ['each.key == "dev" ? "S3cret" : var.root_pw', UNKEYED],
  ])('%s may be a constant', (expr, e) => {
    expect(callArgument(interp(expr), e, enclosing())).toBe(
      MAYBE_CONSTANT_VALUE,
    )
  })

  // 7c security gate round 24 (Q2), the user's decision: a branch naming a
  // value written in the caller's file — the element, a caller local — may
  // be that value, read for this element.
  it.each([
    ['var.c ? each.value : var.pw', el('k', 'S3cret')],
    ['var.c ? each.value.pw : var.pw', el('k', { pw: 'S3cret' })],
    ['var.c ? each.key : var.pw', el('k', 1)],
    ['each.key == "a" ? local.ok : var.pw', el('k', 1)],
  ])('%s, a branch naming a constant, may be one', (expr, e) => {
    expect(callArgument(interp(expr), e, enclosing())).toBe(
      MAYBE_CONSTANT_VALUE,
    )
  })

  it.each([
    ['var.c ? each.value : var.pw', el('k', interp('var.nope'))],
    ['var.c ? each.value.missing : var.pw', el('k', { pw: 'S3cret' })],
    ['each.key == "a" ? local.nope : var.pw', el('k', 1)],
  ])('%s, a branch naming no value, is unknown', (expr, e) => {
    expect(callArgument(interp(expr), e, enclosing())).toBe(UNKNOWN_ARGUMENT)
  })

  // 7c gates round 25: a call whose `for_each` pluvian cannot read has no
  // element, but the caller's values its branches name are read all the
  // same — read as text alone, `local.ok` passed `denyLiteral`.
  it.each([
    'var.c ? each.value : local.ok',
    'var.c ? each.value.pw : local.ok',
    'count.index == 0 ? local.ok : var.pw',
  ])('%s, unkeyed, may be a constant', (expr) => {
    expect(callArgument(interp(expr), UNKEYED, enclosing())).toBe(
      MAYBE_CONSTANT_VALUE,
    )
  })

  it('unkeyed, a branch naming no value is unknown', () => {
    expect(
      callArgument(interp('var.c ? each.value : var.pw'), UNKEYED, enclosing()),
    ).toBe(UNKNOWN_ARGUMENT)
  })

  // What names no iteration is passed on as written: the module reads the
  // resources it names, and what the caller read of it (`imports.ts`).
  it('a conditional naming a caller local and a resource is passed on as written', () => {
    const raw = interp('var.c ? local.ok : random_password.p.result')
    expect(callArgument(raw, UNKEYED, enclosing())).toBe(raw)
  })

  it('an argument naming the iteration whose operands are references is unknown', () => {
    expect(
      callArgument(
        interp('each.key == "dev" ? var.a : var.b'),
        el('dev', 1),
        enclosing(),
      ),
    ).toBe(UNKNOWN_ARGUMENT)
  })

  it('splices a scalar element into a string', () => {
    const e = el('db', { port: 5432 })
    expect(callArgument('${each.key}-${each.value.port}', e, enclosing())).toBe(
      'db-5432',
    )
  })

  it('replaces inside lists and maps', () => {
    const e = el('k', '0.0.0.0/0')
    expect(
      callArgument(
        { cidrs: ['${each.value}'], name: '${each.key}' },
        e,
        enclosing(),
      ),
    ).toEqual({ cidrs: ['0.0.0.0/0'], name: 'k' })
  })

  it('still resolves the caller’s own var/local refs in the caller scope', () => {
    expect(callArgument('${var.env}', el('k', 1), enclosing())).toBe('prd')
    expect(callArgument('${var.list}', el('k', 1), enclosing())).toEqual([
      '10.0.0.0/8',
    ])
  })

  it('a field of an element that is a caller ref (`for_each = { a = var.cfg }`)', () => {
    expect(
      callArgument(
        '${each.value.protocol}',
        el('a', '${var.cfg}'),
        enclosing(),
      ),
    ).toBe('HTTP')
  })

  it('an element value that is a caller ref resolves in the caller scope', () => {
    // for_each = { a = var.env } — the map literal is the caller's text.
    expect(
      callArgument('${each.value}', el('a', '${var.env}'), enclosing()),
    ).toBe('prd')
  })

  it('an element value that is a caller ref with no value is unknown', () => {
    expect(
      callArgument('${each.value}', el('a', '${var.nope}'), enclosing()),
    ).toBe(UNKNOWN_ARGUMENT)
  })

  it('an expression on each.* that settles is worked out now, with THIS element', () => {
    const scope = new Map<string, unknown>([...enclosing(), ['var.on', true]])
    // The enclosing element is `outer` — the call's own key is `k`.
    expect(callArgument('${var.on ? each.key : "z"}', el('k', 1), scope)).toBe(
      'k',
    )
    expect(
      callArgument('${each.value.p}-${var.env}', el('k', { p: 'HTTP' }), scope),
    ).toBe('HTTP-prd')
  })

  it('every expression on each.* in one call reads THIS element', () => {
    const scope = new Map<string, unknown>([...enclosing(), ['var.on', true]])
    const child: Scope = new Map()
    bindCallArguments(
      child,
      [
        ['a', ['${var.on ? each.key : "z"}', '${var.on ? "y" : each.key}']],
        ['b', '${var.on ? each.key : "z"}'],
      ],
      el('k', 1),
      scope,
    )
    expect(child.get('var.a')).toEqual(['k', 'y'])
    expect(child.get('var.b')).toBe('k')
  })

  it('keeps a number, a boolean or a null argument as it is', () => {
    for (const v of [443, true, null])
      expect(callArgument(v, el('k', 1), enclosing())).toBe(v)
  })
})

// The caller's var/local refs are the caller's — inside lists and maps too.
// Raw, they would be read later against the CHILD's variables of the same
// name (`cidrs = [var.cidr]` with a child `variable "cidr"` of its own).
describe('callArgument — caller refs resolve in the caller scope', () => {
  const scope = (): Scope =>
    new Map<string, unknown>([
      ...enclosing(),
      ['var.cidr0', '1.2.3.0/24'],
      ['local.cidrs', ['${var.cidr0}', '10.0.0.0/8']],
    ])

  it('a sole var/local ref inside a list or a map', () => {
    expect(callArgument(['${var.env}'], el('k', 1), scope())).toEqual(['prd'])
    expect(callArgument({ Env: '${var.env}' }, el('k', 1), scope())).toEqual({
      Env: 'prd',
    })
  })

  // 7c security gate round 18: settled text holding `$` or `%` was refused,
  // so the child read the caller's conditional as unknown — and the text
  // `${x}` from an escape, bound raw, would read as a reference. It is bound
  // written with the template escape, which reads back as that text.
  it.each([
    [interp('local.on ? "\\u0024{x}" : var.p'), '$$' + '{x}'],
    [interp('local.t') + '-y', '$$' + '{x}-y'],
    [interp('local.pct') + '-y', '100%-y'],
    [interp('local.on ? "%\\u0025{x}" : var.p'), '%%%{x}'],
  ])('settled text %j is bound as %j', (arg, stored) => {
    const s = new Map<string, unknown>([
      ...scope(),
      ['local.on', true],
      ['local.t', '$$' + '{x}'],
      ['local.pct', '100%'],
    ])
    expect(callArgument(arg, el('k', 1), s)).toBe(stored)
  })

  // 7c gates round 19: a list a function builds may hold an item still as
  // written (`concat(local.r, [])` keeps `${var.a}`); escaped, a live
  // reference became text and an SSH rule open to the world passed.
  it.each([
    interp('concat(local.r, [])'),
    interp('toset(local.r)'),
    interp('flatten([local.r])'),
  ])(
    'a list %j holding an item with `$` is not settled: the call text the module never evaluates',
    (arg) => {
      const s = new Map<string, unknown>([
        ...scope(),
        ['var.a', '0.0.0.0/0'],
        ['local.r', [interp('var.a')]],
      ])
      expect(callArgument(arg, el('k', 1), s)).toBe(arg)
    },
  )

  // 7c test gate round 20: …and a list of numbers, bools and text is settled.
  it('a list a function builds of numbers, bools and text is bound as it is', () => {
    const s = new Map<string, unknown>([
      ...scope(),
      ['local.r', [22, true, '10.0.0.0/8']],
    ])
    expect(callArgument(interp('concat(local.r, [])'), el('k', 1), s)).toEqual([
      22,
      true,
      '10.0.0.0/8',
    ])
  })

  it('a settled number or bool is bound as it is', () => {
    const s = new Map<string, unknown>([...scope(), ['local.on', true]])
    expect(callArgument(interp('local.on ? 22 : 443'), el('k', 1), s)).toBe(22)
    expect(callArgument(interp('local.on ? true : false'), el('k', 1), s)).toBe(
      true,
    )
  })

  it('a ref that resolves to a list holding refs, all the way down', () => {
    expect(callArgument('${local.cidrs}', el('k', 1), scope())).toEqual([
      '1.2.3.0/24',
      '10.0.0.0/8',
    ])
  })

  it('a caller ref with no value is unknown — never the child’s variable of that name', () => {
    expect(callArgument('${var.nope}', el('k', 1), scope())).toBe(
      UNKNOWN_ARGUMENT,
    )
    expect(callArgument('${local.nope}', UNKEYED, scope())).toBe(
      UNKNOWN_ARGUMENT,
    )
    expect(callArgument(['${var.nope}', 'x'], el('k', 1), scope())).toEqual([
      UNKNOWN_ARGUMENT,
      'x',
    ])
  })

  it('leaves resource, data and module refs as they are (resolved downstream)', () => {
    for (const raw of [
      '${aws_s3_bucket.x.id}',
      '${data.aws_iam_policy_document.p.json}',
      '${module.net.vpc_id}',
    ])
      expect(callArgument(raw, el('k', 1), scope())).toBe(raw)
    expect(
      callArgument(['${aws_s3_bucket.x.arn}'], el('k', 1), scope()),
    ).toEqual(['${aws_s3_bucket.x.arn}'])
  })

  // n4: the child looks the ref up where it was written (`imports.ts`), so a
  // sole ref that holds one resource ref passes it on like a written one.
  it('a sole var/local ref holding one resource ref passes that ref on', () => {
    const s = new Map<string, unknown>([
      ...scope(),
      ['local.kms', '${aws_kms_key.main.arn}'],
      ['var.kms', '${local.kms}'],
      ['local.one', '${aws_s3_bucket.data["a"].id}'],
      ['local.num', '${aws_s3_bucket.data[0].id}'],
    ])
    for (const [arg, ref] of [
      ['${local.kms}', '${aws_kms_key.main.arn}'],
      ['${var.kms}', '${aws_kms_key.main.arn}'],
      ['${local.one}', '${aws_s3_bucket.data["a"].id}'],
      ['${local.num}', '${aws_s3_bucket.data[0].id}'],
    ] as const)
      expect(callArgument(arg, el('k', 1), s)).toBe(ref)
    expect(callArgument(['${local.kms}'], UNKEYED, s)).toEqual([
      '${aws_kms_key.main.arn}',
    ])
  })

  it('a sole ref holding a data/module ref, or a ref with a computed index, is still unknown', () => {
    const s = new Map<string, unknown>([
      ...scope(),
      ['local.d', '${data.aws_kms_key.k.arn}'],
      ['local.m', '${module.kms.arn}'],
      ['local.i', '${aws_s3_bucket.data[var.k].id}'],
      ['local.e', '${aws_s3_bucket.data[each.key].id}'],
      ['local.s', '${aws_s3_bucket.data[*].id}'],
      ['local.c', '${aws_s3_bucket.data.id}-logs'],
    ])
    for (const arg of [
      '${local.d}',
      '${local.m}',
      '${local.i}',
      '${local.e}',
      '${local.s}',
      '${local.c}', // text around the ref: not the ref
    ])
      expect(callArgument(arg, el('k', 1), s)).toBe(UNKNOWN_ARGUMENT)
  })

  it('a compound caller expression that settles is worked out in the caller scope', () => {
    const s = new Map<string, unknown>([...scope(), ['var.on', true]])
    expect(callArgument('${var.env}-logs', el('k', 1), s)).toBe('prd-logs')
    expect(callArgument('${var.on ? "x" : "y"}', el('k', 1), s)).toBe('x')
    expect(callArgument('${concat(["a"], [var.env])}', el('k', 1), s)).toEqual([
      'a',
      'prd',
    ])
  })

  it('count.index in a module argument is unknown (a module count is not expanded)', () => {
    for (const raw of ['${count.index}', 'db-${count.index}'])
      expect(callArgument(raw, el('k', 1), scope())).toBe(UNKNOWN_ARGUMENT)
  })
})

// Found by the 7b security gate: lists of refs to lists of refs multiply. The
// walk is bounded in total size, and past the bound the argument is unknown.
describe('callArgument — bounded work', () => {
  /** locals l0 … l8, each a list of `breadth` refs to the previous one. */
  const fanOut = (breadth: number): Scope => {
    const s = new Map<string, unknown>([['local.l0', 'x']])
    for (let i = 1; i <= 8; i++)
      s.set(`local.l${i}`, Array<string>(breadth).fill(`\${local.l${i - 1}}`))
    return s
  }

  it('an argument that would expand past the bound is unknown', () => {
    expect(callArgument('${local.l8}', el('k', 1), fanOut(6))).toBe(
      UNKNOWN_ARGUMENT,
    )
  })

  it('a large but bounded argument still resolves in full', () => {
    const s = new Map<string, unknown>([
      ['var.x', 'v'],
      ['local.many', Array<string>(500).fill('${var.x}')],
    ])
    expect(callArgument('${local.many}', el('k', 1), s)).toEqual(
      Array<string>(500).fill('v'),
    )
  })

  // The bound is on the expanded VALUE (values and lists), not on the walk.
  it('1,000 values three lists deep resolve in full', () => {
    const s = new Map<string, unknown>([['local.a', 'v']])
    s.set('local.b', Array<string>(10).fill('${local.a}'))
    s.set('local.c', Array<string>(10).fill('${local.b}'))
    s.set('local.d', Array<string>(10).fill('${local.c}'))
    const out = callArgument('${local.d}', el('k', 1), s)
    expect(out).toEqual(
      Array(10).fill(Array(10).fill(Array<string>(10).fill('v'))),
    )
  })

  // Found by the 7b round-3 security gate: the work must not multiply by
  // instances × arguments (an 8 KB file took minutes).
  // Sized so that resolving per instance × argument (no memo) takes seconds,
  // not forever: a regression fails here instead of hanging the run.
  it('many instances × many arguments of the same ref resolve it once', () => {
    const scope = fanOut(4)
    const args: (readonly [string, unknown])[] = Array.from(
      { length: 20 },
      (_, i) => [`a${i}`, '${local.l8}'] as const,
    )
    const start = performance.now()
    for (let i = 0; i < 20; i++) {
      const child: Scope = new Map()
      bindCallArguments(child, args, el(`k${i}`, i), scope)
      expect(child.get('var.a0')).toBe(UNKNOWN_ARGUMENT)
    }
    expect(performance.now() - start).toBeLessThan(1000)
  })

  it('an element inserted at many each.value refs is not copied each time', () => {
    const big = el(
      'k',
      Array.from({ length: 1000 }, (_, i) => `v${i}`),
    )
    const start = performance.now()
    expect(
      callArgument(Array<string>(8000).fill('${each.value}'), big, enclosing()),
    ).toBe(UNKNOWN_ARGUMENT)
    expect(performance.now() - start).toBeLessThan(300)
  })

  it('an element past the bound is unknown, and so is every use of it', () => {
    const big = el('k', '${local.l8}')
    const s = fanOut(6)
    for (const raw of ['${each.value}', '${each.value.x}-y', ['${each.value}']])
      expect(callArgument(raw, big, s)).toBe(UNKNOWN_ARGUMENT)
    const child: Scope = new Map()
    bindCallArguments(child, [], big, s)
    expect(child.get('each.value')).toBe(UNKNOWN_ARGUMENT)
  })

  it('a map, or a computed list, past the bound is unknown too', () => {
    const wide = Object.fromEntries(
      Array.from({ length: 10_001 }, (_, i) => [`k${i}`, 'v']),
    )
    expect(callArgument(wide, el('k', 1), enclosing())).toBe(UNKNOWN_ARGUMENT)
    const s = new Map<string, unknown>([
      ['local.big', Array<string>(10_001).fill('x')],
    ])
    expect(callArgument('${concat(local.big, ["y"])}', el('k', 1), s)).toBe(
      UNKNOWN_ARGUMENT,
    )
  })

  it('a reference cycle ends in an unknown, never a loop', () => {
    const s = new Map<string, unknown>([
      ['local.a', ['${local.b}']],
      ['local.b', ['${local.a}']],
    ])
    expect(callArgument('${local.a}', el('k', 1), s)).toEqual([
      [UNKNOWN_ARGUMENT],
    ])
  })

  // Found by the 7b round-5 quality gate: a remembered result must not depend
  // on how many hops were left when it was first computed.
  it('a result does not depend on the order of the arguments', () => {
    const s = new Map<string, unknown>([['local.l0', 'x']])
    for (let i = 1; i <= 18; i++)
      s.set(`local.l${i}`, [interp(`local.l${i - 1}`)])
    const child: Scope = new Map()
    bindCallArguments(
      child,
      [
        ['deep', '${local.l18}'],
        ['shallow', '${local.l2}'],
      ],
      el('k', 1),
      s,
    )
    expect(child.get('var.shallow')).toEqual([['x']])
  })

  // Found by the 7b round-5 gates: a compound caller expression does not
  // depend on the element, so it is worked out once per caller scope.
  it('a compound caller expression is worked out once, not per instance', () => {
    const s = new Map<string, unknown>([
      ['local.big', Array.from({ length: 5000 }, (_, i) => `v${i}`)],
    ])
    const arg = interp(
      `flatten([${Array<string>(60).fill('local.big').join(', ')}])`,
    )
    const start = performance.now()
    for (let i = 0; i < 300; i++) {
      const child: Scope = new Map()
      bindCallArguments(child, [['a', arg]], el(`k${i}`, i), s)
      expect(child.get('var.a')).toBe(UNKNOWN_ARGUMENT) // 300,000 values
    }
    expect(performance.now() - start).toBeLessThan(1000)
  })

  // Found by the 7b round-6 security gate: each of K locals naming one large
  // value kept its own copy (48,000 aliases took 3 GB). Aliases share one.
  it('many locals that alias one large value share one result', () => {
    const base = Array.from({ length: 9000 }, (_, i) => `v${i}`)
    for (const big of [base, '${concat(local.base, ["y"])}']) {
      const s = new Map<string, unknown>([
        ['local.base', base],
        ['local.big', big],
      ])
      for (let i = 0; i < 4000; i++) s.set(`local.x${i}`, '${local.big}')
      const arg = Array.from({ length: 4000 }, (_, i) => `\${local.x${i}}`)
      const start = performance.now()
      expect(callArgument(arg, el('k', 1), s)).toBe(UNKNOWN_ARGUMENT)
      expect(performance.now() - start).toBeLessThan(300)
    }
  })

  it('an alias resolves to what it names, through a chain', () => {
    const s = new Map<string, unknown>([
      ['local.z', ['a', '${var.v}']],
      ['var.v', 'b'],
      ['local.y', '${local.z}'],
      ['local.x', '${local.y}'],
    ])
    expect(callArgument(['${local.x}', '${local.z}'], el('k', 1), s)).toEqual([
      ['a', 'b'],
      ['a', 'b'],
    ])
  })
})

describe('callArgument — the element’s parts', () => {
  // Found by the 7b round-5 security gate: the element is caller text too.
  it('an element field that names each.* (even escaped) is settled in the caller, never passed on', () => {
    // Escaped, its value is the text `${each.key}`, passed on escaped so it
    // reads back as itself (7c gates round 18).
    expect(
      callArgument(
        '${each.value.enc}',
        el('k', { enc: '$${each.key}' }),
        enclosing(),
      ),
    ).toBe('$${each.key}')
    // A live directive is not evaluated: unknown, never passed on raw. Its
    // written text may be what it gives, so it is the unknown that may be a
    // constant (7c security gate round 24, the user's decision).
    expect(
      callArgument(
        '${each.value.enc}',
        el('k', { enc: '%{if each.key == "a"}x%{endif}' }),
        enclosing(),
      ),
    ).toBe(MAYBE_CONSTANT_VALUE)
    // …and one that names only references is the plain unknown.
    expect(
      callArgument(
        '${each.value.enc}',
        el('k', { enc: '%{if each.key == "a"}${var.env}%{endif}' }),
        enclosing(),
      ),
    ).toBe(UNKNOWN_ARGUMENT)
    // …and one that settles is the caller's own element (`outer`), not the call's.
    expect(
      callArgument(
        '${each.value.enc}',
        el('k', { enc: '${each.key}' }),
        enclosing(),
      ),
    ).toBe('outer')
    // A conditional with a branch naming it may be that constant (7c security
    // gate round 24, the user's decision).
    expect(
      callArgument(
        '${each.value.enc}',
        el('k', { enc: '${var.c ? each.key : var.pw}' }),
        enclosing(),
      ),
    ).toBe(MAYBE_CONSTANT_VALUE)
  })

  it('a list field of the element is inserted whole', () => {
    const e = el('k', { cidrs: ['10.0.0.0/8', '${var.env}'] })
    expect(callArgument('${each.value.cidrs}', e, enclosing())).toEqual([
      '10.0.0.0/8',
      'prd',
    ])
  })

  it('a key that resolves in the caller is that value; one that does not is unknown', () => {
    const s = new Map<string, unknown>([...enclosing(), ['var.n', 5]])
    expect(callArgument('${each.key}', el('${var.n}', 1), s)).toBe('5')
    expect(callArgument('${each.key}', el('${var.nope}', 1), s)).toBe(
      UNKNOWN_ARGUMENT,
    )
  })

  // 7c gates round 15: round 14 made a number pluvian cannot write unknown
  // here, and a module's `password = var.pw` then passed `denyLiteral` where
  // `main` flagged it. Spliced in, it is a constant, written as on `main`
  // (ROADMAP: a number spliced into a module argument).
  it('a number or bool is spliced in as a constant, as a key or into text', () => {
    const s = new Map<string, unknown>([
      ...enclosing(),
      ['var.n', 1234567890123456],
      ['var.b', true],
    ])
    expect(callArgument('$' + '{each.key}', el('$' + '{var.n}', 1), s)).toBe(
      '1234567890123456',
    )
    expect(callArgument('$' + '{each.key}', el('$' + '{var.b}', 1), s)).toBe(
      'true',
    )
    expect(
      callArgument(
        'pw-$' + '{each.value}',
        el('k', 1234567890123456),
        enclosing(),
      ),
    ).toBe('pw-1234567890123456')
    expect(
      callArgument('pw-$' + '{each.value}', el('k', 1e21), enclosing()),
    ).toBe('pw-1e+21')
    expect(
      callArgument('pw-$' + '{each.value}', el('k', true), enclosing()),
    ).toBe('pw-true')
    const big = new Map<string, unknown>([...enclosing(), ['var.n', 1e21]])
    expect(callArgument('$' + '{each.key}', el('$' + '{var.n}', 1), big)).toBe(
      '1e+21',
    )
    // A caller's text with such a number is a constant too (gates round 16).
    const pin = new Map<string, unknown>([...enclosing(), ['local.pin', 1e19]])
    expect(callArgument('Pr0d-$' + '{local.pin}', el('k', 1), pin)).toBe(
      'Pr0d-' + String(1e19),
    )
  })
})

// 7c gates round 25: the caller is a followed module, whose own call bound
// it `var.x` — text it could not settle (`imports.ts`). Text the module
// writes that reads the same is its own all the same: read by value, it was
// the call's, and a hardcoded password the module chose passed. And text a
// collection the call passed holds is the call's, wherever the module reads
// it — its own nested call's `each.value` included.
describe('callArgument — who wrote the text it reads', () => {
  const T = interp('var.c ? local.fb : var.pw')
  const moduleScope = (constant: boolean): Scope => {
    const s = buildScope([
      {
        variable: {
          c: [{ default: true }],
          e: [{ default: true }],
          pw: [{}],
          x: [{}],
          items: [{}],
        },
        locals: [{ fb: 'B-S3cret' }],
      },
    ])
    s.set('var.x', T)
    s.set('var.items', { a: T })
    withImports(s, {
      passed: new Map(),
      declares: new Set(),
      instance: 'env › b (b)',
      bound: new Set(['var.x', 'var.items']),
      text: new Set([T]),
      ...(constant ? { constant: new Set([T]) } : {}),
    })
    return s
  }

  it('the module’s own argument is read in the module, even where it reads the same as its call’s', () => {
    expect(callArgument(T, UNKEYED, moduleScope(false))).toBe('B-S3cret')
  })

  it('the call’s text it passes on is never read here: what the caller read of it', () => {
    expect(callArgument(interp('var.x'), UNKEYED, moduleScope(false))).toBe(
      UNKNOWN_ARGUMENT,
    )
    expect(callArgument(interp('var.x'), UNKEYED, moduleScope(true))).toBe(T)
  })

  it('an element of a collection the call passed is the call’s text: what the caller read of it', () => {
    const arg = interp('var.e ? each.value : null')
    const items = interp('var.items')
    expect(callArgument(arg, el('a', T), moduleScope(false), items)).toBe(
      UNKNOWN_ARGUMENT,
    )
    expect(callArgument(arg, el('a', T), moduleScope(true), items)).toBe(
      MAYBE_CONSTANT_VALUE,
    )
  })

  it('an element of the module’s own collection is its own text, read here', () => {
    const arg = interp('var.e ? each.value : null')
    expect(callArgument(arg, el('a', T), moduleScope(false), { a: T })).toBe(
      'B-S3cret',
    )
  })

  // 7c gates round 26 (quality F1, security MEDIUM-1): the module's own
  // `for_each` element is read as written — `{ a = var.x }` names the call's
  // text through `var.x`, which is never read with the module's names. Bound
  // already resolved and marked the module's own, the call's text was read
  // here (`var.c` defaulting true, `local.fb` the module's: "B-S3cret").
  it.each([
    ['the element', 'each.value', interp('var.x')],
    ['a field of it', 'each.value.p', { p: interp('var.x') }],
  ])(
    '%s of the module’s own collection naming the call’s text is the call’s',
    (_, ref, value) => {
      const arg = interp('var.e ? ' + ref + ' : null')
      const forEach = { a: value }
      expect(
        callArgument(arg, el('a', value), moduleScope(false), forEach),
      ).toBe(UNKNOWN_ARGUMENT)
      expect(
        callArgument(arg, el('a', value), moduleScope(true), forEach),
      ).toBe(MAYBE_CONSTANT_VALUE)
    },
  )

  // 7c test gate round 26 (MEDIUM-1): a key the call's caller wrote as a
  // template, recorded as one that may be a constant, is the unknown that
  // may be one as `each.key` — it was the plain unknown, and a hardcoded key
  // passed `denyLiteral` through a call made inside the module.
  it('a key that may be a constant is the unknown that may be one', () => {
    const K = interp('local.key')
    const keyed = (constant: boolean): Scope => {
      const s = buildScope([
        { variable: { keyed: [{}] }, locals: [{ key: 'B-key' }] },
      ])
      s.set('var.keyed', { [K]: 1 })
      withImports(s, {
        passed: new Map(),
        declares: new Set(),
        instance: 'env › b (b)',
        bound: new Set(['var.keyed']),
        text: new Set([K]),
        ...(constant ? { constant: new Set([K]) } : {}),
      })
      return s
    }
    const forEach = interp('var.keyed')
    expect(
      callArgument(interp('each.key'), el(K, 1), keyed(true), forEach),
    ).toBe(MAYBE_CONSTANT_VALUE)
    expect(
      callArgument('pre-' + interp('each.key'), el(K, 1), keyed(true), forEach),
    ).toBe(MAYBE_CONSTANT_VALUE)
    expect(
      callArgument(interp('each.key'), el(K, 1), keyed(false), forEach),
    ).toBe(UNKNOWN_ARGUMENT)
  })

  // 7c quality gate round 26 (F2): a map key naming the call's own element
  // is settled with it, as a value is — left as written it named nothing in
  // the module, and `"${each.key}-S3cret"` passed `denyLiteral`.
  it('a map key naming the call’s element is settled with it', () => {
    const s = buildScope([
      {
        variable: { c: [{}], pw: [{}] },
        locals: [{ ok: 'S3cret' }],
      },
    ])
    expect(
      callArgument(
        { [interp('each.key') + '-S3cret']: 1, plain: 2 },
        el('k0', 'v0'),
        s,
        { k0: 'v0' },
      ),
    ).toEqual({ 'k0-S3cret': 1, plain: 2 })
    // An element that is a number or a bool is a key in its text.
    for (const v of [5, true])
      expect(
        callArgument({ [interp('each.value')]: 1 }, el('k0', v), s, { k0: v }),
      ).toEqual({ [String(v)]: 1 })
    // With the element written in, text it passes as written — recorded,
    // as a value's is, where it may be a constant.
    const spliced = buildScope([
      {
        variable: { c: [{}], pw: [{}] },
        locals: [{ m: interp('var.c ? "S3cret" : var.pw') }],
      },
    ])
    expect(
      callArgument(
        { [interp('each.key') + '-' + interp('local.m')]: 1 },
        el('k0', 'v0'),
        spliced,
        { k0: 'v0' },
      ),
    ).toEqual({ ['k0-' + interp('local.m')]: 1 })
    expect(passedConstant(spliced, 'k0-' + interp('local.m'))).toBe(true)
    // One that does not settle is kept as written, recorded where it may be
    // a constant.
    const maybe = interp('var.c ? each.key : local.ok')
    expect(callArgument({ [maybe]: 1 }, UNKEYED, s)).toEqual({ [maybe]: 1 })
    expect(passedConstant(s, maybe)).toBe(true)
    // Settled to another key's text, the two are kept as written: which one
    // Terraform keeps is not known here.
    expect(
      callArgument({ [interp('each.key')]: 1, k1: 2 }, el('k1', 'v1'), s, {
        k1: 'v1',
      }),
    ).toEqual({ [interp('each.key')]: 1, k1: 2 })
  })

  // 7c gates round 25: a map key is passed as written (it becomes a
  // module's `each.key`), and what the caller read of it is recorded — a
  // literal or text that may be a constant; a reference is neither.
  it('a map key it passes as written is recorded where it may be a constant', () => {
    const s = buildScope([
      {
        variable: { c: [{}], pw: [{}] },
        locals: [
          {
            k: 'S3cret',
            m: interp('var.c ? "S3cret" : var.pw'),
            r: interp('var.pw'),
          },
        ],
      },
    ])
    const keys = [interp('local.k'), interp('local.m'), interp('local.r')]
    callArgument(Object.fromEntries(keys.map((k) => [k, 1])), UNKEYED, s)
    expect(keys.map((k) => passedConstant(s, k))).toEqual([true, true, false])
  })
})

describe('callArgument — what it never does', () => {
  // Raw `each.*` text must never reach the child: a resource there with its
  // own `for_each` re-binds `each`, and would read ITS element instead.
  it('an each.* it cannot resolve becomes an unknown — never raw text, never the enclosing element', () => {
    const e = el('k', { p: 'HTTP' })
    for (const raw of [
      '${each.value.missing}',
      '${each.key.p}', // a key is a string: it has no fields
      'x-${each.value}',
      '${lookup(each.value, "p", "x")}',
    ])
      expect(callArgument(raw, e, enclosing())).toBe(UNKNOWN_ARGUMENT)
    // A conditional of written text is unknown too, but it may be a constant
    // (7c security gate round 24, the user's decision).
    expect(
      callArgument('${each.key == "k" ? "HTTPS" : "HTTP"}', e, enclosing()),
    ).toBe(MAYBE_CONSTANT_VALUE)
  })

  it('an unkeyed call has no element: every each.* is unknown', () => {
    for (const raw of ['${each.value}', '${each.key}', 'a-${each.key}'])
      expect(callArgument(raw, UNKEYED, enclosing())).toBe(UNKNOWN_ARGUMENT)
    // …and what does not mention each.* still resolves.
    expect(callArgument('${var.env}', UNKEYED, enclosing())).toBe('prd')
  })

  it('a %{…} directive that names each.* is unknown too — keyed or not', () => {
    // hcl2json keeps a directive as text with no `${`: raw, the child would
    // read it against its own each.*.
    // Its branches are written text: the unknown that may be a constant
    // (7c security gate round 24, the user's decision).
    const raw = '%{if each.key == "k"}HTTPS%{else}HTTP%{endif}'
    expect(callArgument(raw, el('k', 1), enclosing())).toBe(
      MAYBE_CONSTANT_VALUE,
    )
    expect(callArgument(raw, UNKEYED, enclosing())).toBe(MAYBE_CONSTANT_VALUE)
    // …and text with no template at all is just text.
    expect(callArgument('each.key %', el('k', 1), enclosing())).toBe(
      'each.key %',
    )
  })

  it('the unknown is unresolvable everywhere: a var reference no scope defines', () => {
    expect(UNKNOWN_ARGUMENT).toMatch(/^\$\{var\.[A-Za-z0-9_-]+\}$/)
    expect(enclosing().has(UNKNOWN_ARGUMENT.slice(2, -1))).toBe(false)
  })

  it('never splices text that could open a new interpolation (`$`, `%`)', () => {
    // Terraform yields the literal text `${local.ok}` here; splicing "$" would
    // make it an interpolation that resolves to "HTTPS". The whole is settled
    // instead, and passed on escaped: it reads back as that text.
    for (const [key, text] of [
      ['$', '$${local.ok}'],
      ['%', '%%{local.ok}'],
      ['a$', 'a$${local.ok}'],
    ] as const)
      expect(
        callArgument('${each.key}{local.ok}', el(key, 1), enclosing()),
      ).toBe(text)
  })

  // Terraform yields the literal text `${each.key}`: settled in the caller and
  // passed on escaped, so a child resource with its own `for_each` reads that
  // text, never `$` + ITS key (7c gates round 18).
  it('an escaped `$${each.key}` / `%%{…each.key…}` is passed on as the escaped text it is', () => {
    for (const raw of ['$${each.key}', '%%{if each.key == "k"}x%%{endif}'])
      expect(callArgument(raw, el('k', 1), enclosing())).toBe(raw)
  })

  // Valid HCL that hcl2json keeps as written (found by the round-5 quality gate).
  it('spaced or indexed forms (`each . value`, `each["value"]`, `count . index`) are unknown too', () => {
    for (const raw of [
      '${each . value}',
      '${each["value"]}',
      '${each .value}-x',
      '${count . index}',
    ])
      expect(callArgument(raw, el('k', 1), enclosing())).toBe(UNKNOWN_ARGUMENT)
  })

  // No real scope binds the unknown's name (`buildScope`, `bindCallArguments`).
  // A caller scope that did would give it a value through a caller ref
  // (`var.x` holding the unknown); what is read in the CALL scope never gets
  // one, because the call scope drops the name.
  it('what the call reads in its own scope never gives the unknown a value', () => {
    const scope = new Map<string, unknown>([
      ...enclosing(),
      [UNKNOWN_ARGUMENT.slice(2, -1), true],
    ])
    for (const raw of ['${each.value.missing}', '${count.index}'])
      expect(callArgument(raw, el('k', { p: 1 }), scope)).toBe(UNKNOWN_ARGUMENT)
    expect(callArgument('${each.value}', UNKEYED, scope)).toBe(UNKNOWN_ARGUMENT)
    // Passed on as it is, never resolved…
    expect(callArgument(UNKNOWN_ARGUMENT, el('k', 1), scope)).toBe(
      UNKNOWN_ARGUMENT,
    )
    // …nor read back through an unknown element (`for_each = { k = var.nope }`).
    expect(callArgument('${each.value}-x', el('k', '${var.nope}'), scope)).toBe(
      UNKNOWN_ARGUMENT,
    )
  })

  // Kept as written: the child reads its refs and never evaluates it
  // (`imports.ts`, `writtenByCall` — 7c quality gate round 4).
  it('a compound caller string that does not settle is kept as written', () => {
    expect(callArgument('${var.nope}-logs', el('k', 1), enclosing())).toBe(
      '${var.nope}-logs',
    )
  })

  it('does not take text that merely looks like each.* outside an interpolation', () => {
    expect(callArgument('each.key', el('k', 1), enclosing())).toBe('each.key')
  })

  it('keeps a `__proto__` map key as a key (no prototype change)', () => {
    const input = JSON.parse('{"__proto__": "${each.key}"}') as Record<
      string,
      unknown
    >
    const out = callArgument(input, el('k', 1), enclosing()) as Record<
      string,
      unknown
    >
    expect(Object.hasOwn(out, '__proto__')).toBe(true)
    expect(out['__proto__']).toBe('k')
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
  })
})

// 7c gates round 22: a conditional has one type. The module compares the
// value Terraform passes — text beside text — and refuses one it cannot
// type: beside a branch of unknown type, a number may be text.
describe('bindCallArguments — a conditional argument, as Terraform types it', () => {
  const D = '$' + '{'
  const caller = buildScope([
    {
      variable: {
        flag: [{ default: true }],
        none: [{ default: null }],
        zero: [{ default: 0 }],
        no: [{ default: false }],
        name: [{ default: 'web' }],
        port: [{ default: 22 }],
        input: [{}],
        ports: [{ default: [22, 80] }],
        names: [{ default: ['web'] }],
        strs: [{ type: D + 'list(string)}', default: [5] }],
      },
      locals: [{ sum: D + '1 + 2}', alias: D + 'var.name}' }],
    },
  ])
  const child = (arg: string, compare: string, el = UNKEYED) => {
    const scope = buildScope([{ variable: { x: [{}] } }])
    bindCallArguments(scope, [['x', D + arg + '}']], el, caller)
    return resolveLiteral(D + compare + ' ? "a" : "b"}', scope)
  }

  it.each([
    ['var.flag ? 22 : null', 'var.x == 22', 'a'],
    ['var.flag ? 22 : 0', 'var.x == 22', 'a'],
    ['var.flag ? 22 : var.none', 'var.x == 22', 'a'],
    ['var.flag ? 22 : var.zero', 'var.x == 22', 'a'],
    ['var.flag ? true : false', 'var.x == true', 'a'],
    ['var.flag ? true : var.no', 'var.x == true', 'a'],
    ['var.flag ? 22 : var.name', 'var.x == "22"', 'a'],
    ['var.flag ? 22 : local.alias', 'var.x == "22"', 'a'],
    ['var.flag ? 22 : "' + D + 'var.name}"', 'var.x == "22"', 'a'],
    // Strip markers with no text beside them: the value, with its type.
    ['var.flag ? "' + D + '~ var.port ~}" : 0', 'var.x == 22', 'a'],
    ['var.flag ? "' + D + '~ var.port ~}" : 0', 'var.x == "22"', 'b'],
    ['var.flag ? "' + D + '~var.port}" : 0', 'var.x == 22', 'a'],
  ])('%s, then %s, is %j', (arg, compare, want) => {
    expect(child(arg, compare)).toBe(want)
  })

  it('beside each.key, a string, it is text', () => {
    expect(
      child('var.flag ? 22 : each.key', 'var.x == "22"', el('k', 'v')),
    ).toBe('a')
  })

  it('beside a branch of a type pluvian cannot tell, it cannot be compared', () => {
    for (const arg of ['var.flag ? 22 : var.input', 'var.flag ? 22 : var.no']) {
      expect(child(arg, 'var.x == 22')).toBeUndefined()
      expect(child(arg, 'var.x == "22"')).toBeUndefined()
    }
  })

  // 7c gates round 23: the type Terraform gives what a branch computes — a
  // function, an operator, a nested conditional, an element of a list.
  it.each([
    ['var.flag ? 22 : local.sum', 'var.x == 22', 'a'],
    ['var.flag ? 22 : local.sum', 'var.x == "22"', 'b'],
    ['var.flag ? 22 : upper(var.name)', 'var.x == "22"', 'a'],
    ['var.flag ? 22 : upper(var.name)', 'var.x == 22', 'b'],
    ['var.flag ? 22 : length(var.names)', 'var.x == 22', 'a'],
    ['var.flag ? 22 : var.no ? 443 : 80', 'var.x == 22', 'a'],
    ['var.flag ? 22 : var.no ? "x" : var.input', 'var.x == "22"', 'a'],
    ['var.flag ? 22 : 1 + var.port', 'var.x == 22', 'a'],
    ['var.flag ? 22 : var.port - 1', 'var.x == 22', 'a'],
    ['var.flag ? true : !var.no', 'var.x == true', 'a'],
    ['var.flag ? true : var.port > 1', 'var.x == true', 'a'],
    ['var.flag ? true : var.port == 22', 'var.x == true', 'a'],
    ['var.flag ? 22 : var.strs[0]', 'var.x == "22"', 'a'],
    ['var.flag ? 22 : var.ports[0]', 'var.x == 22', 'a'],
    ['var.flag ? 22 : var.names[0]', 'var.x == "22"', 'a'],
    // Constants chosen by a condition that names a variable: their own text.
    [
      'var.name == "web" ? "+15551234567" : "+15550000000"',
      'var.x == "+15551234567"',
      'a',
    ],
  ])('%s, then %s, is %j', (arg, compare, want) => {
    expect(child(arg, compare)).toBe(want)
  })

  it('beside each.value, it has the element’s type', () => {
    expect(
      child('var.flag ? 0 : each.value', 'var.x == "0"', el('k', 'v')),
    ).toBe('a')
    expect(child('var.flag ? each.value : 0', 'var.x == 5', el('k', 5))).toBe(
      'a',
    )
  })

  it('a variable of its own type, bound to an unknown argument, keeps that type', () => {
    const mid = buildScope([
      {
        variable: {
          port: [{ type: D + 'number}' }],
          flag: [{ default: true }],
        },
        locals: [{ port: D + 'var.port}' }],
      },
    ])
    bindCallArguments(mid, [['port', D + 'var.input}']], UNKEYED, caller)
    for (const arg of [
      'var.flag ? 22 : var.port',
      'var.flag ? 22 : local.port',
    ]) {
      const scope = buildScope([{ variable: { x: [{}] } }])
      bindCallArguments(scope, [['x', D + arg + '}']], UNKEYED, mid)
      expect(resolveLiteral(D + 'var.x == 22 ? "a" : "b"}', scope)).toBe('a')
    }
  })
})

// 7c gates round 22: a module compares what Terraform passes, and refuses
// only what a conversion on the way may have changed — never text no number
// spells (a version, a CIDR), never a value a typed variable of its own
// settles, never one whose source declares no type.
describe('bindCallArguments — what a conversion on the way may change', () => {
  const D = '$' + '{'
  const caller = buildScope([
    {
      variable: {
        flag: [{ default: true }],
        zero: [{ default: 0 }],
        input: [{}],
        idx: [{ type: D + 'number}', default: 1 }],
        n: [{ type: D + 'number}', default: '4111111111111111111' }],
        card: [{ type: D + 'string}', default: 4111111111111111 }],
        big: [{ type: D + 'number}', default: '1e1000' }],
        plus: [{ type: D + 'number}', default: '+5' }],
        objs: [
          {
            type: D + 'map(object({ v = string }))}',
            default: { k: { v: '8.0.35' } },
          },
        ],
        nums: [
          {
            type: D + 'map(object({ v = number }))}',
            default: { k: { v: '+5' } },
          },
        ],
      },
      locals: [
        {
          subnet: '10.0.' + D + 'var.idx}.0/24',
          chosen: D + 'var.flag ? 22 : var.input}',
          pick: D + 'var.flag ? var.n : 5}',
        },
      ],
    },
  ])
  const bind = (
    raw: unknown,
    compare: string,
    opts: { el?: ForEachElement; forEach?: unknown; type?: string } = {},
  ) => {
    const x = opts.type === undefined ? {} : { type: D + opts.type + '}' }
    const scope = buildScope([{ variable: { x: [x] } }])
    bindCallArguments(
      scope,
      [['x', raw]],
      opts.el ?? UNKEYED,
      caller,
      opts.forEach,
    )
    return resolveLiteral(D + compare + ' ? "a" : "b"}', scope)
  }
  const field = D + 'each.value.v}'

  it.each([
    ['8.0.35'],
    ['10.0.1.0/24'],
    ['2024-01-01'],
    ['4111111111111111111'],
  ])('a field %j of a literal for_each is that text', (v) => {
    const forEach = { k: { v } }
    expect(
      bind(field, 'var.x == "' + v + '"', { el: el('k', { v }), forEach }),
    ).toBe('a')
  })

  it('a text field of a typed for_each is that text', () => {
    const opts = { el: el('k', { v: '8.0.35' }), forEach: D + 'var.objs}' }
    expect(bind(field, 'var.x == "8.0.35"', opts)).toBe('a')
  })

  // The collection's type converts "+5" to 5, and `==` converts neither
  // side: 5 is no text (7c gates round 24 — before `each.value` of a
  // collection named alone was typed, these were refused).
  it('number text in a typed number field is the number it spells', () => {
    const opts = { el: el('k', { v: '+5' }), forEach: D + 'var.nums}' }
    expect(bind(field, 'var.x == 5', opts)).toBe('a')
    expect(bind(field, 'var.x == "+5"', opts)).toBe('b')
    // A `string` variable makes it text: Terraform's "5".
    const typed = { ...opts, type: 'string' }
    expect(bind(field, 'var.x == "+5"', typed)).toBe('b')
    expect(bind(field, 'var.x == "5"', typed)).toBe('a')
  })

  it('a local holding a conditional has the type its branches unify to', () => {
    expect(bind(D + 'local.pick}', 'var.x == 4111111111111111111')).toBe('a')
  })

  it('a typed number field chosen beside text is the text Terraform writes', () => {
    // var.x of the module in between is the number "+5" spells; beside "s"
    // it is "5".
    const mid = buildScope([{ variable: { x: [{}], g: [{ default: true }] } }])
    const opts = { el: el('k', { v: '+5' }), forEach: D + 'var.nums}' }
    bindCallArguments(mid, [['x', field]], opts.el, caller, opts.forEach)
    const scope = buildScope([{ variable: { y: [{}] } }])
    bindCallArguments(scope, [['y', D + 'var.g ? var.x : "s"}']], UNKEYED, mid)
    expect(resolveLiteral(D + 'var.y == "+5" ? "a" : "b"}', scope)).toBe('b')
    expect(resolveLiteral(D + 'var.y == "5" ? "a" : "b"}', scope)).toBe('a')
  })

  it.each([
    [D + 'local.subnet}', 'var.x == "10.0.1.0/24"', 'a'],
    ['10.0.' + D + 'var.idx}.0/24', 'var.x == "10.0.1.0/24"', 'a'],
    [D + 'var.flag ? var.n : "x"}', 'var.x == "4111111111111111111"', 'a'],
    [D + 'var.flag ? 4111111111111111 : 5}', 'var.x == 4111111111111111', 'a'],
    [D + 'var.flag ? 0.0000001 : 5}', 'var.x == 0.0000001', 'a'],
    [D + 'var.flag ? 22 : max(var.zero, 1)}', 'var.x == 22', 'a'],
    [D + 'var.flag ? 22 : max(var.zero, 1)}', 'var.x == "22"', 'b'],
    [D + 'var.flag ? 22 : upper(var.input)}', 'var.x == "22"', 'a'],
    // A literal no double holds: its own text, and its own number.
    [
      D + 'var.flag ? 5.0000000000000001 : "x"}',
      'var.x == "5.0000000000000001"',
      'a',
    ],
    [D + 'var.flag ? 5.0000000000000001 : "x"}', 'var.x == "5"', 'b'],
    [D + 'var.flag ? 5.0000000000000001 : 0}', 'var.x == 5', 'b'],
  ])('%s, then %s, is %j', (raw, compare, want) => {
    expect(bind(raw, compare)).toBe(want)
  })

  it('a typed variable of its own settles a conditional beside an unknown', () => {
    const raw = D + 'var.flag ? 22 : var.input}'
    expect(bind(raw, 'var.x == 22', { type: 'number' })).toBe('a')
    expect(bind(raw, 'var.x == "22"', { type: 'string' })).toBe('a')
    expect(
      bind(D + 'var.flag ? var.n : "x"}', 'var.x == "4111111111111111111"', {
        type: 'string',
      }),
    ).toBe('a')
  })

  it('a conditional beside an unknown, held by a local or an element, cannot be compared', () => {
    expect(bind(D + 'local.chosen}', 'var.x == "22"')).toBeUndefined()
    expect(bind(D + 'local.chosen}', 'var.x == 22')).toBeUndefined()
    const forEach = { a: D + 'var.flag ? 22 : var.input}' }
    const opts = { el: el('a', forEach.a), forEach }
    expect(bind(D + 'each.value}', 'var.x == "22"', opts)).toBeUndefined()
  })

  it('a typed number in a template is the text Terraform writes for it', () => {
    expect(resolveLiteral(D + 'var.plus}-x', caller)).toBe('5-x')
    // One pluvian cannot write stays as written: still a constant (7c gates
    // round 24 — left unknown, `password = "pw${var.n}"` passed).
    expect(resolveLiteral(D + 'var.big}-x', caller)).toBe('1e1000-x')
    expect(bind(D + 'var.plus} ', 'var.x == "5 "')).toBe('a')
    expect(bind(D + 'var.plus} ', 'var.x == "+5 "')).toBe('b')
  })

  it('-0 chosen beside text is text pluvian cannot write', () => {
    expect(bind(D + 'var.flag ? -0 : "x"}', 'var.x == "0"')).toBeUndefined()
    expect(bind(D + 'var.flag ? -0 : 5}', 'var.x == 0')).toBe('a')
  })

  it('number text pluvian cannot write as Terraform does, chosen beside text, is unknown', () => {
    const raw = D + 'var.flag ? var.big : "x"}'
    expect(bind(raw, 'var.x == "1e1000"')).toBeUndefined()
    expect(bind(raw, 'var.x != "1e1000"')).toBeUndefined()
  })

  it('a number a string variable holds is that number to a number variable', () => {
    expect(
      bind(D + 'var.card}', 'var.x == 4111111111111111', { type: 'number' }),
    ).toBe('a')
  })

  it('binds a large literal for_each in time linear in its size', () => {
    const forEach: Record<string, unknown> = {}
    for (let i = 0; i < 3000; i++) forEach['k' + i] = { v: 'x' + i }
    // A field, and the whole element: each reads the whole collection once.
    const args = Array.from(
      { length: 20 },
      (_, i) => ['a' + i, i % 2 === 0 ? field : D + 'each.value}'] as const,
    )
    const start = performance.now()
    for (let i = 0; i < 3000; i++) {
      const scope = buildScope([{ variable: {} }])
      bindCallArguments(
        scope,
        args,
        el('k' + i, forEach['k' + i]),
        caller,
        forEach,
      )
    }
    expect(performance.now() - start).toBeLessThan(3000)
  })
})

// 7c gates round 24: a route is "typed" only through text a `number`
// conversion kept as written — never through a `string`, `any`, `set(string)`
// or `map(bool)` variable, nor an object's text field, nor a map's keys.
describe('bindCallArguments — only text a conversion kept is refused', () => {
  const D = '$' + '{'
  const phone = '+15551234567'
  const caller = buildScope([
    {
      variable: {
        flag: [{ default: true }],
        no: [{ default: false }],
        input: [{}],
        phone: [{ type: D + 'string}', default: phone }],
        anyphone: [{ type: D + 'any}', default: phone }],
        phones: [{ type: D + 'set(string)}', default: [phone] }],
        strmap: [
          { type: D + 'map(string)}', default: { '012345678901': 'x' } },
        ],
        nummap: [{ type: D + 'map(number)}', default: { '012345678901': 5 } }],
        boolmap: [{ type: D + 'map(bool)}', default: { [phone]: true } }],
        people: [
          {
            type: D + 'map(object({ phone = string, port = number }))}',
            default: { a: { phone, port: 22 } },
          },
        ],
        nums: [
          {
            type: D + 'map(object({ v = number }))}',
            default: { k: { v: '+5' } },
          },
        ],
        major: [{ type: D + 'number}', default: 8 }],
        plus: [{ type: D + 'number}', default: '+5' }],
        cfg: [
          { type: D + 'object({ port = number })}', default: { port: '5' } },
        ],
        tup: [{ type: D + 'tuple([number, string])}', default: ['5', 'x'] }],
        keyednums: [{ type: D + 'map(number)}', default: { [phone]: '+5' } }],
        'my-map': [{ type: D + 'map(string)}', default: { k: 'x' } }],
        lists: [{ type: D + 'map(list(number))}', default: { k: ['+5'] } }],
        cfgany: [
          { type: D + 'object({ port = any })}', default: { port: 22 } },
        ],
        objp: [
          {
            type: D + 'object({ a = number, b = string })}',
            default: { a: 22, b: 'x' },
          },
        ],
      },
      locals: [{ lcfg: { port: 80 }, k: 'k' }],
    },
  ])
  const bind = (
    raw: unknown,
    compare: string,
    opts: {
      el?: ForEachElement
      forEach?: unknown
      type?: string
      from?: Scope
    } = {},
  ) => {
    const x = opts.type === undefined ? {} : { type: D + opts.type + '}' }
    const scope = buildScope([{ variable: { x: [x] } }])
    bindCallArguments(
      scope,
      [['x', raw]],
      opts.el ?? UNKEYED,
      opts.from ?? caller,
      opts.forEach,
    )
    return resolveLiteral(D + compare + ' ? "a" : "b"}', scope)
  }
  const is = 'var.x == "' + phone + '"'

  it.each([
    [
      'each.key of toset([var.phone])',
      D + 'each.key}',
      D + 'toset([var.phone])}',
      phone,
      phone,
    ],
    [
      'each.value of { a = var.phone }',
      D + 'each.value}',
      { a: D + 'var.phone}' },
      'a',
      phone,
    ],
    [
      'each.value of a set(string)',
      D + 'each.value}',
      D + 'var.phones}',
      phone,
      phone,
    ],
    [
      'each.key of a map(bool)',
      D + 'each.key}',
      D + 'var.boolmap}',
      phone,
      true,
    ],
    [
      'a text field of a map(object) with a number field',
      D + 'each.value.phone}',
      D + 'var.people}',
      'a',
      { phone, port: 22 },
    ],
  ])('%s is that text', (_, raw, forEach, key, value) => {
    expect(bind(raw, is, { el: el(key, value), forEach })).toBe('a')
  })

  it('the keys of a typed map are never converted', () => {
    for (const map of ['strmap', 'nummap']) {
      const opts = {
        el: el('012345678901', 5),
        forEach: D + 'var.' + map + '}',
      }
      expect(bind(D + 'each.key}', 'var.x == "012345678901"', opts)).toBe('a')
    }
  })

  it('a variable of type any holds what it is given', () => {
    expect(bind(D + 'var.anyphone}', is)).toBe('a')
    expect(bind(D + 'var.anyphone}', is, { type: 'string' })).toBe('a')
  })

  it('text built from a converted number is that text', () => {
    const raw = D + 'var.major}.0'
    expect(bind(raw, 'var.x == "8.0"', { type: 'string' })).toBe('a')
    expect(bind(raw, 'var.x == "8.0"')).toBe('a')
  })

  it('number text a number field kept compares as its number', () => {
    const opts = { el: el('k', { v: '+5' }), forEach: D + 'var.nums}' }
    expect(bind(D + 'each.value.v}', 'var.x == 5', opts)).toBe('a')
  })

  // A module variable bound to it, read by a call it makes: an element
  // written as a reference is not typed by what it names, so it is refused
  // (Terraform: "a"), never read as the text "+5".
  it('number text kept is refused through an element naming it', () => {
    const mid = buildScope([{ variable: { m: [{}] } }])
    bindCallArguments(mid, [['m', D + 'var.plus}']], UNKEYED, caller)
    const forEach = { k: D + 'var.m}' }
    const opts = { el: el('k', '+5'), forEach, from: mid }
    expect(bind(D + 'each.value}', 'var.x == 5', opts)).toBeUndefined()
    expect(bind(D + 'each.value}', 'var.x == "+5"', opts)).toBeUndefined()
  })

  // Quality F5: a branch pluvian cannot write refuses only when chosen.
  it('text chosen beside number text pluvian cannot write is that text', () => {
    expect(bind(D + 'var.flag ? "s" : -0}', 'var.x == "s"')).toBe('a')
    expect(bind(D + 'var.no ? "s" : -0}', 'var.x == "0"')).toBeUndefined()
  })

  // Quality F2: types pluvian can tell.
  it.each([
    ['var.flag ? 22 : 5-3', 'var.x == 22', 'a'],
    ['var.flag ? 22 : 5 -3', 'var.x == 22', 'a'],
    ['var.flag ? 22 : core::max(1, 2)', 'var.x == 22', 'a'],
    ['var.flag ? 22 : var.cfg.port', 'var.x == 22', 'a'],
    ['var.flag ? 22 : local.lcfg.port', 'var.x == 22', 'a'],
    ['var.flag ? 22 : local.lcfg["port"]', 'var.x == 22', 'a'],
    // Quality F3: an object's or tuple's declared type, not what it holds
    // (`"5"`, a number to Terraform).
    ['var.flag ? 22 : var.cfg["port"]', 'var.x == 22', 'a'],
    ['var.flag ? 22 : var.tup[0]', 'var.x == 22', 'a'],
    ['var.flag ? 22 : var.tup[1]', 'var.x == "22"', 'a'],
  ])('%s, then %s, is %j', (arg, compare, want) => {
    expect(bind(D + arg + '}', compare)).toBe(want)
  })

  it('a conditional nested past eight is still typed', () => {
    let arg = '9'
    for (let i = 0; i < 12; i++) arg = '(var.no ? ' + i + ' : ' + arg + ')'
    expect(bind(D + 'var.flag ? 22 : ' + arg + '}', 'var.x == 22')).toBe('a')
  })

  it('an element of a typed collection named alone has its element type', () => {
    const from = buildScope([
      {
        variable: {
          m: [
            {
              type: D + 'map(number)}',
              default: { a: '4111111111111111111' },
            },
          ],
        },
      },
    ])
    const opts = {
      el: el('a', '4111111111111111111'),
      forEach: D + 'var.m}',
      from,
    }
    expect(bind(D + 'each.value}', 'var.x == 4111111111111111111', opts)).toBe(
      'a',
    )
  })

  it('templatefile gives a template that is one interpolation that value’s type', () => {
    expect(
      bind(D + 'var.flag ? 22 : templatefile("t.tpl", {})}', 'var.x == 22'),
    ).toBeUndefined()
  })

  it('an element field is typed by the element', () => {
    const forEach = { a: { port: 80 } }
    const opts = { el: el('a', { port: 80 }), forEach }
    expect(
      bind(D + 'var.flag ? 22 : each.value.port}', 'var.x == 22', opts),
    ).toBe('a')
  })

  // Quality F2: one element pluvian cannot type leaves its siblings alone.
  it('an element is refused for its own conditional, not a sibling’s', () => {
    const forEach = { a: 22, b: D + 'var.flag ? 1 : var.input}' }
    expect(
      bind(D + 'each.value}', 'var.x == 22', { el: el('a', 22), forEach }),
    ).toBe('a')
    expect(
      bind(D + 'each.value}', 'var.x == 1', {
        el: el('b', forEach.b),
        forEach,
      }),
    ).toBeUndefined()
  })

  it('a typed field passed on through a module keeps its type', () => {
    const mid = buildScope([{ variable: { m: [{}] } }])
    const opts = { el: el('k', { v: '+5' }), forEach: D + 'var.nums}' }
    bindCallArguments(
      mid,
      [['m', D + 'each.value.v}']],
      opts.el,
      caller,
      opts.forEach,
    )
    expect(bind(D + 'var.m}', 'var.x == "+5"', { from: mid })).toBe('b')
    expect(bind(D + 'var.m}', 'var.x == 5', { from: mid })).toBe('a')
  })

  // Security F5: a route cut short by the depth is not reused where more is
  // left. The first read goes 15 levels into a collection, where
  // `${local.ver}` is cut short; read again whole, it is the phone number.
  // (A chain of locals never got there: past eight, its value is unresolved,
  // so no route was read — mutants round 24.)
  it('a route read past the depth does not change a shallower one', () => {
    let nested: unknown = D + 'local.ver}'
    for (let i = 0; i < 14; i++) nested = { a: nested }
    const deep = buildScope([
      { variable: {}, locals: [{ ver: phone, nested }] },
    ])
    bind(D + 'each.value}', is, {
      el: el('k', phone),
      forEach: D + 'local.nested}',
      from: deep,
    })
    expect(bind(D + 'local.ver}', is, { from: deep })).toBe('a')
  })

  // Mutants round 24: what the tests above left unchecked.
  it('each.key of a map whose values a type kept is the key', () => {
    const forEach = D + 'var.keyednums}'
    const opts = { el: el(phone, '+5'), forEach, type: 'string' }
    expect(bind(D + 'each.key}', is, opts)).toBe('a')
  })

  // `var.my-map` is one name: no subtraction, so no number. Its element is
  // text (Terraform: "22", so false); a dynamic index is not read, so the
  // comparison is refused.
  it('a name with a hyphen is no subtraction', () => {
    const raw = D + 'var.flag ? 22 : var.my-map[local.k]}'
    expect(bind(raw, 'var.x == 22')).toBeUndefined()
  })

  // `var.lists` is `map(list(number))` holding ["+5"]: each.value is [5], and
  // a module iterating it reads 5.
  it('a whole element of a typed collection carries its type on', () => {
    const mid = buildScope([{ variable: { x: [{}] } }])
    bindCallArguments(
      mid,
      [['x', D + 'each.value}']],
      el('k', ['+5']),
      caller,
      D + 'var.lists}',
    )
    const forEach = D + 'toset(var.x)}'
    const opts = { el: el('+5', '+5'), forEach, from: mid }
    expect(bind(D + 'each.value}', 'var.x == 5', opts)).toBe('a')
  })

  it('an `any` part is typed by the value it holds', () => {
    const raw = D + 'var.no ? var.cfgany.port : 22}'
    expect(bind(raw, 'var.x == 22')).toBe('a')
  })

  // `var.objp` is an object: its element "a" is a number, so beside text the
  // module one further on reads "22".
  it('an element of an object-typed for_each has its attribute’s type', () => {
    const mid = buildScope([
      { variable: { x: [{}], flag: [{ default: true }] } },
    ])
    bindCallArguments(
      mid,
      [['x', D + 'each.value}']],
      el('a', 22),
      caller,
      D + 'var.objp}',
    )
    const raw = D + 'var.flag ? var.x : "s"}'
    expect(bind(raw, 'var.x == "22"', { from: mid })).toBe('a')
    // The element as a branch: a number beside a number is that number.
    const opts = { el: el('a', 22), forEach: D + 'var.objp}' }
    expect(bind(D + 'var.no ? 5 : each.value}', 'var.x == 22', opts)).toBe('a')
  })

  it('a `?` without its `:` is no conditional', () => {
    expect(resolveLiteral(D + 'var.flag ? "a"}', caller)).toBeUndefined()
    expect(resolveLiteral(D + 'var.no ? "a"}', caller)).toBeUndefined()
  })
})

// 7c gates round 24: what a scope's values are typed by is worked out once —
// not again for every instance, every argument, every branch.
describe('typing a value — bounded work', () => {
  const D = '$' + '{'
  const big = 'x'.repeat(100_000)

  it('a conditional over a chain of conditional locals, for many instances', () => {
    const text = '"' + big + '"'
    const locals: Record<string, string> = {
      c3: D + 'var.b ? ' + text + ' : ' + text + '}',
    }
    for (let i = 0; i < 3; i++)
      locals['c' + i] =
        D + 'var.b ? local.c' + (i + 1) + ' : local.c' + (i + 1) + '}'
    const scope = buildScope([
      { variable: { b: [{ default: true }] }, locals: [locals] },
    ])
    const start = performance.now()
    for (let i = 0; i < 300; i++) {
      const instance = new Map(scope)
      instance.set('count.index', i)
      // Beside text, 5 is text.
      expect(resolveLiteral(D + 'var.b ? 5 : local.c0}', instance)).toBe('5')
    }
    expect(performance.now() - start).toBeLessThan(1500)
  })

  it('a long conditional argument, for many instances of a call', () => {
    let tree = '"' + 'L'.repeat(300) + '"'
    for (let i = 0; i < 8; i++) tree = '(var.c ? ' + tree + ' : ' + tree + ')'
    const raw = D + 'var.b ? 22 : ' + tree + '}'
    const caller = buildScope([
      { variable: { b: [{ default: true }], c: [{ default: true }] } },
    ])
    const start = performance.now()
    for (let i = 0; i < 2000; i++) {
      const scope = buildScope([{ variable: { p: [{}] } }])
      bindCallArguments(scope, [['p', raw]], el('k' + i, i), caller, {})
    }
    expect(performance.now() - start).toBeLessThan(1500)
  })

  // The argument's text is read once for all the instances: read again for
  // each, a 15 KB argument made 3000 instances 6× slower than `main` (7c
  // gates round 24). Long text costs about what short text costs, on the
  // best of five runs; wall or CPU, the smaller ratio.
  it('a long argument is read once for all the instances of a call', () => {
    // A chain deeper than the typing reads: the argument's type is not told,
    // so its route is read (as in the gate's case).
    const locals: Record<string, string> = { l20: D + 'var.flag ? 1 : 2}' }
    for (let i = 0; i < 20; i++)
      locals['l' + i] = D + 'var.flag ? ' + i + ' : local.l' + (i + 1) + '}'
    const caller = buildScope([
      { variable: { flag: [{ default: true }] }, locals: [locals] },
    ])
    const argument = (levels: number): string => {
      let tree = 'local.l0'
      for (let i = 0; i < levels; i++)
        tree = '(var.flag ? ' + tree + ' : ' + tree + ')'
      return D + 'var.flag ? 1 : ' + tree + '}'
    }
    const bind = (raw: string) => () => {
      for (let i = 0; i < 1000; i++) {
        const scope = buildScope([{ variable: { a0: [{}] } }])
        bindCallArguments(scope, [['a0', raw]], el('k' + i, i), caller, {})
        expect(scope.get('var.a0')).toBe(1)
      }
    }
    const time = (f: () => void): { wall: number; cpu: number } => {
      const c0 = process.cpuUsage()
      const t0 = performance.now()
      f()
      const wall = performance.now() - t0
      const c = process.cpuUsage(c0)
      return { wall, cpu: (c.user + c.system) / 1000 }
    }
    const short = bind(argument(1))
    const long = bind(argument(9))
    const best = {
      short: { wall: Infinity, cpu: Infinity },
      long: { wall: Infinity, cpu: Infinity },
    }
    for (let k = 0; k < 5; k++)
      for (const [size, f] of [
        ['short', short],
        ['long', long],
      ] as const) {
        const t = time(f)
        best[size].wall = Math.min(best[size].wall, t.wall)
        best[size].cpu = Math.min(best[size].cpu, t.cpu)
      }
    const ratio = Math.min(
      best.long.wall / best.short.wall,
      best.long.cpu / Math.max(best.short.cpu, 0.001),
    )
    expect(ratio).toBeLessThan(4)
  }, 120_000)

  it('an argument no conversion could change reads no route', () => {
    const list = Array.from({ length: 20_000 }, (_, i) => 's' + i)
    const start = performance.now()
    for (let i = 0; i < 1000; i++) {
      const caller = buildScope([{ variable: {}, locals: [{ big: list }] }])
      const scope = buildScope([{ variable: { x: [{}] } }])
      bindCallArguments(scope, [['x', D + 'local.big[0]}']], UNKEYED, caller)
    }
    expect(performance.now() - start).toBeLessThan(1500)
  })
})
