import { describe, it, expect } from 'vitest'
import {
  callImports,
  declaredAddresses,
  importsOf,
  markOwnIteration,
  moduleImports,
  originIn,
  provenanceOf,
  withImports,
  writtenByCall,
  type ImportContext,
  type ImportTable,
  type Origin,
} from './imports'
import {
  buildScope,
  normalize,
  settledIn,
  type Hcl2JsonRoot,
} from './normalize'

// n4 (ROADMAP "Resource refs passed into a module"): a module argument is
// written in the CALLER, so a resource ref in it names the caller's resource.
// The child records, per address, where the call's text names it; a ref the
// module wrote itself names its own resource (7c gate round 3: provenance).

const ROOT = 'env/prd'
const CHILD = 'env/prd › modules/enc (enc)'
const OUTER = 'env/prd › modules/outer (outer)'
const ESCAPED = '$' + '$' + '{aws_s3_bucket.data.id}'
const ctx = (over: Partial<ImportContext> = {}): ImportContext => ({
  childDeclares: new Set(),
  childInstance: CHILD,
  bound: new Set(),
  callerDeclares: new Set(['aws_s3_bucket.data', 'aws_kms_key.main']),
  callerInstance: ROOT,
  callerImports: undefined,
  ...over,
})
const passed = (bound: unknown[], c = ctx()) =>
  Object.fromEntries(moduleImports(bound, c).passed)
/** A table as a call would record it. */
const table = (
  entries: Record<string, Origin>,
  over: Partial<Omit<ImportTable, 'passed'>> = {},
): ImportTable => ({
  passed: new Map(Object.entries(entries)),
  declares: new Set(),
  instance: CHILD,
  bound: new Set(),
  text: new Set(),
  ...over,
})

describe('moduleImports — where the call’s text names each address', () => {
  it('an address the caller declares lives in the caller’s instance', () => {
    expect(passed(['${aws_s3_bucket.data.id}'])).toEqual({
      'aws_s3_bucket.data': ROOT,
    })
  })

  it('an address only the module declares is not recorded (a caller ref to it is not valid)', () => {
    const c = ctx({
      childDeclares: new Set(['aws_iam_role.r']),
      callerDeclares: new Set(),
    })
    expect(passed(['${aws_iam_role.r.arn}'], c)).toEqual({})
  })

  it('an address the caller imported itself keeps that origin (nested calls)', () => {
    const c = ctx({
      callerDeclares: new Set(),
      callerImports: table({
        'aws_s3_bucket.data': ROOT,
        'aws_kms_key.main': [OUTER, ROOT],
      }),
    })
    expect(
      passed(['${aws_s3_bucket.data.id}', '${aws_kms_key.main.arn}'], c),
    ).toEqual({
      'aws_s3_bucket.data': ROOT,
      'aws_kms_key.main': [OUTER, ROOT],
    })
  })

  // Found by both 7c gates: a caller that declares the address AND received
  // it is itself ambiguous — passing it on must not settle it as the caller's.
  it('an address the caller both declares and imported stays ambiguous', () => {
    const c = ctx({
      callerImports: table(
        { 'aws_s3_bucket.data': OUTER },
        { declares: new Set(['aws_s3_bucket.data']), instance: ROOT },
      ),
    })
    expect(passed(['${aws_s3_bucket.data.id}'], c)).toEqual({
      'aws_s3_bucket.data': [ROOT, OUTER],
    })
  })

  it('an address nobody declares is not recorded (unchanged lookup)', () => {
    expect(passed(['${aws_iam_role.r.arn}', '${module.x.y}'])).toEqual({})
  })

  it('finds refs in lists, maps, around text, and several per string', () => {
    const bound = [
      ['${aws_s3_bucket.data["a"].id}'],
      { k: { arn: '${aws_kms_key.main.arn}/*' } },
      '${aws_s3_bucket.data.id}:${aws_kms_key.main.id}',
    ]
    expect(passed(bound)).toEqual({
      'aws_s3_bucket.data': ROOT,
      'aws_kms_key.main': ROOT,
    })
  })

  // 7c gate round 3: `LIVE_REF` read only a ref right after `${`, so the
  // operands of a conditional argument were never imported (a false pass).
  it('finds refs anywhere in an expression: operands, function arguments', () => {
    expect(
      passed([
        '${var.c ? aws_s3_bucket.data.id : aws_kms_key.main.arn}',
        '${one([aws_s3_bucket.data.id])}',
      ]),
    ).toEqual({ 'aws_s3_bucket.data': ROOT, 'aws_kms_key.main': ROOT })
  })

  it('an escaped `$${…}` is text, not a ref', () => {
    expect(passed([ESCAPED])).toEqual({})
  })

  it('walks a value shared many times once', () => {
    const shared = Array.from(
      { length: 1000 },
      () => '${aws_s3_bucket.data.id}',
    )
    const bound = Array.from({ length: 1000 }, () => shared)
    const t0 = performance.now()
    expect(passed(bound)).toEqual({ 'aws_s3_bucket.data': ROOT })
    expect(performance.now() - t0).toBeLessThan(1000)
  })

  it('the table carries what the module declares, its instance, and the bound keys', () => {
    const t = moduleImports(
      [],
      ctx({
        childDeclares: new Set(['aws_s3_bucket.data']),
        bound: new Set(['var.b']),
      }),
    )
    expect([...t.declares]).toEqual(['aws_s3_bucket.data'])
    expect(t.instance).toBe(CHILD)
    expect([...t.bound]).toEqual(['var.b'])
  })
})

