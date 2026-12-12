import { afterEach, describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { evaluate, type CheckReport } from './evaluate'
import { parseTf } from '../hcl/parse'
import { rule, type Rule, type RuleBuilder } from '../spec/rule'
import { AwsAttribute, AwsResource } from '../vocabulary'
import { coreSecurity } from '../presets/core-security'

/**
 * An `inline_policy` block of an `aws_iam_role` makes the same thing in AWS as
 * an `aws_iam_role_policy` that names the role: an inline policy of the role.
 * So the conditions on such an associated policy read the blocks too.
 */

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true })
})

/** The report of `rules` on the root `env` of these files. */
async function check(
  rules: Rule[],
  files: Record<string, string>,
): Promise<CheckReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-role-inline-'))
  made.push(dir)
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  const r = await parseTf(path.join(dir, 'env'), dir)
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  const v = r.value
  return evaluate(
    rules,
    v.resources,
    v.outputs,
    v.bindings,
    [v.settings],
    v.moduleCalls,
  )
}

type Answer = 'violation' | 'unknown' | 'passed'
const answer = (r: CheckReport): Answer =>
  r.violations.length > 0
    ? 'violation'
    : r.couldNotEvaluate.length > 0
      ? 'unknown'
      : 'passed'

const valid = (b: RuleBuilder, i = 0): Rule => {
  const r = b.message('m').validate(i)
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.value
}
const DENY = () =>
  valid(
    rule()
      .resource(AwsResource.IamRole)
      .denyIfAssociated(AwsResource.IamRolePolicy, AwsAttribute.Role),
  )
const MUST = () =>
  valid(
    rule()
      .resource(AwsResource.IamRole)
      .mustHaveAssociated(AwsResource.IamRolePolicy, AwsAttribute.Role),
  )

const TRUST =
  'jsonencode({ Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }] })'
const POLICY =
  'jsonencode({ Statement = [{ Effect = "Allow", Action = "s3:GetObject", Resource = "*" }] })'
const inline = (policy = POLICY, name = '"a"') =>
  `  inline_policy {\n    name = ${name}\n    policy = ${policy}\n  }\n`
const NAMELESS = `  inline_policy {\n    policy = ${POLICY}\n  }\n`
const dynamic = (forEach: string, policy = POLICY) =>
  `  dynamic "inline_policy" {\n    for_each = ${forEach}\n    content {\n      name = "a"\n      policy = ${policy}\n    }\n  }\n`
/** A `dynamic` block whose elements are the policies. */
const policies = (forEach: string) =>
  `  dynamic "inline_policy" {\n    for_each = ${forEach}\n    content {\n      name = inline_policy.key\n      policy = inline_policy.value\n    }\n  }\n`
// `var.none` is not known; `var.empty`, `local.empty` and `local.chain` are
// `null`; `var.blank` and `local.blanks` are `""`; `var.off` is `false`;
// `local.maybe_blank` may be `""`, and `local.maybe_null` `null`.
const VALUES =
  'variable "none" {}\nvariable "empty" {\n  default = null\n}\nvariable "blank" {\n  default = ""\n}\nvariable "off" {\n  default = false\n}\nlocals {\n  empty = null\n  chain = local.empty\n  blanks = var.blank\n  maybe_blank = var.none ? "" : "a"\n  maybe_null = var.none ? null : "a"\n}\n'
/** A policy with a `null` in it, which `jsonencode` makes a text all the same. */
const WITH_NULL =
  'jsonencode({ Statement = [{ Effect = "Allow", Action = "*", Resource = "*", Condition = null }] })'
const role = (body = '', more = '') => ({
  'env/main.tf': `${VALUES}${more}resource "aws_iam_role" "r" {\n  name = "r"\n  assume_role_policy = ${TRUST}\n${body}}\n`,
})

