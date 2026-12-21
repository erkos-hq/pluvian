import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { associationsOf } from './associations'
import { evaluate } from './evaluate'
import type { NormalizedResource, NormalizedValue } from '../hcl/model'
import { parseTf } from '../hcl/parse'
import type { Rule } from '../spec/rule'
import { Effect } from '../vocabulary'

/**
 * Whether a resource of another type names a role in one of its attributes. The two
 * rules that ask it, `.denyIfAssociated()` and `.mustHaveAssociated()`, are asked
 * together: what fails the one passes the other, and neither may guess.
 */
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

async function parse(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-assoc-'))
  dirs.push(dir)
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  const parsed = await parseTf(path.join(dir, 'env'), dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  return parsed.value.resources
}

const ruleOf = (
  kind: 'denyIfAssociated' | 'mustHaveAssociated',
  of: string,
  childType: string,
  via: string,
): Rule => ({
  id: kind,
  target: { kind: 'resource', types: [of as never] },
  conditions: [
    { kind, childType: childType as never, via: via as never } as never,
  ],
  effect: Effect.Block,
  message: kind,
})

type Link = 'linked' | 'may be' | 'not linked'
interface Asked {
  readonly of?: string
  readonly child?: string
  readonly via?: string
}

/** What both rules say of each resource of a type, and the details of a finding
 *  that could not be evaluated. */
async function ask(
  files: string | Record<string, string>,
  {
    of = 'aws_iam_role',
    child = 'aws_iam_role_policy',
    via = 'role',
  }: Asked = {},
) {
  const resources = await parse(
    typeof files === 'string' ? { 'env/main.tf': files } : files,
  )
  const nameOf = (f: { resource: string; file: string }): string => {
    const label = / \((.*)\)$/.exec(f.file)?.[1]
    return f.resource.replace(`${of}.`, label ? `${label}:` : '')
  }
  const verdicts = (kind: 'denyIfAssociated' | 'mustHaveAssociated') => {
    const r = evaluate([ruleOf(kind, of, child, via)], resources)
    return {
      failed: r.violations.map(nameOf),
      open: r.couldNotEvaluate.map(nameOf),
      details: r.couldNotEvaluate.map((f) => f.detail ?? ''),
    }
  }
  const deny = verdicts('denyIfAssociated')
  const need = verdicts('mustHaveAssociated')
  expect(need.open).toEqual(deny.open)
  expect(need.details).toEqual(deny.details)
  const links: Record<string, Link> = {}
  for (const name of deny.failed) links[name] = 'linked'
  for (const name of need.failed) {
    expect(deny.failed).not.toContain(name)
    links[name] = 'not linked'
  }
  for (const name of deny.open) links[name] = 'may be'
  return { links, details: [...new Set(deny.details)] }
}

const ROLES = `
resource "aws_iam_role" "a" {}
resource "aws_iam_role" "b" {}
variable "u" {}
variable "list" { type = list(string) }
variable "obj" { type = object({ role = string }) }
data "aws_iam_role" "d" { name = "d" }
locals {
  held = { role = aws_iam_role.a.name }
  all  = [aws_iam_role.a.name]
  one  = aws_iam_role.a.name
  two  = local.one
}
`
/** What the roles `a` and `b` are to a policy with this `role`. */
const ofRole = async (role: string): Promise<string> => {
  const { links } = await ask(
    `${ROLES}resource "aws_iam_role_policy" "p" {\n  role = ${role}\n}\n`,
  )
  return `a ${links.a}, b ${links.b}`
}

describe('an association: a value that names a resource', () => {
  it.each([
    ['aws_iam_role.a.name'],
    ['aws_iam_role.a.id'],
    ['aws_iam_role.a.unique_id'],
    ['local.one'],
    ['local.two'],
    ['aws_iam_role.a[0].name'],
    ['one(aws_iam_role.a[*].name)'],
    ['element([aws_iam_role.a.name], 0)'],
    ['try(aws_iam_role.a.name, null)'],
    ['tostring(aws_iam_role.a.name)'],
    ['[aws_iam_role.a.name][0]'],
    ['(aws_iam_role.a).name'],
    ['"a"'],
  ])('is certain: %s', async (role) => {
    expect(await ofRole(role)).toBe('a linked, b not linked')
  })

  it.each([
    ['var.u ? aws_iam_role.a.name : null'],
    ['(var.u ? aws_iam_role.a.name : null)'],
    ['var.u ? aws_iam_role.a.name : "c"'],
    // It starts with the reference, and is not that one.
    ['aws_iam_role.a.name == "" ? null : aws_iam_role.a.name'],
  ])('is one that there may be: %s', async (role) => {
    expect(await ofRole(role)).toBe('a may be, b not linked')
  })

  it.each([
    ['var.u ? aws_iam_role.a.name : aws_iam_role.b.name'],
    ['aws_iam_role.a.name != "" ? aws_iam_role.a.name : aws_iam_role.b.name'],
    ['(var.u ? aws_iam_role.a : aws_iam_role.b).name'],
    // A text is the name of a role, as it is where it is the whole value.
    ['var.u ? aws_iam_role.a.name : "b"'],
    ['coalesce(var.u ? "a" : "b")'],
  ])('is one of both: %s', async (role) => {
    expect(await ofRole(role)).toBe('a may be, b may be')
  })

  it.each([
    ['aws_iam_instance_profile.p.name'],
    ['aws_iam_role.not_there.name'],
    ['null'],
    ['""'],
    ['"c"'],
  ])('is of neither: %s', async (role) => {
    expect(await ofRole(role)).toBe('a not linked, b not linked')
  })
})

describe('an association: a value that does not say which', () => {
  it.each([
    ['var.u'],
    ['var.list[0]'],
    ['var.obj.role'],
    ['lookup(var.obj, "role")'],
    ['local.held.role'],
    ['local.all[0]'],
    ['module.m.role'],
    ['module.m.roles["x"]'],
    ['data.aws_iam_role.d.name'],
    ['lower(var.u)'],
    ['lower(aws_iam_role.a.name)'],
    ['"${var.u}-role"'],
    ['"${aws_iam_role.a.name}-role"'],
    ['join("-", ["c", "d"])'],
    ['join("", ["c", "d"])'],
    ['"%{ if var.u }a%{ else }b%{ endif }"'],
    ['var.u ? "\\u0061" : "c"'],
    // Another resource says it, in an attribute that is not itself.
    ['aws_iam_role_policy.other.role'],
    ['aws_cloudformation_stack.s.outputs["role"]'],
  ])('is not known, for each resource: %s', async (role) => {
    expect(await ofRole(role)).toBe('a may be, b may be')
  })

  it('is not known for an `each.value` that has no value', async () => {
    const { links } = await ask(`${ROLES}
resource "aws_iam_role_policy" "p" {
  for_each = var.u
  role     = each.value
}`)
    expect(links).toEqual({ a: 'may be', b: 'may be' })
  })

  // It may go over nothing, and then the policy is of no role.
  it.each([
    ['one([for x in var.list : aws_iam_role.a.name])'],
    ['one([for x in aws_iam_role.b : aws_iam_role.a.name])'],
    ['one([for x in [] : aws_iam_role.a.name])'],
    ['one(values({ for x in var.list : x => aws_iam_role.a.name }))'],
  ])('may be that of a `for`: %s', async (role) => {
    expect(await ofRole(role)).toBe('a may be, b not linked')
  })

  // `load_balancer.value` has the form of a resource.
  it.each([['load_balancer.value'], ['load_balancer.value.name']])(
    'is not known for the iterator of a `dynamic` block: %s',
    async (role) => {
      const { links } = await ask(
        `${ROLES}
resource "aws_iam_role_policy" "p" {
  dynamic "load_balancer" {
    for_each = var.list
    content { role = ${role} }
  }
}`,
        { via: 'load_balancer.role' },
      )
      expect(links).toEqual({ a: 'may be', b: 'may be' })
    },
  )

  it('is no question where the link is certain', async () => {
    const { links } = await ask(`${ROLES}
resource "aws_iam_role_policy" "p" { role = aws_iam_role.a.name }
resource "aws_iam_role_policy" "q" { role = var.list[0] }`)
    expect(links).toEqual({ a: 'linked', b: 'may be' })
  })

  it('counts only for the type and the attribute that the rule names', async () => {
    const { links } = await ask(`${ROLES}
resource "aws_iam_role_policy" "p" {
  role   = aws_iam_role.a.name
  policy = var.u
}
resource "aws_iam_role_policy_attachment" "q" { role = var.u }`)
    expect(links).toEqual({ a: 'linked', b: 'not linked' })
  })
})

describe('an association: a list of resources', () => {
  const inRoles = async (roles: string): Promise<string> => {
    const { links } = await ask(
      `${ROLES}resource "aws_iam_policy_attachment" "p" {\n  roles = ${roles}\n}\n`,
      { child: 'aws_iam_policy_attachment', via: 'roles' },
    )
    return `a ${links.a}, b ${links.b}`
  }

  it.each([
    ['[aws_iam_role.a.name]', 'a linked, b not linked'],
    ['["a"]', 'a linked, b not linked'],
    ['[aws_iam_role.a.name, "b"]', 'a linked, b linked'],
    ['["b", aws_iam_role.a.name]', 'a linked, b linked'],
    ['["c", aws_iam_role.a.name]', 'a linked, b not linked'],
    // One of two texts, or of a list of which one entry may be the other role.
    ['[element(["a", "b"], var.u)]', 'a may be, b may be'],
    [
      '[[aws_iam_role.a.name, var.u ? aws_iam_role.a.name : aws_iam_role.b.name][var.u]]',
      'a may be, b may be',
    ],
    [
      'concat([aws_iam_role.a.name], var.u ? [aws_iam_role.b.name] : [])',
      'a linked, b may be',
    ],
    ['[aws_iam_role.a.name, var.u]', 'a linked, b may be'],
    ['local.all', 'a linked, b not linked'],
    ['toset([aws_iam_role.a.name])', 'a linked, b not linked'],
    ['concat([aws_iam_role.a.name], var.list)', 'a linked, b may be'],
    ['var.list', 'a may be, b may be'],
    ['[]', 'a not linked, b not linked'],
  ])('%s: %s', async (roles, links) => {
    expect(await inRoles(roles)).toBe(links)
  })
})

describe('an association: another attribute of a resource', () => {
  const BUCKETS = `
resource "aws_s3_bucket" "a" {}
resource "aws_s3_bucket" "b" {}
`
  const ofBucket = (bucket: string) =>
    ask(
      `${BUCKETS}resource "aws_s3_bucket_versioning" "v" {\n  bucket = ${bucket}\n}\n`,
      { of: 'aws_s3_bucket', child: 'aws_s3_bucket_versioning', via: 'bucket' },
    )

  // `bucket` is the name of the bucket, and no other one can have it.
  it.each([
    ['aws_s3_bucket.a.bucket'],
    ['aws_s3_bucket.a[0].bucket'],
    ['try(aws_s3_bucket.a.bucket, null)'],
  ])('of the type that the rule is about, is that one: %s', async (bucket) => {
    const { links } = await ofBucket(bucket)
    expect(links).toEqual({ a: 'linked', b: 'not linked' })
  })

  // A replica has the name of its source there, and not its own.
  it('of a resource that names one of its own type, is not known', async () => {
    const { links } = await ask(
      `resource "aws_db_instance" "source" {}
resource "aws_db_instance" "a" { replicate_source_db = aws_db_instance.source.identifier }
resource "aws_db_instance" "b" { replicate_source_db = aws_db_instance.a.replicate_source_db }`,
      {
        of: 'aws_db_instance',
        child: 'aws_db_instance',
        via: 'replicate_source_db',
      },
    )
    expect(links).toEqual({ source: 'linked', a: 'may be', b: 'may be' })
  })

  it('may be only that one in a list of them', async () => {
    const { links } = await ofBucket(
      'element(aws_s3_bucket.a[*].bucket, count.index)',
    )
    expect(links).toEqual({ a: 'may be', b: 'not linked' })
  })

  it.each([
    ['aws_s3_bucket_acl.x.bucket'],
    ['aws_s3_object.x.bucket'],
    ['one(aws_s3_object.x[*].bucket)'],
    ['var.x ? aws_s3_object.x.bucket : null'],
    ['var.x ? aws_s3_bucket.a.bucket : aws_s3_object.x.bucket'],
    ['var.x ? aws_s3_bucket.a.id : random_pet.x.id'],
  ])('of another type, is not known: %s', async (bucket) => {
    const { links } = await ofBucket(bucket)
    expect(links).toEqual({ a: 'may be', b: 'may be' })
  })

  // It can name another one: the bucket that the logs of `a` go to.
  it.each([
    ['aws_s3_bucket.a.logging[0].target_bucket'],
    ['aws_s3_bucket.a.tags["peer"]'],
    ['aws_s3_bucket.a.tags.bucket'],
    ['aws_s3_bucket.a.tags_all["bucket"]'],
    [
      'aws_s3_bucket.a.replication_configuration[0].rules[0].destination[0].bucket',
    ],
    ['one([for l in aws_s3_bucket.a.logging : l.bucket])'],
    ['coalesce(aws_s3_bucket.a.tags.peer, aws_s3_bucket.a.bucket)'],
  ])('that is not its name, is not known: %s', async (bucket) => {
    const { links } = await ofBucket(bucket)
    expect(links).toEqual({ a: 'may be', b: 'may be' })
  })

  // One attribute of a resource is of that one, whatever the other one calls it.
  it.each([
    ['aws_sqs_queue', 'aws_sqs_queue_policy', 'queue_url', 'url'],
    ['aws_s3_bucket', 'aws_lb', 'access_logs.bucket', 'bucket'],
    [
      'aws_rds_cluster',
      'aws_secretsmanager_secret_rotation',
      'secret_id',
      'master_user_secret[0].secret_arn',
    ],
    [
      'aws_cloudwatch_log_metric_filter',
      'aws_cloudwatch_metric_alarm',
      'metric_name',
      'metric_transformation[0].name',
    ],
    [
      'aws_appautoscaling_target',
      'aws_appautoscaling_policy',
      'resource_id',
      'resource_id',
    ],
    [
      'google_service_networking_connection',
      'google_service_account_key',
      'peering',
      'peering',
    ],
    ['aws_s3_bucket', 'aws_cloudtrail', 's3_bucket_name', 'bucket'],
    [
      'aws_s3_bucket',
      'aws_cloudfront_distribution',
      'origin.domain_name',
      'bucket_regional_domain_name',
    ],
    ['aws_lb', 'aws_cloudfront_distribution', 'origin.domain_name', 'dns_name'],
    [
      'azurerm_storage_account',
      'azurerm_linux_virtual_machine',
      'boot_diagnostics.storage_account_uri',
      'primary_blob_endpoint',
    ],
    [
      'google_service_account',
      'google_service_account_key',
      'service_account_id',
      'email',
    ],
    [
      'aws_lambda_function',
      'aws_cloudwatch_event_target',
      'arn',
      'qualified_arn',
    ],
    [
      'aws_ecr_repository',
      'aws_ecr_lifecycle_policy',
      'repository',
      'repository_url',
    ],
  ])('is an %s for a %s with a %s: %s', async (of, child, via, attribute) => {
    const [name, block] = via.split('.').reverse()
    const line = `${name} = ${of}.a.${attribute}`
    const { links } = await ask(
      `resource "${of}" "a" {}
resource "${of}" "b" {}
resource "${child}" "c" {
  ${block ? `${block} {\n    ${line}\n  }` : line}
}`,
      { of, child, via },
    )
    expect(links).toEqual({ a: 'linked', b: 'not linked' })
  })

  it.each([
    ['aws_db_instance', 'replicate_source_db'],
    ['aws_db_instance', 'replicas[0]'],
    ['google_storage_bucket', 'labels["app"]'],
    ['google_sql_database_instance', 'master_instance_name'],
    ['aws_organizations_organizational_unit', 'parent_id'],
    ['aws_rds_cluster', 'replication_source_identifier'],
    ['aws_s3_bucket_logging', 'target_bucket'],
    ['aws_vpc', 'peer_vpc_id'],
  ])('is not known if a %s names another one in it: %s', async (of, name) => {
    const { links } = await ask(
      `resource "${of}" "a" {}
resource "${of}" "b" {}
resource "aws_iam_role_policy" "p" { role = ${of}.a.${name} }`,
      { of },
    )
    expect(links).toEqual({ a: 'may be', b: 'may be' })
  })

  it('of one of two types, is not known for either', async () => {
    const { links } = await ofBucket(
      'var.x ? aws_s3_bucket.a.bucket : aws_s3_bucket_acl.x.bucket',
    )
    expect(links).toEqual({ a: 'may be', b: 'may be' })
  })
})

describe('an association: a resource of another type', () => {
  const ofBucket = async (bucket: string): Promise<string> => {
    const { links } = await ask(
      `resource "aws_s3_bucket" "a" {}
resource "aws_s3_bucket_versioning" "v" { bucket = ${bucket} }`,
      { of: 'aws_s3_bucket', child: 'aws_s3_bucket_versioning', via: 'bucket' },
    )
    return links.a!
  }

  // The `id` of a policy of a bucket is the name of the bucket, and a name can be
  // made by a resource that is there for that.
  it.each([
    ['aws_s3_bucket_policy.a.id'],
    ['one(aws_s3_bucket_policy.a[*].id)'],
    ['var.u ? aws_s3_bucket_policy.a.id : null'],
    ['random_pet.a.id'],
    ['terraform_data.a.id'],
  ])('can have its name: %s', async (bucket) => {
    expect(await ofBucket(bucket)).toBe('may be')
  })

  it.each([
    ['aws_iam_role.a.id'],
    ['aws_s3_bucketeer.a.id'],
    ['aws_lb.a.dns_name'],
    ['aws_lambda_function.a.qualified_arn'],
  ])('is that one, and not this: %s', async (bucket) => {
    expect(await ofBucket(bucket)).toBe('not linked')
  })

  // A web ACL can be for a load balancer or for a stage.
  it('says nothing of the first where the second is protected', async () => {
    const { links } = await ask(
      `resource "aws_lb" "a" {}
resource "aws_api_gateway_stage" "s" {}
resource "aws_wafv2_web_acl_association" "w" {
  resource_arn = aws_api_gateway_stage.s.arn
}`,
      {
        of: 'aws_lb',
        child: 'aws_wafv2_web_acl_association',
        via: 'resource_arn',
      },
    )
    expect(links).toEqual({ a: 'not linked' })
  })
})

describe('an association: what the call of a module gives', () => {
  const POLICY = 'resource "aws_iam_role_policy" "p" { role = var.role }\n'

  it('names a resource of the caller, and not the one of the module', async () => {
    const { links } = await ask({
      'env/main.tf': `
resource "aws_iam_role" "a" {}
resource "aws_iam_role" "b" {}
module "m" {
  source = "../m"
  role   = aws_iam_role.a.name
}`,
      'm/main.tf': `variable "role" {}
resource "aws_iam_role" "c" {}
${POLICY}`,
    })
    expect(links).toEqual({ a: 'may be', b: 'not linked', 'm:c': 'not linked' })
  })

  // The names of the module and of its caller are not the same resources.
  it('does not say which, where the module has one of that name too', async () => {
    const { links } = await ask({
      'env/main.tf': `
resource "aws_iam_role" "a" {}
module "m" {
  source = "../m"
  role   = aws_iam_role.a.name
}`,
      'm/main.tf': `variable "role" {}
resource "aws_iam_role" "a" {}
${POLICY}`,
    })
    expect(links).toEqual({ a: 'may be', 'm:a': 'may be' })
  })

  it('can come from the caller of the caller', async () => {
    const { links } = await ask({
      'env/main.tf': `
resource "aws_iam_role" "a" {}
module "m" {
  source = "../m"
  role   = aws_iam_role.a.name
}`,
      'm/main.tf': `variable "role" {}
module "n" {
  source = "../n"
  role   = var.role
}`,
      'n/main.tf': `variable "role" {}\n${POLICY}`,
    })
    expect(links).toEqual({ a: 'may be' })
  })

  it('leaves what the module writes itself certain', async () => {
    const { links } = await ask({
      'env/main.tf': `
resource "aws_iam_role" "a" {}
module "m" {
  source = "../m"
  role   = aws_iam_role.a.name
}`,
      'm/main.tf': `variable "role" {}
resource "aws_iam_role" "a" {}
resource "aws_iam_role_policy" "p" { role = aws_iam_role.a.name }
`,
    })
    expect(links).toEqual({ a: 'not linked', 'm:a': 'linked' })
  })
})

describe('an association: what a module names', () => {
  it('is a resource of its own, and not that of another module', async () => {
    const { links } = await ask({
      'env/main.tf': `
resource "aws_iam_role" "a" {}
resource "aws_iam_role" "b" {}
module "m" { source = "../m" }`,
      'm/main.tf': `variable "u" {}
resource "aws_iam_role" "c" {}
resource "aws_iam_role_policy" "p" { role = aws_iam_role.a.name }
resource "aws_iam_role_policy" "q" { role = var.u ? aws_iam_role.b.name : null }
`,
    })
    expect(links).toEqual({
      a: 'not linked',
      b: 'not linked',
      'm:c': 'not linked',
    })
  })

  // A label is only unique in one module.
  it('by a text can be that of another one', async () => {
    const { links } = await ask({
      'env/main.tf': `
resource "aws_iam_role" "a" {}
resource "aws_iam_role" "b" {}
module "m" { source = "../m" }`,
      'm/main.tf': `variable "u" {}
resource "aws_iam_role" "a" {}
resource "aws_iam_role_policy" "p" { role = "a" }
resource "aws_iam_role_policy" "q" { role = var.u ? "b" : null }
`,
    })
    expect(links).toEqual({ a: 'may be', b: 'may be', 'm:a': 'linked' })
  })
})

const resource = (
  address: string,
  values: Partial<NormalizedResource> = {},
): NormalizedResource => ({
  type: address.split('.')[0] as never,
  name: address.split('.')[1]!,
  file: 'main.tf',
  line: 1,
  ingress: [],
  tags: { kind: 'resolved', keys: [] },
  attributes: {},
  ...values,
})
const unknown = (expr: string): NormalizedValue => ({
  kind: 'unresolved',
  expr,
})

describe('an association: which values it is asked of', () => {
  const a = resource('aws_iam_role.a')
  const kindOf = (
    child: Partial<NormalizedResource>,
    type = 'aws_iam_role_policy',
    via = 'role',
  ) =>
    associationsOf([a, resource('aws_iam_role_policy.p', child)]).linkTo(
      a,
      type,
      via,
    ).kind

  it('is each value that two blocks give one attribute', () => {
    const attributes = { role: unknown('${null}') }
    const items = [unknown('${aws_iam_role.a.name}')]
    expect(kindOf({ attributes })).toBe('none')
    expect(
      kindOf({ attributes, lists: { role: { kind: 'resolved', items } } }),
    ).toBe('certain')
    const nothing = [unknown('${null}')]
    expect(
      kindOf({
        attributes: { role: items[0]! },
        lists: { role: { kind: 'resolved', items: nothing } },
      }),
    ).toBe('certain')
  })

  it('is any role for a list that is not known', () => {
    const list = { kind: 'unresolved', expr: '' } as const
    expect(kindOf({ lists: { role: list } })).toBe('possible')
  })

  it('is told apart by the type and by the attribute', () => {
    const all = associationsOf([
      a,
      resource('aws_iam_role_policy.p', {
        attributes: { role: unknown('${aws_iam_role.a.name}') },
      }),
    ])
    const to = (type: string, via: string) => all.linkTo(a, type, via).kind
    expect(to('aws_iam_role_policy', 'role')).toBe('certain')
    expect(to('aws_iam_role_policy', 'policy')).toBe('none')
    expect(to('aws_iam_role_policy_attachment', 'role')).toBe('none')
  })

  // Such a text could be read as the label in another module.
  it('is not a text with a NUL', () => {
    const role = { kind: 'literal', value: 'm\0(m)\0a' } as const
    const inModule = resource('aws_iam_role.a', { file: 'm/main.tf (m)' })
    const child = resource('aws_iam_role_policy.p', { attributes: { role } })
    expect(
      associationsOf([inModule, child]).linkTo(
        inModule,
        'aws_iam_role_policy',
        'role',
      ).kind,
    ).toBe('none')
  })
})

describe('an association: one rule on two types', () => {
  it('is answered for each of them', async () => {
    const resources = await parse({
      'env/main.tf': `resource "aws_s3_bucket" "a" {}
resource "aws_s3_bucket" "b" {}
resource "aws_s3_access_point" "x" {}
resource "aws_s3_bucket_versioning" "v" { bucket = aws_s3_bucket.a.bucket }`,
    })
    const all = associationsOf(resources)
    const kindOf = (name: string) =>
      all.linkTo(
        resources.find((r) => r.name === name)!,
        'aws_s3_bucket_versioning',
        'bucket',
      ).kind
    expect(['a', 'x', 'b'].map(kindOf)).toEqual(['certain', 'possible', 'none'])
  })
})

describe('an association: a role with an `inline_policy` of its own', () => {
  const role = (block: string, policy: string) =>
    `variable "u" {}
resource "aws_iam_role" "a" {
  dynamic "inline_policy" {
    for_each = ${block}
    content {
      name   = "x"
      policy = "{}"
    }
  }
}
resource "aws_iam_role_policy" "p" { role = ${policy} }`

  it('that may not be there, is linked by a resource that names it', async () => {
    const { links } = await ask(role('var.u', 'aws_iam_role.a.name'))
    expect(links).toEqual({ a: 'linked' })
  })

  // Its own block is what the finding is about, and not a policy elsewhere.
  it('that may not be there, says that before a value that is not known', async () => {
    const resources = await parse({ 'env/main.tf': role('var.u', 'var.u') })
    const rule = ruleOf(
      'denyIfAssociated',
      'aws_iam_role',
      'aws_iam_role_policy',
      'role',
    )
    const [finding] = evaluate([rule], resources).couldNotEvaluate
    expect(finding?.reason).toMatch(/^cannot tell whether an inline_policy/)
  })
})

describe('an association: many of them', () => {
  const N = 20_000
  const made = (
    type: string,
    values: (string | undefined)[],
  ): NormalizedResource[] =>
    values.map((expr, i) =>
      resource(`${type}.r${i}`, {
        attributes: Object.fromEntries(expr ? [['role', unknown(expr)]] : []),
      }),
    )
  const roles = made('aws_iam_role', Array.from({ length: N }))
  /** The kinds of the links to all roles, and how long it took. */
  const time = (value: (i: number) => string) => {
    const policies = Array.from({ length: N }, (_, i) => value(i))
    const start = performance.now()
    const all = associationsOf([
      ...roles,
      ...made('aws_iam_role_policy', policies),
    ])
    const kinds = new Set(
      roles.map((r) => all.linkTo(r, 'aws_iam_role_policy', 'role').kind),
    )
    return { kinds: [...kinds], ms: performance.now() - start }
  }

  // Each of these takes a minute if every resource goes through every value.
  it.each<[string, (i: number) => string, string]>([
    ['a plain one each', (i) => `\${aws_iam_role.r${i}.name}`, 'certain'],
    ['a variable each', (i) => `\${var.u${i}}`, 'possible'],
    ['one of another type each', (i) => `\${aws_x.y${i}.role}`, 'possible'],
    ['one of its own type each', (i) => `\${aws_x${i}_y.z.role}`, 'possible'],
    [
      'one long text',
      () => `\${max(var.u, "${'x'.repeat(30_000)}")}`,
      'possible',
    ],
  ])('%s', (_, value, kind) => {
    const { kinds, ms } = time(value)
    expect(kinds).toEqual([kind])
    expect(ms).toBeLessThan(3_000)
  })
})

describe('an association: many texts', () => {
  // Each one in each instance of the module would be millions.
  it.each([
    [
      'in an expression',
      (texts: string[]) => unknown(`\${one(${JSON.stringify(texts)})}`),
    ],
    ['in a list', (texts: string[]) => texts],
    [
      'as references',
      (texts: string[]) =>
        unknown(
          `\${[${texts.slice(0, 3_000).map((t) => `aws_x.${t}.id`)}][var.u]}`,
        ),
    ],
  ])('that are the name of nothing are not kept: %s', (_, valueOf) => {
    const texts = Array.from({ length: 5_000 }, (_, i) => `t${i}`)
    const value = valueOf(texts)
    const values = Array.isArray(value)
      ? {
          lists: {
            role: {
              kind: 'resolved' as const,
              items: value.map((v) => ({ kind: 'literal' as const, value: v })),
            },
          },
        }
      : { attributes: { role: value } }
    const policies = Array.from({ length: 1_000 }, (_, i) =>
      resource('aws_iam_role_policy.p', {
        ...values,
        file: `m/main.tf (m[${i}])`,
      }),
    )
    const role = resource('aws_iam_role.a')
    const start = performance.now()
    const link = associationsOf([role, ...policies]).linkTo(
      role,
      'aws_iam_role_policy',
      'role',
    )
    expect(link.kind).toBe('none')
    expect(performance.now() - start).toBeLessThan(1_500)
  })
})

describe('an association: names with letters of any language', () => {
  it('reads the whole name', async () => {
    const { links } = await ask(`
resource "aws_iam_role" "r" {}
resource "aws_iam_role" "réseau" {}
resource "aws_iam_role_policy" "p" { role = aws_iam_role.réseau.name }`)
    expect(links).toEqual({ r: 'not linked', réseau: 'linked' })
  })
})

describe('an association that is a violation', () => {
  it('says which one is missing', async () => {
    const resources = await parse({
      'env/main.tf': 'resource "aws_iam_role" "a" {}',
    })
    const rule = ruleOf(
      'mustHaveAssociated',
      'aws_iam_role',
      'aws_iam_role_policy',
      'role',
    )
    expect(evaluate([rule], resources).violations.map((v) => v.detail)).toEqual(
      ['no associated aws_iam_role_policy (referencing this via role)'],
    )
  })

  it('is said to be by a reference where it is by a label too', async () => {
    const resources = await parse({
      'env/main.tf': `resource "aws_iam_role" "a" {}
resource "aws_iam_role_policy" "p" { role = "a" }
resource "aws_iam_role_policy" "q" { role = aws_iam_role.a.name }`,
    })
    const role = resources.find((r) => r.type === 'aws_iam_role')!
    expect(
      associationsOf(resources).linkTo(role, 'aws_iam_role_policy', 'role'),
    ).toEqual({ kind: 'certain', by: 'reference' })
  })

  it.each([
    ['aws_iam_role.a.name', '(referencing this via role)'],
    ['"a"', '(referencing this via role by literal name)'],
  ])('says how %s names the resource', async (role, how) => {
    const resources = await parse({
      'env/main.tf': `resource "aws_iam_role" "a" {}
resource "aws_iam_role_policy" "p" { role = ${role} }`,
    })
    const rule = ruleOf(
      'denyIfAssociated',
      'aws_iam_role',
      'aws_iam_role_policy',
      'role',
    )
    expect(evaluate([rule], resources).violations.map((v) => v.detail)).toEqual(
      [
        `has an associated aws_iam_role_policy ${how} — use a managed policy instead`,
      ],
    )
  })
})

describe('an association that could not be evaluated', () => {
  it('names the value that is missing', async () => {
    const { details } = await ask(`${ROLES}
resource "aws_iam_role_policy" "p" { role = var.u }`)
    expect(details).toEqual([
      'role of aws_iam_role_policy.p: var.u has no value in the project',
    ])
  })

  it('names those of an expression', async () => {
    const { details } = await ask(`${ROLES}
resource "aws_iam_role_policy" "p" { role = var.u ? aws_iam_role.a.name : null }`)
    expect(details).toEqual([
      'role of aws_iam_role_policy.p: an expression that pluvian does not work out, with var.u and aws_iam_role.a',
    ])
  })

  // The policy may name `b` by its label.
  it('names it for each one that the value may be', async () => {
    const { links, details } = await ask(`${ROLES}
resource "aws_iam_role_policy" "p" { role = var.u ? aws_iam_role.a.name : "b" }`)
    expect(links).toEqual({ a: 'may be', b: 'may be' })
    expect(details).toHaveLength(1)
    expect(details[0]).toMatch(/^role of aws_iam_role_policy\.p: /)
  })

  // One names it by a reference, and the other by its label.
  it('names each one that may name it', async () => {
    const { details } = await ask(`${ROLES}
resource "aws_iam_role_policy" "p" { role = var.u ? aws_iam_role.a.name : null }
resource "aws_iam_role_policy" "q" { role = var.u ? "a" : null }`)
    expect(details).toHaveLength(1)
    expect(details[0]).toContain('aws_iam_role_policy.p')
    expect(details[0]).toContain('aws_iam_role_policy.q')
  })

  // The most certain one first: `p` may name `a`, another module has a policy for a
  // role with that label, and the role of `q` is not known.
  it('has the reason that says the most', async () => {
    const reasonFor = async (policies: string) => {
      const resources = await parse({
        'env/main.tf': `${ROLES}module "m" { source = "../m" }\n${policies}`,
        'm/main.tf': 'resource "aws_iam_role_policy" "p" { role = "a" }',
      })
      const role = resources.find((r) => r.name === 'a')!
      const link = associationsOf(resources).linkTo(
        role,
        'aws_iam_role_policy',
        'role',
      )
      return link.kind === 'possible' ? link.reason : link
    }
    const p =
      'resource "aws_iam_role_policy" "p" { role = var.u ? "a" : null }\n'
    const q = 'resource "aws_iam_role_policy" "q" { role = var.u }\n'
    expect(await reasonFor(p + q)).toBe(
      'a resource of type aws_iam_role_policy may name this one in its role, in a value that pluvian does not work out',
    )
    expect(await reasonFor(q)).toBe(
      'literal-name association via role is matched only by aws_iam_role_policy in another module instance or root — cannot tell whether it names this resource',
    )
  })

  it('says that a value is not known', async () => {
    const resources = await parse({
      'env/main.tf': `${ROLES}resource "aws_iam_role_policy" "p" { role = var.u }`,
    })
    const link = associationsOf(resources).linkTo(
      resources.find((r) => r.name === 'a')!,
      'aws_iam_role_policy',
      'role',
    )
    expect(link).toMatchObject({
      reason:
        'the role of a resource of type aws_iam_role_policy is not known — cannot tell whether it names this one',
    })
  })

  it('names the first five of those that may be the same one', async () => {
    const policies = Array.from(
      { length: 8 },
      (_, i) =>
        `resource "aws_iam_role_policy" "p${i}" {\n  role = var.u ? aws_iam_role.a.name : null\n}\n`,
    )
    const { details } = await ask(ROLES + policies.join(''))
    expect(details[0]?.match(/aws_iam_role_policy\.p\d/g)).toHaveLength(5)
    expect(details[0]).toMatch(/; and more$/)
  })

  it('names the first five of many, each once', async () => {
    const policies = Array.from(
      { length: 8 },
      (_, i) =>
        `resource "aws_iam_role_policy" "p${i}" {\n  count = 2\n  role = var.u\n}\n`,
    )
    const { details } = await ask(ROLES + policies.join(''))
    expect(details).toHaveLength(1)
    const [detail = ''] = details
    expect(detail.match(/aws_iam_role_policy\.p\d/g)).toEqual(
      [0, 1, 2, 3, 4].map((i) => `aws_iam_role_policy.p${i}`),
    )
    expect(detail).toMatch(/; and more$/)
  })
})
