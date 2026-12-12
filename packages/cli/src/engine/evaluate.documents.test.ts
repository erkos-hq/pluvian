import { afterEach, describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { evaluate } from './evaluate'
import { parseTf } from '../hcl/parse'
import { rule, Rule } from '../spec/rule'
import { AwsResource, DataResource } from '../vocabulary'
import { NormalizedResource, PolicyInfo, PolicyStatement } from '../hcl/model'

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true })
})

type Answer = 'violation' | 'unknown' | 'passed'
const RULES = {
  wildcard: () => rule().denyIamWildcard(),
  public: () => rule().denyPublicPrincipal(),
  ssl: () => rule().requireSslOnlyPolicy(),
}

/** The report of a rule on the bucket policies in the root `env`. */
async function reportOf(
  about: keyof typeof RULES,
  files: Record<string, string>,
  type: AwsResource | DataResource = AwsResource.S3BucketPolicy,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-documents-'))
  made.push(dir)
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  const r = await parseTf(path.join(dir, 'env'), dir)
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  const valid = RULES[about]().resource(type).message('m').validate(0)
  return evaluate([(valid as { value: Rule }).value], r.value.resources)
}

/** What a rule says of the bucket policies in the root `env`. */
async function says(
  about: keyof typeof RULES,
  files: Record<string, string>,
  type: AwsResource | DataResource = AwsResource.S3BucketPolicy,
): Promise<Answer> {
  const report = await reportOf(about, files, type)
  if (report.violations.length > 0) return 'violation'
  return report.couldNotEvaluate.length > 0 ? 'unknown' : 'passed'
}

const USE = `resource "aws_s3_bucket_policy" "p" {
  policy = data.aws_iam_policy_document.d.json
}
`
const document = (body: string, name = 'd') =>
  `data "aws_iam_policy_document" "${name}" {\n${body}\n}\n`
const statement = (body: string) => `statement {\n${body}\n}\n`
const principals = (identifiers: string) =>
  `principals {\n  type = "AWS"\n  identifiers = ${identifiers}\n}\n`
const variable = (name: string, value?: string) =>
  `variable "${name}" {${value === undefined ? '' : `\n  default = ${value}\n`}}\n`
const root = (...parts: string[]) => ({ 'env/main.tf': parts.join('') + USE })

const READ = 'actions = ["s3:GetObject"]\n'
const ALL_ACTIONS = 'actions = ["*"]'
const ALL = `${ALL_ACTIONS}\n${principals('["*"]')}`
const DENY_HTTP = (condition: string, effect = '"Deny"') =>
  statement(`effect = ${effect}\nactions = ["s3:*"]\n${condition}`)
const condition = (
  test = '"Bool"',
  key = '"aws:SecureTransport"',
  values = '["false"]',
) =>
  `condition {\n  test = ${test}\n  variable = ${key}\n  values = ${values}\n}\n`

/** Both rules on what a statement allows say the same of these. */
const both = async (files: Record<string, string>, type?: DataResource) => {
  const wildcard = await says('wildcard', files, type)
  expect(await says('public', files, type)).toBe(wildcard)
  return wildcard
}

describe('a statement of an `aws_iam_policy_document`', () => {
  it('allows, if it does not say its effect', async () => {
    expect(await both(root(document(statement(ALL))))).toBe('violation')
    expect(await both(root(document(statement(`effect = null\n${ALL}`))))).toBe(
      'violation',
    )
    expect(
      await both(
        { 'env/main.tf': document(statement(ALL)) },
        DataResource.AwsIamPolicyDocument,
      ),
    ).toBe('violation')
  })

  it.each([
    ['"Allow"', 'violation'],
    ['"Deny"', 'passed'],
    [undefined, 'unknown'],
  ])('has the effect of a variable: %s', async (value, expected) => {
    const files = (effect: string) =>
      root(
        variable('e', value),
        document(statement(`effect = ${effect}\n${ALL}`)),
      )
    expect(await both(files('var.e'))).toBe(expected)
    if (value === undefined)
      expect(await both(files('"A${var.e}"'))).toBe('unknown')
  })

  it.each([
    ['["*"]', 'violation'],
    ['local.all', 'violation'],
    ['var.all', 'violation'],
    ['[var.one]', 'violation'],
    ['concat(["s3:Get*"], var.all)', 'violation'],
    ['["a", var.none, "*"]', 'violation'],
    ['var.none', 'unknown'],
    ['[var.none]', 'unknown'],
    ['["${var.none}"]', 'unknown'],
    ['["${var.none}*"]', 'unknown'],
    ['["%{ if true }*%{ endif }"]', 'unknown'],
    ['["\\u002a"]', 'violation'],
    ['concat(["\\u002a"], var.all)', 'violation'],
    ['concat(["\\u002a"])', 'violation'],
    // A tab in a text is no escape.
    ['concat(["s3:Get\tObject"])', 'passed'],
    ['compact([var.none])', 'unknown'],
    // What has a text of its own is no `*`, whatever the rest is.
    ['["s3:${var.none}"]', 'passed'],
    ['["${var.none}:Get*"]', 'passed'],
    ['["arn:${var.none}:iam::${var.none}:root"]', 'passed'],
    ['["a-${jsonencode({ b = { c = var.none } })}"]', 'passed'],
    // And nor is an ARN, an ID, or the name of a service.
    ['[aws_iam_role.r.arn]', 'passed'],
    ['[aws_iam_role.r[0].arn]', 'passed'],
    ['aws_iam_role.r[*].arn', 'passed'],
    ['aws_iam_role.r.*.arn', 'passed'],
    ['[aws_cloudfront_origin_access_identity.o.iam_arn]', 'passed'],
    ['[data.aws_caller_identity.c.account_id]', 'passed'],
    ['[data.aws_service_principal.s[0].name]', 'passed'],
    // An ID, or a name, can be what its author wrote.
    ['[aws_s3_object.o.id]', 'unknown'],
    ['[data.aws_iam_policy_document.x.policy_id]', 'unknown'],
    ['[aws_iam_role.r.name]', 'unknown'],
    ['[aws_iam_role.r.arn == "" ? "*" : aws_iam_role.r.arn]', 'unknown'],
    ['[other_thing.r.arn]', 'unknown'],
    ['[aws_ssm_parameter.p.value]', 'unknown'],
    ['[module.r.arn]', 'unknown'],
    ['[var.roles.arn]', 'unknown'],
  ])('has the list %s', async (list, expected) => {
    const files = root(
      variable('all', '["*"]'),
      variable('one', '"*"'),
      variable('none'),
      variable('roles'),
      'locals {\n  all = ["s3:Get*", "*"]\n}\n',
      document(statement(`actions = ${list}\n${principals(list)}`)),
    )
    expect([list, await both(files)]).toEqual([list, expected])
  })

  it('allows all with the action `*:*`', async () => {
    const files = root(document(statement('actions = ["*:*"]')))
    expect(await says('wildcard', files)).toBe('violation')
    const one = root(document(statement('actions = ["s3:*", "*:Get*"]')))
    expect(await says('wildcard', one)).toBe('passed')
    const maybe = root(
      variable('none'),
      document(statement('actions = ["${var.none}:${var.none}"]')),
    )
    expect(await says('wildcard', maybe)).toBe('unknown')
  })

  it.each([
    ['["iam:*"]', 'violation'],
    ['[var.none]', 'violation'],
    ['var.none', 'unknown'],
    ['[]', 'passed'],
    ['null', 'passed'],
  ])('allows all but `not_actions`: %s', async (list, expected) => {
    const files = root(
      variable('none'),
      document(statement(`not_actions = ${list}`)),
    )
    expect([list, await says('wildcard', files)]).toEqual([list, expected])
  })

  it('can be made by a `dynamic` block', async () => {
    const made = (forEach: string, body = 'actions = [statement.value]') =>
      root(
        variable('on'),
        variable('none'),
        document(
          statement(READ) +
            `dynamic "statement" {\n  for_each = ${forEach}\n  content {\n${body}\n${principals('["*"]')}}\n}\n`,
        ),
      )
    expect(await both(made('["*"]'))).toBe('violation')
    expect(await both(made('[]'))).toBe('passed')
    expect(await both(made('var.none'))).toBe('unknown')
    expect(await both(made('var.on ? [1] : []', ALL_ACTIONS))).toBe('unknown')
    expect(await says('wildcard', made('var.none', READ))).toBe('passed')
  })

  it.each([
    ['{ actions = ["*"] }', 'violation'],
    ['{ actions = ["*"], effect = "Deny" }', 'passed'],
    // The type of its variable can have a default for what it leaves out.
    ['{ effect = "Allow" }', 'unknown'],
    ['{ actions = ["*"], effect = null }', 'unknown'],
    ['{ actions = null }', 'unknown'],
    ['{ actions = [null] }', 'unknown'],
  ])('takes what an element of it has: %s', async (element, expected) => {
    const effect = element.includes('effect')
      ? 'effect = statement.value.effect\n'
      : ''
    const files = root(
      variable('statements', `[${element}]`),
      document(
        `dynamic "statement" {\n  for_each = var.statements\n  content {\n${effect}    actions = statement.value.actions\n  }\n}\n`,
      ),
    )
    expect([element, await says('wildcard', files)]).toEqual([
      element,
      expected,
    ])
  })

  it('can have principals made by a `dynamic` block', async () => {
    const made = (forEach: string, who = '"*"') =>
      root(
        variable('none'),
        document(
          statement(
            `${READ}dynamic "principals" {\n  for_each = ${forEach}\n  content {\n    type = "AWS"\n    identifiers = [${who}]\n  }\n}\n`,
          ),
        ),
      )
    expect(await says('public', made('[1]'))).toBe('violation')
    expect(await says('public', made('[]'))).toBe('passed')
    expect(await says('public', made('var.none'))).toBe('unknown')
    expect(await says('public', made('var.none', '"arn:a"'))).toBe('passed')
  })

  it('is read in a `.tf.json` file', async () => {
    const files = (statements: unknown) => ({
      'env/main.tf': `variable "none" {}\n${USE}`,
      'env/d.tf.json': JSON.stringify({
        data: { aws_iam_policy_document: { d: statements } },
      }),
    })
    const open = {
      actions: ['*'],
      principals: { type: 'AWS', identifiers: ['*'] },
    }
    expect(await both(files({ statement: open }))).toBe('violation')
    expect(await both(files([{ statement: [open] }]))).toBe('violation')
    expect(await both(files({ statement: { ...open, effect: 'Deny' } }))).toBe(
      'passed',
    )
    const made = (forEach: unknown) =>
      files({ dynamic: { statement: { for_each: forEach, content: open } } })
    expect(await both(made([1]))).toBe('violation')
    expect(await both(made('${var.none}'))).toBe('unknown')
  })

  it('is read with the arguments of its module', async () => {
    const files = (given: string) => ({
      'env/main.tf': `variable "none" {}\nmodule "m" {\n  source = "../m"\n  who = ${given}\n}\n`,
      'm/main.tf':
        variable('who') +
        document(statement(`actions = var.who\n${principals('var.who')}`)) +
        USE,
    })
    expect(await both(files('["*"]'))).toBe('violation')
    expect(await both(files('["s3:GetObject"]'))).toBe('passed')
    expect(await both(files('var.none'))).toBe('unknown')
  })

  it('does not decide a condition of the caller of its module', async () => {
    const files = (body: string) => ({
      'env/main.tf': `variable "mode" {}
module "m" {
  source = "../m"
  who    = [var.mode == "open" ? "*" : "s3:GetObject"]
  effect = var.mode == "open" ? "Allow" : "Deny"
}
`,
      'm/main.tf':
        variable('mode', '"closed"') +
        variable('who') +
        variable('effect') +
        document(statement(body)) +
        USE,
    })
    expect(
      await both(files(`actions = var.who\n${principals('var.who')}`)),
    ).toBe('unknown')
    expect(await both(files(`effect = var.effect\n${ALL}`))).toBe('unknown')
  })

  it('does not know the element of a `for_each` of its document', async () => {
    const files = {
      'env/main.tf':
        'module "m" {\n  source = "../m"\n  for_each = toset(["s3:GetObject"])\n}\n',
      'm/main.tf':
        document(
          `for_each = toset(["*"])\n${statement(`actions = [each.value]\n${principals('[each.value]')}`)}`,
        ) + USE,
    }
    expect(await both(files)).toBe('unknown')
  })
})