describe('the `inline_policy` blocks of an `aws_iam_role`', () => {
  it.each([
    ['one', inline(), 'violation'],
    ['two', inline() + inline(POLICY, '"b"'), 'violation'],
    // A policy that is not known is a policy all the same.
    ['one whose policy is not known', inline('var.none'), 'violation'],
    ['none', '', 'passed'],
    // `inline_policy {}` says the role has none.
    ['an empty one', '  inline_policy {}\n', 'passed'],
    ['one with `policy = null`', inline('null'), 'passed'],
    // The provider skips one without a name or a policy.
    ['one without a name', NAMELESS, 'passed'],
    ['one with an empty name', inline(POLICY, '""'), 'passed'],
    ['one with an empty policy', inline('""'), 'passed'],
    ['one whose policy is a `""` variable', inline('var.blank'), 'passed'],
    ['one whose policy is a chain to `""`', inline('local.blanks'), 'passed'],
    // A `null` that comes from somewhere can be a default.
    ['one whose policy is a `null` variable', inline('var.empty'), 'unknown'],
    [
      'one whose name is a `null` local',
      inline(POLICY, 'local.empty'),
      'unknown',
    ],
    [
      'one whose name is a chain to a `null`',
      inline(POLICY, 'local.chain'),
      'unknown',
    ],
    // So can a conditional, `try` or `lookup`, or `""`.
    [
      'one whose policy may be null',
      inline(`var.none ? null : ${POLICY}`),
      'unknown',
    ],
    [
      'one whose policy may be `""`',
      inline(`var.none ? ${POLICY} : ""`),
      'unknown',
    ],
    [
      'one whose name may be null',
      inline(POLICY, '(var.none ? "a" : var.empty)'),
      'unknown',
    ],
    [
      'one whose policy may come from `try`',
      inline('try(var.none, null)'),
      'unknown',
    ],
    [
      'one whose policy may come from `lookup`',
      inline('lookup(var.none, "a", "")'),
      'unknown',
    ],
    [
      'one whose policy may come from `one`',
      inline('one(var.none)'),
      'unknown',
    ],
    [
      'one whose policy may be a `""` variable',
      inline(`var.none ? ${POLICY} : var.blank`),
      'unknown',
    ],
    // Not a known branch, a guarded one, or a `null` in a policy text.
    [
      'one whose conditional is known',
      inline(`var.off ? null : ${POLICY}`),
      'violation',
    ],
    [
      'one whose policy is guarded',
      inline(`var.empty != null ? var.empty : ${POLICY}`),
      'violation',
    ],
    ['one whose policy has a `null` in it', inline(WITH_NULL), 'violation'],
    // `coalesce` passes over `null` and `""`.
    [
      'one whose policy comes from `coalesce`',
      inline(`coalesce(var.empty, ${POLICY})`),
      'violation',
    ],
    [
      'one whose policy is guarded the other way',
      inline(`var.empty == null ? ${POLICY} : var.empty`),
      'violation',
    ],
    // A guard keeps its value from `null`: not another value, or `""`.
    [
      'one whose guard is of another value',
      inline(`var.none != null ? var.empty : ${POLICY}`),
      'unknown',
    ],
    [
      'one whose guarded name may be `""`',
      inline(POLICY, 'local.maybe_blank != null ? local.maybe_blank : "a"'),
      'unknown',
    ],
    // Where the guard fails, its value is `null`.
    [
      'one whose policy is null where its guard fails',
      inline(`var.none != null ? ${POLICY} : var.none`),
      'unknown',
    ],
    [
      'one whose name is null where its guard holds',
      inline(POLICY, 'local.maybe_null == null ? local.maybe_null : "a"'),
      'unknown',
    ],
    [
      'one whose policy may come from the first of a `try`',
      inline(`try(var.empty, ${POLICY})`),
      'unknown',
    ],
    [
      'one whose name is in two pairs of parentheses',
      inline(POLICY, '((var.none ? "a" : var.empty))'),
      'unknown',
    ],
    // These give what they are given.
    [
      'one whose policy may come from `tostring`',
      inline('tostring(var.empty)'),
      'unknown',
    ],
    [
      'one whose name may come from `sensitive`',
      inline(POLICY, 'sensitive(local.maybe_blank)'),
      'unknown',
    ],
    [
      'a `dynamic` one whose element is null',
      policies('{ a = null }'),
      'unknown',
    ],
    ['a `dynamic` one over a list', dynamic('["a"]'), 'violation'],
    ['a `dynamic` one over nothing', dynamic('[]'), 'passed'],
    ['a `dynamic` one that may be there', dynamic('var.none'), 'unknown'],
    ['one beside one that may be', inline() + dynamic('var.none'), 'violation'],
    [
      'one beside one that may be null',
      inline('var.empty') + inline(),
      'violation',
    ],
  ])(
    'are associated role policies for `denyIfAssociated`: %s',
    async (_, body, expected) => {
      expect(answer(await check([DENY()], role(body)))).toBe(expected)
    },
  )

  it('say which block it is', async () => {
    const r = await check([DENY()], role(inline()))
    expect(r.violations.map((v) => v.detail)).toEqual([
      'declares an inline_policy block, the same as an aws_iam_role_policy — use a managed policy instead',
    ])
    const reasons = async (body: string) =>
      (await check([DENY()], role(body))).couldNotEvaluate.map((f) => f.reason)
    const UNSURE =
      'cannot tell whether an inline_policy block, the same as an aws_iam_role_policy, is there: '
    const FOR_EACH =
      'the for_each of the dynamic block that makes it is not known'
    const NULL =
      'its name or policy may be null or "", which the provider skips'
    expect(await reasons(dynamic('var.none'))).toEqual([UNSURE + FOR_EACH])
    expect(await reasons(inline('var.empty'))).toEqual([UNSURE + NULL])
    // A block of both kinds says why it may not be there.
    expect(await reasons(dynamic('var.none', 'var.empty'))).toEqual([
      UNSURE + FOR_EACH,
    ])
    // Each reason once, those of the written blocks first.
    expect(
      await reasons(
        dynamic('var.none') + inline('var.empty') + dynamic('var.none'),
      ),
    ).toEqual([`${UNSURE}${NULL}; ${FOR_EACH}`])
  })

  it.each([
    ['one', inline(), 'passed'],
    ['none', '', 'violation'],
    ['an empty one', '  inline_policy {}\n', 'violation'],
    ['one without a name', NAMELESS, 'violation'],
    ['a `dynamic` one that may be there', dynamic('var.none'), 'unknown'],
    ['one whose policy is a `null` variable', inline('var.empty'), 'unknown'],
  ])(
    'are associated role policies for `mustHaveAssociated`: %s',
    async (_, body, expected) => {
      expect(answer(await check([MUST()], role(body)))).toBe(expected)
    },
  )

  it('are no other association', async () => {
    const other = valid(
      rule()
        .resource(AwsResource.IamRole)
        .denyIfAssociated(
          AwsResource.IamRolePolicyAttachment,
          AwsAttribute.Role,
        ),
    )
    expect(answer(await check([other], role(inline())))).toBe('passed')
    const otherVia = valid(
      rule()
        .resource(AwsResource.IamRole)
        .denyIfAssociated(AwsResource.IamRolePolicy, AwsAttribute.User),
    )
    expect(answer(await check([otherVia], role(inline())))).toBe('passed')
  })

  // Terraform refuses it; an editor may show it while it is being written.
  it('are read with a cycle of references', async () => {
    const cycle = 'locals {\n  ping = local.pong\n  pong = local.ping\n}\n'
    const files = role(inline(POLICY, 'local.ping'), cycle)
    expect(answer(await check([DENY()], files))).toBe('violation')
  })

  it('are only those of a role', async () => {
    const ofUser = valid(
      rule()
        .resource(AwsResource.IamUser)
        .denyIfAssociated(AwsResource.IamRolePolicy, AwsAttribute.Role),
    )
    const files = {
      'env/main.tf': `resource "aws_iam_user" "u" {\n  name = "u"\n${inline()}}\n`,
    }
    expect(answer(await check([ofUser], files))).toBe('passed')
  })

  // An `aws_iam_role_policy` whose role is not known says nothing of them.
  it('are read before an `aws_iam_role_policy` whose role is not known', async () => {
    const child = `resource "aws_iam_role_policy" "p" {\n  role = var.none\n  policy = ${POLICY}\n}\n`
    expect(answer(await check([DENY()], role(inline(), child)))).toBe(
      'violation',
    )
    expect(answer(await check([MUST()], role(inline(), child)))).toBe('passed')
  })

  it('are read with an `aws_iam_role_policy` that names the role', async () => {
    const child = `resource "aws_iam_role_policy" "p" {\n  role = aws_iam_role.r.id\n  policy = ${POLICY}\n}\n`
    expect(answer(await check([DENY()], role('', child)))).toBe('violation')
    expect(
      answer(await check([DENY()], role('  inline_policy {}\n', child))),
    ).toBe('violation')
  })
})

describe('coreSecurity — IAM roles must not have inline policies', () => {
  const find = (): Rule => {
    for (const [i, b] of coreSecurity.entries()) {
      const r = b.validate(i)
      if (r.ok && r.value.id === 'iam-role-no-inline-policy') return r.value
    }
    throw new Error('no such rule')
  }

  it('flags a role with an `inline_policy` block', async () => {
    expect(answer(await check([find()], role(inline())))).toBe('violation')
    expect(answer(await check([find()], role('  inline_policy {}\n')))).toBe(
      'passed',
    )
  })
})