describe('originIn — the instance a ref names, by where its text came from', () => {
  const both = table(
    { 'aws_s3_bucket.data': ROOT },
    { declares: new Set(['aws_s3_bucket.data']) },
  )

  it('the module’s own text names its own resource', () => {
    expect(originIn(both, 'aws_s3_bucket.data', 'own')).toBeUndefined()
  })

  it('the call’s text names the caller’s', () => {
    expect(originIn(both, 'aws_s3_bucket.data', 'caller')).toBe(ROOT)
  })

  it('text of unknown source names either, when the module declares it too', () => {
    expect(originIn(both, 'aws_s3_bucket.data', 'unknown')).toEqual([
      CHILD,
      ROOT,
    ])
    const onlyPassed = table({ 'aws_s3_bucket.data': [OUTER, ROOT] })
    expect(originIn(onlyPassed, 'aws_s3_bucket.data', 'unknown')).toEqual([
      OUTER,
      ROOT,
    ])
    const declaredAndAmbiguous = table(
      { 'aws_s3_bucket.data': [OUTER, ROOT] },
      { declares: new Set(['aws_s3_bucket.data']) },
    )
    expect(
      originIn(declaredAndAmbiguous, 'aws_s3_bucket.data', 'unknown'),
    ).toEqual([CHILD, OUTER, ROOT])
  })

  it('an address the call did not pass is the module’s own, whatever the source', () => {
    for (const p of ['own', 'caller', 'unknown'] as const)
      expect(originIn(both, 'aws_kms_key.main', p)).toBeUndefined()
  })
})

describe('provenanceOf — who wrote the text a scope key holds', () => {
  const scope = new Map<string, unknown>()
  withImports(
    scope,
    table({}, { bound: new Set(['var.b', 'each.key', 'each.value']) }),
  )

  it('a local or an unbound variable is the module’s own; a bound one the caller’s', () => {
    expect(provenanceOf(scope, 'local.x')).toBe('own')
    expect(provenanceOf(scope, 'var.d')).toBe('own')
    expect(provenanceOf(scope, 'var.b')).toBe('caller')
  })

  it('the call’s element is the caller’s; a resource’s own element is its collection’s writer’s', () => {
    expect(provenanceOf(scope, 'each.value')).toBe('caller')
    // A resource expansion binds its own element.
    for (const writer of ['own', 'caller', 'unknown'] as const) {
      const own = new Map(scope)
      markOwnIteration(own, writer)
      expect(provenanceOf(own, 'each.value')).toBe(writer)
      expect(provenanceOf(own, 'var.b')).toBe('caller')
    }
  })

  it('an unkeyed call binds no element: an `each.*` there is the module’s', () => {
    const unkeyed = new Map<string, unknown>()
    withImports(unkeyed, table({}, { bound: new Set(['var.b']) }))
    expect(provenanceOf(unkeyed, 'each.value')).toBe('own')
  })

  it('without a table nothing was passed in', () => {
    expect(provenanceOf(new Map(), 'var.b')).toBe('own')
  })
})

describe('declaredAddresses', () => {
  it('lists every resource `type.name` of the module’s files', () => {
    const roots: Hcl2JsonRoot[] = [
      { resource: { aws_s3_bucket: { a: [{}], b: [{}] } } },
      {
        resource: { aws_kms_key: { k: [{}] } },
        data: { aws_ami: { x: [{}] } },
      },
      {},
    ]
    expect([...declaredAddresses(roots)].sort()).toEqual([
      'aws_kms_key.k',
      'aws_s3_bucket.a',
      'aws_s3_bucket.b',
    ])
  })
})