describe('the documents that one is made of', () => {
  const json = (actions: string, sid = '') =>
    `jsonencode({ Statement = [{ ${sid && `Sid = "${sid}", `}Effect = "Allow", Action = ${actions}, Principal = { AWS = ${actions} } }] })`
  const READ_SID = statement(`sid = "a"\n${READ}`)

  it.each([
    ['source_policy_documents', '[data.aws_iam_policy_document.all.json]'],
    ['source_policy_documents', `[${json('"*"')}]`],
    ['source_policy_documents', 'local.documents'],
    ['override_policy_documents', '[data.aws_iam_policy_document.all.json]'],
    ['source_json', 'data.aws_iam_policy_document.all.json'],
    ['override_json', 'data.aws_iam_policy_document.all.minified_json'],
  ])('count: %s = %s', async (argument, value) => {
    const files = root(
      'locals {\n  documents = [data.aws_iam_policy_document.all.json]\n}\n',
      document(statement(ALL), 'all'),
      document(`${argument} = ${value}\n${statement(READ)}`),
    )
    expect(await both(files)).toBe('violation')
    const alone = root(
      'locals {\n  documents = [data.aws_iam_policy_document.all.json]\n}\n',
      document(statement(ALL), 'all'),
      document(`${argument} = ${value}`),
    )
    expect(await both(alone)).toBe('violation')
  })

  it.each([
    ['var.none', 'unknown'],
    ['[var.none]', 'unknown'],
    ['var.empty', 'passed'],
    ['[""]', 'passed'],
    ['[data.aws_iam_policy_document.missing.json]', 'unknown'],
    ['[data.aws_iam_policy_document.d.json]', 'unknown'],
  ])('may not be known: %s', async (value, expected) => {
    for (const argument of [
      'source_policy_documents',
      'override_policy_documents',
    ]) {
      const files = root(
        variable('none'),
        variable('empty', '[]'),
        document(`${argument} = ${value}\n${statement(READ)}`),
      )
      expect([value, await both(files)]).toEqual([value, expected])
      // What is known to be open is open, whatever they say.
      const open = root(
        variable('none'),
        variable('empty', '[]'),
        document(`${argument} = ${value}\n${statement(ALL)}`),
      )
      expect(await both(open)).toBe('violation')
    }
  })

  it('replace a statement with the same `sid`, each those before it', async () => {
    const open = `[${json('"*"', 'a')}]`
    const closed = `[${json('"s3:GetObject"', 'a')}]`
    const of = (body: string) => both(root(variable('none'), document(body)))
    const own = statement(`sid = "a"\n${ALL}`)
    expect(await of(`source_policy_documents = ${open}\n${READ_SID}`)).toBe(
      'passed',
    )
    expect(await of(`override_policy_documents = ${open}\n${READ_SID}`)).toBe(
      'violation',
    )
    expect(await of(`override_policy_documents = ${closed}\n${own}`)).toBe(
      'passed',
    )
    // Only one with the same `sid` does.
    const other = `[${json('"s3:GetObject"', 'b')}]`
    expect(await of(`override_policy_documents = ${other}\n${own}`)).toBe(
      'violation',
    )
    expect(
      await of(`source_policy_documents = ${open}\n${statement(READ)}`),
    ).toBe('violation')
    const any = statement(`sid = var.none\n${ALL}`)
    expect(await of(`override_policy_documents = ${other}\n${any}`)).toBe(
      'unknown',
    )
    // One without a `sid` is no other one without a `sid`.
    const unnamed = statement(`sid = ""\n${READ}`)
    expect(
      await of(
        `source_policy_documents = [${json('"*"', ' ').replace('" "', '""')}]\n${unnamed}`,
      ),
    ).toBe('violation')
    // `override_json` is after `override_policy_documents`.
    const [first, second] = [open, closed].map((d) => d.slice(1, -1))
    expect(
      await of(
        `override_policy_documents = ${open}\noverride_json = ${second}\n${READ_SID}`,
      ),
    ).toBe('passed')
    expect(
      await of(
        `override_policy_documents = ${closed}\noverride_json = ${first}\n${READ_SID}`,
      ),
    ).toBe('violation')
    // Two with one `sid` in one document: pluvian does not say which is left.
    const two = `jsonencode({ Statement = [${['"s3:GetObject"', '"*"'].map((a) => `{ Sid = "a", Effect = "Allow", Action = ${a}, Principal = ${a} }`).join(', ')}] })`
    expect(await of(`source_json = ${two}\n${READ_SID}`)).toBe('unknown')
    expect(await of(`override_json = ${two}\n${READ_SID}`)).toBe('unknown')
    // A `sid` is what its text says.
    const escaped = `[${json('"s3:GetObject"', '\\u0061')}]`
    expect(await of(`override_policy_documents = ${escaped}\n${own}`)).toBe(
      'passed',
    )
    // Two with one `sid` in a document that is merged: the second replaces the
    // first, which pluvian does not follow.
    const both2 = `[jsonencode({ Statement = [${['"*"', '"s3:GetObject"'].map((a) => `{ Sid = "a", Effect = "Allow", Action = ${a}, Principal = ${a} }`).join(', ')}] })]`
    expect(await of(`override_policy_documents = ${both2}`)).toBe('unknown')
    // One that may be there between them does not keep it.
    const perhaps = `dynamic "statement" {\n  for_each = var.none\n  content {\n    sid = "a"\n${READ}  }\n}\n`
    expect(
      await both(
        root(
          variable('none'),
          document(perhaps, 'other'),
          document(
            `override_policy_documents = [data.aws_iam_policy_document.other.json, ${closed.slice(1, -1)}]\n${own}`,
          ),
        ),
      ),
    ).toBe('passed')
    // An empty `sid` replaces none, nor one that is not known.
    const nameless = `[${json('"s3:GetObject"', ' ').replace('" "', '""')}]`
    expect(
      await of(
        `override_policy_documents = ${nameless}\n${statement(`sid = var.none\n${ALL}`)}`,
      ),
    ).toBe('violation')
    // Of two names for it, only one counts.
    const twice = `[jsonencode({ Statement = { Sid = "a", sid = "b", Effect = "Allow", Action = "s3:GetObject" } })]`
    expect(await of(`override_policy_documents = ${twice}\n${own}`)).toBe(
      'unknown',
    )
    // One that is not known may replace it. One before it cannot.
    expect(await of(`override_policy_documents = var.none\n${own}`)).toBe(
      'unknown',
    )
    expect(await of(`source_policy_documents = var.none\n${own}`)).toBe(
      'violation',
    )
    const maybe = `dynamic "statement" {\n  for_each = var.none\n  content {\n    sid = "a"\n${READ}  }\n}\n`
    expect(
      await both(
        root(
          variable('none'),
          document(maybe, 'other'),
          document(
            `override_policy_documents = [data.aws_iam_policy_document.other.json]\n${own}`,
          ),
        ),
      ),
    ).toBe('unknown')
  })

  it.each([
    ['{ statement = [{ effect = "Allow", action = "*", principal = "*" }] }'],
    [
      '{ \u017ftatement = { EFFECT = "allow", Action = "*", Principal = "*" } }',
    ],
    [
      '{ Statement = { Effect = "Allow", Action = "\\u002a", Principal = { AWS = ["\\u002a"] } } }',
    ],
    [
      '{\n  # All "of" it, for everyone.\n  Statement = { Effect = "Allow", Action = "*" /* ) */, Principal = "*" } // }\n}',
    ],
  ])('are read in any case, and with comments: %s', async (policy) => {
    const files = root(
      document(`source_policy_documents = [jsonencode(${policy})]`),
    )
    expect(await both(files)).toBe('violation')
    expect(
      await both({
        'env/main.tf': `resource "aws_s3_bucket_policy" "p" {\n  policy = jsonencode(${policy})\n}\n`,
      }),
    ).toBe('violation')
  })

  it.each([
    [
      'jsonencode({ Statement = { Effect = "Allow", Action = "a" == "b" ? "a" : "*", Principal = "a" == "b" ? "a" : "*" } })',
    ],
    [
      'jsonencode({ Statement = { Effect = "Allow", Action = "%{ if true }*%{ endif }", Principal = { AWS = "%{ if true }*%{ endif }" } } })',
    ],
    ['jsonencode({ Statement = { Effect = "Allow", (var.none) = "*" } })'],
    ['jsonencode({ Statement = { Effect = "Allow", "${var.none}" = "*" } })'],
    ['jsonencode({ (var.none) = [{ Effect = "Allow", Action = "*" }] })'],
    [
      'jsonencode({ Statement = { Effect = "Allow", "Act\\u0069on" = "*", "Princip\\u0061l" = "*" } })',
    ],
    // A `${…}` in a text of it, even beside a `%{…}`, makes it all not known.
    [
      'jsonencode({ Statement = [{ Effect = "Allow", Action = "*", Principal = "*" }, { Effect = "Allow", Resource = "%{ if true }${var.none}%{ endif }" }] })',
    ],
    // Of two names for one, the provider keeps the last. AWS: not known.
    [
      'jsonencode({ Statement = { Effect = "Deny", effect = "Allow", Action = "*", Principal = "*" } })',
    ],
    [
      'jsonencode({ Statement = { Effect = "Allow", Action = "*", action = "s3:GetObject", Principal = "*", principal = "a" } })',
    ],
    [
      'jsonencode({ Statement = { Effect = "Allow", Action = "s3:GetObject", NotAction = "s3:GetObject", notaction = [], Principal = "a", PRINCIPAL = "*" } })',
    ],
    [
      'jsonencode({ Statement = [{ Effect = "Allow", Action = "*", Principal = "*" }], statement = [] })',
    ],
    // JSON with one name twice, which `JSON.parse` does not show.
    [
      '"{\\"Statement\\":[{\\"Effect\\":\\"Allow\\",\\"Action\\":\\"s3:GetObject\\",\\"Principal\\":\\"*\\"}],\\"Statement\\":[{\\"Effect\\":\\"Allow\\",\\"Action\\":\\"s3:GetObject\\"}]}"',
    ],
    [
      '"{\\"Statement\\":{\\"Effect\\":\\"Allow\\",\\"Action\\":\\"*\\",\\"Principal\\":\\"*\\",\\"Act\\\\u0069on\\":\\"s3:GetObject\\"}}"',
    ],
    [
      'jsonencode({ Statement = { Effect = ["Deny", "Allow"], Action = "*", Principal = "*" } })',
    ],
    // What is no policy.
    ['"null"'],
    ['"[]"'],
    ['"5"'],
    [
      'jsonencode({}) == "" ? jsonencode({}) : jsonencode({ Statement = { Effect = "Allow", Action = "*", Principal = "*" } })',
    ],
    [
      'jsonencode({ Statement = [] } == {} ? {} : { Statement = { Effect = "Allow", Action = "*", Principal = "*" } })',
    ],
    [
      'jsonencode({ Statement = [] == [] ? [] : [{ Effect = "Allow", Action = "*", Principal = "*" }] })',
    ],
    [
      '"{\\"Statement\\":{\\"Effect\\":\\"Allow\\",\\"Action\\":\\"%{ if true }*%{ endif }\\",\\"Principal\\":{\\"AWS\\":\\"%{ if true }*%{ endif }\\"}}}"',
    ],
  ])(
    'are not known where the text is more than it says: %s',
    async (policy) => {
      const none = variable('none')
      const files = root(
        none,
        document(`source_policy_documents = [${policy}]`),
      )
      expect(await both(files)).toBe('unknown')
      expect(
        await both({
          'env/main.tf': `${none}resource "aws_s3_bucket_policy" "p" {\n  policy = ${policy}\n}\n`,
        }),
      ).toBe('unknown')
    },
  )

  // Each policy has an open statement and, in another place, a `%{…}`.
  const open = (sid = '') =>
    `{${sid}"Effect":"Allow","Action":"*","Principal":"*"}`
  const OPEN = open()
  const heredoc = (json: string) => ({
    'env/main.tf': `resource "aws_s3_bucket_policy" "p" {\n  policy = <<EOF\n${json}\nEOF\n}\n`,
  })
  // Terraform makes `{"Statement":[{"Effect":"Allow","Sid":"a%","Action":"*",
  // "Principal":"*"}]}` of it.
  const STRIPPED =
    '{"Statement":[{"Effect":"Allow","Sid":"a% %{~ if false ~}","Resource":"*"},{"Sid":"b% %{~ endif ~}","Action":"*","Principal":"*"}]}'
  // hcl2json keeps the comments in a directive, and Terraform makes the same
  // open statement of it.
  const COMMENTED =
    '{"Statement":[{"Effect":"Allow","Resource":"*","Sid":"a%{ if false == /* %{endif} */ true }"},{"Sid":"%{ if true == /* %{if x} */ true }%{ endif }%{ endif }","Action":"*","Principal":"*"}]}'
  const encoded = (hcl: string) => ({
    'env/main.tf': `resource "aws_s3_bucket_policy" "p" {\n  policy = jsonencode(${hcl})\n}\n`,
  })

  it.each([
    [`{"Statement":[${open('"Sid":"%{ if var.a }a%{ endif }",')}]}`],
    [
      `{"Statement":[${OPEN},{"Effect":"Allow","Resource":"%{ if var.a }a%{ endif }"}]}`,
    ],
    [`{"Statement":[${OPEN},{"Effect":"%{ for a in var.a }a%{ endfor }"}]}`],
    // What a directive may hold, and still be read.
    [
      `{"Statement":[${OPEN},{"Effect":"Allow","Resource":"%{ if coalesce(var.a[0], 1) != 2 && (var.b + 1 > 2 || var.c * 3 < 4 - 1) ? true : false }a%{ else }b%{ endif }"}]}`,
    ],
    [`{"Statement":[${open('"Sid":"%%{x}",')}]}`],
  ])(
    'are open, whatever a directive makes of another text: %s',
    async (json) => {
      expect(await both(heredoc(json))).toBe('violation')
      expect(await both(encoded(json.replaceAll('":', '"=')))).toBe('violation')
    },
  )

  it('allow nothing without an `Effect`: AWS takes no such policy', async () => {
    expect(
      await both(heredoc('{"Statement":{"Action":"*","Principal":"*"}}')),
    ).toBe('passed')
  })

  it('have no other names than these', async () => {
    const policy = (names: string) =>
      root(
        document(
          `source_policy_documents = [jsonencode({ Statement = { Effect = "Allow", ${names} } })]`,
        ),
      )
    // The provider does not read them, and AWS has no `Actions`.
    expect(await both(policy('Actions = "*", Principals = "*"'))).toBe('passed')
    // It allows no one.
    expect(
      await says(
        'public',
        policy('Action = "s3:GetObject", NotPrincipal = "*"'),
      ),
    ).toBe('passed')
  })

  it.each([
    // One text opens the `%{if}` and another ends it: what is between may go.
    [
      '{"Statement":{"Effect":"Deny%{ if false }","x":"%{ endif }","Action":"*","Principal":"*"}}',
    ],
    [
      '{"Statement":{"Effect":"Allow","Action":"*","Principal":"*%{ if false }","Effect":"Deny","x":"%{ endif }"}}',
    ],
    [
      '{"Statement":{"Effect":"%{ if true }Allow%{ else }Deny%{ endif }","Action":"*","Principal":"*"}}',
    ],
    [
      '{"Statement":{"Effect":"Allow","%{ if true }Action%{ endif }":"*","%{ if true }Principal%{ endif }":"*"}}',
    ],
    // `%%{` is no directive: here the first `%{ if }` ends in the last text.
    [
      '{"Statement":[{"Sid":"a%{ if false }%%{ endif }","Effect":"Allow","Resource":"*"},{"Sid":"%%{ if x }%{ endif }","Action":"*","Principal":"*"}]}',
    ],
    [
      '{"Statement":[{"Sid":"a%{ if false }%%%{ endif }","Effect":"Allow"},{"Sid":"%{ endif }","Action":"*","Principal":"*"}]}',
    ],
    [
      '{"Statement":[{"Sid":"a%{ if false }%%{~ endif }","Effect":"Allow","Resource":"*"},{"Sid":"%%{~ if x }%{ endif }","Action":"*","Principal":"*"}]}',
    ],
    // `%%%{{` is a `%` and the text `%{{`: no directive either.
    [
      '{"Statement":[{"Sid":"a%{ if false }%%%{{ endif }","Effect":"Allow","Resource":"*"},{"Sid":"%%%{{ if x }%{ endif }","Action":"*","Principal":"*"}]}',
    ],
    // hcl2json writes this `%` before a directive, whose `~` takes the space,
    // as `%%{if`: the way it writes the text `%{if`.
    [STRIPPED],
    [COMMENTED],
  ])('are not known, if a directive decides it: %s', async (json) => {
    expect(await both(heredoc(json))).toBe('unknown')
  })

  it.each([[STRIPPED], [COMMENTED]])(
    'are not known in a document made of a text a directive decides: %s',
    async (json) => {
      const source = `source_policy_documents = [<<EOT\n${json}\nEOT\n]`
      expect(await both(root(document(source)))).toBe('unknown')
    },
  )

  it.each([
    ['"Condition":{"Bool":{"aws:SecureTransport":"false"}}', 'passed'],
    ['"condition":{"Bool":{"AWS:securetransport":["false"]}}', 'passed'],
    ['"Condition":{"Bool":{"aws:SecureTransport":"true"}}', 'violation'],
    [
      '"Condition":{"Bool":{"aws:SecureTransport":"%{ if true }false%{ endif }"}}',
      'unknown',
    ],
    [
      '"Condition":{"%{ if true }Bool%{ endif }":{"aws:SecureTransport":"false"}}',
      'unknown',
    ],
    [
      '"Condition":{"Bool":{"%{ if true }aws:SecureTransport%{ endif }":"false"}}',
      'unknown',
    ],
    // Only one of the two counts.
    [
      '"Condition":{"Bool":{"aws:SecureTransport":"false"}},"condition":{"Bool":{"a":"b"}}',
      'unknown',
    ],
  ])('have the condition %s', async (json, expected) => {
    const files = heredoc(
      `{"Statement":{"Effect":"Deny","Action":"*","Principal":"*",${json}}}`,
    )
    expect(await says('ssl', files)).toBe(expected)
  })

  it('count for a rule on the document itself', async () => {
    const files = root(document(`source_policy_documents = [${json('"*"')}]`))
    expect(await both(files, DataResource.AwsIamPolicyDocument)).toBe(
      'violation',
    )
  })

  it('may come from a module', async () => {
    const files = {
      ...root(
        'module "m" {\n  source = "../m"\n}\n',
        document(
          `source_policy_documents = [module.m.json]\n${statement(READ)}`,
        ),
      ),
      'm/main.tf':
        document(statement(ALL)) +
        'output "json" {\n  value = data.aws_iam_policy_document.d.json\n}\n',
    }
    expect(await both(files)).toBe('violation')
    // Or from a module that the module calls.
    const { 'env/main.tf': middle } = files
    expect(
      await both({
        'env/main.tf': 'module "r" {\n  source = "../r"\n}\n',
        'r/main.tf': middle!,
        'm/main.tf': files['m/main.tf'],
      }),
    ).toBe('violation')
  })

  it('are those of the module, not those of its caller', async () => {
    const files = (given: string, own = 'var.documents') => ({
      'env/main.tf': `${document(statement(ALL), 'other')}module "m" {
  source = "../m"
${given}}
`,
      'm/main.tf':
        variable('documents', '[]') +
        `locals {\n  documents = var.documents\n  own = [data.aws_iam_policy_document.other.json]\n}\n` +
        document(statement(READ), 'other') +
        document(`source_policy_documents = ${own}`) +
        USE,
    })
    const given = '  documents = [data.aws_iam_policy_document.other.json]\n'
    expect(await both(files(''))).toBe('passed')
    expect(await both(files('', 'local.own'))).toBe('passed')
    expect(await both(files(given, 'local.own'))).toBe('passed')
    expect(await both(files(given))).toBe('unknown')
    expect(await both(files(given, 'local.documents'))).toBe('unknown')
    expect(await both(files(`  documents = [${json('"*"')}]\n`))).toBe(
      'unknown',
    )
  })

  it('are what an override file makes of them', async () => {
    const use = { 'env/main.tf': document(statement(ALL)) + USE }
    const closed = { 'env/main.tf': document(statement(READ)) + USE }
    const dynamic = (body: string) =>
      `dynamic "statement" {\n  for_each = [1]\n  content {\n${body}\n}\n}\n`
    for (const name of ['override.tf', 'a_override.tf', 'z_override.tf']) {
      const by = (body: string) => ({ [`env/${name}`]: document(body) })
      // What it does not have is as it was.
      expect(await both({ ...use, ...by('') })).toBe('violation')
      expect(await both({ ...use, ...by('policy_id = "x"') })).toBe('violation')
      expect(
        await both({ ...use, ...by('source_policy_documents = []') }),
      ).toBe('violation')
      const sources = {
        'env/main.tf':
          document(`source_policy_documents = [${json('"*"')}]`) + USE,
      }
      expect(await both({ ...sources, ...by('policy_id = "x"') })).toBe(
        'violation',
      )
      const made = { 'env/main.tf': document(dynamic(ALL)) + USE }
      expect(await both({ ...made, ...by('policy_id = "x"') })).toBe(
        'violation',
      )
      // Its statements take the place of all others.
      for (const statements of [statement(READ), dynamic(READ)]) {
        expect(await both({ ...use, ...by(statements) })).toBe('passed')
        expect(await both({ ...made, ...by(statements) })).toBe('passed')
      }
      expect(await both({ ...closed, ...by(statement(ALL)) })).toBe('violation')
      expect(await both({ ...closed, ...by(dynamic(ALL)) })).toBe('violation')
    }
    // In JSON, no block is no block.
    for (const none of [
      '"statement": []',
      '"statement": null',
      '"dynamic": { "statement": [] }',
    ]) {
      const by = {
        'env/override.tf.json': `{ "data": { "aws_iam_policy_document": { "d": { ${none} } } } }`,
      }
      expect(await both({ ...use, ...by })).toBe('violation')
    }
    // The override files come in the order of their names.
    const two = (first: string, last: string) => ({
      ...use,
      'env/a_override.tf': document(statement(first)),
      'env/z_override.tf': document(statement(last)),
    })
    expect(await both(two(ALL, READ))).toBe('passed')
    expect(await both(two(READ, ALL))).toBe('violation')
    // One that is written twice, not in an override file, is an error.
    const twice = {
      'env/main.tf': document(statement(ALL)) + USE,
      'env/other.tf': document(statement(READ)),
    }
    expect(await both(twice)).toBe('unknown')
    expect(await both(twice, DataResource.AwsIamPolicyDocument)).toBe('unknown')
    expect(
      await both({
        'env/main.tf':
          document(statement(ALL)) + document(statement(READ)) + USE,
      }),
    ).toBe('unknown')
    // So does the value of an output.
    const output = (actions: string) =>
      `output "json" {\n  value = ${json(actions)}\n}\n`
    const module = (by: string) => ({
      'env/main.tf': `module "m" {\n  source = "../m"\n}\n${USE.replace('data.aws_iam_policy_document.d', 'module.m')}`,
      'm/main.tf': output('"s3:GetObject"'),
      'm/a_override.tf': by,
    })
    expect(await both(module(output('"*"')))).toBe('violation')
    expect(await both(module(output('var.none')))).toBe('unknown')
    // An output that is not a text is no policy.
    for (const value of [
      'null',
      '5',
      '["${data.aws_iam_policy_document.d.json}"]',
    ])
      expect(
        await says('ssl', {
          ...module(`output "json" {\n  value = ${value}\n}\n`),
          'm/document.tf': document(statement(READ)),
        }),
      ).toBe('unknown')
    // An output written twice is an error.
    expect(
      await both({
        ...module(''),
        'm/other.tf': output('"*"'),
      }),
    ).toBe('unknown')
    expect(
      await both(module('output "json" {\n  description = "x"\n}\n')),
    ).toBe('passed')
  })

  it('are not followed without end', async () => {
    const twice = Array.from({ length: 40 }, (_, i) =>
      document(
        `source_policy_documents = [data.aws_iam_policy_document.d${i}.json, data.aws_iam_policy_document.d${i}.json]`,
        `d${i + 1}`,
      ),
    ).join('')
    const files = root(
      document(statement(READ), 'd0'),
      twice,
      document(
        'source_policy_documents = [data.aws_iam_policy_document.d40.json]',
      ),
    )
    expect(await both(files)).toBe('unknown')
    // Nor is a circle of them, each made of the next two.
    const circle = Array.from({ length: 10 }, (_, i) =>
      document(
        `source_policy_documents = [data.aws_iam_policy_document.c${(i + 1) % 10}.json, data.aws_iam_policy_document.c${(i + 2) % 10}.json]`,
        `c${i}`,
      ),
    ).join('')
    expect(
      await both(
        root(
          circle,
          document(
            'source_policy_documents = [data.aws_iam_policy_document.c0.json]',
          ),
        ),
      ),
    ).toBe('unknown')
    // A policy of AWS has room for fewer than 1,000 statements.
    const many = (n: number) =>
      root(
        `locals {\n  each = [${Array.from({ length: n - 1 }, (_, i) => i).join(', ')}]\n}\n`,
        document(
          `dynamic "statement" {\n  for_each = local.each\n  content {\n${READ}  }\n}\n${statement(ALL)}`,
        ),
      )
    expect(await both(many(1_000))).toBe('violation')
    expect(await both(many(1_001))).toBe('unknown')
    // Nor is a long row of them: 12,000 filled the stack. hcl2json gives them
    // by name, so the order they are written in does not count.
    const row = (length: number) =>
      root(
        document(
          `source_policy_documents = [data.aws_iam_policy_document.d${length}.json]`,
        ),
        ...Array.from({ length }, (_, i) =>
          document(
            `source_policy_documents = [data.aws_iam_policy_document.d${length - i - 1}.json]`,
            `d${length - i}`,
          ),
        ),
        document(statement(ALL), 'd0'),
      )
    expect(await both(row(99))).toBe('violation')
    // Many that are made of one are no row.
    const many2 = root(
      document(statement(ALL), 'z'),
      ...Array.from({ length: 150 }, (_, i) =>
        document(
          'source_policy_documents = [data.aws_iam_policy_document.z.json]',
          `a${i}`,
        ),
      ),
      document(
        'source_policy_documents = [data.aws_iam_policy_document.a149.json]',
      ),
    )
    expect(await both(many2)).toBe('violation')
    expect(await both(row(100))).toBe('unknown')
  })
})

