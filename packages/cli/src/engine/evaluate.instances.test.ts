import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import { Rule } from '../spec/rule'
import { buildScope, MAX_COUNT_INSTANCES, normalize } from '../hcl/normalize'
import { withImports } from '../hcl/imports'
import { moduleInstance } from '../hcl/trace'
import { displayAddress, type NormalizedResource } from '../hcl/model'
import { AwsResource, AwsAttribute, Effect } from '../vocabulary'

// P2 (ROADMAP "A ref to one for_each instance associates every instance"):
// the association index dropped a ref's instance index, so
// `bucket = aws_s3_bucket.data["a"].id` made EVERY instance of `data` pass.
// Built through normalize, so `for_each`/`count` expand and each child's
// index is resolved in its own instance scope.

const sseRule: Rule = {
  id: 's3-sse',
  target: { kind: 'resource', types: [AwsResource.S3Bucket] },
  conditions: [
    {
      kind: 'mustHaveAssociated',
      childType: AwsResource.S3BucketServerSideEncryptionConfiguration,
      via: AwsAttribute.Bucket,
    },
  ],
  effect: Effect.Block,
  message: 'bucket must have server-side encryption configured',
}

const noInlineRule: Rule = {
  id: 'iam-user-no-inline',
  target: { kind: 'resource', types: [AwsResource.IamUser] },
  conditions: [
    {
      kind: 'denyIfAssociated',
      childType: AwsResource.IamUserPolicy,
      via: AwsAttribute.User,
    },
  ],
  effect: Effect.Warn,
  message: 'IAM user must not have an inline policy',
}

const SSE = 'aws_s3_bucket_server_side_encryption_configuration'

const resources = (parsed: Record<string, unknown>): NormalizedResource[] =>
  normalize(parsed as never, 'main.tf', '', buildScope([parsed as never]))

/** Outcome per resource the rule targets: 'violation' | 'pass' | 'cne'. */
function outcomes(
  rule: Rule,
  rs: NormalizedResource[],
): Record<string, string> {
  const report = evaluate([rule], rs)
  const targets = rule.target.kind === 'resource' ? rule.target.types : []
  const out: Record<string, string> = {}
  for (const r of rs.filter((x) => targets.includes(x.type)))
    out[displayAddress(r)] = 'pass'
  for (const v of report.violations) out[v.resource] = 'violation'
  for (const c of report.couldNotEvaluate) out[c.resource] = 'cne'
  return out
}

const buckets = (forEach: string) => ({
  aws_s3_bucket: { data: [{ for_each: forEach }] },
})

