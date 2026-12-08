import { describe, it, expect } from 'vitest'
import {
  MEMO,
  ROOT_SCOPE,
  argumentVerdict,
  DECLARED,
  isUnwritten,
} from './unwritten'
import { RESERVED_UNKNOWN_VARIABLE, buildScope, type Scope } from './normalize'

/** `${<expr>}` — built without a template escape (CodeQL reads `\$` as a regexp escape). */
const interp = (expr: string): string => '${' + expr + '}'

const RESOURCES = [
  'random_password.p',
  'aws_secretsmanager_secret_version.v',
  'aws_kms_key.legacy',
  'data.aws_ssm_parameter.s',
]

/** A scope as `buildScope` + `parseTf` make it: bindings, declarations, root mark. */
function scope(
  bindings: Record<string, unknown> = {},
  { root = true }: { root?: boolean } = {},
): Scope {
  const s: Scope = new Map(Object.entries(bindings))
  s.set(DECLARED, new Set(RESOURCES))
  if (root) s.set(ROOT_SCOPE, true)
  return s
}

const ROOT_BINDINGS = {
  'var.nulled': null,
  'var.create': true,
  'var.with_default': 'S3cret',
  'var.port': 5432,
  'local.pw': interp('random_password.p.result'),
  'local.secret': 'S3cret',
  // cloudposse/terraform-aws-rds: a condition that holds numbers.
  'local.is_replica': interp('try(length(var.unset), 0) > 0'),
}