describe('what a rule says of a statement', () => {
  const reportOf = (about: keyof typeof RULES, policy: PolicyInfo) => {
    const valid = RULES[about]()
      .resource(AwsResource.S3BucketPolicy)
      .message('m')
      .validate(0)
    const bucket: NormalizedResource = {
      type: AwsResource.S3BucketPolicy,
      name: 'p',
      file: 'main.tf',
      line: 1,
      ingress: [],
      tags: { kind: 'resolved', keys: [] },
      attributes: {},
      policy,
    }
    const report = evaluate([(valid as { value: Rule }).value], [bucket])
    return (
      report.violations[0]?.detail ?? report.couldNotEvaluate[0]?.reason ?? ''
    )
  }
  const unknown = { kind: 'unresolved' as const, expr: '${var.a}' }
  const allow: PolicyStatement = {
    effect: 'Allow',
    actions: ['s3:Get*'],
    resources: ['*'],
    notActions: [],
    principals: [],
    notPrincipals: [],
    conditions: {},
  }
  const policy = (...statements: Partial<PolicyStatement>[]): PolicyInfo => ({
    kind: 'parsed',
    statements: statements.map((s) => ({ ...allow, ...s })),
  })

  it('names the action, but no other text', () => {
    expect(reportOf('wildcard', policy({}, { actions: ['s3:*', '*:*'] }))).toBe(
      'Allow grants Action "*:*" on Resource "*" (full administrative access)',
    )
    expect(
      reportOf('wildcard', policy({ actions: ['*'], resources: ['arn:a'] })),
    ).toBe('Allow statement grants Action "*" (full privileges)')
    expect(
      reportOf('wildcard', policy({ notActions: ['iam:*', unknown, 'sts:*'] })),
    ).toBe('Allow with NotAction grants every action that is not in its list')
  })

  it('says that NotPrincipal lets in everyone else, but not whom', () => {
    expect(
      reportOf(
        'public',
        policy({
          notPrincipals: [
            'arn:aws:iam::123456789012:root',
            'arn:aws:iam::210987654321:root',
          ],
        }),
      ),
    ).toBe(
      'Allow with NotPrincipal grants access to every principal not in its list (public)',
    )
    expect(
      reportOf(
        'public',
        policy({ principals: ['*'], notPrincipals: ['arn:a'] }),
      ),
    ).toBe('Allow statement grants access to Principal "*" (public)')
    // The `NotPrincipal` decides it, whatever the `Principal` may be.
    expect(
      reportOf(
        'public',
        policy({ principals: [unknown], notPrincipals: ['arn:a'] }),
      ),
    ).toBe(
      'Allow with NotPrincipal grants access to every principal not in its list (public)',
    )
  })

  it('names the parts that it does not know', () => {
    const reason = (parts: string) =>
      `a statement of the policy is not statically resolvable (its effect, its ${parts}, or whether it is there)`
    expect(reportOf('wildcard', policy({ actions: [unknown] }))).toBe(
      reason('actions'),
    )
    expect(reportOf('public', policy({ principals: [unknown] }))).toBe(
      reason('principals'),
    )
    expect(reportOf('public', policy({ notPrincipals: [unknown] }))).toBe(
      reason('principals'),
    )
    expect(
      reportOf('ssl', policy({ effect: 'Deny', unknownConditions: true })),
    ).toBe(reason('conditions'))
  })
})