describe('importsOf / withImports', () => {
  it('a scope carries its imports, and so does every copy of it', () => {
    const scope = new Map<string, unknown>([['var.b', 'x']])
    expect(importsOf(scope)).toBeUndefined()
    withImports(scope, table({ 'aws_s3_bucket.data': ROOT }))
    expect(importsOf(new Map(scope))?.passed.get('aws_s3_bucket.data')).toBe(
      ROOT,
    )
  })

  it('no variable can name the entry', () => {
    const scope = buildScope([
      { variable: { imports: [{ default: 'x' }] }, locals: [{ imports: 'y' }] },
    ])
    expect(importsOf(scope)).toBeUndefined()
  })
})

// 7c test gate round 5: the per-call table and the text it records.
describe('callImports — one table per call, shared by its instances', () => {
  const D = '$' + '{'
  const cond = D + 'var.env == "p" ? aws_s3_bucket.data.id : "x"}'
  const forCall = () =>
    callImports({
      childDeclares: new Set(),
      callerDeclares: new Set(['aws_s3_bucket.data']),
      callerInstance: ROOT,
      callerImports: undefined,
    })

  it('every instance holds what the call passes and its unsettled text', () => {
    const tableFor = forCall()
    const a = tableFor([cond, 'plain'], CHILD + '[a]', new Set(['var.v']))
    const b = tableFor([{ v: cond }], CHILD + '[b]', new Set(['var.w']))
    expect([a.instance, b.instance]).toEqual([CHILD + '[a]', CHILD + '[b]'])
    expect([...b.bound]).toEqual(['var.w'])
    expect(b.passed.get('aws_s3_bucket.data')).toBe(ROOT)
    expect([...b.text]).toEqual([cond])
    expect(a.text.has('plain')).toBe(false)
  })

  // Quality gate round 5 (k2): a map key the caller wrote is its text too.
  it('a map key written as a template is the call\u2019s text', () => {
    const key = D + 'var.admin_port}'
    const t = forCall()([{ [key]: '0.0.0.0/0', plain: 'x' }], CHILD, new Set())
    expect([...t.text]).toEqual([key])
  })

  it('another call starts its own table', () => {
    forCall()([cond], CHILD, new Set())
    const other = forCall()(['plain'], CHILD, new Set())
    expect(other.passed.size).toBe(0)
    expect(other.text.size).toBe(0)
  })

  // 7c gates round 26 (HIGH-1): whether the call's text may be a constant is
  // what the caller recorded by the time the module reads it — an instance
  // that binds the text after another read it is asked again. Asked once,
  // at the first instance, a later instance's record was lost (the verdict
  // turned on how the `for_each` keys sorted).
  it('whether its text may be a constant is asked when the module reads it', () => {
    let recorded = false
    // Recorded in the caller for another of its calls: not this call's text.
    const other = D + 'var.other}'
    const tableFor = callImports({
      childDeclares: new Set(),
      callerDeclares: new Set(),
      callerInstance: ROOT,
      callerImports: undefined,
      constantInCaller: (t) => recorded && (t === cond || t === other),
    })
    const a = tableFor([cond], CHILD + '[a]', new Set(['var.x']))
    expect(a.constant?.has(cond)).toBe(false)
    recorded = true
    const b = tableFor([cond], CHILD + '[b]', new Set(['var.y']))
    expect(b.constant?.has(cond)).toBe(true)
    // Only the call's text: what the caller recorded for another call is no
    // answer of this one's.
    expect(b.constant?.has(other)).toBe(false)
  })
})

