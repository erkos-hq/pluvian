import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import { rule, Rule } from '../spec/rule'
import { NormalizedResource, PolicyInfo } from '../hcl/model'
import { normalize } from '../hcl/normalize'
import { AwsResource } from '../vocabulary'

const policyRule = (
  rule()
    .resource(AwsResource.IamPolicy)
    .denyIamWildcard()
    .message('IAM policies must not grant Action "*"')
    .validate(0) as { ok: true; value: Rule }
).value

const res = (policy?: PolicyInfo): NormalizedResource => ({
  type: AwsResource.IamPolicy,
  name: 'p',
  file: 'main.tf',
  line: 1,
  ingress: [],
  tags: { kind: 'resolved', keys: [] },
  attributes: {},
  policy,
})

const parsed = (
  statements: {
    effect: string
    actions?: string[]
    resources?: string[]
    notActions?: string[]
  }[],
): PolicyInfo => ({
  kind: 'parsed',
  statements: statements.map((s) => ({
    effect: s.effect,
    actions: s.actions ?? [],
    resources: s.resources ?? [],
    notActions: s.notActions ?? [],
    principals: [],
    conditions: {},
  })),
})

describe('evaluate (denyIamWildcard)', () => {
  it('flags an Allow statement granting Action "*"', () => {
    const r = evaluate(
      [policyRule],
      [res(parsed([{ effect: 'Allow', actions: ['*'], resources: ['*'] }]))],
    )
    expect(r.violations).toHaveLength(1)
  })

  it('passes a scoped Allow statement', () => {
    const r = evaluate(
      [policyRule],
      [
        res(
          parsed([
            { effect: 'Allow', actions: ['s3:GetObject'], resources: ['*'] },
          ]),
        ),
      ],
    )
    expect(r.violations).toHaveLength(0)
    expect(r.passed).toBe(1)
  })

  it('does not flag a Deny statement with Action "*"', () => {
    const r = evaluate(
      [policyRule],
      [res(parsed([{ effect: 'Deny', actions: ['*'], resources: ['*'] }]))],
    )
    expect(r.violations).toHaveLength(0)
  })

  it('flags an Allow statement using NotAction (over-broad grant)', () => {
    const r = evaluate(
      [policyRule],
      [
        res(
          parsed([
            { effect: 'Allow', notActions: ['iam:*'], resources: ['*'] },
          ]),
        ),
      ],
    )
    expect(r.violations).toHaveLength(1)
  })

  it('could-not-evaluate for a jsonencode/var policy', () => {
    const r = evaluate([policyRule], [res({ kind: 'unresolved' })])
    expect(r.violations).toHaveLength(0)
    expect(r.couldNotEvaluate).toHaveLength(1)
  })

  it('passes a resource with no policy document', () => {
    expect(evaluate([policyRule], [res(undefined)]).violations).toHaveLength(0)
  })
})

describe('evaluate (denyIamWildcard) — jsonencode end-to-end', () => {
  it('flags a wildcard in a jsonencode(...) policy (was could-not-evaluate before v0.1.3)', () => {
    // The exact hcl2json output shape for
    //   policy = jsonencode({ Statement = [{ Effect = "Allow", Action = "*", Resource = "*" }] })
    // Normalize extracts the wildcard statement; the engine flags it.
    const parsed = {
      resource: {
        aws_iam_policy: {
          admin: [
            {
              policy:
                '${jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = "*", Resource = "*" }] })}',
            },
          ],
        },
      },
    }
    const resources = normalize(parsed, 'main.tf', '', undefined as never)
    const report = evaluate([policyRule], resources)
    expect(report.violations).toHaveLength(1)
    expect(report.couldNotEvaluate).toHaveLength(0)
  })

  it('could-not-evaluate for jsonencode(var.policy) end-to-end', () => {
    const parsed = {
      resource: {
        aws_iam_policy: {
          x: [{ policy: '${jsonencode(var.policy)}' }],
        },
      },
    }
    const resources = normalize(parsed, 'main.tf', '', undefined as never)
    const report = evaluate([policyRule], resources)
    expect(report.violations).toHaveLength(0)
    expect(report.couldNotEvaluate).toHaveLength(1)
  })
})

// P1: a policy document is read as a template. A directive is not the text
// it holds; an escape is the literal sequence.
describe('evaluate (denyIamWildcard — template policy text)', () => {
  const policyOf = (policy: string) =>
    normalize(
      { resource: { aws_iam_policy: { x: [{ policy }] } } },
      'main.tf',
      '',
      undefined as never,
    )
  const doc = (action: string, resource: string) =>
    `{"Statement":[{"Effect":"Allow","Action":"${action}","Resource":"${resource}"}]}`

  it('a directive in the JSON is could-not-evaluate, not its text', () => {
    // Before: the Action was the directive text, never "*" — a silent pass.
    const report = evaluate(
      [policyRule],
      policyOf(doc('%{if var.admin}*%{else}s3:GetObject%{endif}', '*')),
    )
    expect(report.passed).toBe(0)
    expect(report.couldNotEvaluate).toHaveLength(1)
  })

  it('an escaped policy variable is literal text: the document is read', () => {
    // Before: the `$${` made the whole document unreadable (could-not-evaluate).
    const report = evaluate(
      [policyRule],
      policyOf(doc('*', 'arn:aws:s3:::b/$${aws:username}/*')),
    )
    expect(report.violations).toHaveLength(1)
    expect(report.couldNotEvaluate).toHaveLength(0)
  })

  it('inside jsonencode(…) too: a directive is unknown, an escape is text', () => {
    // Concatenated, not a template literal: CodeQL reads `\$` there as a
    // useless regexp escape.
    const encoded = (action: string, resource: string) =>
      '${jsonencode({ Statement = [{ Effect = "Allow", Action = "' +
      action +
      '", Resource = "' +
      resource +
      '" }] })}'
    const directive = evaluate(
      [policyRule],
      policyOf(encoded('%{if var.admin}*%{endif}', '*')),
    )
    expect(directive.passed).toBe(0)
    expect(directive.couldNotEvaluate).toHaveLength(1)
    const escaped = evaluate(
      [policyRule],
      policyOf(encoded('*', 'arn:aws:s3:::b/$${aws:username}/*')),
    )
    expect(escaped.violations).toHaveLength(1)
    expect(escaped.couldNotEvaluate).toHaveLength(0)
  })

  // 7c test gate: the common non-jsonencode forms had no test.
  it('a policy from a variable or a file is could-not-evaluate', () => {
    for (const policy of ['${var.p}', '${file("p.json")}']) {
      const report = evaluate([policyRule], policyOf(policy))
      expect(report.passed).toBe(0)
      expect(report.violations).toHaveLength(0)
      expect(report.couldNotEvaluate).toHaveLength(1)
      expect(report.couldNotEvaluate[0]?.reason).toMatch(
        /not statically resolvable/,
      )
    }
  })
})
