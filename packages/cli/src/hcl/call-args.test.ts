import { describe, it, expect } from 'vitest'
import {
  bindCallArguments,
  callArgument,
  callFromOutside,
  UNKNOWN_ARGUMENT,
} from './call-args'
import type { ForEachElement, Scope } from './normalize'
import {
  argumentFromOutside,
  argumentGiven,
  ELEMENT_FROM_OUTSIDE,
  ELEMENT_GIVEN,
  SharedTexts,
  TEXTS,
} from './outside'
import { ROOT_SCOPE } from './unwritten'
import { CALLER, Later, now } from './without-given'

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
    for (const enc of ['$${each.key}', '%{if each.key == "a"}x%{endif}'])
      expect(
        callArgument('${each.value.enc}', el('k', { enc }), enclosing()),
      ).toBe(UNKNOWN_ARGUMENT)
    // …and one that settles is the caller's own element (`outer`), not the call's.
    expect(
      callArgument(
        '${each.value.enc}',
        el('k', { enc: '${each.key}' }),
        enclosing(),
      ),
    ).toBe('outer')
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
      '${each.key == "k" ? "HTTPS" : "HTTP"}', // comparisons are not modeled
    ])
      expect(callArgument(raw, e, enclosing())).toBe(UNKNOWN_ARGUMENT)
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
    const raw = '%{if each.key == "k"}HTTPS%{else}HTTP%{endif}'
    expect(callArgument(raw, el('k', 1), enclosing())).toBe(UNKNOWN_ARGUMENT)
    expect(callArgument(raw, UNKEYED, enclosing())).toBe(UNKNOWN_ARGUMENT)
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
    // make it an interpolation that resolves to "HTTPS".
    for (const key of ['$', '%', 'a$'])
      expect(
        callArgument('${each.key}{local.ok}', el(key, 1), enclosing()),
      ).toBe(UNKNOWN_ARGUMENT)
  })

  // Terraform yields the literal text `${each.key}`, but the resolver does not
  // honour the escape: raw, a child resource with its own `for_each` would
  // read `$` + ITS key (ROADMAP, "Template directives and escapes").
  it('an escaped `$${each.key}` / `%%{…each.key…}` is unknown, never raw text', () => {
    for (const raw of ['$${each.key}', '%%{if each.key == "k"}x%%{endif}'])
      expect(callArgument(raw, el('k', 1), enclosing())).toBe(UNKNOWN_ARGUMENT)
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

  // Carried, documented (ROADMAP, "Compound module-call arguments in the
  // caller's scope"): pinned so a fix changes it on purpose.
  it('a compound caller string that does not settle is kept as written (known gap)', () => {
    expect(callArgument('${var.nope}-logs', el('k', 1), enclosing())).toBe(
      '${var.nope}-logs',
    )
  })

  it('a joined condition that does not settle is never left for the module to decide', () => {
    const arg = (expr: string) =>
      callArgument(interp(expr), UNKEYED, enclosing())
    // `var.on` has no value here. The module can have one of its own.
    for (const condition of [
      'var.on && var.env == "prd"',
      'var.on || var.env != "prd"',
      'var.env != "${var.on}"',
      '!var.on',
      '! /* no */ var.on',
      '! (var.on)',
    ])
      expect([condition, arg(condition)]).toEqual([condition, UNKNOWN_ARGUMENT])
    expect(callArgument('x-${!var.on ? "a" : "b"}', UNKEYED, enclosing())).toBe(
      UNKNOWN_ARGUMENT,
    )
    // What a conditional can give is still seen: a resource can be in it.
    const [start, end] = UNKNOWN_ARGUMENT.split('}')
    for (const condition of [
      // The module can have a local of that name, with such a condition in it.
      'local.on',
      'var.on && var.x',
      '(var.on)',
      '(var.on) /* yes */',
      'var.on /* yes */',
      'var.on == "x${var.x}"',
      '!var.on',
      'var.env == "?" && var.on',
      'var.env == "x${"?"}" && var.on',
    ])
      expect(
        // A comment leaves spaces.
        String(arg(`${condition} ? aws_kms_key.a.arn : var.b`)).replace(
          / +/g,
          ' ',
        ),
      ).toBe(`${start} ? aws_kms_key.a.arn : var.b}${end}`)
    expect(arg('var.on ? var.x ? 1 : 2 : 3')).toBe(
      `${start} ? ${UNKNOWN_ARGUMENT.slice(2, -1)} ? 1 : 2 : 3}${end}`,
    )
    expect(arg('var.env == "prd" && !(var.env == "x") ? 1 : 2')).toBe(1)
    // Other text is kept, also if `&&` or `?` is in it.
    for (const text of [
      'yum update && echo ${var.on} ! (done)?',
      '${var.on} && ${aws_kms_key.a.arn}',
      interp('merge(var.tags, { a = "b" })'),
      // One comparison, or a switch (known gap).
      interp('var.on == "x"'),
      interp('var.on == "x" ? 1 : var.x ? 2 : 3'),
    ])
      expect(callArgument(text, UNKEYED, enclosing())).toBe(text)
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

describe('callFromOutside', () => {
  it('marks an argument too large to walk, without failing (the safe answer)', () => {
    const big = Array.from({ length: 200_000 }, () => 'x')
    const r = callFromOutside([['items', big]], undefined, new Map())
    expect([...r.args]).toEqual(['items'])
    expect(r.element).toBe(false)
  })

  // An argument's each.* is THIS call's element, never the one the caller
  // itself was called with (E1).
  it("judges an argument's each.* by this call's for_each alone", () => {
    const enclosingFromOutside: Scope = new Map<string, unknown>([
      [ELEMENT_FROM_OUTSIDE, true],
    ])
    const written = callFromOutside(
      [['first', interp('each.value')]],
      { x: true },
      enclosingFromOutside,
    )
    expect([...written.args]).toEqual([])
    expect(written.element).toBe(false)

    const fromOutside = callFromOutside(
      [['first', interp('each.value')]],
      interp('var.envs'),
      new Map<string, unknown>([
        ['var.envs', { x: true }],
        [argumentFromOutside('envs'), true],
      ]),
    )
    expect([...fromOutside.args]).toEqual(['first'])
    expect(fromOutside.element).toBe(true)
  })

  // A `for_each` is read where it is written: its each.* is the enclosing
  // call's element, so the caller's mark judges it.
  it("judges a for_each's each.* by the enclosing call's element", () => {
    const enclosing = (mark: boolean): Scope =>
      new Map<string, unknown>(mark ? [[ELEMENT_FROM_OUTSIDE, true]] : [])
    const args = [['first', interp('each.value')]] as const
    const fe = interp('each.value')
    const marked = callFromOutside(args, fe, enclosing(true))
    expect(marked.element).toBe(true)
    expect([...marked.args]).toEqual(['first'])
    expect(callFromOutside(args, fe, enclosing(false)).element).toBe(false)
  })
})

describe('callArgument — the conditions in a call that does not settle', () => {
  const given = (text: string) =>
    callArgument(interp(text), UNKEYED, new Map<string, unknown>())
  const U = UNKNOWN_ARGUMENT.slice(2, -1)

  it('takes them out, and leaves the rest', () => {
    for (const [text, expected] of [
      [
        'merge({ a = "b" }, { c = local.on ? "d" : "e" })',
        `merge({ a = "b" }, { c = ${U} ? "d" : "e" })`,
      ],
      [
        'merge(var.tags, { c = (var.a) && f(var.b) ? var.d : local.e })',
        `merge(var.tags, { c = ${U} ? var.d : local.e })`,
      ],
      [
        'merge(var.tags, { c = !var.a, d = [var.b] })',
        `merge(var.tags, { c = ${U}, d = [var.b] })`,
      ],
      [
        'merge(var.tags, var.a && var.b ? { c = 1 } : {})',
        `merge(var.tags, ${U} ? { c = 1 } : {})`,
      ],
      [
        'concat([var.a || var.b ? "c" : "d"], [])',
        `concat([${U} ? "c" : "d"], [])`,
      ],
      // Also in a text.
      [
        'merge(var.tags, { c = "d-${local.on ? "e" : "f"}", g = "${var.h}" })',
        `merge(var.tags, { c = "${'$'}{${U}}", g = "${'$'}{var.h}" })`,
      ],
      // One in a branch, and one in another.
      [
        'var.a || var.b ? var.c : var.d == "e" ? var.f : "g"',
        `${U} ? var.c : ${U} ? var.f : "g"`,
      ],
      [
        '[(var.a ? var.b : var.c) == "d" ? [var.e] : !var.f, var.a <= 1]',
        `[${U} ? [var.e] : ${U}, var.a <= 1]`,
      ],
    ] as const)
      expect([text, given(text)]).toEqual([text, interp(expected)])
  })

  it('leaves a text that only looks like one', () => {
    for (const text of [
      'merge(var.tags, { note = "r && d", more = "(a) ? !var.b" })',
      'merge(var.tags, { c = var.on ? "a" : "b" })',
      'merge({ note = "r && d" }, { c = var.on ? "a" : "b" })',
    ])
      expect(given(text)).toBe(interp(text))
  })
})

describe('bindCallArguments — what may be set from outside', () => {
  const args = [['first', true]] as const

  it("marks a keyed element's each.* in the module when the for_each is from outside", () => {
    const m: Scope = new Map()
    bindCallArguments(m, args, el('x', true), new Map(), {
      args: new Set(['first']),
      element: true,
    })
    expect(m.get(ELEMENT_FROM_OUTSIDE)).toBe(true)
    expect(m.get(argumentFromOutside('first'))).toBe(true)
  })

  it("passes the root's shared texts on to the module", () => {
    const texts = new SharedTexts()
    const m: Scope = new Map()
    bindCallArguments(m, [], UNKEYED, new Map([[TEXTS, texts]]))
    expect(m.get(TEXTS)).toBe(texts)
  })

  it('marks nothing for a call written in the files, or an unkeyed element', () => {
    const written: Scope = new Map()
    bindCallArguments(written, args, el('x', true), new Map())
    expect(written.has(ELEMENT_FROM_OUTSIDE)).toBe(false)
    expect(written.has(argumentFromOutside('first'))).toBe(false)

    const unkeyed: Scope = new Map()
    bindCallArguments(unkeyed, args, UNKEYED, new Map(), {
      args: new Set(),
      element: true,
    })
    expect(unkeyed.has(ELEMENT_FROM_OUTSIDE)).toBe(false)
  })
})

describe('bindCallArguments — an argument that reads a text that the caller was given', () => {
  // What the call of the caller gave it: an expression in it has the names of
  // that call, and the caller has a variable `env` of its own.
  const GIVEN = { environment: interp('var.env'), Name: 'x' }
  const caller = (more: [string, unknown][] = []): Scope =>
    new Map<string, unknown>([
      ['var.tags', GIVEN],
      ['var.env', 'development'],
      ['var.own', { environment: 'staging' }],
      ['var.envs', [interp('var.env')]],
      ['local.t', interp('var.tags')],
      ...more,
    ])
  const bound = (
    args: [string, unknown][],
    from: Scope,
    forEach?: unknown,
    element: ForEachElement = UNKEYED,
  ): Scope => {
    const m: Scope = new Map()
    bindCallArguments(
      m,
      args,
      element,
      from,
      callFromOutside(args, forEach, from),
    )
    return m
  }

  /** What an argument is marked with, read now. */
  const mark = (m: Scope, name: string): unknown =>
    now(m.get(argumentGiven(name)))
  /** `GIVEN` without the text that the caller of the caller did not work out. */
  const WITHOUT = { environment: UNKNOWN_ARGUMENT, Name: 'x' }

  it('marks it with the argument as it is bound without what the caller was given', () => {
    for (const text of ['var.tags', 'local.t']) {
      const m = bound([['tags', interp(text)]], caller())
      expect(mark(m, 'tags')).toEqual(WITHOUT)
      // What the variable holds was worked out with a name of the caller.
      expect(m.get('var.tags')).toEqual({
        environment: 'development',
        Name: 'x',
      })
    }
  })

  it('marks it for later: nothing is worked out before the mark is read', () => {
    const m = bound([['tags', interp('var.tags')]], caller())
    expect(m.get(argumentGiven('tags'))).toBeInstanceOf(Later)
  })

  it('leaves what does not settle there as written, as the binder does', () => {
    for (const value of [
      interp('merge(var.tags, { Name = "y" })'),
      interp('var.tags.environment'),
    ]) {
      const m = bound([['tags', value]], caller())
      expect(mark(m, 'tags')).toBe(value)
    }
    const m = bound([['tags', [interp('local.t')]]], caller())
    expect(mark(m, 'tags')).toEqual([WITHOUT])
  })

  it('binds a map that the call writes key by key: a value of the caller itself is worked out', () => {
    const tags = {
      environment: interp('var.env'),
      Name: interp('var.tags.Name'),
      inner: interp('var.tags'),
      team: 'x',
    }
    const m = bound([['tags', tags]], caller())
    expect(mark(m, 'tags')).toEqual({
      environment: 'development',
      Name: interp('var.tags.Name'),
      inner: WITHOUT,
      team: 'x',
    })
    // The value of the argument is as it was.
    expect(m.get('var.tags')).toEqual(callArgument(tags, UNKEYED, caller()))
  })

  it('marks a map that is too large to bind with the unknown', () => {
    const large = {
      ...Object.fromEntries(
        Array.from({ length: 10_001 }, (_, i) => [`k${i}`, 'v']),
      ),
      Name: interp('var.tags.Name'),
    }
    const m = bound([['tags', large]], caller())
    expect(m.get('var.tags')).toBe(UNKNOWN_ARGUMENT)
    expect(mark(m, 'tags')).toBe(UNKNOWN_ARGUMENT)
  })

  it('marks none that the caller writes itself', () => {
    const m = bound(
      [
        ['tags', interp('var.own')],
        ['env', interp('var.env')],
        ['name', 'x'],
      ],
      caller(),
    )
    for (const name of ['tags', 'env', 'name'])
      expect(m.has(argumentGiven(name))).toBe(false)
    expect(m.has(ELEMENT_GIVEN)).toBe(false)
  })

  it('marks none in a root', () => {
    const m = bound(
      [['tags', interp('var.tags')]],
      caller([[ROOT_SCOPE, true]]),
    )
    expect(m.has(argumentGiven('tags'))).toBe(false)
  })

  it('passes on what a marked variable is marked with, not what it holds', () => {
    for (const given of [GIVEN, new Later(() => GIVEN)]) {
      const marked = caller([[argumentGiven('own'), given]])
      const m = bound([['tags', interp('var.own')]], marked)
      expect(mark(m, 'tags')).toEqual(WITHOUT)
      expect(m.get('var.tags')).toEqual({ environment: 'staging' })
    }
  })

  it('marks what names each.* where the for_each reads such a text, in any form', () => {
    for (const forEach of [
      'var.envs',
      'toset(var.envs)',
      '{ for e in var.envs : e => e }',
    ]) {
      const m = bound(
        [
          ['tags', { environment: interp('each.key') }],
          ['name', 'x'],
        ],
        caller(),
        interp(forEach),
        el('development', 'development'),
      )
      // Without what the caller was given, no element has this key.
      expect(mark(m, 'tags')).toEqual({ environment: UNKNOWN_ARGUMENT })
      expect(m.has(argumentGiven('name'))).toBe(false)
      expect(m.get(ELEMENT_GIVEN)).toBe(true)
    }
  })

  it('binds a part of the element that the caller of the caller worked out, beside one that it did not', () => {
    const sets = {
      production: { env: 'staging', key: interp('aws_kms_key.k.arn') },
    }
    const args: [string, unknown][] = [
      ['env', interp('each.value.env')],
      ['key', interp('each.value.key')],
      ['name', interp('each.key')],
      ['all', interp('each.value')],
      ['text', `db-${interp('each.key')}`],
    ]
    const m = bound(
      args,
      caller([['var.sets', sets]]),
      interp('var.sets'),
      el('production', sets.production),
    )
    expect(mark(m, 'env')).toBe('staging')
    expect(mark(m, 'key')).toBe(UNKNOWN_ARGUMENT)
    expect(mark(m, 'name')).toBe('production')
    expect(mark(m, 'all')).toEqual({ env: 'staging', key: UNKNOWN_ARGUMENT })
    expect(mark(m, 'text')).toBe('db-production')
  })

  it('the elements of a call share what an argument that names no each.* is marked with', () => {
    const from = caller()
    const args: [string, unknown][] = [
      ['tags', { environment: interp('var.tags.environment'), Name: 'x' }],
      ['one', { environment: interp('each.key'), Name: interp('var.tags') }],
    ]
    const fromOutside = callFromOutside(args, interp('var.envs'), from)
    const [a, b] = ['a', 'b'].map((key) => {
      const m: Scope = new Map()
      bindCallArguments(m, args, el(key, key), from, fromOutside)
      return m
    }) as [Scope, Scope]
    expect(mark(a, 'tags')).toBe(mark(b, 'tags'))
    // One that names the element is each element's own.
    expect(mark(a, 'one')).not.toBe(mark(b, 'one'))
    expect(mark(a, 'one')).toEqual(mark(b, 'one'))
  })

  it('marks each argument with its own value, where two of them name no each.*', () => {
    const m = bound(
      [
        ['tags', interp('var.tags')],
        ['more', { Name: interp('var.tags') }],
      ],
      caller(),
    )
    expect(mark(m, 'tags')).toEqual(WITHOUT)
    expect(mark(m, 'more')).toEqual({ Name: WITHOUT })
  })

  it('binds in the scope of the caller that the call is bound in, with the marks of the one it was judged in', () => {
    // As for a root with `.tfvars` files: the same call, bound a second time
    // in the caller's scope without them.
    const args: [string, unknown][] = [
      ['tags', { environment: interp('var.env'), Name: interp('var.tags') }],
    ]
    const withFiles = caller()
    const withoutFiles = caller([['var.env', 'staging']])
    const fromOutside = callFromOutside(args, undefined, withFiles)
    const marks = [withFiles, withoutFiles].map((from) => {
      const m: Scope = new Map()
      bindCallArguments(m, args, UNKEYED, from, fromOutside)
      return mark(m, 'tags')
    })
    expect(marks).toEqual([
      { environment: 'development', Name: WITHOUT },
      { environment: 'staging', Name: WITHOUT },
    ])
  })

  it('not where the for_each is of what the caller writes itself', () => {
    const m = bound(
      [['tags', { environment: interp('each.key') }]],
      caller(),
      interp('var.own'),
      el('environment', 'staging'),
    )
    expect(m.has(argumentGiven('tags'))).toBe(false)
    expect(m.has(ELEMENT_GIVEN)).toBe(false)
  })

  it('marks the element where no argument names it, and no element where there is none', () => {
    const args: [string, unknown][] = [['name', 'x']]
    const m = bound(
      args,
      caller(),
      interp('var.envs'),
      el('development', 'development'),
    )
    expect(m.has(argumentGiven('name'))).toBe(false)
    expect(m.get(ELEMENT_GIVEN)).toBe(true)
    // A `for_each` that pluvian does not work out gives no element.
    expect(
      bound(args, caller(), interp('var.envs'), UNKEYED).has(ELEMENT_GIVEN),
    ).toBe(false)
  })

  it('says which scope of the caller the marks are bound in, and nothing where there is none', () => {
    const from = caller()
    expect(bound([['tags', interp('var.tags')]], from).get(CALLER)).toBe(from)
    // Only an element is marked.
    expect(
      bound(
        [['name', 'x']],
        from,
        interp('var.envs'),
        el('development', 'development'),
      ).get(CALLER),
    ).toBe(from)
    expect(bound([['tags', interp('var.own')]], from).has(CALLER)).toBe(false)
  })

  it('does not mark the name that stands for the unknown', () => {
    const name = UNKNOWN_ARGUMENT.slice('${var.'.length, -1)
    const m = bound(
      [
        [name, interp('var.tags')],
        ['tags', interp('var.tags')],
      ],
      caller(),
    )
    expect(m.has(argumentGiven('tags'))).toBe(true)
    expect(m.has(argumentGiven(name))).toBe(false)
    expect(m.has(`var.${name}`)).toBe(false)
  })

  it('leaves the value of the argument as it was', () => {
    const m = bound([['tags', interp('var.tags')]], caller())
    expect(m.get('var.tags')).toEqual(
      callArgument(interp('var.tags'), UNKEYED, caller()),
    )
  })
})