describe('writtenByCall — the call’s text is not read in the module', () => {
  const D = '$' + '{'
  const cond = D + 'var.env == "p" ? "a" : "b"}'
  it('is the call’s unsettled text, by value', () => {
    const scope = new Map<string, unknown>()
    expect(writtenByCall(scope, cond)).toBe(false)
    withImports(scope, table({}, { text: new Set([cond]) }))
    expect(writtenByCall(scope, cond)).toBe(true)
    expect(writtenByCall(new Map(scope), cond)).toBe(true)
    expect(writtenByCall(scope, D + 'var.env == "q" ? "a" : "b"}')).toBe(false)
  })

  // 7c security gate round 24 (Q2): a branch naming a value is read where it
  // was written — the call's text names the caller's `local.a`, never the
  // module's of that name. What the caller read is the table's.
  it('a branch of the call’s text is not read in the module — only what the caller read', () => {
    const text = D + 'var.c ? local.a : var.pw}'
    const parsed: Hcl2JsonRoot = { locals: [{ a: 'S3cret' }] }
    const scope = buildScope([parsed])
    withImports(scope, table({}, { text: new Set([text]) }))
    expect(settledIn(text, scope, 'caller').mayBeConstant).toBe(false)
    withImports(
      scope,
      table({}, { text: new Set([text]), constant: new Set([text]) }),
    )
    expect(settledIn(text, scope, 'caller').mayBeConstant).toBe(true)
    // The module's own text is read in its own scope.
    expect(
      settledIn(D + 'var.c ? local.a : var.pw }', scope).mayBeConstant,
    ).toBe(true)
  })

  // 7c gates round 25: text whose writer is not tracked (`unknown`) that
  // reads the same as the call's may be the module's own: it may be a
  // constant if either reading says so — read as the call's alone, a
  // hardcoded password the module wrote passed.
  it('text whose writer is not tracked may be the module’s own: either reading’s constant', () => {
    const text = D + 'var.c ? local.a : var.pw}'
    const scope = buildScope([{ locals: [{ a: 'S3cret' }] }])
    withImports(scope, table({}, { text: new Set([text]) }))
    expect(settledIn(text, scope, 'unknown')).toEqual({ mayBeConstant: true })
    expect(settledIn(text, scope, 'own')).toEqual({ mayBeConstant: true })
    const ref = buildScope([{ locals: [{ a: D + 'var.pw}' }] }])
    withImports(ref, table({}, { text: new Set([text]) }))
    expect(settledIn(text, ref, 'unknown')).toEqual({ mayBeConstant: false })
    // Read as the module's own it settles to the constant: may be one.
    const settles = buildScope([
      { variable: { c: [{ default: true }] }, locals: [{ a: 'S3cret' }] },
    ])
    withImports(settles, table({}, { text: new Set([text]) }))
    expect(settledIn(text, settles, 'unknown')).toEqual({ mayBeConstant: true })
  })

  // 7c gates round 25: the call's text in any form is what the caller read
  // of it — a template splicing a value that may be a constant too (only a
  // whole conditional was) — and never the module's values of those names.
  it('the call’s template is what the caller read of it', () => {
    const text = 'pre-' + D + 'local.m}'
    const read = (constant: Set<string>) => {
      const scope = buildScope([{ locals: [{ m: 'S3cret' }] }])
      scope.set('var.x', text)
      withImports(
        scope,
        table(
          {},
          { bound: new Set(['var.x']), text: new Set([text]), constant },
        ),
      )
      return settledIn(D + 'var.x}', scope, 'own')
    }
    expect(read(new Set([text]))).toEqual({ mayBeConstant: true })
    expect(read(new Set())).toEqual({ mayBeConstant: false })
  })

  // …and so is a key it wrote as a reference (`each.key` = `${local.k}`).
  it('a key the call wrote as a reference is what the caller read of it', () => {
    const key = D + 'local.k}'
    const read = (constant: Set<string>) => {
      const scope = buildScope([{ locals: [{ k: 'S3cret' }] }])
      scope.set('each.key', key)
      withImports(
        scope,
        table(
          {},
          { bound: new Set(['each.key']), text: new Set([key]), constant },
        ),
      )
      return settledIn(D + 'each.key}', scope, 'own')
    }
    expect(read(new Set([key]))).toEqual({ mayBeConstant: true })
    expect(read(new Set())).toEqual({ mayBeConstant: false })
  })
})