describe('mustHaveAssociated — a ref names one instance', () => {
  it('a literal index links only that instance', () => {
    const rs = resources({
      resource: {
        ...buckets('${toset(["a", "b"])}'),
        [SSE]: { sse: [{ bucket: '${aws_s3_bucket.data["a"].id}' }] },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.data[a]': 'pass',
      'aws_s3_bucket.data[b]': 'violation',
    })
  })

  it('each.key, resolved in the child instance, links its namesake', () => {
    const rs = resources({
      resource: {
        ...buckets('${toset(["a", "b", "c"])}'),
        [SSE]: {
          sse: [
            {
              for_each: '${toset(["a", "b"])}',
              bucket: '${aws_s3_bucket.data[each.key].id}',
            },
          ],
        },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.data[a]': 'pass',
      'aws_s3_bucket.data[b]': 'pass',
      'aws_s3_bucket.data[c]': 'violation',
    })
  })

  it('a count index links that instance (`[0]`, `[count.index]`)', () => {
    const rs = resources({
      resource: {
        aws_s3_bucket: { data: [{ count: 3 }] },
        [SSE]: {
          one: [{ bucket: '${aws_s3_bucket.data[0].id}' }],
          two: [{ count: 2, bucket: '${aws_s3_bucket.data[count.index].id}' }],
        },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.data[0]': 'pass',
      'aws_s3_bucket.data[1]': 'pass',
      'aws_s3_bucket.data[2]': 'violation',
    })
  })

  it('an index that does not resolve is some instance — could-not-evaluate, never a pass', () => {
    const rs = resources({
      variable: { k: [{}] },
      resource: {
        ...buckets('${toset(["a", "b"])}'),
        [SSE]: { sse: [{ bucket: '${aws_s3_bucket.data[var.k].id}' }] },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.data[a]': 'cne',
      'aws_s3_bucket.data[b]': 'cne',
    })
  })

  // Found by both 7c gates: a quoted index was taken whole as the key
  // (`["${each.key}"]` → the text `${each.key}`), linking no instance.
  it('a quoted template index is read as a template in the child instance', () => {
    const rs = resources({
      resource: {
        ...buckets('${toset(["a", "b", "c"])}'),
        [SSE]: {
          sse: [
            {
              for_each: '${toset(["a", "b"])}',
              bucket: '${aws_s3_bucket.data["${each.key}"].id}',
            },
          ],
        },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.data[a]': 'pass',
      'aws_s3_bucket.data[b]': 'pass',
      'aws_s3_bucket.data[c]': 'violation',
    })
  })

  it('a quoted index that is not plain text and does not resolve is some instance', () => {
    for (const index of ['"${var.k}"', '"x" == "x" ? "a" : "b"', '"a\\"b"']) {
      const rs = resources({
        variable: { k: [{}] },
        resource: {
          ...buckets('${toset(["a", "b"])}'),
          [SSE]: {
            sse: [{ bucket: '${aws_s3_bucket.data[' + index + '].id}' }],
          },
        },
      })
      expect(outcomes(sseRule, rs)).toEqual({
        'aws_s3_bucket.data[a]': 'cne',
        'aws_s3_bucket.data[b]': 'cne',
      })
    }
  })

  it('the legacy `.0` index and a spaced `[…]` name one instance too', () => {
    const counted = resources({
      resource: {
        aws_s3_bucket: { data: [{ count: 2 }] },
        [SSE]: { sse: [{ bucket: '${aws_s3_bucket.data.0.id}' }] },
      },
    })
    expect(outcomes(sseRule, counted)).toEqual({
      'aws_s3_bucket.data[0]': 'pass',
      'aws_s3_bucket.data[1]': 'violation',
    })
    const spaced = resources({
      resource: {
        ...buckets('${toset(["a", "b"])}'),
        [SSE]: { sse: [{ bucket: '${aws_s3_bucket.data ["a"].id}' }] },
      },
    })
    expect(outcomes(sseRule, spaced)).toEqual({
      'aws_s3_bucket.data[a]': 'pass',
      'aws_s3_bucket.data[b]': 'violation',
    })
  })

  it('a parent whose instances were not expanded is linked by any indexed ref (unchanged)', () => {
    // `count = var.create ? 1 : 0` — the module presence gate: followed once.
    const rs = resources({
      variable: { create: [{}] },
      resource: {
        aws_s3_bucket: { data: [{ count: '${var.create ? 1 : 0}' }] },
        [SSE]: { sse: [{ bucket: '${aws_s3_bucket.data[0].id}' }] },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({ 'aws_s3_bucket.data': 'pass' })
  })

  // Quality gate round 2: a `for_each` whose keys are unknown has unknown
  // many instances; a ref to one key covers that one only.
  it('a parent whose for_each keys are unknown is not covered by one key', () => {
    const parsed = {
      variable: { names: [{}] },
      resource: {
        aws_s3_bucket: { data: [{ for_each: '${var.names}' }] },
        [SSE]: { sse: [{ bucket: '${aws_s3_bucket.data["logs"].id}' }] },
      },
    }
    expect(outcomes(sseRule, resources(parsed))).toEqual({
      'aws_s3_bucket.data': 'cne',
    })
    // …but it does have one: some instance has the child.
    const users = resources({
      variable: { names: [{}] },
      resource: {
        aws_iam_user: { u: [{ for_each: '${var.names}' }] },
        aws_iam_user_policy: { p: [{ user: '${aws_iam_user.u["ops"].name}' }] },
      },
    })
    expect(outcomes(noInlineRule, users)).toEqual({
      'aws_iam_user.u': 'violation',
    })
  })

  it('a ref without an index links the resource as a whole (unchanged)', () => {
    const rs = resources({
      resource: {
        aws_s3_bucket: { data: [{}] },
        [SSE]: { sse: [{ bucket: '${aws_s3_bucket.data.id}' }] },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({ 'aws_s3_bucket.data': 'pass' })
  })
})

describe('denyIfAssociated — a ref names one instance', () => {
  it('flags only the instance an inline policy names', () => {
    const rs = resources({
      resource: {
        aws_iam_user: { u: [{ for_each: '${toset(["a", "b"])}' }] },
        aws_iam_user_policy: { p: [{ user: '${aws_iam_user.u["a"].name}' }] },
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.u[a]': 'violation',
      'aws_iam_user.u[b]': 'pass',
    })
  })

  it('an index that does not resolve is some instance — could-not-evaluate, never a pass', () => {
    for (const index of ['var.k', '"${var.k}"']) {
      const rs = resources({
        variable: { k: [{}] },
        resource: {
          aws_iam_user: { u: [{ for_each: '${toset(["a", "b"])}' }] },
          aws_iam_user_policy: {
            p: [{ user: '${aws_iam_user.u[' + index + '].name}' }],
          },
        },
      })
      expect(outcomes(noInlineRule, rs)).toEqual({
        'aws_iam_user.u[a]': 'cne',
        'aws_iam_user.u[b]': 'cne',
      })
    }
  })
})

// 7c gates round 14: a count past MAX_COUNT_INSTANCES is followed once, and
// a ref to one index of it read as linking the whole resource — the "at
// most one" reading meant for `count = c ? 1 : 0`. Such a count is known to
// be many, so the ref names one of unknown many instances.
describe('associations — a count past the bound', () => {
  const over = MAX_COUNT_INSTANCES + 1
  const counts = [over, String(over), '${var.n}']

  it.each(counts)(
    'a ref to one index of it is could-not-evaluate, never a pass (count %s)',
    (count) => {
      for (const index of ['0', 'count.index']) {
        const rs = resources({
          variable: { n: [{ default: over }] },
          resource: {
            aws_s3_bucket: { b: [{ count }] },
            [SSE]: {
              sse: [
                { count: 2, bucket: '${aws_s3_bucket.b[' + index + '].id}' },
              ],
            },
          },
        })
        expect(outcomes(sseRule, rs)).toEqual({ 'aws_s3_bucket.b': 'cne' })
        // …and says why (7c test gate round 15).
        expect(evaluate([sseRule], rs).couldNotEvaluate[0]?.reason).toContain(
          "a count past pluvian's bound",
        )
      }
    },
  )

  it('an inline policy on one index of it is still a violation', () => {
    const rs = resources({
      resource: {
        aws_iam_user: { u: [{ count: over }] },
        aws_iam_user_policy: { p: [{ user: '${aws_iam_user.u[0].name}' }] },
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.u': 'violation',
    })
  })
})

// 7c gates round 15: `b.*.id[0]` is `[for o in b : o.id][0]` — a legacy
// splat stops at the first index, which names one instance (`b[0].id`). The
// ref was read as the splat alone (the whole resource), so every instance
// passed.
describe('associations — an index after a splat', () => {
  const buckets3 = { aws_s3_bucket: { b: [{ count: 3 }] } }

  it('a legacy splat then an index names that instance', () => {
    const rs = resources({
      resource: {
        ...buckets3,
        [SSE]: {
          one: [{ bucket: '${aws_s3_bucket.b.*.id[0]}' }],
          two: [{ count: 2, bucket: '${aws_s3_bucket.b.*.id[count.index]}' }],
        },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.b[0]': 'pass',
      'aws_s3_bucket.b[1]': 'pass',
      'aws_s3_bucket.b[2]': 'violation',
    })
  })

  // 7c quality gate round 16: inside a legacy splat a `.N` is part of each
  // element's path (`web.*.nic.0.id` is `[for w in web : w.nic[0].id]`), so
  // it names no instance; only an index after the splat's path does.
  it('a legacy `.N` inside the splat is the whole resource', () => {
    const rs = resources({
      resource: {
        ...buckets3,
        [SSE]: { one: [{ bucket: '${aws_s3_bucket.b.*.id.0}' }] },
      },
    })
    expect(Object.values(outcomes(sseRule, rs))).toEqual([
      'pass',
      'pass',
      'pass',
    ])
  })

  it('an index after a splat path with a `.N` in it names that instance', () => {
    const rs = resources({
      resource: {
        ...buckets3,
        [SSE]: { one: [{ bucket: '${aws_s3_bucket.b.*.nic.0.id[1]}' }] },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.b[0]': 'violation',
      'aws_s3_bucket.b[1]': 'pass',
      'aws_s3_bucket.b[2]': 'violation',
    })
  })

  // 7c test gate round 16: the official parser takes spaces around a `.`
  // (unformatted code); they were read as no index — every instance passed.
  it.each([
    'aws_s3_bucket.b.* .id[0]',
    'aws_s3_bucket.b.*. id[0]',
    'aws_s3_bucket.b .*.id[0]',
    'aws_s3_bucket.b. *.id[0]',
    'aws_s3_bucket.b.*.id [0]',
    'aws_s3_bucket.b .0.id',
    'aws_s3_bucket.b. 0.id',
  ])('spaces around a dot: %s names that instance', (ref) => {
    const rs = resources({
      resource: { ...buckets3, [SSE]: { one: [{ bucket: '${' + ref + '}' }] } },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.b[0]': 'pass',
      'aws_s3_bucket.b[1]': 'violation',
      'aws_s3_bucket.b[2]': 'violation',
    })
  })

  it('a legacy splat alone is the whole resource, as before', () => {
    const rs = resources({
      resource: {
        ...buckets3,
        [SSE]: { all: [{ bucket: '${aws_s3_bucket.b.*.id}' }] },
      },
    })
    expect(Object.values(outcomes(sseRule, rs))).toEqual([
      'pass',
      'pass',
      'pass',
    ])
  })

  it('a full splat in parentheses then an index is never a pass (ROADMAP)', () => {
    const rs = resources({
      resource: {
        ...buckets3,
        [SSE]: { one: [{ bucket: '${(aws_s3_bucket.b[*].id)[0]}' }] },
      },
    })
    expect(Object.values(outcomes(sseRule, rs))).not.toContain('pass')
  })

  it('past the count bound, an index after a legacy splat is one of many', () => {
    const rs = resources({
      resource: {
        aws_s3_bucket: { b: [{ count: MAX_COUNT_INSTANCES + 1 }] },
        [SSE]: { one: [{ bucket: '${aws_s3_bucket.b.*.id[0]}' }] },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({ 'aws_s3_bucket.b': 'cne' })
  })
})

// n4, deny side: an inline policy in a module names the CALLER's user.
describe('denyIfAssociated — a ref passed into a module (n4)', () => {
  const ROOT_FILE = 'env/prd/main.tf'
  const CHILD_FILE = 'env/prd › modules/pol/main.tf (pol)'
  const rootUser = (): NormalizedResource[] => {
    const parsed = { resource: { aws_iam_user: { u: [{}] } } }
    return normalize(
      parsed as never,
      ROOT_FILE,
      '',
      buildScope([parsed as never]),
    )
  }
  /** The module's inline policy; its `user` is the call's `var.user`, or
   *  (`viaEach`) an element of its own `for_each` over a set built from the
   *  call's list — a writer not tracked. */
  const childPolicy = (
    alsoDeclares = false,
    viaEach = false,
  ): NormalizedResource[] => {
    const policy = viaEach
      ? { for_each: '${toset(var.users)}', user: '${each.value}' }
      : { user: '${var.user}' }
    const parsed = {
      resource: {
        ...(alsoDeclares ? { aws_iam_user: { u: [{}] } } : {}),
        aws_iam_user_policy: { p: [policy] },
      },
    }
    const scope = buildScope([parsed as never])
    scope.set('var.user', '${aws_iam_user.u.name}')
    scope.set('var.users', ['${aws_iam_user.u.name}'])
    withImports(scope, {
      passed: new Map([['aws_iam_user.u', moduleInstance(ROOT_FILE)]]),
      declares: new Set(alsoDeclares ? ['aws_iam_user.u'] : []),
      instance: moduleInstance(CHILD_FILE),
      bound: new Set(['var.user', 'var.users']),
      text: new Set(),
    })
    return normalize(parsed as never, CHILD_FILE, '', scope)
  }

  it('flags the user in the instance the ref was written in', () => {
    const rs = [...rootUser(), ...childPolicy()]
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.u': 'violation',
    })
  })

  // 7c gate round 3: the call's variable holds the caller's text, so the
  // module declaring a user of the same name does not make it ambiguous.
  it('a passed-in ref names the caller’s user even when the module declares one too', () => {
    const report = evaluate(
      [noInlineRule],
      [...rootUser(), ...childPolicy(true)],
    )
    expect(report.violations.map((v) => v.file)).toEqual([ROOT_FILE])
    expect(report.couldNotEvaluate).toEqual([])
  })

  it('an origin that is unknown flags neither — could-not-evaluate, never a pass', () => {
    const rs = [...rootUser(), ...childPolicy(true, true)]
    const report = evaluate([noInlineRule], rs)
    expect(report.violations).toEqual([])
    expect(report.couldNotEvaluate.map((c) => c.file).sort()).toEqual([
      CHILD_FILE,
      ROOT_FILE,
    ])
    for (const c of report.couldNotEvaluate)
      expect(c.reason).toMatch(/passed into a module that declares the same/)
  })
})

// n4: a ref that reached a module through its call names the CALLER's
// resource. Root bucket + a module's SSE whose `bucket` is that ref.
describe('mustHaveAssociated — a ref passed into a module (n4)', () => {
  const ROOT_FILE = 'env/prd/main.tf'
  const CHILD_FILE = 'env/prd › modules/enc/main.tf (enc)'
  const OTHER_FILE = 'env/prd › modules/other/main.tf (other)'
  const rootBuckets = (): NormalizedResource[] => {
    const parsed = { resource: { aws_s3_bucket: { this: [{}] } } }
    return normalize(
      parsed as never,
      ROOT_FILE,
      '',
      buildScope([parsed as never]),
    )
  }
  /** The module's SSE: `bucket` is the given text (default: the call's
   *  `var.bucket`); `viaEach` — an element of its own `for_each` over a set
   *  built from the call's list (a writer not tracked). */
  const childSse = (
    alsoDeclares = false,
    viaEach = false,
    bucket = '${var.bucket}',
  ): NormalizedResource[] => {
    const sse = viaEach
      ? { for_each: '${toset(var.buckets)}', bucket: '${each.value}' }
      : { bucket }
    const parsed = {
      resource: {
        ...(alsoDeclares ? { aws_s3_bucket: { this: [{}] } } : {}),
        [SSE]: { one: [sse] },
      },
    }
    const scope = buildScope([parsed as never])
    scope.set('var.bucket', '${aws_s3_bucket.this.id}')
    scope.set('var.buckets', ['${aws_s3_bucket.this.id}'])
    withImports(scope, {
      passed: new Map([['aws_s3_bucket.this', moduleInstance(ROOT_FILE)]]),
      declares: new Set(alsoDeclares ? ['aws_s3_bucket.this'] : []),
      instance: moduleInstance(CHILD_FILE),
      bound: new Set(['var.bucket', 'var.buckets']),
      text: new Set(),
    })
    return normalize(parsed as never, CHILD_FILE, '', scope)
  }

  it('links the bucket in the instance the ref was written in', () => {
    const rs = [...rootBuckets(), ...childSse()]
    expect(outcomes(sseRule, rs)).toEqual({ 'aws_s3_bucket.this': 'pass' })
  })

  // 7c gate round 3 (g3): the module's own `bucket = aws_s3_bucket.this.id`
  // was ambiguous with the caller's `this` — both buckets lost their verdict.
  it('a ref the module wrote itself names its own bucket; the caller’s keeps its verdict', () => {
    const rs = [
      ...rootBuckets(),
      ...childSse(true, false, '${aws_s3_bucket.this.id}'),
    ]
    const report = evaluate([sseRule], rs)
    expect(report.violations.map((v) => v.file)).toEqual([ROOT_FILE])
    expect(report.couldNotEvaluate).toEqual([])
  })

  // Quality gate round 2: only the two candidates are unknown — the same
  // address in an unrelated module keeps its verdict.
  it('an ambiguous origin is about its candidates only: another bucket keeps its verdict', () => {
    const other = normalize(
      { resource: { aws_s3_bucket: { other: [{}] } } } as never,
      ROOT_FILE,
      '',
      new Map(),
    )
    const elsewhere = normalize(
      { resource: { aws_s3_bucket: { this: [{}] } } } as never,
      OTHER_FILE,
      '',
      new Map(),
    )
    const rs = [
      ...rootBuckets(),
      ...other,
      ...elsewhere,
      ...childSse(true, true),
    ]
    const report = evaluate([sseRule], rs)
    expect(
      report.violations.map((v) => `${v.file} ${v.resource}`).sort(),
    ).toEqual([
      `${OTHER_FILE} aws_s3_bucket.this`,
      `${ROOT_FILE} aws_s3_bucket.other`,
    ])
    expect(report.couldNotEvaluate.map((c) => c.file).sort()).toEqual([
      CHILD_FILE,
      ROOT_FILE,
    ])
  })

  it('an ambiguous origin links neither — could-not-evaluate, never a pass', () => {
    const rs = [...rootBuckets(), ...childSse(true, true)]
    const report = evaluate([sseRule], rs)
    expect(report.violations).toEqual([])
    expect(report.couldNotEvaluate.map((c) => c.file).sort()).toEqual([
      CHILD_FILE,
      ROOT_FILE,
    ])
    for (const c of report.couldNotEvaluate)
      expect(c.reason).toMatch(/passed into a module that declares the same/)
  })
})

// P1 follow-up: a ref inside a directive branch may not be in the value.
describe('mustHaveAssociated — a ref inside a directive', () => {
  it('is no link — could-not-evaluate, never a pass', () => {
    const rs = resources({
      variable: { on: [{}] },
      resource: {
        aws_s3_bucket: { data: [{}] },
        [SSE]: {
          sse: [{ bucket: '%{if var.on}${aws_s3_bucket.data.id}%{endif}' }],
        },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({ 'aws_s3_bucket.data': 'cne' })
  })
})

// 7c test gate: the association index read only scalar attributes, so a
// child whose `via` is a LIST of refs linked nothing — a literal list since
// before 2.5.0, and a var/local holding one once those became lists too.
describe('associations through a list-valued attribute', () => {
  const attachmentRule = (kind: 'mustHaveAssociated' | 'denyIfAssociated') =>
    ({
      id: 'iam-user-attachment',
      target: { kind: 'resource', types: [AwsResource.IamUser] },
      conditions: [
        {
          kind,
          childType: 'aws_iam_policy_attachment',
          via: 'users',
        },
      ],
      effect: Effect.Block,
      message: 'IAM user and group-less policy attachments',
    }) as unknown as Rule
  const users = { aws_iam_user: { u: [{ name: 'u' }], v: [{ name: 'v' }] } }

  it('a ref in a literal list or a local list links its parent', () => {
    for (const parsed of [
      {
        resource: {
          ...users,
          aws_iam_policy_attachment: {
            a: [{ users: ['${aws_iam_user.u.name}'] }],
          },
        },
      },
      {
        locals: [{ users: ['${aws_iam_user.u.name}'] }],
        resource: {
          ...users,
          aws_iam_policy_attachment: { a: [{ users: '${local.users}' }] },
        },
      },
    ]) {
      const rs = resources(parsed)
      expect(outcomes(attachmentRule('denyIfAssociated'), rs)).toEqual({
        'aws_iam_user.u': 'violation',
        'aws_iam_user.v': 'pass',
      })
      expect(outcomes(attachmentRule('mustHaveAssociated'), rs)).toEqual({
        'aws_iam_user.u': 'pass',
        'aws_iam_user.v': 'violation',
      })
    }
  })

  it('a list that does not resolve at all is could-not-evaluate, never a pass', () => {
    const rs = resources({ resource: { ...users } })
    const attachment: NormalizedResource = {
      type: 'aws_iam_policy_attachment' as never,
      name: 'a',
      file: 'main.tf',
      line: 1,
      ingress: [],
      tags: { kind: 'resolved', keys: [] },
      attributes: {},
      lists: { users: { kind: 'unresolved' } },
    }
    expect(
      outcomes(attachmentRule('denyIfAssociated'), [...rs, attachment]),
    ).toEqual({ 'aws_iam_user.u': 'cne', 'aws_iam_user.v': 'cne' })
  })

  it('an item that does not resolve is could-not-evaluate, never a pass', () => {
    const rs = resources({
      resource: {
        ...users,
        aws_iam_policy_attachment: { a: [{ users: ['${var.who}'] }] },
      },
    })
    expect(outcomes(attachmentRule('denyIfAssociated'), rs)).toEqual({
      'aws_iam_user.u': 'cne',
      'aws_iam_user.v': 'cne',
    })
  })
})

// Quality gate round 2 (pre-existing on `main`): a bare conditional that
// selects the parent (`user = var.c ? aws_iam_user.a.name : …b.name`) linked
// nothing — the fallback read `var.c` as the ref — so both users passed
// `denyIfAssociated`. It names one of them, unknown which.
describe('associations — a conditional that selects the parent', () => {
  const policyOn = (user: string) =>
    resources({
      variable: { c: [{}], other: [{}] },
      resource: {
        aws_iam_user: { a: [{}], b: [{}], c: [{}] },
        aws_iam_user_policy: { p: [{ user }] },
      },
    })

  it('either operand is could-not-evaluate; another user keeps its verdict', () => {
    const rs = policyOn('${var.c ? aws_iam_user.a.name : aws_iam_user.b.name}')
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.a': 'cne',
      'aws_iam_user.b': 'cne',
      'aws_iam_user.c': 'pass',
    })
  })

  it('an operand that is not a resource ref leaves every parent unknown', () => {
    const rs = policyOn('${var.c ? aws_iam_user.a.name : var.other}')
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.a': 'cne',
      'aws_iam_user.b': 'cne',
      'aws_iam_user.c': 'cne',
    })
  })

  it('a conditional over literals names no resource', () => {
    const rs = policyOn('${var.c ? "x" : "y"}')
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.a': 'pass',
      'aws_iam_user.b': 'pass',
      'aws_iam_user.c': 'pass',
    })
    // …nor does a resource that only its condition reads.
    const cond = policyOn('${aws_iam_user.a.name != "" ? "x" : "y"}')
    expect(outcomes(noInlineRule, cond)).toEqual({
      'aws_iam_user.a': 'pass',
      'aws_iam_user.b': 'pass',
      'aws_iam_user.c': 'pass',
    })
  })

  // 7c gates round 3: an operand in parentheses, in a list, or in a
  // function call only made the conditional open — it was never a candidate,
  // so a parent-side or graph query never saw it.
  it('an operand in parentheses or a list is a candidate', () => {
    for (const user of [
      '${(var.c ? aws_iam_user.a.name : aws_iam_user.b.name)}',
      '${var.c ? (aws_iam_user.a.name) : [aws_iam_user.b.name][0]}',
    ])
      expect(outcomes(noInlineRule, policyOn(user))).toMatchObject({
        'aws_iam_user.a': 'cne',
        'aws_iam_user.b': 'cne',
      })
    expect(
      outcomes(
        noInlineRule,
        policyOn('${(var.c ? aws_iam_user.a.name : aws_iam_user.b.name)}'),
      )['aws_iam_user.c'],
    ).toBe('pass')
  })

  it('an operand that calls a function names its refs, and leaves the rest unknown', () => {
    const rs = policyOn(
      '${var.c ? aws_iam_user.a.name : one([aws_iam_user.b.name])}',
    )
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.a': 'cne',
      'aws_iam_user.b': 'cne',
      'aws_iam_user.c': 'cne',
    })
  })

  // 7c test gate round 3: the limits of the operand reader.
  it('past the nesting limit, or without its `:`, a conditional is open', () => {
    const deep =
      'var.c ? '.repeat(10) + 'aws_iam_user.a.name' + ' : "x"'.repeat(10)
    for (const user of ['${' + deep + '}', '${var.c ? aws_iam_user.a.name}'])
      expect(outcomes(noInlineRule, policyOn(user))['aws_iam_user.c']).toBe(
        'cne',
      )
  })

  // 7c test gate round 4: the operand reader's branches, each pinned.
  it('a condition in parentheses is not an operand in parentheses', () => {
    const rs = policyOn(
      '${(var.c) ? aws_iam_user.a.name : aws_iam_user.b.name}',
    )
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.a': 'cne',
      'aws_iam_user.b': 'cne',
      'aws_iam_user.c': 'pass',
    })
  })

  it('a directive branch that is not a resource ref leaves every parent unknown', () => {
    const rs = policyOn(
      '%{if var.c}${aws_iam_user.a.name}%{else}${var.other}%{endif}',
    )
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.a': 'cne',
      'aws_iam_user.b': 'cne',
      'aws_iam_user.c': 'cne',
    })
  })

  // 7c gates round 4: the reader took `'` for a quote, read inside comments,
  // and flipped on every `"` of a nested template — so it found no `?`, and
  // both users passed.
  it('a comment, an apostrophe or a nested template is not code', () => {
    for (const user of [
      "${(\n    # don't hardcode\n    var.c ? aws_iam_user.a.name : aws_iam_user.b.name\n  )}",
      '${(\n    # pick one? "x" : "y"\n    var.c ? aws_iam_user.a.name : aws_iam_user.b.name\n  )}',
      '${"${replace(var.c, "(", "")}" == "ops" ? aws_iam_user.a.name : aws_iam_user.b.name}',
    ])
      expect(outcomes(noInlineRule, policyOn(user))).toEqual({
        'aws_iam_user.a': 'cne',
        'aws_iam_user.b': 'cne',
        'aws_iam_user.c': 'pass',
      })
  })

  // Quality gate round 4 (p5, d3): a ref in parentheses named nothing.
  it('a ref in parentheses, a comment beside it, is that ref', () => {
    for (const user of [
      '${(aws_iam_user.a.name)}',
      '${(\n    aws_iam_user.a.name # really? "x" : "y"\n  )}',
    ])
      expect(outcomes(noInlineRule, policyOn(user))).toEqual({
        'aws_iam_user.a': 'violation',
        'aws_iam_user.b': 'pass',
        'aws_iam_user.c': 'pass',
      })
  })

  // Security gate round 5 (F1): a heredoc whose marker line sits inside an
  // interpolation hid the `?` — both users passed.
  it('a heredoc ends where HCL ends it', () => {
    const user =
      '$' +
      '{(aws_iam_user.b.name != <<EOT\n' +
      '$' +
      '{ /*\nEOT\n*/ "z" }\nEOT\n ? aws_iam_user.a.name : aws_iam_user.b.name)}'
    expect(outcomes(noInlineRule, policyOn(user))).toEqual({
      'aws_iam_user.a': 'cne',
      'aws_iam_user.b': 'cne',
      'aws_iam_user.c': 'pass',
    })
  })

  // Security gate round 6: hcl2json writes a last heredoc operand as
  // `…EOT}`; the interpolation never closed, and every user passed. A
  // heredoc operand of text names nothing, as a quoted one does — in
  // parentheses it made the conditional open.
  it('a heredoc operand is text, last or in parentheses', () => {
    const D = '$' + '{'
    for (const user of [
      D + 'var.c ? aws_iam_user.a.name : <<EOT\nbob\nEOT}',
      D + 'var.c ? aws_iam_user.a.name : <<-EOT\n    bob\n    EOT}',
      D + '(var.c ? aws_iam_user.a.name : <<EOT\nbob\nEOT\n)}',
      D + '(var.c ? <<EOT\nbob\nEOT\n : aws_iam_user.a.name)}',
      D + 'var.c ? aws_iam_user.a.name : <<EOT\n$' + D + 'x}\nEOT}',
    ])
      expect(outcomes(noInlineRule, policyOn(user))).toEqual({
        'aws_iam_user.a': 'cne',
        'aws_iam_user.b': 'pass',
        'aws_iam_user.c': 'pass',
      })
    const nested =
      D +
      'var.c ? aws_iam_user.a.name : var.other ? aws_iam_user.b.name : <<EOT\nbob\nEOT}'
    expect(outcomes(noInlineRule, policyOn(nested))).toEqual({
      'aws_iam_user.a': 'cne',
      'aws_iam_user.b': 'cne',
      'aws_iam_user.c': 'pass',
    })
  })

  // 7c quality gate round 8: an end left unread (an ambiguous `…EOT}`) made
  // the template compound with no directive — no candidates, and only its
  // first ref (`var.c`) read: user b passed. Unread is read as a directive.
  it('a template the scanner cannot close names every resource in it, open', () => {
    const D = '$' + '{'
    const user = D + 'var.c ? aws_iam_user.b.name : <<EOT\nEOT}\nEOT}'
    expect(outcomes(noInlineRule, policyOn(user))).toEqual({
      'aws_iam_user.a': 'cne',
      'aws_iam_user.b': 'cne',
      'aws_iam_user.c': 'cne',
    })
    const sse = resources({
      variable: { c: [{}] },
      resource: {
        aws_s3_bucket: { data: [{}] },
        [SSE]: {
          s: [
            { bucket: D + 'var.c ? aws_s3_bucket.data.id : <<EOT\nEOT}\nEOT}' },
          ],
        },
      },
    })
    expect(outcomes(sseRule, sse)).toEqual({ 'aws_s3_bucket.data': 'cne' })
  })

  it('a heredoc operand with a live interpolation names its refs and leaves the rest unknown', () => {
    const D = '$' + '{'
    const user =
      D +
      'var.c ? aws_iam_user.a.name : <<EOT\n' +
      D +
      'aws_iam_user.b.name}\nEOT}'
    expect(outcomes(noInlineRule, policyOn(user))).toEqual({
      'aws_iam_user.a': 'cne',
      'aws_iam_user.b': 'cne',
      'aws_iam_user.c': 'cne',
    })
  })

  // Quality gate round 5 (g4): a `local` in parentheses was neither followed
  // nor unknown — the policy's user named nothing and every user passed.
  it('a var or local in parentheses, a comment beside it, is followed', () => {
    for (const user of [
      '$' + '{(local.u)}',
      '$' + '{local.u /* the admin */}',
      '$' + '{((var.u))}',
    ]) {
      const rs = resources({
        variable: { u: [{ default: '$' + '{aws_iam_user.a.name}' }] },
        locals: [{ u: '$' + '{aws_iam_user.a.name}' }],
        resource: {
          aws_iam_user: { a: [{}], b: [{}] },
          aws_iam_user_policy: { p: [{ user }] },
        },
      })
      expect(outcomes(noInlineRule, rs)).toEqual({
        'aws_iam_user.a': 'violation',
        'aws_iam_user.b': 'pass',
      })
    }
  })

  it('a chosen branch that is itself a conditional names its operands only', () => {
    const rs = resources({
      variable: { env: [{ default: 'prd' }], c: [{}] },
      resource: {
        aws_iam_user: { a: [{}], b: [{}], z: [{}] },
        aws_iam_user_policy: {
          p: [
            {
              user: '${var.env == "prd" ? (var.c ? aws_iam_user.a.name : aws_iam_user.b.name) : aws_iam_user.z.name}',
            },
          ],
        },
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.a': 'cne',
      'aws_iam_user.b': 'cne',
      'aws_iam_user.z': 'pass',
    })
  })

  // Quality gate round 3 (g7): a condition that resolves picks its branch.
  it('a condition that resolves names the chosen operand only', () => {
    const rs = resources({
      variable: { c: [{ default: true }] },
      resource: {
        aws_iam_user: { a: [{}], b: [{}] },
        aws_iam_user_policy: {
          p: [{ user: '${var.c ? aws_iam_user.a.name : aws_iam_user.b.name}' }],
        },
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.a': 'violation',
      'aws_iam_user.b': 'pass',
    })
  })
})

// Quality gate round 3 (g1, g5, g6, g19, g20): a child iterating its parent
// — `for_each = aws_iam_user.this`, or the very `for_each` the parent has —
// has one instance per parent instance, so `[each.key]` / `each.value` name
// each parent instance in turn. The child's `for_each` cannot be expanded,
// so `[each.key]` was read as an unknown key: could-not-evaluate where
// `main` reported the true verdict.
describe('associations — a child that iterates its parent', () => {
  it('`for_each = <parent>` with `[each.key]` links every parent instance', () => {
    const users = resources({
      resource: {
        aws_iam_user: { this: [{ for_each: '${toset(["a", "b"])}' }] },
        aws_iam_user_policy: {
          p: [
            {
              for_each: '${aws_iam_user.this}',
              user: '${aws_iam_user.this[each.key].name}',
            },
          ],
        },
      },
    })
    expect(outcomes(noInlineRule, users)).toEqual({
      'aws_iam_user.this[a]': 'violation',
      'aws_iam_user.this[b]': 'violation',
    })
    const bs = resources({
      resource: {
        aws_s3_bucket: { this: [{ for_each: '${toset(["a", "b"])}' }] },
        [SSE]: {
          s: [
            {
              for_each: '${aws_s3_bucket.this}',
              bucket: '${aws_s3_bucket.this[each.key].id}',
            },
          ],
        },
      },
    })
    expect(outcomes(sseRule, bs)).toEqual({
      'aws_s3_bucket.this[a]': 'pass',
      'aws_s3_bucket.this[b]': 'pass',
    })
    // The quoted form of the key is the key (7c test gate round 4).
    const quoted = resources({
      resource: {
        aws_iam_user: { this: [{ for_each: '${toset(["a", "b"])}' }] },
        aws_iam_user_policy: {
          p: [
            {
              for_each: '${aws_iam_user.this}',
              user: '${aws_iam_user.this["${each.key}"].name}',
            },
          ],
        },
      },
    })
    expect(outcomes(noInlineRule, quoted)).toEqual({
      'aws_iam_user.this[a]': 'violation',
      'aws_iam_user.this[b]': 'violation',
    })
  })

  it('`for_each = <parent>` with `each.value.<attr>` links every parent instance', () => {
    const bs = resources({
      resource: {
        aws_s3_bucket: { this: [{ for_each: '${toset(["a", "b"])}' }] },
        [SSE]: {
          s: [
            { for_each: '${aws_s3_bucket.this}', bucket: '${each.value.id}' },
          ],
        },
      },
    })
    expect(outcomes(sseRule, bs)).toEqual({
      'aws_s3_bucket.this[a]': 'pass',
      'aws_s3_bucket.this[b]': 'pass',
    })
  })

  it('a parent whose keys are unknown, iterated by the child or over the same collection, is covered', () => {
    for (const childForEach of ['${aws_s3_bucket.this}', '${var.buckets}']) {
      const bs = resources({
        variable: { buckets: [{}] },
        resource: {
          aws_s3_bucket: { this: [{ for_each: '${var.buckets}' }] },
          [SSE]: {
            s: [
              {
                for_each: childForEach,
                bucket: '${aws_s3_bucket.this[each.key].id}',
              },
            ],
          },
        },
      })
      expect(outcomes(sseRule, bs)).toEqual({ 'aws_s3_bucket.this': 'pass' })
    }
  })

  it('a child over a different collection is not: its key is unknown', () => {
    const bs = resources({
      variable: { buckets: [{}], other: [{}] },
      resource: {
        aws_s3_bucket: { this: [{ for_each: '${toset(["a", "b"])}' }] },
        [SSE]: {
          s: [
            {
              for_each: '${var.other}',
              bucket: '${aws_s3_bucket.this[each.key].id}',
            },
          ],
        },
      },
    })
    expect(outcomes(sseRule, bs)).toEqual({
      'aws_s3_bucket.this[a]': 'cne',
      'aws_s3_bucket.this[b]': 'cne',
    })
  })
})

// Security gate round 3: an index whose `]` cannot be found (a quote in a
// comment inside it) was read as no index — a link to every instance.
describe('associations — an index that cannot be read', () => {
  it('is some instance: could-not-evaluate, never a pass', () => {
    const rs = resources({
      resource: {
        ...buckets('${toset(["a", "b"])}'),
        [SSE]: {
          sse: [{ bucket: '${aws_s3_bucket.data[/*"*/"a"].id}' }],
        },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.data[a]': 'cne',
      'aws_s3_bucket.data[b]': 'cne',
    })
  })
})

// 7c security gate round 8: hcl2json gives a bare map key as written, but
// Terraform keys every map in NFC — and since round 7 an index is read in
// NFC. A key and an index that Terraform reads alike name one instance.
describe('a for_each key is NFC, as Terraform keys a map', () => {
  const D = '$' + '{'
  const K = String.fromCodePoint(0x212a) // KELVIN SIGN, whose NFC is "K"
  const nfd = 'Cafe' + String.fromCodePoint(0x301) // e + combining acute
  const nfc = 'Caf' + String.fromCodePoint(0xe9)
  const policy = (index: string) => ({
    aws_iam_user_policy: {
      p: [{ user: D + 'aws_iam_user.u["' + index + '"].name}' }],
    },
  })

  it.each([
    ['a decomposed key, a composed index', nfd, nfc, nfc],
    ['a decomposed key, a decomposed index', nfd, nfd, nfc],
    ['a Kelvin-sign key, a Kelvin-sign index', K + 'ey', K + 'ey', 'Key'],
    ['a Kelvin-sign key, an ASCII index', K + 'ey', 'Key', 'Key'],
  ])('%s: that instance has the child', (_, key, index, instance) => {
    const rs = resources({
      resource: {
        aws_iam_user: { u: [{ for_each: { [key]: 'a', other: 'b' } }] },
        ...policy(index),
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      ['aws_iam_user.u[' + instance + ']']: 'violation',
      'aws_iam_user.u[other]': 'pass',
    })
  })

  it('a map held in a local is keyed in NFC too', () => {
    const rs = resources({
      locals: [{ users: { [K + 'ey']: 'a', other: 'b' } }],
      resource: {
        aws_iam_user: { u: [{ for_each: D + 'local.users}' }] },
        ...policy('Key'),
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.u[Key]': 'violation',
      'aws_iam_user.u[other]': 'pass',
    })
  })

  // hcl2json writes a map's keys sorted, not in source order, so which of
  // two keys equal in NFC Terraform keeps (the later one) is lost: one
  // instance, its value unknown (7c gates round 9 — "the last" was hcl2json's).
  it('keys equal in NFC are one instance whose value is unknown', () => {
    for (const forEach of [
      { [K + 'ey']: 'a', Key: 'b' },
      { Key: 'a', [K + 'ey']: 'b' },
    ]) {
      const rs = resources({
        resource: {
          aws_iam_user: { u: [{ for_each: forEach, name: D + 'each.value}' }] },
        },
      })
      const users = rs.filter((r) => r.type === 'aws_iam_user')
      expect(users).toHaveLength(1)
      expect(users[0]?.instanceKey).toBe('Key')
      expect(users[0]?.instancesUnknown).toBeUndefined()
      expect(users[0]?.attributes.name?.kind).toBe('unresolved')
    }
  })

  it('keys equal in NFC that wrote the same value keep it', () => {
    const rs = resources({
      resource: {
        aws_iam_user: {
          u: [
            {
              for_each: { [K + 'ey']: 'a', Key: 'a' },
              name: D + 'each.value}',
            },
          ],
        },
      },
    })
    const users = rs.filter((r) => r.type === 'aws_iam_user')
    expect(users.map((u) => u.instanceKey)).toEqual(['Key'])
    expect(users[0]?.attributes.name).toEqual({ kind: 'literal', value: 'a' })
  })

  it('mustHaveAssociated finds the child of an NFC-equal key', () => {
    const rs = resources({
      resource: {
        aws_s3_bucket: { data: [{ for_each: { [K + 'ey']: 1, other: 2 } }] },
        [SSE]: { sse: [{ bucket: D + 'aws_s3_bucket.data["Key"].id}' }] },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.data[Key]': 'pass',
      'aws_s3_bucket.data[other]': 'violation',
    })
  })
})

// 7c test gate round 9: a value whose text is chosen at apply time — a
// directive, or a template the scanner cannot read to its end — names no
// resource here (only `var`s, or a module output first), yet it may still
// name this one: every parent of that link is could-not-evaluate.
describe('a directive naming no resource leaves the link unknown', () => {
  const D = '$' + '{'
  const AMB = ' : <<EOT\nEOT}\nEOT}' // an end hcl2json renders two ways
  it.each([
    [
      'a directive over vars',
      '%{if var.c}' + D + 'var.u1}%{else}' + D + 'var.u2}%{endif}',
    ],
    ['an unread conditional over vars', D + 'var.c ? var.u1' + AMB],
    [
      'a directive with a module output',
      '%{if var.c}' + D + 'module.m.name}%{else}bob%{endif}-x',
    ],
    [
      'an unread template after a module output',
      D + 'module.m.name}' + D + 'var.c ? "x"' + AMB,
    ],
  ])('%s', (_, value) => {
    const rs = resources({
      resource: {
        aws_iam_user: { a: [{}] },
        aws_iam_user_policy: { p: [{ user: value }] },
        aws_s3_bucket: { data: [{}] },
        [SSE]: { sse: [{ bucket: value }] },
      },
    })
    const p = rs.find((r) => r.type === 'aws_iam_user_policy')
    expect(p?.attributes.user).toMatchObject({ kind: 'unresolved' })
    expect(p?.attributes.user).not.toHaveProperty('resolvedRef')
    expect(outcomes(noInlineRule, rs)).toEqual({ 'aws_iam_user.a': 'cne' })
    expect(outcomes(sseRule, rs)).toEqual({ 'aws_s3_bucket.data': 'cne' })
  })
})

// 7c quality + security gates round 9: hcl2json gives a map key as its
// source text (a template, a key in parentheses, a template escape), while
// an index is read as its value — so no index named the instance, and the
// shipped `iam-*-no-inline-policy` rules passed (`main`, index-blind, did not).
describe('a for_each key is the value Terraform evaluates', () => {
  const D = '$' + '{'
  const user = (forEach: unknown) => ({
    aws_iam_user: { svc: [{ for_each: forEach, name: D + 'each.key}' }] },
  })
  const policyAt = (index: string) => ({
    aws_iam_user_policy: {
      inline: [{ user: D + 'aws_iam_user.svc[' + index + '].name}' }],
    },
  })
  const env = { env: [{ default: 'prod' }] }

  it.each([
    ['a literal index', '"prod-deployer"'],
    ['a template index', '"' + D + 'var.env}-deployer"'],
    ['a local index', 'local.who'],
  ])('a template key: %s names it', (_, index) => {
    const rs = resources({
      variable: env,
      locals: [{ who: 'prod-deployer' }],
      resource: {
        ...user({ [D + 'var.env}-deployer']: 'd', other: 'o' }),
        ...policyAt(index),
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.svc[prod-deployer]': 'violation',
      'aws_iam_user.svc[other]': 'pass',
    })
  })

  it('a key in parentheses is its value', () => {
    const rs = resources({
      variable: { k: [{ default: 'deployer' }] },
      resource: { ...user({ [D + '(var.k)}']: 'd' }), ...policyAt('var.k') },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.svc[deployer]': 'violation',
    })
  })

  it('a key with a template escape is its text', () => {
    const rs = resources({
      resource: {
        ...user({ ['a$' + D + 'b}']: 'd', other: 'o' }),
        ...policyAt('"a$' + D + 'b}"'),
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      ['aws_iam_user.svc[a' + D + 'b}]']: 'violation',
      'aws_iam_user.svc[other]': 'pass',
    })
  })

  // A scope holds HCL text, so `each.key` is the key's text escaped again:
  // bound decoded, `a${b}` read as a live interpolation (gates round 9).
  it.each([
    ['$' + D + 'b}', D + 'b}'],
    ['%%{b}', '%{b}'],
  ])(
    'a key with the template escape a%s, iterated by parent and child alike',
    (escaped, text) => {
      const users = { ['a' + escaped]: 'alice' }
      const rs = resources({
        variable: { users: [{ default: users }] },
        resource: {
          ...user(D + 'var.users}'),
          aws_iam_user_policy: {
            inline: [
              {
                for_each: D + 'var.users}',
                user: D + 'aws_iam_user.svc[each.key].name}',
              },
            ],
          },
        },
      })
      expect(outcomes(noInlineRule, rs)).toEqual({
        ['aws_iam_user.svc[a' + text + ']']: 'violation',
      })
    },
  )

  it('keys from a local map, iterated by parent and child alike', () => {
    const roles = {
      [D + 'var.prefix}-lambda']: 'l',
      [D + 'var.prefix}-ecs']: 'e',
    }
    const rs = resources({
      variable: { prefix: [{ default: 'app' }] },
      locals: [{ roles }],
      resource: {
        ...user(D + 'local.roles}'),
        aws_iam_user_policy: {
          inline: [
            {
              for_each: D + 'local.roles}',
              user: D + 'aws_iam_user.svc[each.key].name}',
            },
          ],
        },
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.svc[app-lambda]': 'violation',
      'aws_iam_user.svc[app-ecs]': 'violation',
    })
  })

  it('a set of templates held in a local is keyed by their values', () => {
    const rs = resources({
      variable: env,
      locals: [{ users: [D + 'var.env}-deployer', 'other'] }],
      resource: {
        ...user(D + 'toset(local.users)}'),
        ...policyAt('"prod-deployer"'),
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.svc[prod-deployer]': 'violation',
      'aws_iam_user.svc[other]': 'pass',
    })
  })

  // 7c quality gate round 10: Terraform keys one instance per key, so two
  // keys that evaluate alike are one instance — its key known, its value
  // unknown unless both wrote the same (which of them is kept is lost).
  it('two keys that evaluate alike are one instance, its value unknown', () => {
    const rs = resources({
      variable: { a: [{ default: 'x' }] },
      resource: {
        aws_iam_user: {
          svc: [
            {
              for_each: { [D + 'var.a}']: 'd', x: 'o' },
              name: D + 'each.key}',
              path: D + 'each.value}',
            },
          ],
        },
      },
    })
    const users = rs.filter((r) => r.type === 'aws_iam_user')
    expect(users.map((u) => [u.instanceKey, u.instancesUnknown])).toEqual([
      ['x', undefined],
    ])
    expect(users[0]?.attributes.name).toEqual({ kind: 'literal', value: 'x' })
    expect(users[0]?.attributes.path?.kind).toBe('unresolved')
  })

  it('two keys that evaluate alike, with one value, keep it', () => {
    const rs = resources({
      variable: { a: [{ default: 'x' }] },
      resource: {
        aws_iam_user: {
          svc: [
            {
              for_each: { [D + 'var.a}']: 'same', x: 'same' },
              path: D + 'each.value}',
            },
          ],
        },
      },
    })
    const users = rs.filter((r) => r.type === 'aws_iam_user')
    expect(users.map((u) => u.instanceKey)).toEqual(['x'])
    expect(users[0]?.attributes.path).toEqual({
      kind: 'literal',
      value: 'same',
    })
  })

  it('a key that does not resolve leaves the iteration unknown', () => {
    const forEach = { [D + 'var.env}-deployer']: 'd', other: 'o' }
    // Some instance has the policy: a violation for the resource as a whole.
    const deny = resources({
      variable: { env: [{}] },
      resource: { ...user(forEach), ...policyAt('"prod-deployer"') },
    })
    expect(outcomes(noInlineRule, deny)).toEqual({
      'aws_iam_user.svc': 'violation',
    })
    // Which instances have it is unknown.
    const must = resources({
      variable: { env: [{}] },
      resource: {
        aws_s3_bucket: { data: [{ for_each: forEach }] },
        [SSE]: {
          sse: [{ bucket: D + 'aws_s3_bucket.data["prod-deployer"].id}' }],
        },
      },
    })
    expect(outcomes(sseRule, must)).toEqual({ 'aws_s3_bucket.data': 'cne' })
  })
})

// 7c quality gate round 9: a literal-name link compared a value — in NFC
// since rounds 7–8, as Terraform gives it — with a label kept as written.
describe('a literal-name link compares the label in NFC', () => {
  it('a decomposed label is named by its composed literal', () => {
    const nfd = 'Cafe' + String.fromCodePoint(0x301)
    const nfc = 'Caf' + String.fromCodePoint(0xe9)
    const rs = resources({
      resource: {
        aws_iam_user: { [nfd]: [{}] },
        aws_iam_user_policy: { p: [{ user: nfc }] },
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      ['aws_iam_user.' + nfd]: 'violation',
    })
  })

  // 7c test gate round 10: the same comparison, for mustHaveAssociated and
  // for a match only in another module instance.
  it('mustHaveAssociated finds a decomposed label by its composed literal', () => {
    const nfd = 'Cafe' + String.fromCodePoint(0x301)
    const nfc = 'Caf' + String.fromCodePoint(0xe9)
    const rs = resources({
      resource: {
        aws_s3_bucket: { [nfd]: [{}] },
        [SSE]: { sse: [{ bucket: nfc }] },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({ ['aws_s3_bucket.' + nfd]: 'pass' })
  })

  it('a composed literal in another module instance is ambiguous for a decomposed label', () => {
    const nfd = 'Cafe' + String.fromCodePoint(0x301)
    const nfc = 'Caf' + String.fromCodePoint(0xe9)
    const at = (file: string, parsed: Record<string, unknown>) =>
      normalize(parsed as never, file, '', buildScope([parsed as never]))
    const child = 'env › modules/m/main.tf (m)'
    const users = [
      ...at('env/main.tf', { resource: { aws_iam_user: { [nfd]: [{}] } } }),
      ...at(child, {
        resource: { aws_iam_user_policy: { p: [{ user: nfc }] } },
      }),
    ]
    expect(outcomes(noInlineRule, users)).toEqual({
      ['aws_iam_user.' + nfd]: 'cne',
    })
    const buckets = [
      ...at('env/main.tf', { resource: { aws_s3_bucket: { [nfd]: [{}] } } }),
      ...at(child, { resource: { [SSE]: { sse: [{ bucket: nfc }] } } }),
    ]
    expect(outcomes(sseRule, buckets)).toEqual({
      ['aws_s3_bucket.' + nfd]: 'cne',
    })
  })
})

// 7c quality + security gates round 10: a key that repeats, or that pluvian
// cannot evaluate, left `each.key` unbound — and `user = each.key` linked
// nothing, so the shipped rule passed where `main`, which bound the key's
// text, flagged the user.
describe('a repeated key, and a key pluvian cannot evaluate', () => {
  const D = '$' + '{'
  const users = {
    aws_iam_user: {
      alice: [{ name: 'alice' }],
      bob: [{ name: 'bob' }],
      carol: [{ name: 'carol' }],
    },
  }
  const policies = (forEach: unknown) => ({
    aws_iam_user_policy: { p: [{ for_each: forEach, user: D + 'each.key}' }] },
  })
  const policyInstances = (rs: NormalizedResource[]) =>
    rs
      .filter((r) => r.type === 'aws_iam_user_policy')
      .map((r) => [r.instanceKey, r.instancesUnknown])

  it.each([
    ['a set with a repeated element', D + 'toset(["alice", "alice", "bob"])}'],
    [
      'a set over two lists that overlap',
      D + 'toset(concat(local.admins, local.devs))}',
    ],
  ])('%s is one instance per element', (_, forEach) => {
    const rs = resources({
      locals: [{ admins: ['alice', 'bob'], devs: ['alice', 'bob'] }],
      resource: { ...users, ...policies(forEach) },
    })
    expect(policyInstances(rs)).toEqual([
      ['alice', undefined],
      ['bob', undefined],
    ])
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.alice': 'violation',
      'aws_iam_user.bob': 'violation',
      'aws_iam_user.carol': 'pass',
    })
  })

  // A set held in a local keeps its elements' text until they are keyed.
  it('set elements that evaluate alike are one, whose value is the key', () => {
    const rs = resources({
      variable: { a: [{ default: 'alice' }] },
      locals: [{ users: [D + 'var.a}', 'alice'] }],
      resource: {
        aws_iam_user_policy: {
          p: [{ for_each: D + 'toset(local.users)}', user: D + 'each.value}' }],
        },
      },
    })
    const ps = rs.filter((r) => r.type === 'aws_iam_user_policy')
    expect(ps.map((p) => p.instanceKey)).toEqual(['alice'])
    expect(ps[0]?.attributes.user).toEqual({ kind: 'literal', value: 'alice' })
  })

  // hcl2json sorts a map's keys: `${var.a}` and `${var.b}` come before `x`.
  it('a value is known only while every element alike is its own key', () => {
    const rs = resources({
      variable: { a: [{ default: 'x' }], b: [{ default: 'x' }] },
      resource: {
        aws_iam_user_policy: {
          p: [
            {
              for_each: {
                [D + 'var.a}']: D + 'var.a}',
                [D + 'var.b}']: 'y',
                x: 'x',
              },
              user: D + 'each.value}',
            },
          ],
        },
      },
    })
    const ps = rs.filter((r) => r.type === 'aws_iam_user_policy')
    expect(ps.map((p) => p.instanceKey)).toEqual(['x'])
    expect(ps[0]?.attributes.user?.kind).toBe('unresolved')
  })

  it('map keys that evaluate alike are one instance with that key', () => {
    const rs = resources({
      variable: { a: [{ default: 'alice' }], b: [{ default: 'alice' }] },
      resource: {
        ...users,
        ...policies({ [D + 'var.a}']: 'x', [D + 'var.b}']: 'y' }),
      },
    })
    expect(policyInstances(rs)).toEqual([['alice', undefined]])
    expect(outcomes(noInlineRule, rs)).toMatchObject({
      'aws_iam_user.alice': 'violation',
      'aws_iam_user.bob': 'pass',
    })
  })

  it('a key that does not resolve keeps its text as each.key', () => {
    const rs = resources({
      variable: { p: [{}] },
      resource: { ...users, ...policies({ [D + 'var.p}']: 'x' }) },
    })
    expect(policyInstances(rs)).toEqual([[undefined, true]])
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.alice': 'cne',
      'aws_iam_user.bob': 'cne',
      'aws_iam_user.carol': 'cne',
    })
  })

  it('a key that names a resource links it through each.key', () => {
    const rs = resources({
      resource: {
        ...users,
        ...policies({ [D + 'aws_iam_user.alice.name}']: '{}' }),
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.alice': 'violation',
      'aws_iam_user.bob': 'pass',
      'aws_iam_user.carol': 'pass',
    })
  })

  it('a child over the same keys pluvian cannot evaluate covers every parent instance', () => {
    const keys = { [D + 'var.p}-a']: 1, [D + 'var.p}-b']: 2 }
    const child = (forEach: unknown) => ({
      [SSE]: {
        s: [
          { for_each: forEach, bucket: D + 'aws_s3_bucket.this[each.key].id}' },
        ],
      },
    })
    const same = resources({
      variable: { p: [{}] },
      resource: {
        aws_s3_bucket: { this: [{ for_each: keys }] },
        ...child(keys),
      },
    })
    expect(outcomes(sseRule, same)).toEqual({ 'aws_s3_bucket.this': 'pass' })
    const other = resources({
      variable: { p: [{}] },
      resource: {
        aws_s3_bucket: { this: [{ for_each: keys }] },
        ...child({ [D + 'var.p}-c']: 1 }),
      },
    })
    expect(outcomes(sseRule, other)).toEqual({ 'aws_s3_bucket.this': 'cne' })
  })

  // 7c test gate round 10: inside a `for_each`'d module the scope holds the
  // call's element; a block whose own element is unknown never reads it.
  it.each([
    ['an iteration that does not resolve', D + 'var.nope}', 'unresolved'],
    ['keys that do not resolve', { [D + 'var.nope}']: 'own' }, 'literal'],
  ])(
    'inside a module instance, %s: the call’s each.* is not read',
    (_, forEach, value) => {
      const parsed = {
        variable: { nope: [{}] },
        resource: {
          aws_iam_user: {
            u: [
              {
                for_each: forEach,
                name: D + 'each.key}',
                path: D + 'each.value}',
              },
            ],
          },
        },
      }
      const scope = buildScope([parsed as never])
      scope.set('each.key', 'm1')
      scope.set('each.value', 'v1')
      const [u] = normalize(parsed as never, 'main.tf', '', scope)
      expect(u?.attributes.name?.kind).toBe('unresolved')
      expect(u?.attributes.path?.kind).toBe(value)
      expect(u?.attributes.path).not.toEqual({ kind: 'literal', value: 'v1' })
    },
  )

  // 7c quality gate round 10: the instances of one address whose keys are
  // unknown say the same thing — once.
  it('instances of one address whose keys are unknown report each finding once', () => {
    const keys = {
      [D + 'var.k}-a']: 'a',
      [D + 'var.k}-b']: 'b',
      [D + 'var.k}-c']: 'c',
    }
    const deny = resources({
      variable: { k: [{}] },
      resource: {
        aws_iam_user: { u: [{ for_each: keys }] },
        aws_iam_user_policy: {
          p: [{ user: D + 'aws_iam_user.u["x-a"].name}' }],
        },
      },
    })
    expect(evaluate([noInlineRule], deny).violations).toHaveLength(1)
    const must = resources({
      variable: { k: [{}] },
      resource: {
        aws_s3_bucket: { b: [{ for_each: keys }] },
        [SSE]: { e: [{ bucket: D + 'aws_s3_bucket.b["x-a"].id}' }] },
      },
    })
    expect(evaluate([sseRule], must).couldNotEvaluate).toHaveLength(1)
    const alone = resources({
      variable: { k: [{}] },
      resource: { aws_iam_user: { u: [{ for_each: keys }] } },
    })
    expect(evaluate([noInlineRule], alone).passed).toBe(1)
  })

  it('what differs is still said: another address, another detail', () => {
    const keys = { [D + 'var.k}-a']: 'a', [D + 'var.k}-b']: 'b' }
    const two = resources({
      variable: { k: [{}] },
      resource: {
        aws_iam_user: { u: [{ for_each: keys }], v: [{ for_each: keys }] },
        aws_iam_user_policy: {
          p: [{ user: D + 'aws_iam_user.u["x-a"].name}' }],
          q: [{ user: D + 'aws_iam_user.v["x-a"].name}' }],
        },
      },
    })
    expect(
      evaluate([noInlineRule], two).violations.map((v) => v.resource),
    ).toEqual(['aws_iam_user.u', 'aws_iam_user.v'])
    const plaintext: Rule = {
      id: 'no-plaintext',
      target: { kind: 'resource', types: [AwsResource.LbListener] },
      conditions: [
        {
          kind: 'denyValue',
          attr: AwsAttribute.Protocol,
          values: ['HTTP', 'FTP'],
        },
      ],
      effect: Effect.Block,
      message: 'no plaintext listener',
    }
    const listeners = resources({
      variable: { k: [{}] },
      resource: {
        aws_lb_listener: {
          l: [
            {
              for_each: { [D + 'var.k}-a']: 'HTTP', [D + 'var.k}-b']: 'FTP' },
              protocol: D + 'each.value}',
            },
          ],
        },
      },
    })
    expect(evaluate([plaintext], listeners).violations).toHaveLength(2)
  })
})

// 7c security gate round 10: a variable's declared type converts its
// value, so its key is the one Terraform gives — `"1.0"` for a number is 1.
describe('a key from a typed variable is its converted value', () => {
  const D = '$' + '{'
  it.each([
    ['1.0', '1'],
    ['080', '80'],
  ])('a number variable holding "%s" keys the instance %s', (value, key) => {
    const rs = resources({
      variable: { n: [{ type: D + 'number}', default: value }] },
      resource: {
        aws_iam_user: { u: [{ for_each: { [D + '(var.n)}']: 1 }, name: 'x' }] },
        aws_iam_user_policy: {
          p: [{ user: D + 'aws_iam_user.u[' + key + '].name}' }],
        },
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      ['aws_iam_user.u[' + key + ']']: 'violation',
    })
  })

  it('an index from a number variable names the key Terraform gives', () => {
    const rs = resources({
      variable: { n: [{ type: D + 'number}', default: '080' }] },
      resource: {
        aws_iam_user: { u: [{ for_each: D + 'toset(["80"])}', name: 'x' }] },
        aws_iam_user_policy: {
          p: [{ user: D + 'aws_iam_user.u[var.n].name}' }],
        },
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.u[80]': 'violation',
    })
  })
})

// 7c security gate round 11: Terraform rejects an index that names no
// instance at plan, so one pluvian resolved to no key it made is a key or
// an index it read differently (a number printed otherwise, `["01"]` on a
// `count` parent): some instance, unknown which.
describe('an index naming no instance pluvian made', () => {
  const D = '$' + '{'
  it.each([
    ['a set', D + 'toset(["a", "b"])}', '"c"', ['a', 'b']],
    ['a count', undefined, '"01"', ['0', '1']],
  ])(
    'of %s is some instance — could-not-evaluate, never a pass',
    (_, forEach, index, keys) => {
      const user = forEach === undefined ? { count: 2 } : { for_each: forEach }
      const rs = resources({
        resource: {
          aws_iam_user: { u: [user] },
          aws_iam_user_policy: {
            p: [{ user: D + 'aws_iam_user.u[' + index + '].name}' }],
          },
        },
      })
      expect(outcomes(noInlineRule, rs)).toEqual(
        Object.fromEntries(
          keys.map((k) => ['aws_iam_user.u[' + k + ']', 'cne']),
        ),
      )
    },
  )

  it('an index naming an instance still links that one only', () => {
    const rs = resources({
      resource: {
        aws_iam_user: { u: [{ count: 2 }] },
        aws_iam_user_policy: { p: [{ user: D + 'aws_iam_user.u[1].name}' }] },
      },
    })
    expect(outcomes(noInlineRule, rs)).toEqual({
      'aws_iam_user.u[0]': 'pass',
      'aws_iam_user.u[1]': 'violation',
    })
  })
})

// 7c quality gate round 11: a number set element and its text are one
// element, whose value is its key.
describe('set elements of different types that Terraform reads alike', () => {
  it.each([
    ['a number', '80, "80"', '80'],
    ['a bool', 'true, "true"', 'true'],
  ])('%s and its text are one instance, valued by the key', (_, set, key) => {
    const D = '$' + '{'
    const rs = resources({
      resource: {
        aws_iam_user_policy: {
          p: [
            { for_each: D + 'toset([' + set + '])}', user: D + 'each.value}' },
          ],
        },
      },
    })
    const ps = rs.filter((r) => r.type === 'aws_iam_user_policy')
    expect(ps.map((p) => p.instanceKey)).toEqual([key])
    expect(ps[0]?.attributes.user).toEqual({ kind: 'literal', value: key })
  })
})

// 7c test gate round 11: branches no test reached, each a hidden verdict.
describe('round-11 pins', () => {
  const D = '$' + '{'
  const listenerRule = (id: string, effect: Effect): Rule => ({
    id,
    target: { kind: 'resource', types: [AwsResource.LbListener] },
    conditions: [
      { kind: 'denyValue', attr: AwsAttribute.Protocol, values: ['HTTP'] },
    ],
    effect,
    message: 'no plaintext listener',
  })

  // hcl2json sorts keys, so `${var.a}` (→ "x", value "HTTP") comes first.
  it('a map entry that is not its own key leaves the merged value unknown', () => {
    const rs = resources({
      variable: { a: [{ default: 'x' }] },
      resource: {
        aws_lb_listener: {
          l: [
            {
              for_each: { [D + 'var.a}']: 'HTTP', x: 'x' },
              protocol: D + 'each.value}',
            },
          ],
        },
      },
    })
    expect(outcomes(listenerRule('r', Effect.Block), rs)).toEqual({
      'aws_lb_listener.l[x]': 'cne',
    })
  })

  it('a child iterating its parent, indexing it by a var, links that instance only', () => {
    const rs = resources({
      variable: { k: [{ default: 'a' }] },
      resource: {
        aws_s3_bucket: { b: [{ for_each: D + 'toset(["a", "b"])}' }] },
        [SSE]: {
          e: [
            {
              for_each: D + 'aws_s3_bucket.b}',
              bucket: D + 'aws_s3_bucket.b[var.k].id}',
            },
          ],
        },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.b[a]': 'pass',
      'aws_s3_bucket.b[b]': 'violation',
    })
  })

  it('two rules with the same condition each report the unknown-key instances', () => {
    const rs = resources({
      variable: { k: [{}] },
      resource: {
        aws_lb_listener: {
          l: [
            {
              for_each: { [D + 'var.k}-a']: 'HTTP' },
              protocol: D + 'each.value}',
            },
          ],
        },
      },
    })
    const report = evaluate(
      [
        listenerRule('warn-one', Effect.Warn),
        listenerRule('block-one', Effect.Block),
      ],
      rs,
    )
    expect(report.violations.map((v) => v.ruleId)).toEqual([
      'warn-one',
      'block-one',
    ])
  })

  it('each condition of a rule counts its pass once', () => {
    const rs = resources({
      variable: { k: [{}] },
      resource: {
        aws_lb_listener: {
          l: [
            {
              for_each: {
                [D + 'var.k}-a']: 'HTTPS',
                [D + 'var.k}-b']: 'HTTPS',
              },
              protocol: D + 'each.value}',
            },
          ],
        },
      },
    })
    const rule: Rule = {
      ...listenerRule('two', Effect.Block),
      conditions: [
        { kind: 'denyValue', attr: AwsAttribute.Protocol, values: ['HTTP'] },
        { kind: 'denyValue', attr: AwsAttribute.Protocol, values: ['FTP'] },
      ],
    }
    expect(evaluate([rule], rs).passed).toBe(2)
  })

  it('a second ref in one instance is read like the first', () => {
    const rs = resources({
      variable: { p: [{}] },
      resource: {
        aws_s3_bucket: { b: [{ for_each: D + 'toset(["a", "b"])}' }] },
        [SSE]: {
          e: [
            {
              for_each: { [D + 'var.p}-x']: 1 },
              aaa: D + 'aws_s3_bucket.b[each.key].id}',
              bucket: D + 'aws_s3_bucket.b[each.key].id}',
            },
          ],
        },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.b[a]': 'cne',
      'aws_s3_bucket.b[b]': 'cne',
    })
  })

  // One module called twice: each instance's finding is its own.
  it('the unknown-key instances of two module calls each report their finding', () => {
    const parsed = {
      variable: { k: [{}] },
      resource: {
        aws_lb_listener: {
          l: [
            {
              for_each: { [D + 'var.k}-a']: 'HTTP' },
              protocol: D + 'each.value}',
            },
          ],
        },
      },
    }
    const rs = ['a', 'b'].flatMap((call) =>
      normalize(
        parsed as never,
        'env › modules/inner/main.tf (' + call + ')',
        '',
        buildScope([parsed as never]),
      ),
    )
    expect(
      evaluate([listenerRule('r', Effect.Block)], rs).violations,
    ).toHaveLength(2)
  })

  it('a spaced quoted each.key in a child iterating its parent covers every instance', () => {
    const rs = resources({
      resource: {
        aws_s3_bucket: { b: [{ for_each: D + 'toset(["a", "b"])}' }] },
        [SSE]: {
          e: [
            {
              for_each: D + 'aws_s3_bucket.b}',
              bucket: D + 'aws_s3_bucket.b["' + D + ' each.key }"].id}',
            },
          ],
        },
      },
    })
    expect(outcomes(sseRule, rs)).toEqual({
      'aws_s3_bucket.b[a]': 'pass',
      'aws_s3_bucket.b[b]': 'pass',
    })
  })
})
