import { parse as hcl2json } from '@cdktf/hcl2json'
import { describe, expect, it } from 'vitest'
import {
  buildScope,
  normalizeOutputs,
  type Hcl2JsonRoot,
} from '../hcl/normalize'
import { withPlainReferences } from '../hcl/references'
import { ROOT_SCOPE } from '../hcl/unwritten'
import { rule, type Rule } from '../spec/rule'
import { evaluate } from './evaluate'

const secretRule = (...attributes: string[]): Rule => {
  const made = rule()
    .allResources()
    .denyInsensitiveSecretOutput(...attributes)
    .message('secret outputs must set sensitive = true')
    .validate(0)
  if (!made.ok) throw new Error(JSON.stringify(made.error))
  return made.value
}
const SECRETS = secretRule(
  'aws_db_instance.password',
  'data.aws_secretsmanager_secret_version.secret_string',
)

/** What the rule says of each output of a root, by its name. */
async function saidOf(
  text: string,
  by = SECRETS,
): Promise<Record<string, string>> {
  const parsed = withPlainReferences(
    (await hcl2json('main.tf', text)) as Hcl2JsonRoot,
  )
  const scope = buildScope([parsed]).set(ROOT_SCOPE, true)
  const outputs = normalizeOutputs(parsed, 'main.tf', text, scope)
  const { violations, couldNotEvaluate, passed } = evaluate([by], [], outputs)
  expect(passed + violations.length + couldNotEvaluate.length).toBe(
    outputs.length,
  )
  const name = (f: { resource: string }) => f.resource.replace('output.', '')
  return Object.fromEntries([
    ...outputs.map((o) => [o.name, 'passes']),
    ...violations.map((v) => [name(v), `violation: ${v.detail}`]),
    ...couldNotEvaluate.map((c) => [name(c), `not known: ${c.reason}`]),
  ]) as Record<string, string>
}

/** The resources that the outputs name: one alone, and one with a `count`. */
const DECLARED = `
resource "aws_db_instance" "d" {}
resource "aws_db_instance" "c" { count = 2 }
locals { passwords = [aws_db_instance.d.password] }
`

const one = async (value: string, more = ''): Promise<string | undefined> =>
  (await saidOf(`${DECLARED}output "o" {\n  value = ${value}\n${more}}\n`)).o

const PLAIN =
  'violation: output references a secret attribute without sensitive = true: '
const UNMARKED =
  'violation: output shows a secret attribute, whose mark nonsensitive() takes away: '
const PART =
  'not known: output value contains a secret reference in a compound expression — cannot prove it is safe: '
const WHOLE =
  'not known: output value contains a whole resource, with its secret attribute — cannot prove it is safe: '
const DB = 'aws_db_instance.password'