// 7c quality gate round 5 (c1): the call's text is refused by value — but
// the module's OWN text that happens to read the same is its own, and is
// evaluated in its own scope (a hardcoded password passed).
describe('normalize — the module’s own text equal to the call’s', () => {
  const D = '$' + '{'
  const pw = D + 'var.app}-Pa55word'
  const db = (provenanceText: Set<string>) => {
    const parsed: Hcl2JsonRoot = {
      variable: { app: [{ default: 'orders' }] },
      resource: { aws_db_instance: { db: [{ password: pw }] } },
    }
    const scope = buildScope([parsed])
    withImports(
      scope,
      table({}, { bound: new Set(['var.label']), text: provenanceText }),
    )
    return normalize(parsed, CHILD, '', scope)[0]!
  }

  it('is evaluated where the module wrote it', () => {
    expect(db(new Set([pw])).attributes['password']).toEqual({
      kind: 'literal',
      value: 'orders-Pa55word',
    })
    expect(db(new Set()).attributes['password']).toEqual({
      kind: 'literal',
      value: 'orders-Pa55word',
    })
  })

  // 7c gates round 25: `dynamic` content and an inline `ingress` are the
  // module's text too. Read with no writer, text that read the same as the
  // call's was the call's, and a hardcoded password and an open port passed
  // (violations on `main`).
  const T = D + 'var.c ? local.fb : var.pw}'
  const own = (
    resource: Record<string, unknown>,
    text: string,
    users: string[] = [D + 'var.d ? "u" : var.pw}'],
  ) => {
    const parsed = {
      variable: {
        c: [{ default: true }],
        pw: [{}],
        cidr: [{ default: '10.0.0.0/8' }],
        users: [{}],
      },
      locals: [{ fb: 'S3cret', any: '0.0.0.0/0' }],
      resource,
    } as unknown as Hcl2JsonRoot
    const scope = buildScope([parsed])
    // The call passed a list of its own text as `var.users`.
    scope.set('var.users', users)
    withImports(
      scope,
      table(
        {},
        {
          bound: new Set(['var.x', 'var.users']),
          text: new Set([text, ...users]),
        },
      ),
    )
    return normalize(parsed, CHILD, '', scope)[0]!
  }
  const broker = (forEach: unknown) => ({
    aws_mq_broker: {
      b: [
        {
          dynamic: {
            user: [
              {
                for_each: forEach,
                content: [{ username: D + 'user.value}', password: T }],
              },
            ],
          },
        },
      ],
    },
  })

  it('`dynamic` content the module wrote is its own', () => {
    const r = own(broker(['u1']), T)
    expect(r.attributes['user.password']).toEqual({
      kind: 'literal',
      value: 'S3cret',
    })
    expect(r.attributes['user.username']).toEqual({
      kind: 'literal',
      value: 'u1',
    })
  })

  it('over the call’s list, its element is the call’s, and the rest of the content the module’s', () => {
    const r = own(broker(D + 'var.users}'), T)
    expect(r.attributes['user.password']).toEqual({
      kind: 'literal',
      value: 'S3cret',
    })
    const user = r.attributes['user.username']
    expect(user?.kind === 'unresolved' && user.candidates?.constant).toBe(true)
  })

  // 7c security gate round 26 (MEDIUM-2): an element's parts are the
  // element's at any depth — looked up only 8 levels down, a part nested in
  // blocks below the `dynamic` was the content's, and the call's text was
  // evaluated with the module's names.
  it('a part nested deep in the call’s element is the call’s', () => {
    const deep = [{ a: [{ b: [{ c: [{ d: [{ password: T }] }] }] }] }]
    const parsed = {
      variable: { c: [{ default: true }], pw: [{}], users: [{}] },
      locals: [{ fb: 'S3cret' }],
      resource: {
        aws_mq_broker: {
          b: [
            {
              dynamic: {
                user: [
                  {
                    for_each: D + 'var.users}',
                    content: [{ username: 'u', blk: D + 'user.value.deep}' }],
                  },
                ],
              },
            },
          ],
        },
      },
    } as unknown as Hcl2JsonRoot
    const scope = buildScope([parsed])
    scope.set('var.users', [{ deep }])
    withImports(
      scope,
      table({}, { bound: new Set(['var.users']), text: new Set([T]) }),
    )
    const r = normalize(parsed, CHILD, '', scope)[0]!
    // The call's text, not read here: no value, and no constant the caller
    // did not record.
    const v = r.attributes['user.blk.a.b.c.d.password']
    expect(v).toMatchObject({ kind: 'unresolved', expr: T })
    expect(v?.kind === 'unresolved' && v.candidates?.constant).toBeFalsy()
  })

  // What a part holds is remembered once it is read: a part another block
  // inserted alone, read first, is still the call's inside the whole element.
  it('a part read alone first is the call’s inside the whole element too', () => {
    const deep = [{ a: [{ b: [{ c: [{ d: [{ password: T }] }] }] }] }]
    const block = (name: string, attr: string, value: unknown) => ({
      [name]: [
        {
          for_each: D + 'var.users}',
          content: [{ username: 'u', [attr]: value }],
        },
      ],
    })
    const parsed = {
      variable: { c: [{ default: true }], pw: [{}], users: [{}] },
      locals: [{ fb: 'S3cret' }],
      resource: {
        aws_mq_broker: {
          b: [
            {
              dynamic: {
                ...block('first', 'blk', D + 'first.value.deep}'),
                ...block('user', 'all', [D + 'user.value}']),
              },
            },
          ],
        },
      },
    } as unknown as Hcl2JsonRoot
    const scope = buildScope([parsed])
    scope.set('var.users', [{ deep }])
    withImports(
      scope,
      table({}, { bound: new Set(['var.users']), text: new Set([T]) }),
    )
    const r = normalize(parsed, CHILD, '', scope)[0]!
    for (const k of [
      'first.blk.a.b.c.d.password',
      'user.all.deep.a.b.c.d.password',
    ]) {
      const v = r.attributes[k]
      expect(v).toMatchObject({ kind: 'unresolved', expr: T })
      expect(v?.kind === 'unresolved' && v.candidates?.constant).toBeFalsy()
    }
  })

  // Text both wrote — the call's element and the module's own content — is
  // either's: it may be a constant if either reading says so.
  it('text the call’s element and the module’s content both wrote is either’s', () => {
    const r = own(broker(D + 'var.users}'), T, [T])
    for (const k of ['user.password', 'user.username']) {
      const v = r.attributes[k]
      expect(v?.kind === 'unresolved' && v.candidates?.constant).toBe(true)
    }
  })

  it('an inline `ingress` the module wrote is its own', () => {
    const cidr = D + 'var.c ? local.any : var.cidr}'
    const r = own(
      {
        aws_security_group: {
          s: [
            {
              ingress: [
                {
                  from_port: 22,
                  to_port: 22,
                  protocol: 'tcp',
                  cidr_blocks: [cidr],
                },
              ],
            },
          ],
        },
      },
      cidr,
    )
    expect(r.ingress[0]?.cidrBlocks).toEqual([
      { kind: 'literal', value: '0.0.0.0/0' },
    ])
  })
})