describe('a document that denies HTTP', () => {
  const VALUES =
    variable('bool', '"Bool"') +
    variable('key', '"aws:SecureTransport"') +
    variable('no', '"false"') +
    variable('deny', '"Deny"') +
    variable('none')
  it.each([
    [DENY_HTTP(condition()), 'passed'],
    [DENY_HTTP(condition(undefined, undefined, '[false]')), 'passed'],
    [
      DENY_HTTP(condition('var.bool', 'var.key', '[var.no]'), 'var.deny'),
      'passed',
    ],
    // A key can be in small letters, or any other.
    [DENY_HTTP(condition(undefined, '"AWS:securetransport"')), 'passed'],
    [DENY_HTTP(condition(), '"Allow"'), 'violation'],
    [DENY_HTTP(condition(undefined, undefined, '["true"]')), 'violation'],
    [statement(READ), 'violation'],
    [DENY_HTTP(condition(), 'var.none'), 'unknown'],
    [DENY_HTTP(condition('var.none')), 'unknown'],
    [DENY_HTTP(condition(undefined, 'var.none')), 'unknown'],
    [DENY_HTTP(condition(undefined, undefined, 'var.none')), 'unknown'],
    // Another condition does not decide it, known or not.
    [
      DENY_HTTP(
        condition('"StringEquals"', '"aws:SourceAccount"', '[var.none]'),
      ),
      'violation',
    ],
    [DENY_HTTP(condition('var.none'), '"Allow"'), 'violation'],
    [`source_policy_documents = var.none\n${statement(READ)}`, 'unknown'],
    [
      DENY_HTTP(
        `dynamic "condition" {\n  for_each = [1]\n  content {\n    test = "Bool"\n    variable = "aws:SecureTransport"\n    values = ["false"]\n  }\n}`,
      ),
      'passed',
    ],
    [
      DENY_HTTP(
        `dynamic "condition" {\n  for_each = var.none\n  content {\n    test = "Bool"\n    variable = "aws:SecureTransport"\n    values = ["false"]\n  }\n}`,
      ),
      'unknown',
    ],
    // More than one for the same key is one with all their values.
    [
      DENY_HTTP(condition() + condition(undefined, undefined, '["x"]')),
      'passed',
    ],
  ])('%s', async (body, expected) => {
    expect(await says('ssl', root(VALUES, document(body)))).toBe(expected)
  })

  it('can say `false` without quotes in JSON', async () => {
    const files = (value: string) => ({
      'env/main.tf': `resource "aws_s3_bucket_policy" "p" {
  policy = jsonencode({ Statement = { Effect = "Deny", Principal = "*", Action = "s3:*", Condition = { Bool = { "aws:SecureTransport" = ${value} } } } })
}
`,
    })
    expect(await says('ssl', files('false'))).toBe('passed')
    expect(await says('ssl', files('[false]'))).toBe('passed')
    expect(await says('ssl', files('true'))).toBe('violation')
    expect(await says('ssl', files('null'))).toBe('violation')
  })

  it('has no actions that are left out, if JSON says `null`', async () => {
    const files = (actions: string) => ({
      'env/main.tf': `resource "aws_s3_bucket_policy" "p" {
  policy = jsonencode({ Statement = { Effect = "Allow", Action = "s3:Get*", NotAction = ${actions} } })
}
`,
    })
    expect(await says('wildcard', files('null'))).toBe('passed')
    expect(await says('wildcard', files('"iam:*"'))).toBe('violation')
  })
})