describe('denyInsensitiveSecretOutput: a secret in a larger value', () => {
  it.each([
    'aws_db_instance.c[0].password',
    'aws_db_instance.c[*].password',
    'aws_db_instance.c.*.password',
    '(aws_db_instance.d.password)',
    'resource.aws_db_instance.d.password',
    // A resource without instances has its attributes in brackets too.
    'aws_db_instance.d["password"]',
  ])('is a violation, as the attribute itself is: %s', async (value) => {
    expect(await one(value)).toBe(PLAIN + DB)
  })

  it.each([
    'nonsensitive(aws_db_instance.d.password)',
    'nonsensitive(aws_db_instance.c[*].password)',
  ])('is a violation of its own kind: %s', async (value) => {
    expect(await one(value)).toBe(UNMARKED + DB)
  })

  it.each([
    'try(aws_db_instance.c[0].password, "")',
    'one(aws_db_instance.c[*].password)',
    'var.v ? aws_db_instance.d.password : null',
    'length(aws_db_instance.d.password)',
    'sha256(aws_db_instance.d.password)',
    '[aws_db_instance.d.password]',
    '{ p = aws_db_instance.d.password }',
    '"p: ${aws_db_instance.d.password}"',
    '[for d in aws_db_instance.c : d.password]',
    'concat([aws_db_instance.d.password], ["x"])',
    'toset([aws_db_instance.d.password])',
    // The engine works out what these give, and has the text in a list.
    'concat(["${aws_db_instance.d.password}"], [])',
    'tolist(local.passwords)',
  ])('is not known: %s', async (value) => {
    expect(await one(value)).toBe(PART + DB)
  })

  it.each([
    'aws_db_instance.d',
    'aws_db_instance.c[0]',
    'aws_db_instance.c',
    '{ db = aws_db_instance.d }',
    'values({ db = aws_db_instance.d })',
    // Beside an attribute with no name.
    'zipmap([""], [aws_db_instance.d])[""]',
  ])('is not known in the whole of its resource: %s', async (value) => {
    expect(await one(value)).toBe(WHOLE + DB)
  })

  it('says each secret, and first those that are named', async () => {
    const S = 'data.aws_secretsmanager_secret_version.s.secret_string'
    const secret = 'data.aws_secretsmanager_secret_version.secret_string'
    expect(await one(`[aws_db_instance.d.password, ${S}]`)).toBe(
      `${PART}${DB}, ${secret}`,
    )
    expect(await one(`[aws_db_instance.d, ${S}]`)).toBe(PART + secret)
  })

  it.each([
    'aws_db_instance.d.endpoint',
    'aws_db_instance.c[*].endpoint',
    'length(aws_db_instance.c) > 0 ? aws_db_instance.c[0].endpoint : null',
    '{ for i, d in aws_db_instance.c : i => d.endpoint }',
    'issensitive(aws_db_instance.d.password)',
    '"see $${aws_db_instance.d.password}"',
    'concat([aws_db_instance.d.endpoint], ["x"])',
  ])('passes where no secret is shown: %s', async (value) => {
    expect(await one(value)).toBe('passes')
  })

  it.each([
    'aws_db_instance.c[0].password',
    'nonsensitive(aws_db_instance.d.password)',
    'try(aws_db_instance.d.password, "")',
    'aws_db_instance.d',
  ])('passes in an output that is sensitive: %s', async (value) => {
    expect(await one(value, '  sensitive = true\n')).toBe('passes')
    expect(await one(value, '  sensitive = var.v\n')).toMatch(
      /^not known: sensitive flag/,
    )
  })

  it('is found through the locals that a larger value names', async () => {
    const said = await saidOf(`
locals {
  pw  = aws_db_instance.d.password
  all = { p = local.pw, e = aws_db_instance.d.endpoint }
}
output "a" { value = "p: \${local.pw}" }
output "b" { value = local.all.p }
output "c" { value = local.all.e }
output "d" { value = local.all }
output "e" { value = nonsensitive(local.pw) }
`)
    expect(said).toEqual({
      a: PART + DB,
      b: PLAIN + DB,
      c: 'passes',
      d: PART + DB,
      e: UNMARKED + DB,
    })
  })

  it('is in an instance that a key picks out of a resource with a for_each', async () => {
    const said = await saidOf(`
resource "aws_db_instance" "f" { for_each = var.names }
resource "aws_db_instance" "d" {}
data "aws_secretsmanager_secret_version" "s" { for_each = var.names }
locals {
  f = aws_db_instance.f
  d = aws_db_instance.d
  s = data.aws_secretsmanager_secret_version.s
}
output "an_instance" { value = local.f.a }
output "its_password" { value = local.f.a.password }
output "its_host" { value = local.f.a.endpoint }
output "an_attribute" { value = local.d.a }
output "a_secret" { value = [local.s.a] }
`)
    expect(said).toEqual({
      an_instance: WHOLE + DB,
      its_password: PLAIN + DB,
      its_host: 'passes',
      an_attribute: 'passes',
      a_secret: `${WHOLE}data.aws_secretsmanager_secret_version.secret_string`,
    })
  })

  it('is a field of a variable too, if a rule names that', async () => {
    const text = `
variable "db" { default = { password = "" } }
variable "other" {}
output "a" { value = var.db.password }
output "b" { value = var.db }
output "c" { value = var.other.password }
`
    expect(await saidOf(text, secretRule('var.password'))).toEqual({
      a: `${PLAIN}var.password`,
      b: 'passes',
      c: `${PLAIN}var.password`,
    })
  })
})