// 7c test gate round 6: the call's text that reaches the module as
// `dynamic` content (provenance `unknown`) or through a bound variable into
// a resource with its own `for_each` — every evaluator and ref hop refuses it.
describe('normalize — the call’s text wherever it reaches the module', () => {
  const D = '$' + '{'
  const cluster = (
    v: string,
    vars: Record<string, unknown>,
  ): ReturnType<typeof normalize>[number] => {
    const parsed = {
      variable: Object.fromEntries(
        Object.entries(vars).map(([k, x]) => [k, [{ default: x }]]),
      ),
      resource: {
        aws_ecs_cluster: {
          c: [
            {
              name: 'c',
              dynamic: {
                setting: [
                  {
                    for_each: D + 'var.rules}',
                    content: [{ name: 'n', value: D + 'setting.value.v}' }],
                  },
                ],
              },
            },
          ],
        },
      },
    } as unknown as Hcl2JsonRoot
    const scope = buildScope([parsed])
    scope.set('var.rules', [{ v }])
    withImports(
      scope,
      table({}, { bound: new Set(['var.rules']), text: new Set([v]) }),
    )
    return normalize(parsed, CHILD, '', scope)[0]!
  }

  it('in `dynamic` content it is not evaluated with the module’s variables', () => {
    for (const [v, vars] of [
      ['x-' + D + 'var.env}', { env: 'prod' }],
      [D + 'concat(var.a, ["b"])}', { a: ['z'] }],
      [D + 'var.env}', { env: 'prod' }],
    ] as const) {
      const r = cluster(v, vars)
      expect(r.attributes['setting.value']?.kind).toBe('unresolved')
      expect(r.lists?.['setting.value']).toBeUndefined()
    }
  })

  const ownElement = (bucket: string, bound?: string) => {
    const parsed = {
      resource: {
        aws_s3_bucket: { b: [{ for_each: { a: { n: 'lit' } }, bucket }] },
      },
    } as unknown as Hcl2JsonRoot
    const scope = buildScope([parsed])
    if (bound !== undefined) {
      scope.set('var.name', bound)
      withImports(
        scope,
        table({}, { bound: new Set(['var.name']), text: new Set([bound]) }),
      )
    }
    return normalize(parsed, CHILD, '', scope).map(
      (r) => r.attributes['bucket'],
    )
  }

  it('the call’s `each.value.<field>` is never the module resource’s element', () => {
    expect(ownElement(D + 'var.name}', D + 'each.value.n}')).toEqual([
      expect.objectContaining({ kind: 'unresolved' }),
    ])
  })

  it('the module’s own `(each.value.n)` reads as `each.value.n`', () => {
    expect(ownElement(D + '(each.value.n)}')).toEqual([
      { kind: 'literal', value: 'lit' },
    ])
  })
})