describe('a document with `count` or `for_each`', () => {
  /**
   * A bucket policy that uses the instance of document `d` that `index` names,
   * with `used` as its own `count` or `for_each`.
   */
  const using = (index: string, used = '') =>
    `resource "aws_s3_bucket_policy" "p" {\n${used}  policy = data.aws_iam_policy_document.d${index}.json\n}\n`
  const VARIABLES = variable('on') + variable('names')

  it.each([
    ['count = 1', '[0]', ''],
    ['count = 1', '[ 0 ]', ''],
    ['count = var.on ? 1 : 0', '[0]', 'count = var.on ? 1 : 0\n'],
    ['count = 2', '[count.index]', 'count = 2\n'],
    [
      'for_each = toset(["a", "b"])',
      '[each.key]',
      'for_each = toset(["a", "b"])\n',
    ],
    ['for_each = var.names', '["a"]', ''],
  ])(
    'is read by what uses an instance of it: %s, %s',
    async (instances, index, used) => {
      const files = {
        'env/main.tf':
          VARIABLES +
          document(`${instances}\n${statement(ALL)}`) +
          using(index, used),
      }
      expect(await both(files)).toBe('violation')
    },
  )

  it('is not known where an instance makes it', async () => {
    const files = {
      'env/main.tf':
        'locals {\n  actions = ["s3:GetObject", "*"]\n  principals = ["arn:aws:iam::123456789012:root", "*"]\n}\n' +
        document(
          `count = 2\n${statement(`actions = [local.actions[count.index]]\n${principals('[local.principals[count.index]]')}`)}`,
        ) +
        using('[count.index]', 'count = 2\n'),
    }
    expect(await both(files)).toBe('unknown')
    const each = {
      'env/main.tf':
        document(
          `for_each = toset(["s3:GetObject", "*"])\n${statement(`actions = [each.value]\n${principals('[each.value]')}`)}`,
        ) + using('[each.key]', 'for_each = toset(["s3:GetObject", "*"])\n'),
    }
    expect(await both(each)).toBe('unknown')
  })

  it('denies HTTP in each instance', async () => {
    const files = {
      'env/main.tf':
        VARIABLES +
        document(`count = var.on ? 1 : 0\n${DENY_HTTP(condition())}`) +
        using('[0]', 'count = var.on ? 1 : 0\n'),
    }
    expect(await says('ssl', files)).toBe('passed')
  })

  // `[*]` is a list of as many as there are: perhaps none. HCL keeps the
  // spaces and comments around the `*` as they were written.
  it.each(['[*]', '[ * ]', '[\t*]', '[/* all */*]'])(
    'may not be there, as all of its instances: %s',
    async (splat) => {
      const files = {
        'env/main.tf':
          VARIABLES +
          document(
            `count = var.on ? 1 : 0\n${DENY_HTTP(condition())}`,
            'deny',
          ) +
          document(
            `source_policy_documents = data.aws_iam_policy_document.deny${splat}.json`,
          ) +
          using(''),
      }
      expect(await says('ssl', files)).toBe('unknown')
    },
  )

  // A policy that is all of them is a list, an error in Terraform: it is not
  // read as one instance.
  it.each(['[ * ]', '[/* all */*]'])(
    'is not read as one instance, where a policy is all of them: %s',
    async (splat) => {
      const files = {
        'env/main.tf':
          VARIABLES +
          document(`count = var.on ? 1 : 0\n${DENY_HTTP(condition())}`) +
          using(splat),
      }
      expect(await says('ssl', files)).toBe('unknown')
    },
  )

  // The index ends at its `]`, so it cannot take in a second document.
  it('is not read as the first, where a policy chooses between two', async () => {
    const choice =
      'data.aws_iam_policy_document.d[0].json != "" ? data.aws_iam_policy_document.e[0].json : data.aws_iam_policy_document.d[0].json'
    const files = {
      'env/main.tf':
        document(`count = 1\n${DENY_HTTP(condition())}`) +
        document(`count = 1\n${statement(ALL)}`, 'e') +
        `resource "aws_s3_bucket_policy" "p" {\n  policy = ${choice}\n}\n`,
    }
    expect(await says('ssl', files)).toBe('unknown')
  })

  it('is read through the output of a module', async () => {
    const files = {
      'env/main.tf':
        'module "m" {\n  source = "../m"\n}\n' +
        'resource "aws_s3_bucket_policy" "p" {\n  policy = module.m.json\n}\n',
      'm/main.tf':
        document(`count = 1\n${statement(ALL)}`) +
        'output "json" {\n  value = data.aws_iam_policy_document.d[0].json\n}\n',
    }
    expect(await both(files)).toBe('violation')
  })
})

