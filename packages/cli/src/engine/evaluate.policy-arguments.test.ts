import { afterEach, describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { evaluate, type CheckReport } from './evaluate'
import { parseTf } from '../hcl/parse'
import { rule, type Rule, type RuleBuilder } from '../spec/rule'
import { AwsResource } from '../vocabulary'

/**
 * Some resources hold their IAM policy in an argument that is not named
 * `policy`: an OpenSearch domain's `access_policies`, for one. The policy rules
 * read it there, as they read a `policy`.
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-policy-args-'))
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

const valid = (b: RuleBuilder): Rule => {
  const r = b.message('m').validate(0)
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  return r.value
}
type Condition = 'public' | 'wildcard' | 'ssl'
const RULES: Record<Condition, (type: AwsResource) => Rule> = {
  public: (type) => valid(rule().resource(type).denyPublicPrincipal()),
  wildcard: (type) => valid(rule().resource(type).denyIamWildcard()),
  ssl: (type) => valid(rule().resource(type).requireSslOnlyPolicy()),
}

/** Each resource whose IAM policy is in an argument of another name. */
const ARGUMENTS = [
  [AwsResource.OpensearchDomain, 'access_policies'],
  [AwsResource.OpensearchDomainPolicy, 'access_policies'],
  [AwsResource.CloudwatchLogDestinationPolicy, 'access_policy'],
  [AwsResource.CloudwatchLogResourcePolicy, 'policy_document'],
  [AwsResource.CodeartifactDomainPermissionsPolicy, 'policy_document'],
  [AwsResource.CodeartifactRepositoryPermissionsPolicy, 'policy_document'],
] as const

const document = (statement: string) =>
  `jsonencode({ Version = "2012-10-17", Statement = [${statement}] })`
const ACCOUNT = '{ AWS = "arn:aws:iam::123456789012:root" }'
const PUBLIC = document(
  '{ Effect = "Allow", Principal = "*", Action = "es:ESHttpGet", Resource = "*" }',
)
const PUBLIC_AWS = document(
  '{ Effect = "Allow", Principal = { AWS = "*" }, Action = "es:ESHttpGet", Resource = "*" }',
)
const NAMED = document(
  `{ Effect = "Allow", Principal = ${ACCOUNT}, Action = "es:ESHttpGet", Resource = "*" }`,
)
const EVERY_ACTION = document(
  `{ Effect = "Allow", Principal = ${ACCOUNT}, Action = "*", Resource = "*" }`,
)
const SSL_ONLY = document(
  '{ Effect = "Deny", Principal = "*", Action = "*", Resource = "*", Condition = { Bool = { "aws:SecureTransport" = "false" } } }',
)
// AWS's way to limit a domain to some addresses: a `Condition` does not change
// what `denyPublicPrincipal` says, here as for any other policy.
const IP_LIMITED = document(
  '{ Effect = "Allow", Principal = { AWS = "*" }, Action = "es:*", Resource = "*", Condition = { IpAddress = { "aws:SourceIp" = ["192.0.2.0/24"] } } }',
)
const HEREDOC = `<<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":"*","Action":"es:*","Resource":"*"}]}
EOF`
const DATA = `data "aws_iam_policy_document" "d" {
  statement {
    effect = "Allow"
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    actions   = ["es:*"]
    resources = ["*"]
  }
}
`

const resource = (type: string, argument: string, policy: string) =>
  `resource "${type}" "x" {\n  ${argument} = ${policy}\n}\n`

describe('the policy rules on a policy in an argument of another name', () => {
  const cases: [string, Condition, string, string, Answer][] = [
    ['public', 'public', PUBLIC, '', 'violation'],
    ['public to every AWS account', 'public', PUBLIC_AWS, '', 'violation'],
    ['public to some addresses', 'public', IP_LIMITED, '', 'violation'],
    ['public in a heredoc', 'public', HEREDOC, '', 'violation'],
    [
      'public in a document',
      'public',
      'data.aws_iam_policy_document.d.json',
      DATA,
      'violation',
    ],
    ['to an account', 'public', NAMED, '', 'passed'],
    ['not known', 'public', 'var.p', 'variable "p" {}\n', 'unknown'],
    ['granting every action', 'wildcard', EVERY_ACTION, '', 'violation'],
    ['granting one action', 'wildcard', NAMED, '', 'passed'],
    ['denying HTTP', 'ssl', SSL_ONLY, '', 'passed'],
    ['not denying HTTP', 'ssl', NAMED, '', 'violation'],
  ]
  describe.each(ARGUMENTS)('%s, in %s', (type, argument) => {
    it.each(cases)('%s: %s', async (_, condition, policy, more, expected) => {
      const report = await check([RULES[condition](type)], {
        'env/main.tf': more + resource(type, argument, policy),
      })
      expect(answer(report)).toBe(expected)
    })
  })

  it('reads one that a module puts out', async () => {
    const report = await check([RULES.public(AwsResource.OpensearchDomain)], {
      'env/main.tf':
        'module "p" {\n  source = "../policy"\n}\n' +
        resource(
          AwsResource.OpensearchDomain,
          'access_policies',
          'module.p.json',
        ),
      'policy/main.tf': `output "json" {\n  value = ${PUBLIC}\n}\n`,
    })
    expect(answer(report)).toBe('violation')
  })

  it('names the domain whose policy is public', async () => {
    const report = await check([RULES.public(AwsResource.OpensearchDomain)], {
      'env/main.tf': resource(
        AwsResource.OpensearchDomain,
        'access_policies',
        PUBLIC,
      ),
    })
    expect(report.violations.map((v) => [v.resource, v.detail])).toEqual([
      [
        'aws_opensearch_domain.x',
        'Allow statement grants access to Principal "*" (public)',
      ],
    ])
  })

  it('finds no policy in a domain without `access_policies`', async () => {
    const report = await check([RULES.public(AwsResource.OpensearchDomain)], {
      'env/main.tf':
        'resource "aws_opensearch_domain" "x" {\n  domain_name = "d"\n}\n',
    })
    expect(answer(report)).toBe('passed')
    expect(report.passed).toBe(1)
  })

  // A data-protection policy of CloudWatch Logs: no principal, no grant, and no
  // `Deny` of HTTP, which `requireSslOnlyPolicy` would ask of it.
  const DATA_PROTECTION =
    'jsonencode({ Name = "p", Version = "2021-06-01", Statement = [{ Sid = "a", DataIdentifier = ["arn:aws:dataprotection::aws:data-identifier/EmailAddress"], Operation = { Audit = { FindingsDestination = {} } } }] })'
  // AWS's own service control policy, `FullAWSAccess`: what an account may do
  // at most, not a grant, so not a wildcard to flag.
  const FULL_AWS_ACCESS = document(
    '{ Effect = "Allow", Action = "*", Resource = "*" }',
  )
  const OTHERS = [
    [
      AwsResource.CloudwatchLogAccountPolicy,
      'policy_document',
      DATA_PROTECTION,
    ],
    [
      AwsResource.CloudwatchLogDataProtectionPolicy,
      'policy_document',
      DATA_PROTECTION,
    ],
    [AwsResource.OrganizationsPolicy, 'content', FULL_AWS_ACCESS],
  ] as const
  describe.each(OTHERS)(
    "does not read %s's %s, which is no IAM grant",
    (type, argument, policy) => {
      it.each(['public', 'wildcard', 'ssl'] as const)(
        '%s',
        async (condition) => {
          const report = await check([RULES[condition](type)], {
            'env/main.tf': resource(type, argument, policy),
          })
          expect(answer(report)).toBe('passed')
        },
      )
    },
  )

  // An OpenSearch Serverless policy is a list of rules in its `policy`, not an
  // IAM policy: one may open a collection to everyone (`AllowFromPublic`), so
  // it is not known, and must not become a pass.
  const SERVERLESS = [
    [
      AwsResource.OpensearchserverlessAccessPolicy,
      'jsonencode([{ Rules = [{ ResourceType = "index", Resource = ["index/c/*"], Permission = ["aoss:*"] }], Principal = ["arn:aws:iam::123456789012:root"] }])',
    ],
    [
      AwsResource.OpensearchserverlessSecurityPolicy,
      'jsonencode([{ Rules = [{ ResourceType = "collection", Resource = ["collection/c"] }], AllowFromPublic = true }])',
    ],
  ] as const
  describe.each(SERVERLESS)(
    'does not know what %s says, in a list of rules',
    (type, policy) => {
      it.each(['public', 'wildcard', 'ssl'] as const)(
        '%s',
        async (condition) => {
          const report = await check([RULES[condition](type)], {
            'env/main.tf': resource(type, 'policy', policy),
          })
          expect(answer(report)).toBe('unknown')
        },
      )
    },
  )
})