describe('isUnwritten — values shown not to be written in the .tf files', () => {
  it.each([
    ['a resource attribute', 'random_password.p.result'],
    ['an indexed resource', 'random_password.p[0].result'],
    ['a resource indexed by key', 'random_password.p["main"].result'],
    ['a resource indexed by count', 'random_password.p[count.index].result'],
    ['a splat', 'one(random_password.p[*].result)'],
    ['a legacy index', 'aws_kms_key.legacy.0.arn'],
    ['a data source', 'data.aws_ssm_parameter.s.value'],
    ['a root variable with no default', 'var.unset'],
    ['a variable whose default is null', 'var.nulled'],
    ['a local naming a resource', 'local.pw'],
    ['a function of references', 'base64encode(random_password.p.result)'],
    ['a fallback to null', 'try(random_password.p[0].result, null)'],
    ['a fallback to an empty string', 'try(var.unset, "")'],
    ['several references', 'coalesce(var.unset, random_password.p.result)'],
    [
      'a conditional over references',
      'var.create ? random_password.p[0].result : var.unset',
    ],
    // What a conditional's condition holds never reaches its value.
    [
      'a condition comparing text',
      'var.env == "prod" ? random_password.p.result : var.unset',
    ],
    ['a condition holding numbers', 'local.is_replica ? null : var.unset'],
    [
      'nested conditionals',
      'var.a == "x" ? null : var.b > 2 ? random_password.p.result : var.unset',
    ],
    [
      'a conditional in a function argument',
      'coalesce(var.env == "prod" ? random_password.p.result : null, var.unset)',
    ],
    // The standard Secrets Manager shape: keys are names, values are judged.
    [
      'an object of references',
      'jsonencode({\n    username = random_password.p.id\n    password = random_password.p.result\n  })',
    ],
    [
      'an object with quoted keys and colons',
      'jsonencode({ "user-name": random_password.p.id, password: var.unset })',
    ],
    ['a tuple of references', 'jsonencode([random_password.p.result, null])'],
    [
      'two calls joined',
      'base64encode(random_password.p.result) != base64encode(var.unset)',
    ],
    [
      'a multi-line argument',
      'try(\n    var.env == "prod"\n    ? random_password.p.result\n    : null,\n    null)',
    ],
    [
      'a multi-line conditional',
      'var.create\n    ? random_password.p[0].result\n    : var.unset',
    ],
  ])('passes %s', (_name, expr) => {
    expect(isUnwritten(interp(expr), scope(ROOT_BINDINGS))).toBe(true)
  })

  it('passes null, an empty string and a boolean', () => {
    expect(isUnwritten(null, scope())).toBe(true)
    expect(isUnwritten('', scope())).toBe(true)
    expect(isUnwritten(false, scope())).toBe(true)
  })

  it('passes an each.value bound to a reference', () => {
    const s = scope({ 'each.value': interp('random_password.p.result') })
    expect(isUnwritten(interp('each.value'), s)).toBe(true)
  })

  it.each([
    ['literal text', 'hunter2'],
    ['an escaped interpolation', '$' + interp('random_password.p.result')],
    ['text around a reference', 'x-' + interp('random_password.p.result')],
    [
      'two interpolations',
      interp('random_password.p.result') + interp('var.unset'),
    ],
    ['a template directive', '%{if var.create}abc%{endif}'],
    ['a number', 5],
  ])('does not pass %s', (_name, raw) => {
    expect(isUnwritten(raw, scope(ROOT_BINDINGS))).toBe(false)
  })

  it.each([
    ['a variable with a default', 'var.with_default'],
    ['a variable holding a number', 'var.port'],
    ['a local holding text', 'local.secret'],
    ['a local that does not exist', 'local.missing'],
    ['a module output (not followed)', 'module.m.password'],
    ['each.value with no element', 'each.value'],
    ['path.module', 'path.module'],
    ['terraform.workspace', 'terraform.workspace'],
    ['self', 'self.password'],
    ['an undeclared resource', 'aws_db_instance.other.password'],
    ['a dynamic iterator', 'user.value.password'],
    ['a quoted operand', 'var.create ? "S3cret" : random_password.p.result'],
    ['a number operand', 'var.create ? 1234 : random_password.p.result'],
    ['an object holding text', 'jsonencode({ password = "S3cret" })'],
    [
      'an object holding a variable with a default',
      'jsonencode({ u = random_password.p.id, password = var.with_default })',
    ],
    ['an object with a computed key', '{ (var.unset) = random_password.p.id }'],
    ['an object for expression', '{ for k, v in var.unset : k => v }'],
    ['a tuple holding text', '[random_password.p.result, "S3cret"]'],
    ['a branch of text', 'var.env == "prod" ? "S3cret" : var.unset'],
    ['a conditional with no else', 'var.create ? random_password.p.result'],
    [
      'a template in a condition',
      '"${var.x}" == "a" ? random_password.p.result : var.unset',
    ],
    ['a comment', 'random_password.p.result # S3cret'],
    ['a for expression', '[for s in var.unset : s]'],
    ['a function of text', 'lookup(var.unset, "k")'],
    ['a heredoc', 'var.create ? <<EOT\nrandom_password.p\nEOT : var.unset'],
    ['a template in an index', 'random_password.p["${var.k}"].result'],
    ['a provider function', 'provider::aws::arn_parse(var.unset)'],
    ['the unknown module argument', `var.${RESERVED_UNKNOWN_VARIABLE}`],
  ])('does not pass %s', (_name, expr) => {
    expect(isUnwritten(interp(expr), scope(ROOT_BINDINGS))).toBe(false)
  })

  // Terraform requires a module's variable without a default to be passed, so
  // an absent one in a module means the text came from somewhere else.
  it('does not pass an absent variable outside the root', () => {
    expect(isUnwritten(interp('var.unset'), scope({}, { root: false }))).toBe(
      false,
    )
  })

  it('does not pass a reference cycle', () => {
    const s = scope({
      'local.a': interp('local.b'),
      'local.b': interp('local.a'),
    })
    expect(isUnwritten(interp('local.a'), s)).toBe(false)
  })

  it('checks every element of a list or map a reference names', () => {
    const s = scope({
      'var.ok': [interp('random_password.p.result'), null],
      'var.bad': { a: interp('random_password.p.result'), b: 'S3cret' },
    })
    expect(isUnwritten(interp('var.ok[0]'), s)).toBe(true)
    expect(isUnwritten(interp('var.bad.a'), s)).toBe(false)
  })

  // A resource with `count`/`for_each` gets a copy of the scope per instance;
  // verdicts are shared between copies, but never one that read each.*.
  it('shares verdicts between copies of a scope, except what each.* decides', () => {
    const base = scope({
      'local.x': interp('each.value'),
      'local.y': interp('var.unset'),
    })
    base.set(MEMO, new Map())
    const a = new Map(base)
    a.set('each.value', interp('random_password.p.result'))
    const b = new Map(base)
    b.set('each.value', 'S3cret')
    expect(isUnwritten(interp('local.x'), a)).toBe(true)
    expect(isUnwritten(interp('local.x'), b)).toBe(false)
    expect(isUnwritten(interp('local.y'), a)).toBe(true)
    expect((base.get(MEMO) as Map<string, boolean>).get('local.y')).toBe(true)
    expect((base.get(MEMO) as Map<string, boolean>).has('local.x')).toBe(false)
  })

  it('remembers a text’s verdict too, unless each.* decided it', () => {
    const base = scope()
    base.set(MEMO, new Map())
    const memo = base.get(MEMO) as Map<string, boolean>
    const shared = interp('var.create ? random_password.p.result : null')
    const iterated = interp('var.create ? each.value : null')
    const a = new Map(base)
    a.set('each.value', interp('random_password.p.result'))
    expect(isUnwritten(shared, a)).toBe(true)
    expect(isUnwritten(iterated, a)).toBe(true)
    expect(memo.get(shared)).toBe(true)
    expect(memo.has(iterated)).toBe(false)
  })

  // A large argument naming each.value is judged once per instance: its parts
  // that do not read each.* are remembered, the parts that do are not.
  it('remembers a sub-expression, unless each.* decided it', () => {
    const base = scope({ 'local.a': interp('var.pw') })
    base.set(MEMO, new Map())
    const memo = base.get(MEMO) as Map<string, boolean>
    const text = interp(
      'var.e ? (var.f ? each.value : null) : (var.c ? local.a : null)',
    )
    const a = new Map(base)
    a.set('each.value', interp('random_password.p.result'))
    const b = new Map(base)
    b.set('each.value', 'S3cret')
    expect(isUnwritten(text, a)).toBe(true)
    expect(isUnwritten(text, b)).toBe(false)
    const kept = [...memo.keys()].filter((k) => k.includes('var.c ?'))
    expect(kept.length).toBeGreaterThan(0)
    expect([...memo.keys()].some((k) => k.includes('each.value'))).toBe(false)
  })

  it('gives up on nesting too deep to follow, without overflowing the stack', () => {
    const deep =
      '('.repeat(5000) + 'random_password.p.result' + ')'.repeat(5000)
    expect(isUnwritten(interp(deep), scope())).toBe(false)
    const ok = '('.repeat(20) + 'random_password.p.result' + ')'.repeat(20)
    expect(isUnwritten(interp(ok), scope())).toBe(true)
  })

  it('gives up on a value too large to walk', () => {
    const big = Array.from({ length: 20_000 }, () => null)
    expect(isUnwritten(interp('var.big'), scope({ 'var.big': big }))).toBe(
      false,
    )
  })
})