describe('a statement with `NotPrincipal`', () => {
  // AWS means `NotPrincipal` for `Deny`, but takes it with `Allow` too: then it
  // lets in every principal that is not in its list, anonymous users too. A
  // `*` for everyone leaves no one.
  const OWNER = '"arn:aws:iam::123456789012:root"'
  const notPrincipals = (identifiers: string, type = '"AWS"') =>
    `not_principals {\n  type = ${type}\n  identifiers = ${identifiers}\n}\n`

  it.each([
    [`[${OWNER}]`, 'violation'],
    // An ARN is never `*`.
    ['[aws_iam_role.admin.arn]', 'violation'],
    ['["arn:aws:iam::${var.none}:root"]', 'violation'],
    ['["*"]', 'passed'],
    [`[${OWNER}, "*"]`, 'passed'],
    // It can be `*`.
    ['[var.none]', 'unknown'],
    [`[${OWNER}, var.none]`, 'unknown'],
    ['var.none', 'unknown'],
    // A list of ARNs, which can be empty.
    ['aws_iam_role.admin[*].arn', 'unknown'],
    // The provider writes `{"AWS": []}`: what AWS makes of it is not known.
    ['[]', 'unknown'],
  ])('lets in everyone else, in a document: %s', async (list, expected) => {
    const files = root(
      variable('none'),
      document(statement(READ + notPrincipals(list))),
    )
    expect([list, await says('public', files)]).toEqual([list, expected])
  })

  it.each([
    ['"Allow"', 'violation'],
    ['"Deny"', 'passed'],
    ['var.none', 'unknown'],
  ])(
    'lets in everyone else only with `Allow`: %s',
    async (effect, expected) => {
      const files = root(
        variable('none'),
        document(
          statement(
            `effect = ${effect}\n${READ}${notPrincipals(`[${OWNER}]`)}`,
          ),
        ),
      )
      expect(await says('public', files)).toBe(expected)
    },
  )

  it('can be made by a `dynamic` block', async () => {
    const made = (forEach: string) =>
      root(
        variable('none'),
        document(
          statement(
            READ +
              `dynamic "not_principals" {\n  for_each = ${forEach}\n  content {\n    type = "AWS"\n    identifiers = not_principals.value\n  }\n}\n`,
          ),
        ),
      )
    expect(await says('public', made(`[[${OWNER}]]`))).toBe('violation')
    expect(await says('public', made(`[[${OWNER}], ["*"]]`))).toBe('passed')
    expect(await says('public', made('[]'))).toBe('passed')
    expect(await says('public', made('var.none'))).toBe('unknown')
  })

  it.each([
    // The provider writes a block of type `*` for `*` alone as a bare `*`.
    ['a `*` alone', '"*"', '["*"]', false, 'passed'],
    // Else it writes the type `*`, which AWS has none of.
    ['an ARN of type `*`', '"*"', `[${OWNER}]`, false, 'unknown'],
    [
      'a `*` and an ARN of type `*`',
      '"*"',
      `["*", ${OWNER}]`,
      false,
      'unknown',
    ],
    ['a `*` of type `*`, not alone', '"*"', '["*"]', true, 'unknown'],
    // A service is not everyone.
    ['a `*` service', '"Service"', '["*"]', false, 'unknown'],
    ['a service', '"Service"', '["s3.amazonaws.com"]', false, 'violation'],
    ['a type in small letters', '"aws"', '["*"]', false, 'unknown'],
    ['a type AWS does not have', '"aws"', `[${OWNER}]`, false, 'unknown'],
    ['a type that is not known', 'var.none', `[${OWNER}]`, false, 'unknown'],
  ])(
    'reads the type of a block: %s',
    async (_, type, identifiers, withAnother, expected) => {
      const files = root(
        variable('none'),
        document(
          statement(
            READ +
              notPrincipals(identifiers, type) +
              (withAnother ? notPrincipals(`[${OWNER}]`) : ''),
          ),
        ),
      )
      expect(await says('public', files)).toBe(expected)
    },
  )

  // Terraform asks for a `type`: without one, it is no bare `*`.
  it('is not known without a type', async () => {
    const files = root(
      document(
        statement(READ + 'not_principals {\n  identifiers = ["*"]\n}\n'),
      ),
    )
    expect(await says('public', files)).toBe('unknown')
  })

  it.each([
    ['as the only one', '', `[${OWNER}]`, 'unknown'],
    ['with a `*`', notPrincipals(`[${OWNER}]`), '["*"]', 'unknown'],
    // With it or without it, everyone else is let in.
    [
      'with another ARN',
      notPrincipals(`[${OWNER}]`),
      '["arn:aws:iam::210987654321:root"]',
      'violation',
    ],
  ])(
    'is read in a block that may be there: %s',
    async (_, sure, identifiers, expected) => {
      const files = root(
        variable('on'),
        document(
          statement(
            READ +
              sure +
              `dynamic "not_principals" {\n  for_each = var.on ? [1] : []\n  content {\n    type = "AWS"\n    identifiers = ${identifiers}\n  }\n}\n`,
          ),
        ),
      )
      expect(await says('public', files)).toBe(expected)
    },
  )

  it.each([
    [`{ AWS = ${OWNER} }`, 'violation'],
    [`{ AWS = [${OWNER}], Service = "s3.amazonaws.com" }`, 'violation'],
    ['{ Federated = "cognito-identity.amazonaws.com" }', 'violation'],
    [
      '{ CanonicalUser = "79a59df900b949e55d96a1e698fbacedfd6e09d98eacf8f8d5218e7cd47ef2be" }',
      'violation',
    ],
    ['"*"', 'passed'],
    [`{ AWS = [${OWNER}, "*"] }`, 'passed'],
    ['{ AWS = "*", Service = "*" }', 'passed'],
    // Only `*` itself, or of `AWS`, is everyone.
    ['{ Service = "*" }', 'unknown'],
    ['{ aws = "*" }', 'unknown'],
    ['{ "*" = "*" }', 'unknown'],
    [`{ "*" = ${OWNER} }`, 'unknown'],
    // A type AWS does not have, or one that may be `*`.
    [`{ aws = ${OWNER} }`, 'unknown'],
    [`{ (var.none) = ${OWNER} }`, 'unknown'],
    ['{ "${var.none}" = ' + OWNER + ' }', 'unknown'],
    // By itself, AWS takes only `*`. The provider reads any other text there
    // as `*`, when it makes a document of others.
    [OWNER, 'unknown'],
    [`[${OWNER}]`, 'unknown'],
    // There, with no one in it.
    ['{ AWS = [] }', 'unknown'],
    ['{}', 'unknown'],
    ['null', 'passed'],
  ])(
    'lets in everyone else, in JSON: NotPrincipal = %s',
    async (value, expected) => {
      const files = (name: string, effect = 'Allow') => ({
        'env/main.tf': `variable "none" {}
resource "aws_s3_bucket_policy" "p" {
  policy = jsonencode({ Statement = { Effect = "${effect}", Action = "s3:GetObject", ${name} = ${value} } })
}
`,
      })
      expect(await says('public', files('NotPrincipal'))).toBe(expected)
      expect(await says('public', files('notprincipal'))).toBe(expected)
      expect(await says('public', files('NotPrincipal', 'Deny'))).toBe('passed')
    },
  )

  it('lets in everyone else, in a JSON text', async () => {
    const files = {
      'env/main.tf': `resource "aws_s3_bucket_policy" "p" {
  policy = <<EOF
{"Statement": [{"Effect": "Allow", "Action": "s3:GetObject", "NotPrincipal": {"AWS": ${OWNER}}}]}
EOF
}
`,
    }
    expect(await says('public', files)).toBe('violation')
  })

  it('is not known, if JSON names it twice', async () => {
    const files = {
      'env/main.tf': `resource "aws_s3_bucket_policy" "p" {
  policy = jsonencode({ Statement = { Effect = "Allow", Action = "s3:GetObject", NotPrincipal = { AWS = ${OWNER} }, notprincipal = null } })
}
`,
    }
    expect(await says('public', files)).toBe('unknown')
  })

  it.each([
    [`{ AWS = ${OWNER} }`, 'violation'],
    // The provider reads a text by itself as `*`.
    [OWNER, 'unknown'],
  ])('is read in a document made of others: %s', async (value, expected) => {
    const files = root(
      document(
        `source_policy_documents = [jsonencode({ Statement = { Effect = "Allow", Action = "s3:GetObject", NotPrincipal = ${value} } })]`,
      ),
    )
    expect(await says('public', files)).toBe(expected)
  })

  it('does not make an action public', async () => {
    const files = root(document(statement(READ + notPrincipals(`[${OWNER}]`))))
    expect(await says('wildcard', files)).toBe('passed')
  })
})