describe('normalize — a resolved ref names where it was written', () => {
  const SSE = 'aws_s3_bucket_server_side_encryption_configuration'
  const FILE = 'env/prd › modules/enc/main.tf (enc)'
  const child = (t: ImportTable, bucket = '${var.b}', locals = {}) => {
    const parsed: Hcl2JsonRoot = {
      locals: [locals],
      resource: {
        [SSE]: {
          one: [{ bucket }],
          many: [{ for_each: '${toset(["x", "y"])}', bucket }],
        },
      },
    }
    const scope = buildScope([parsed])
    scope.set('var.b', '${aws_s3_bucket.data.id}')
    withImports(scope, t)
    return normalize(parsed, FILE, '', scope)
  }
  const origins = (rs: ReturnType<typeof child>) =>
    rs.map((r) => {
      const v = r.attributes['bucket']
      return v?.kind === 'unresolved' ? v.resolvedRef : undefined
    })
  const bound = new Set(['var.b'])

  it('a passed-in ref carries its origin — in every instance', () => {
    const rs = child(table({ 'aws_s3_bucket.data': ROOT }, { bound }))
    expect(origins(rs)).toEqual([
      { type: 'aws_s3_bucket', name: 'data', origin: ROOT },
      { type: 'aws_s3_bucket', name: 'data', origin: ROOT },
      { type: 'aws_s3_bucket', name: 'data', origin: ROOT },
    ])
  })

  // 7c gate round 3: the module declaring the address too made EVERY ref to
  // it ambiguous, the module's own included — true verdicts lost.
  it('a passed-in ref is the caller’s even when the module declares the address too', () => {
    const declares = new Set(['aws_s3_bucket.data'])
    const rs = child(table({ 'aws_s3_bucket.data': ROOT }, { bound, declares }))
    expect(origins(rs).map((r) => r?.origin)).toEqual([ROOT, ROOT, ROOT])
  })

  it('a ref the module wrote itself — directly or in a local — is its own', () => {
    const declares = new Set(['aws_s3_bucket.data'])
    const t = table({ 'aws_s3_bucket.data': ROOT }, { bound, declares })
    for (const rs of [
      child(t, '${aws_s3_bucket.data.id}'),
      child(t, '${local.b}', { b: '${aws_s3_bucket.data.id}' }),
    ])
      expect(
        origins(rs).every((r) => r !== undefined && !('origin' in r)),
      ).toBe(true)
    // …and a local that holds the bound variable is the caller's text.
    const viaLocal = child(t, '${local.b}', { b: '${var.b}' })
    expect(origins(viaLocal).map((r) => r?.origin)).toEqual([ROOT, ROOT, ROOT])
  })

  // Quality gate round 4 (a6): a resource's own element is written by
  // whoever wrote its collection — ambiguous only when that is not tracked.
  it('a resource’s own element names where its collection was written', () => {
    const elementOrigins = (forEach: unknown) => {
      const parsed: Hcl2JsonRoot = {
        resource: {
          [SSE]: { e: [{ for_each: forEach, bucket: '${each.value}' }] },
        },
      }
      const scope = buildScope([parsed])
      scope.set('var.bs', { a: '${aws_s3_bucket.data.id}' })
      scope.set('var.bl', ['${aws_s3_bucket.data.id}'])
      withImports(
        scope,
        table(
          { 'aws_s3_bucket.data': ROOT },
          {
            bound: new Set(['var.bs', 'var.bl']),
            declares: new Set(['aws_s3_bucket.data']),
          },
        ),
      )
      return origins(normalize(parsed, FILE, '', scope)).map((r) => r?.origin)
    }
    // The call passed the collection: the caller's bucket.
    expect(elementOrigins('${var.bs}')).toEqual([ROOT])
    // The module wrote it: its own bucket.
    expect(elementOrigins({ a: '${aws_s3_bucket.data.id}' })).toEqual([
      undefined,
    ])
    // A function built it: not tracked — either.
    expect(elementOrigins('${toset(var.bl)}')).toEqual([[CHILD, ROOT]])
  })

  // Security gate round 3 (mod-iam-cond-arg-child-decl): the call's text
  // that did not settle in the caller was evaluated in the MODULE's scope —
  // its `var.c` is the module's own variable, so a branch was chosen from
  // the wrong value (a false pass for the other user).
  it('the call’s text is never evaluated in the module’s scope', () => {
    const parsed: Hcl2JsonRoot = {
      variable: { c: [{ default: true }] },
      resource: {
        [SSE]: {
          ref: [{ bucket: '${var.r}' }],
          text: [{ bucket: '${var.t}' }],
        },
      },
    }
    const scope = buildScope([parsed])
    scope.set('var.r', '${var.c ? aws_s3_bucket.data.id : aws_kms_key.main.id}')
    scope.set('var.t', '${var.c ? "x" : "y"}')
    withImports(
      scope,
      table(
        { 'aws_s3_bucket.data': ROOT, 'aws_kms_key.main': ROOT },
        { bound: new Set(['var.r', 'var.t']) },
      ),
    )
    const [ref, text] = normalize(parsed, FILE, '', scope)
    const r = ref?.attributes['bucket']
    expect(r?.kind === 'unresolved' && r.candidates?.refs.length).toBe(2)
    expect(text?.attributes['bucket']?.kind).toBe('unresolved')
  })

  it('any other address has no origin (its own instance)', () => {
    const rs = child(table({ 'aws_kms_key.main': ROOT }, { bound }))
    expect(origins(rs).every((r) => r !== undefined && !('origin' in r))).toBe(
      true,
    )
  })

  // Found by both 7c gates: the index was written in the caller, so a
  // name in it is the caller's — never read in this module's scope.
  it('a passed-in ref’s computed index is unknown here; a literal one is kept', () => {
    const parsed: Hcl2JsonRoot = {
      variable: { k: [{ default: 'b' }] },
      resource: {
        [SSE]: {
          computed: [{ bucket: '${var.c}' }],
          literal: [{ bucket: '${var.l}' }],
        },
      },
    }
    const scope = buildScope([parsed])
    scope.set('var.c', '${aws_s3_bucket.data[var.k].id}')
    scope.set('var.l', '${aws_s3_bucket.data["a"].id}')
    withImports(
      scope,
      table(
        { 'aws_s3_bucket.data': ROOT },
        { bound: new Set(['var.c', 'var.l']) },
      ),
    )
    const rs = normalize(parsed, FILE, '', scope)
    expect(origins(rs)).toEqual([
      { type: 'aws_s3_bucket', name: 'data', origin: ROOT, instance: null },
      { type: 'aws_s3_bucket', name: 'data', origin: ROOT, instance: 'a' },
    ])
  })

  // Found by the 7c security gate: `vpc_security_group_ids = var.sgs` where
  // the call passed `[aws_security_group.shared.id]` lost its origin.
  it('a whole list passed in is a list of refs, each with its origin', () => {
    const parsed: Hcl2JsonRoot = {
      resource: {
        aws_db_instance: { db: [{ vpc_security_group_ids: '${var.sgs}' }] },
      },
    }
    const scope = buildScope([parsed])
    scope.set('var.sgs', ['${aws_security_group.shared.id}', 'sg-123'])
    withImports(
      scope,
      table(
        { 'aws_security_group.shared': ROOT },
        {
          bound: new Set(['var.sgs']),
          declares: new Set(['aws_security_group.shared']),
        },
      ),
    )
    const [db] = normalize(parsed, 'env/prd › m/main.tf (m)', '', scope)
    expect(db?.lists?.['vpc_security_group_ids']).toEqual({
      kind: 'resolved',
      items: [
        {
          kind: 'unresolved',
          expr: '${aws_security_group.shared.id}',
          resolvedRef: {
            type: 'aws_security_group',
            name: 'shared',
            origin: ROOT,
          },
        },
        { kind: 'literal', value: 'sg-123' },
      ],
    })
  })

  // Quality gate round 2: a list in a `for_each` element's field
  // (`security_groups = each.value.sgs`) was one unresolved value.
  it('a list in a for_each element’s field is a list of refs too', () => {
    const parsed: Hcl2JsonRoot = {
      resource: {
        aws_lb: {
          this: [
            { for_each: '${var.lbs}', security_groups: '${each.value.sgs}' },
          ],
        },
      },
    }
    const scope = buildScope([parsed])
    scope.set('var.lbs', { web: { sgs: ['${aws_security_group.shared.id}'] } })
    withImports(
      scope,
      table(
        { 'aws_security_group.shared': ROOT },
        { bound: new Set(['var.lbs']) },
      ),
    )
    const [lb] = normalize(parsed, 'env/prd › m/main.tf (m)', '', scope)
    expect(lb?.instanceKey).toBe('web')
    expect(lb?.lists?.['security_groups']).toEqual({
      kind: 'resolved',
      items: [
        {
          kind: 'unresolved',
          expr: '${aws_security_group.shared.id}',
          resolvedRef: {
            type: 'aws_security_group',
            name: 'shared',
            origin: ROOT,
          },
        },
      ],
    })
  })
})