describe('isUnwritten — a module argument is judged where it is written', () => {
  const child = (verdict: boolean, bound: unknown): Scope => {
    const s = scope({ 'var.pw': bound }, { root: false })
    s.set(argumentVerdict('pw'), verdict)
    return s
  }

  it('takes the caller’s verdict over the text bound in the module', () => {
    expect(isUnwritten(interp('var.pw'), child(true, 'S3cret'))).toBe(true)
    expect(
      isUnwritten(
        interp('var.pw'),
        child(false, interp('random_password.p.result')),
      ),
    ).toBe(false)
  })

  it('follows a local in the module to the caller’s verdict', () => {
    const s = child(true, `${'$'}{var.${RESERVED_UNKNOWN_VARIABLE}}`)
    s.set('local.pw', interp('var.pw'))
    expect(isUnwritten(interp('local.pw'), s)).toBe(true)
  })
})

// A scope is copied for every `count`/`for_each` instance: an entry per
// declared resource made 1,500 resources × 10 instances 2.5× slower than main.
describe('buildScope — declarations', () => {
  const module = (n: number) => ({
    resource: {
      aws_s3_bucket: Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`b${i}`, [{}]]),
      ),
    },
    data: { aws_ssm_parameter: { s: [{}] } },
  })

  it('does not grow with the number of declared resources', () => {
    const one = buildScope([module(1) as never])
    const many = buildScope([module(200) as never])
    expect(many.size).toBe(one.size)
  })

  it('still knows what is declared', () => {
    const s = buildScope([module(3) as never])
    s.set(ROOT_SCOPE, true)
    expect(isUnwritten(interp('aws_s3_bucket.b2.id'), s)).toBe(true)
    expect(isUnwritten(interp('data.aws_ssm_parameter.s.value'), s)).toBe(true)
    expect(isUnwritten(interp('aws_s3_bucket.b3.id'), s)).toBe(false)
  })
})