describe('a `Principal` text by itself', () => {
  // By itself, AWS takes only `*`. When the provider makes a document of
  // others, it reads any text there as `*`, whatever it says, and writes `*`.
  const OWNER = '"arn:aws:iam::123456789012:root"'
  const json = (principal: string) =>
    `jsonencode({ Statement = { Effect = "Allow", Action = "s3:GetObject", Principal = ${principal} } })`
  const resource = (policy: string) => ({
    'env/main.tf': `${variable('none')}resource "aws_s3_bucket_policy" "p" {\n  policy = ${policy}\n}\n`,
  })
  const madeOf = async (policy: string) => {
    const answers = []
    for (const argument of [
      'source_policy_documents',
      'override_policy_documents',
    ])
      answers.push(
        await says(
          'public',
          root(variable('none'), document(`${argument} = [${policy}]`)),
        ),
      )
    for (const argument of ['source_json', 'override_json'])
      answers.push(
        await says(
          'public',
          root(variable('none'), document(`${argument} = ${policy}`)),
        ),
      )
    return answers
  }

  it.each([
    ['"*"', 'violation', 'violation'],
    [OWNER, 'unknown', 'violation'],
    ['""', 'unknown', 'violation'],
    ['" * "', 'unknown', 'violation'],
    ['"%{ if true }*%{ endif }"', 'unknown', 'violation'],
    ['"%{ if true }arn%{ endif }"', 'unknown', 'violation'],
    // Not by itself.
    [`{ AWS = ${OWNER} }`, 'passed', 'passed'],
    ['{ AWS = "*" }', 'violation', 'violation'],
    [`[${OWNER}]`, 'passed', 'passed'],
    // What it is is not known, and with it the whole policy.
    ['var.none', 'unknown', 'unknown'],
    ['"${var.none}"', 'unknown', 'unknown'],
  ])(
    'is read as AWS reads it, and as the provider reads it again: Principal = %s',
    async (value, alone, ofOthers) => {
      const policy = json(value)
      expect([value, await says('public', resource(policy))]).toEqual([
        value,
        alone,
      ])
      expect([value, await madeOf(policy)]).toEqual([
        value,
        [ofOthers, ofOthers, ofOthers, ofOthers],
      ])
    },
  )

  it('is read so in a JSON text', async () => {
    const text = `<<EOT\n{"Statement":{"Effect":"Allow","Action":"s3:GetObject","Principal":${OWNER}}}\nEOT\n`
    expect(await says('public', resource(text))).toBe('unknown')
    expect(await madeOf(text)).toEqual([
      'violation',
      'violation',
      'violation',
      'violation',
    ])
  })

  it('stays `*` in a document made of one made of others', async () => {
    const files = root(
      document(`source_policy_documents = [${json(OWNER)}]`, 'e'),
      document(
        'source_policy_documents = [data.aws_iam_policy_document.e.json]',
      ),
    )
    expect(await says('public', files)).toBe('violation')
  })

  // A module's output is read as a policy by itself, before it is known that
  // the provider reads it again.
  it('is not known in the output of a module, in a document made of others', async () => {
    const files = {
      'env/main.tf':
        'module "m" {\n  source = "../m"\n}\n' +
        document('source_policy_documents = [module.m.json]') +
        USE,
      'm/main.tf': `output "json" {\n  value = ${json(OWNER)}\n}\n`,
    }
    expect(await says('public', files)).toBe('unknown')
  })
})

describe('the policies of an `aws_iam_role`', () => {
  // Its trust policy, `assume_role_policy`, says who may take the role; each of
  // its `inline_policy` blocks says what the role may do.
  const OWNER = '"arn:aws:iam::123456789012:root"'
  const trust = (principal: string) =>
    `jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = ${principal} }] })`
  const grant = (action: string) =>
    `jsonencode({ Version = "2012-10-17", Statement = [{ Effect = "Allow", Action = ${action}, Resource = "*" }] })`
  const CLOSED = trust(`{ AWS = ${OWNER} }`)
  const inline = (policy: string) =>
    `  inline_policy {\n    name = "a"\n    policy = ${policy}\n  }\n`
  const role = (body: string, more = '') => ({
    'env/main.tf': `${variable('none')}${more}resource "aws_iam_role" "r" {\n  name = "r"\n${body}}\n`,
  })
  const of = (
    about: 'wildcard' | 'public' | 'ssl',
    files: Record<string, string>,
  ) => says(about, files, AwsResource.IamRole)

  it.each([
    ['{ AWS = "*" }', 'violation'],
    [`{ AWS = [${OWNER}, "*"] }`, 'violation'],
    [`{ AWS = ${OWNER} }`, 'passed'],
    ['{ Service = "lambda.amazonaws.com" }', 'passed'],
    [
      '{ Federated = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }',
      'passed',
    ],
    ['{ AWS = var.none }', 'unknown'],
  ])('reads the trust policy: Principal = %s', async (principal, expected) => {
    const files = role(`  assume_role_policy = ${trust(principal)}\n`)
    expect([principal, await of('public', files)]).toEqual([
      principal,
      expected,
    ])
  })

  // As for a bucket policy, a condition does not make `*` less than everyone.
  it('does not read a condition of the trust policy', async () => {
    const files = role(
      '  assume_role_policy = jsonencode({ Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { AWS = "*" }, Condition = { StringEquals = { "aws:PrincipalOrgID" = "o-abc" } } }] })\n',
    )
    expect(await of('public', files)).toBe('violation')
  })

  it('reads a trust policy made by a document', async () => {
    const made = (identifiers: string) =>
      role(
        '  assume_role_policy = data.aws_iam_policy_document.d.json\n',
        document(
          statement(`actions = ["sts:AssumeRole"]\n${principals(identifiers)}`),
        ),
      )
    expect(await of('public', made('["*"]'))).toBe('violation')
    expect(await of('public', made(`[${OWNER}]`))).toBe('passed')
  })

  it('reads a trust policy in a JSON text', async () => {
    const files = role(
      `  assume_role_policy = <<EOF\n{"Statement":[{"Effect":"Allow","Action":"sts:AssumeRole","Principal":{"AWS":"*"}}]}\nEOF\n`,
    )
    expect(await of('public', files)).toBe('violation')
  })

  it.each([
    ['var.none'],
    ['file("trust.json")'],
    [`var.none ? ${trust('{ AWS = "*" }')} : ${CLOSED}`],
  ])('does not know a trust policy it cannot read: %s', async (value) => {
    const files = role(`  assume_role_policy = ${value}\n`)
    expect(await of('public', files)).toBe('unknown')
    expect(await of('wildcard', files)).toBe('unknown')
  })

  // One policy that is sure to be there is kept as it is.
  it('says which is not known', async () => {
    const reasons = async (body: string) =>
      (
        await reportOf('public', role(body), AwsResource.IamRole)
      ).couldNotEvaluate.map((f) => f.reason)
    expect(await reasons('  assume_role_policy = var.none\n')).toEqual([
      expect.stringMatching(/^policy is not statically resolvable/),
    ])
    expect(
      await reasons(
        `  assume_role_policy = var.none\n${inline(grant('"s3:GetObject"'))}`,
      ),
    ).toEqual([
      expect.stringMatching(/^a statement of the policy is not statically/),
    ])
  })

  it('reads each `inline_policy`', async () => {
    const withPolicies = (...policies: string[]) =>
      role(`  assume_role_policy = ${CLOSED}\n${policies.map(inline).join('')}`)
    expect(await of('wildcard', withPolicies(grant('"*"')))).toBe('violation')
    expect(await of('wildcard', withPolicies(grant('"s3:GetObject"')))).toBe(
      'passed',
    )
    expect(
      await of('wildcard', withPolicies(grant('"s3:GetObject"'), grant('"*"'))),
    ).toBe('violation')
    expect(await of('wildcard', withPolicies('var.none'))).toBe('unknown')
    expect(await of('wildcard', withPolicies('var.none', grant('"*"')))).toBe(
      'violation',
    )
    // None of them is about a principal.
    expect(await of('public', withPolicies(grant('"*"')))).toBe('passed')
  })

  it('reads the trust policy beside an `inline_policy` it cannot read', async () => {
    const files = (principal: string) =>
      role(`  assume_role_policy = ${trust(principal)}\n${inline('var.none')}`)
    expect(await of('public', files('{ AWS = "*" }'))).toBe('violation')
    expect(await of('public', files(`{ AWS = ${OWNER} }`))).toBe('unknown')
  })

  // An `inline_policy` with nothing in it says the role has none. The provider
  // skips one without a name or a policy.
  it.each([
    ['  inline_policy {}\n'],
    [inline('null')],
    [inline('""')],
    [`  inline_policy {\n    policy = ${grant('"*"')}\n  }\n`],
    [`  inline_policy {\n    name = ""\n    policy = ${grant('"*"')}\n  }\n`],
  ])(
    'reads an `inline_policy` the provider skips as none: %s',
    async (block) => {
      const files = role(`  assume_role_policy = ${CLOSED}\n${block}`)
      expect(await of('wildcard', files)).toBe('passed')
    },
  )

  // `jsonencode` makes a text of it, whatever is in it.
  it('reads an `inline_policy` with a `null` in its policy', async () => {
    const files = role(
      `  assume_role_policy = ${CLOSED}\n${inline('jsonencode({ Statement = [{ Effect = "Allow", Action = "*", Resource = "*", Condition = null }] })')}`,
    )
    expect(await of('wildcard', files)).toBe('violation')
  })

  // A `null` that comes from somewhere can be a default.
  it('does not know whether an `inline_policy` whose name may be null is there', async () => {
    const files = role(
      `  assume_role_policy = ${CLOSED}\n  inline_policy {\n    name = local.empty\n    policy = ${grant('"*"')}\n  }\n`,
      'locals {\n  empty = null\n}\n',
    )
    expect(await of('wildcard', files)).toBe('unknown')
  })

  // Its caller's text is not read as a policy, as for a resource's `policy`.
  it('does not know a trust policy that the caller of its module gives', async () => {
    const files = (given: string) => ({
      'env/main.tf': `module "m" {\n  source = "../m"\n  trust = ${given}\n}\n`,
      'm/main.tf':
        'variable "trust" {}\nresource "aws_iam_role" "r" {\n  assume_role_policy = var.trust\n}\n',
    })
    expect(await of('public', files(trust('{ AWS = "*" }')))).toBe('unknown')
    expect(await of('public', files(CLOSED))).toBe('unknown')
  })

  it('reads an `inline_policy` made by a `dynamic` block', async () => {
    const made = (forEach: string) =>
      role(
        `  assume_role_policy = ${CLOSED}\n  dynamic "inline_policy" {\n    for_each = ${forEach}\n    content {\n      name = "a"\n      policy = inline_policy.value\n    }\n  }\n`,
      )
    expect(await of('wildcard', made('var.none'))).toBe('unknown')
    expect(await of('wildcard', made('[]'))).toBe('passed')
    // One that may not be there may not grant what it says.
    const maybe = (policy: string) =>
      role(
        `  assume_role_policy = ${CLOSED}\n  dynamic "inline_policy" {\n    for_each = var.none\n    content {\n      name = "a"\n      policy = ${policy}\n    }\n  }\n`,
      )
    expect(await of('wildcard', maybe(grant('"*"')))).toBe('unknown')
    expect(await of('wildcard', maybe(grant('"s3:GetObject"')))).toBe('passed')
    // An element without a `policy` is not read as none.
    const files = role(
      `  assume_role_policy = ${CLOSED}\n  dynamic "inline_policy" {\n    for_each = [{ name = "a" }]\n    content {\n      name = inline_policy.value.name\n      policy = inline_policy.value.policy\n    }\n  }\n`,
    )
    expect(await of('wildcard', files)).toBe('unknown')
  })

  it('reads all of them for a rule that asks for a `Deny` of HTTP', async () => {
    const files = role(`  assume_role_policy = ${CLOSED}\n`)
    expect(await of('ssl', files)).toBe('violation')
    const denyHttp =
      'jsonencode({ Statement = [{ Effect = "Deny", Action = "*", Resource = "*", Condition = { Bool = { "aws:SecureTransport" = "false" } } }] })'
    const denied = role(`  assume_role_policy = ${CLOSED}\n${inline(denyHttp)}`)
    expect(await of('ssl', denied)).toBe('passed')
  })

  // The policy of an `aws_iam_role_policy` is its own `policy`, as before.
  it('does not read an `aws_iam_role_policy` as a role', async () => {
    const files = {
      'env/main.tf': `resource "aws_iam_role_policy" "p" {\n  role = "r"\n  policy = ${grant('"*"')}\n}\n`,
    }
    expect(await says('wildcard', files, AwsResource.IamRolePolicy)).toBe(
      'violation',
    )
  })
})
