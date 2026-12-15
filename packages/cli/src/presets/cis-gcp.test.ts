import { afterEach, describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { evaluate } from '../engine/evaluate'
import { parseTf } from '../hcl/parse'
import type { Rule } from '../spec/rule'
import { cisGcp } from './cis-gcp'

/**
 * CIS GCP §1.1 and §1.3, as the preset ships them: no access for everyone, and
 * no primitive role. Terraform writes one grant in several ways, and the four
 * rules are on the `_iam_member` one: a list of members (`_iam_binding`), a
 * whole policy (`_iam_policy`), and, for a bucket, its access control lists.
 */

const iamRules = (): Rule[] => {
  const found = cisGcp
    .map((b, i) => b.validate(i))
    .flatMap((r) => (r.ok ? [r.value] : []))
    .filter((r) => r.conditions.some((c) => c.kind === 'denyValue'))
    .filter((r) => /^IAM /.test(r.message))
  if (found.length !== 4) throw new Error(`${found.length} IAM rules, not 4`)
  return found
}

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true })
})

/** What the four rules say of these files, or of one `main.tf`. */
const judge = (files: string | Record<string, string>) =>
  judgeBy(iamRules(), files)

async function judgeBy(rules: Rule[], files: string | Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-cis-gcp-'))
  made.push(dir)
  const all = typeof files === 'string' ? { 'main.tf': files } : files
  for (const [file, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  const parsed = await parseTf(dir, dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  const r = evaluate(rules, parsed.value.resources)
  return {
    violations: r.violations.map((v) => `${v.resource}: ${v.detail}`),
    couldNotEvaluate: r.couldNotEvaluate.map(
      (c) => `${c.resource}: ${c.reason}`,
    ),
    passed: r.passed,
  }
}

const passes = (passed: number) => ({
  violations: [],
  couldNotEvaluate: [],
  passed,
})

describe('cisGcp IAM rules on a member', () => {
  it('flags a bucket open to everyone', async () => {
    const r = await judge(`
      resource "google_storage_bucket_iam_member" "site" {
        bucket = "site"
        role   = "roles/storage.objectViewer"
        member = "allUsers"
      }`)
    expect(r).toEqual({
      violations: [
        'google_storage_bucket_iam_member.site: member is "allUsers"',
      ],
      couldNotEvaluate: [],
      passed: 3,
    })
  })
})

describe('cisGcp IAM rules on a binding', () => {
  it('flags a bucket open to everyone', async () => {
    const r = await judge(`
      resource "google_storage_bucket_iam_binding" "site" {
        bucket  = "site"
        role    = "roles/storage.objectViewer"
        members = ["user:ana@example.com", "allUsers"]
      }
      resource "google_storage_bucket_iam_binding" "signed_in" {
        bucket  = "site"
        role    = "roles/storage.objectViewer"
        members = ["allAuthenticatedUsers"]
      }`)
    expect(r).toEqual({
      violations: [
        'google_storage_bucket_iam_binding.site: member includes "allUsers"',
        'google_storage_bucket_iam_binding.signed_in: member includes "allAuthenticatedUsers"',
      ],
      couldNotEvaluate: [],
      passed: 6,
    })
  })

  it('flags a primitive role on a project', async () => {
    const r = await judge(`
      resource "google_project_iam_binding" "owners" {
        project = "app"
        role    = "roles/owner"
        members = ["user:ana@example.com"]
      }
      resource "google_project_iam_binding" "editors" {
        project = "app"
        role    = "roles/editor"
        members = ["group:dev@example.com"]
      }`)
    expect(r).toEqual({
      violations: [
        'google_project_iam_binding.owners: role includes "roles/owner"',
        'google_project_iam_binding.editors: role includes "roles/editor"',
      ],
      couldNotEvaluate: [],
      passed: 6,
    })
  })

  it('passes known members with a narrow role', async () => {
    const r = await judge(`
      resource "google_service_account" "app" {
        account_id = "app"
      }
      resource "google_storage_bucket_iam_binding" "readers" {
        bucket  = "data"
        role    = "roles/storage.objectViewer"
        members = [
          "group:readers@example.com",
          "serviceAccount:\${google_service_account.app.email}",
          google_service_account.app.member,
        ]
      }
      resource "google_project_iam_binding" "viewers" {
        project = "app"
        role    = "roles/viewer"
        members = []
      }`)
    expect(r).toEqual(passes(8))
  })

  it('reads the members a variable, a local or a for_each gives', async () => {
    const r = await judge(`
      variable "readers" {
        default = ["allUsers"]
      }
      locals {
        everyone = concat(["user:ana@example.com"], var.readers)
        access   = { "roles/owner" = ["user:ana@example.com"] }
      }
      resource "google_storage_bucket_iam_binding" "by_variable" {
        bucket  = "site"
        role    = "roles/storage.objectViewer"
        members = var.readers
      }
      resource "google_storage_bucket_iam_binding" "by_local" {
        bucket  = "site"
        role    = "roles/storage.objectViewer"
        members = local.everyone
      }
      resource "google_project_iam_binding" "each" {
        for_each = local.access
        project  = "app"
        role     = each.key
        members  = each.value
      }`)
    expect(r).toEqual({
      violations: [
        'google_storage_bucket_iam_binding.by_local: member includes "allUsers"',
        'google_storage_bucket_iam_binding.by_variable: member includes "allUsers"',
        'google_project_iam_binding.each[roles/owner]: role includes "roles/owner"',
      ],
      couldNotEvaluate: [],
      passed: 9,
    })
  })

  // The other member has a part that is not known.
  it('reads the list that an element of a for_each has', async () => {
    const r = await judge(`
      variable "reader" {}
      variable "everyone" {
        default = "allUsers"
      }
      resource "google_storage_bucket_iam_binding" "each" {
        for_each = {
          named   = { members = [var.everyone] }
          public  = { members = ["user:\${var.reader}", "allUsers"] }
          private = { members = ["user:\${var.reader}"] }
        }
        bucket  = each.key
        role    = "roles/storage.objectViewer"
        members = each.value.members
      }
      resource "google_storage_bucket_acl" "each" {
        for_each    = { site = { access = ["OWNER:user-\${var.reader}", "READER:allUsers"] } }
        bucket      = each.key
        role_entity = each.value.access
      }`)
    expect(r).toEqual({
      violations: [
        'google_storage_bucket_acl.each[site]: member includes "allUsers"',
        'google_storage_bucket_iam_binding.each[named]: member includes "allUsers"',
        'google_storage_bucket_iam_binding.each[public]: member includes "allUsers"',
      ],
      couldNotEvaluate: [],
      passed: 11,
    })
  })

  it('reads the members that the caller of a module gives', async () => {
    const r = await judge({
      'main.tf': `
        module "site" {
          source  = "./modules/access"
          members = ["allUsers"]
        }`,
      'modules/access/main.tf': `
        variable "members" {}
        resource "google_storage_bucket_iam_binding" "this" {
          bucket  = "site"
          role    = "roles/storage.objectViewer"
          members = var.members
        }`,
    })
    expect(r.violations).toEqual([
      'google_storage_bucket_iam_binding.this: member includes "allUsers"',
    ])
  })

  // `audience` is the caller's, and the module has another of that name.
  it('reads the list that the caller gives an element, in its own words', async () => {
    const r = await judge({
      'main.tf': `
        variable "audience" {}
        module "access" {
          source = "./modules/access"
          bindings = {
            public  = { members = ["user:ana@example.com", "allUsers"] }
            reader  = { members = ["user:\${var.audience}"] }
            unknown = { members = ["all\${var.audience}"] }
          }
        }`,
      'modules/access/main.tf': `
        variable "bindings" {}
        variable "audience" {
          default = "Readers"
        }
        resource "google_storage_bucket_iam_binding" "this" {
          for_each = var.bindings
          bucket   = each.key
          role     = "roles/storage.objectViewer"
          members  = each.value.members
        }`,
    })
    const unknown =
      'google_storage_bucket_iam_binding.this[unknown]: member has an unresolved item'
    expect(r).toEqual({
      violations: [
        'google_storage_bucket_iam_binding.this[public]: member includes "allUsers"',
      ],
      couldNotEvaluate: [unknown, unknown],
      passed: 9,
    })
  })

  it('cannot evaluate members or a role that are not known', async () => {
    const r = await judge(`
      variable "members" {}
      variable "member" {}
      variable "role" {}
      variable "public" {}
      resource "google_storage_bucket_iam_binding" "all" {
        bucket  = "data"
        role    = "roles/storage.objectViewer"
        members = var.members
      }
      resource "google_storage_bucket_iam_binding" "one" {
        bucket  = "data"
        role    = "roles/storage.objectViewer"
        members = ["user:ana@example.com", var.member]
      }
      resource "google_storage_bucket_iam_binding" "directive" {
        bucket  = "data"
        role    = "roles/storage.objectViewer"
        members = ["%{if var.public}allUsers%{else}user:\${var.member}%{endif}"]
      }
      resource "google_project_iam_binding" "role" {
        project = "app"
        role    = var.role
        members = ["user:ana@example.com"]
      }`)
    const member = 'member has an unresolved item'
    const role = 'role has an unresolved item'
    expect(r).toEqual({
      violations: [],
      couldNotEvaluate: expect.arrayContaining([
        `google_storage_bucket_iam_binding.all: ${member}`,
        `google_storage_bucket_iam_binding.one: ${member}`,
        `google_storage_bucket_iam_binding.directive: ${member}`,
        `google_project_iam_binding.role: ${role}`,
      ]) as string[],
      passed: 8,
    })
    expect(r.couldNotEvaluate).toHaveLength(8)
  })

  // A part of one, in an override file: what it leaves out is in another file.
  it('cannot evaluate one that does not say its members or role', async () => {
    const r = await judge(`
      resource "google_project_iam_binding" "part" {
        project = "app"
      }`)
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(4)
  })
})

describe('cisGcp IAM rules on a policy', () => {
  it('flags what its document grants, in any of its bindings', async () => {
    const r = await judge({
      'policy.tf': `
        data "google_iam_policy" "site" {
          binding {
            role    = "roles/storage.admin"
            members = ["user:ana@example.com"]
          }
          binding {
            role    = "roles/storage.objectViewer"
            members = ["allUsers"]
          }
        }
        data "google_iam_policy" "app" {
          dynamic "binding" {
            for_each = ["roles/viewer", "roles/owner", "roles/editor"]
            content {
              role    = binding.value
              members = ["user:ana@example.com"]
            }
          }
        }`,
      'main.tf': `
        resource "google_storage_bucket_iam_policy" "site" {
          bucket      = "site"
          policy_data = data.google_iam_policy.site.policy_data
        }
        resource "google_project_iam_policy" "app" {
          project     = "app"
          policy_data = data.google_iam_policy.app.policy_data
        }`,
    })
    expect(r).toEqual({
      violations: [
        'google_storage_bucket_iam_policy.site: member includes "allUsers"',
        'google_project_iam_policy.app: role includes "roles/owner"',
        'google_project_iam_policy.app: role includes "roles/editor"',
      ],
      couldNotEvaluate: [],
      passed: 5,
    })
  })

  it('flags what JSON grants', async () => {
    const r = await judge(`
      resource "google_storage_bucket_iam_policy" "encoded" {
        bucket = "site"
        policy_data = jsonencode({
          bindings = [
            {
              role    = "roles/storage.objectViewer"
              members = ["allAuthenticatedUsers"]
            },
          ]
        })
      }
      resource "google_project_iam_policy" "written" {
        project     = "app"
        policy_data = <<-JSON
          {
            "bindings": [
              { "role": "roles/viewer", "members": ["user:ana@example.com"] },
              { "role": "roles/owner", "members": ["user:ana@example.com"] }
            ]
          }
        JSON
      }`)
    expect(r).toEqual({
      violations: [
        'google_storage_bucket_iam_policy.encoded: member includes "allAuthenticatedUsers"',
        'google_project_iam_policy.written: role includes "roles/owner"',
      ],
      couldNotEvaluate: [],
      passed: 6,
    })
  })

  // The provider reads the names in any case, as Go does.
  it('flags what JSON grants under names in other capital letters', async () => {
    const r = await judge(`
      resource "google_project_iam_policy" "app" {
        project     = "app"
        policy_data = "{\\"Bindings\\":[{\\"Role\\":\\"roles/owner\\",\\"Members\\":[\\"allUsers\\"]}]}"
      }`)
    expect(r.violations).toEqual([
      'google_project_iam_policy.app: member includes "allUsers"',
      'google_project_iam_policy.app: role includes "roles/owner"',
    ])
  })

  it('reads a document in JSON syntax, and one of a module', async () => {
    const r = await judge({
      'main.tf': `
        module "app" {
          source = "./modules/app"
        }`,
      'modules/app/main.tf.json': JSON.stringify({
        data: {
          google_iam_policy: {
            app: {
              binding: {
                role: 'roles/owner',
                members: ['user:ana@example.com'],
              },
            },
          },
        },
        resource: {
          google_project_iam_policy: {
            app: {
              project: 'app',
              policy_data: '${data.google_iam_policy.app.policy_data}',
            },
          },
        },
      }),
    })
    expect(r.violations).toEqual([
      'google_project_iam_policy.app: role includes "roles/owner"',
    ])
  })

  // Each of the two has a for_each: `each.value` is the document's own.
  it('does not read an element of the module call as one of a document', async () => {
    const r = await judge({
      'main.tf': `
        module "app" {
          source   = "./modules/app"
          for_each = toset(["roles/viewer"])
        }`,
      'modules/app/main.tf': `
        data "google_iam_policy" "app" {
          for_each = toset(["roles/owner"])
          binding {
            role    = each.value
            members = ["user:ana@example.com"]
          }
        }
        resource "google_project_iam_policy" "app" {
          project     = "app"
          policy_data = data.google_iam_policy.app["roles/owner"].policy_data
        }`,
    })
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(2)
    expect(r.passed).toBe(2)
  })

  it.each(['count = 1', 'for_each = toset(["a"])'])(
    'reads the document that a resource with %s uses',
    async (many) => {
      const r = await judge(`
        data "google_iam_policy" "app" {
          binding {
            role    = "roles/owner"
            members = ["user:ana@example.com"]
          }
        }
        resource "google_project_iam_policy" "app" {
          ${many}
          project     = "app"
          policy_data = data.google_iam_policy.app.policy_data
        }`)
      expect(r.violations).toHaveLength(1)
      expect(r.couldNotEvaluate).toEqual([])
    },
  )

  it('reads the bindings an override file gives a document', async () => {
    const files = (over: string) => ({
      'main.tf': `
        data "google_iam_policy" "app" {
          binding {
            role    = "roles/viewer"
            members = ["user:ana@example.com"]
          }
        }
        resource "google_project_iam_policy" "app" {
          project     = "app"
          policy_data = data.google_iam_policy.app.policy_data
        }`,
      'app_override.tf': `data "google_iam_policy" "app" {${over}\n}`,
    })
    const owner = `
      binding {
        role    = "roles/owner"
        members = ["user:ana@example.com"]
      }`
    expect((await judge(files(owner))).violations).toEqual([
      'google_project_iam_policy.app: role includes "roles/owner"',
    ])
    expect(await judge(files(''))).toEqual(passes(4))
  })

  it('passes a document of known members and narrow roles', async () => {
    const r = await judge(`
      resource "google_service_account" "app" {
        account_id = "app"
      }
      data "google_iam_policy" "app" {
        binding {
          role    = "roles/storage.objectViewer"
          members = ["serviceAccount:\${google_service_account.app.email}"]
        }
        binding {
          role    = "projects/app/roles/reader"
          members = ["group:readers@example.com"]
        }
      }
      data "google_iam_policy" "none" {}
      resource "google_storage_bucket_iam_policy" "app" {
        bucket      = "data"
        policy_data = data.google_iam_policy.app.policy_data
      }
      resource "google_project_iam_policy" "none" {
        project     = "app"
        policy_data = data.google_iam_policy.none.policy_data
      }`)
    expect(r).toEqual(passes(8))
  })

  it.each([
    ['a variable', 'variable "policy" {}', 'var.policy'],
    ['a document that is not here', '', 'data.google_iam_policy.x.policy_data'],
    ['a file', '', 'file("policy.json")'],
    ['an output of a module', '', 'module.policy.policy_data'],
    ['JSON that is not whole', '', '"{\\"bindings\\": ["'],
    [
      'JSON with a name twice',
      '',
      '"{\\"bindings\\": [], \\"bindings\\": []}"',
    ],
    [
      'a document with bindings that are not known',
      `variable "bindings" {}
       data "google_iam_policy" "x" {
         dynamic "binding" {
           for_each = var.bindings
           content {
             role    = binding.value.role
             members = binding.value.members
           }
         }
       }`,
      'data.google_iam_policy.x.policy_data',
    ],
    [
      'JSON with a name that is worked out',
      'variable "x" { default = "bindings" }',
      `jsonencode({ (var.x) = [{ role = "roles/owner", members = ["allUsers"] }] })`,
    ],
    [
      'JSON whose bindings are no list',
      '',
      `jsonencode({ bindings = { a = { role = "roles/owner", members = ["allUsers"] } } })`,
    ],
    [
      'JSON with a binding that is none',
      '',
      'jsonencode({ bindings = ["a"] })',
    ],
    [
      'JSON whose members are no list',
      '',
      `jsonencode({ bindings = [{ role = ["a", {}], members = { a = "allUsers" } }] })`,
    ],
    ['a policy that is left out', '', 'null'],
    [
      'JSON with a name in two spellings',
      '',
      '"{\\"bindings\\": [], \\"Bindings\\": []}"',
    ],
    [
      'JSON with the names of a binding in two spellings',
      '',
      `jsonencode({ bindings = [{
         role = "roles/viewer", Role = "roles/owner"
         members = ["user:ana@example.com"], Members = ["allUsers"]
       }] })`,
    ],
    [
      'a document with a binding that may not be there',
      `variable "on" {}
       data "google_iam_policy" "x" {
         dynamic "binding" {
           for_each = var.on ? [1] : []
           content {
             role    = "roles/owner"
             members = ["user:ana@example.com"]
           }
         }
       }`,
      'data.google_iam_policy.x.policy_data',
    ],
    [
      'a document that is written twice',
      'data "google_iam_policy" "x" {}\ndata "google_iam_policy" "x" {}',
      'data.google_iam_policy.x.policy_data',
    ],
  ])('cannot evaluate %s', async (_what, before, policy) => {
    const r = await judge(`
      ${before}
      resource "google_project_iam_policy" "app" {
        project     = "app"
        policy_data = ${policy}
      }`)
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(4)
    expect(r.passed).toBe(0)
  })
})

describe('cisGcp IAM rules on the access control lists of a bucket', () => {
  it('flags one open to everyone', async () => {
    const r = await judge(`
      resource "google_storage_bucket_access_control" "site" {
        bucket = "site"
        role   = "READER"
        entity = "allUsers"
      }
      resource "google_storage_bucket_acl" "pairs" {
        bucket      = "site"
        role_entity = ["OWNER:user-ana@example.com", "READER:allUsers"]
      }
      resource "google_storage_default_object_acl" "objects" {
        bucket      = "site"
        role_entity = ["READER:allAuthenticatedUsers"]
      }`)
    expect(r).toEqual({
      violations: [
        'google_storage_bucket_access_control.site: member includes "allUsers"',
        'google_storage_bucket_acl.pairs: member includes "allUsers"',
        'google_storage_default_object_acl.objects: member includes "allAuthenticatedUsers"',
      ],
      couldNotEvaluate: [],
      passed: 3,
    })
  })

  it.each([
    ['predefined_acl', 'publicRead', 'allUsers'],
    ['predefined_acl', 'publicReadWrite', 'allUsers'],
    ['predefined_acl', 'authenticatedRead', 'allAuthenticatedUsers'],
    ['default_acl', 'publicRead', 'allUsers'],
  ])('flags %s = "%s"', async (argument, acl, member) => {
    const r = await judge(`
      resource "google_storage_bucket_acl" "site" {
        bucket = "site"
        ${argument} = "${acl}"
      }`)
    expect(r).toEqual({
      violations: [
        `google_storage_bucket_acl.site: member includes "${member}"`,
      ],
      couldNotEvaluate: [],
      passed: 1,
    })
  })

  it('passes one for known entities', async () => {
    const r = await judge(`
      variable "reader" {}
      resource "google_storage_bucket_access_control" "data" {
        bucket = "data"
        role   = "OWNER"
        entity = "user-ana@example.com"
      }
      resource "google_storage_bucket_acl" "private" {
        bucket         = "data"
        predefined_acl = "projectPrivate"
        default_acl    = "bucketOwnerRead"
      }
      resource "google_storage_bucket_acl" "pairs" {
        bucket      = "data"
        role_entity = ["READER:user-\${var.reader}"]
      }
      resource "google_storage_default_object_acl" "none" {
        bucket = "data"
      }`)
    expect(r).toEqual(passes(8))
  })

  // Each way these lists name someone: none can be one of the two public members.
  it.each([
    'user-ana@example.com',
    'user-app@p.iam.gserviceaccount.com',
    'user-00b4903a974898cc8fc309f2f2835308ba3d3df1b889d3fc7e33e187d52d8e71',
    'user-${var.x}',
    'group-all@example.com',
    'group-mygroup',
    'group-${var.x}',
    'domain-example.com',
    'domain-${var.x}',
    'project-owners-my-project',
    'project-editors-123456',
    'project-viewers-${var.x}',
  ])('passes the entity "%s"', async (entity) => {
    const r = await judge(`
      variable "x" {}
      resource "google_storage_bucket_access_control" "data" {
        bucket = "data"
        role   = "READER"
        entity = "${entity}"
      }
      resource "google_storage_default_object_acl" "data" {
        bucket      = "data"
        role_entity = ["READER:${entity}"]
      }`)
    expect(r).toEqual(passes(4))
  })

  it.each([
    '',
    'private',
    'projectPrivate',
    'bucketOwnerRead',
    'bucketOwnerFullControl',
  ])('passes the canned list "%s"', async (name) => {
    const r = await judge(`
      resource "google_storage_bucket_acl" "data" {
        bucket         = "data"
        predefined_acl = "${name}"
        default_acl    = "${name}"
      }`)
    expect(r).toEqual(passes(2))
  })

  // The element has a reference to a list, not a list.
  it('cannot evaluate a list behind an element of a for_each', async () => {
    const r = await judge(`
      variable "role" {}
      locals {
        open = ["\${var.role}:allUsers"]
      }
      resource "google_storage_bucket_acl" "site" {
        for_each    = { site = { acl = local.open } }
        bucket      = each.key
        role_entity = each.value.acl
      }`)
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(2)
  })

  it.each([
    ['google_storage_bucket_access_control', 'entity = var.x'],
    ['google_storage_bucket_access_control', 'role = "READER"'],
    ['google_storage_bucket_acl', 'predefined_acl = var.x'],
    ['google_storage_bucket_acl', 'predefined_acl = "public-read"'],
    ['google_storage_bucket_acl', 'predefined_acl = "public${var.x}"'],
    ['google_storage_bucket_acl', 'default_acl = "${var.x}Read"'],
    ['google_storage_bucket_acl', 'role_entity = var.x'],
    ['google_storage_bucket_acl', 'role_entity = ["READER:${var.x}"]'],
    ['google_storage_bucket_acl', 'role_entity = ["${var.x}"]'],
    ['google_storage_bucket_acl', 'role_entity = [["READER:allUsers", var.x]]'],
    ['google_storage_default_object_acl', 'role_entity = ["${var.x}Users"]'],
  ])('cannot evaluate %s with %s', async (type, argument) => {
    const r = await judge(`
      variable "x" {}
      resource "${type}" "data" {
        bucket = "data"
        ${argument}
      }`)
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(2)
    expect(r.passed).toBe(0)
  })

  // Whatever the role is, the entity is everyone.
  it('flags an entity that is known beside a role that is not', async () => {
    const r = await judge(`
      variable "role" {}
      resource "google_storage_bucket_acl" "site" {
        bucket      = "site"
        role_entity = ["\${var.role}:allUsers"]
      }`)
    expect(r.violations).toEqual([
      'google_storage_bucket_acl.site: member includes "allUsers"',
    ])
  })
})

// A binding says who all the members of a role are: with none, it takes the
// role from everyone, as is advised for the default Editor of a project.
describe('cisGcp IAM rules on a binding with no members', () => {
  const policy = (data: string) => `
    resource "google_project_iam_policy" "app" {
      project     = "app"
      policy_data = ${data}
    }`

  it.each([
    [
      'a binding',
      `resource "google_project_iam_binding" "app" {
        project = "app"
        role    = "roles/editor"
        members = []
      }`,
    ],
    [
      'a document',
      `data "google_iam_policy" "app" {
        binding {
          role    = "roles/editor"
          members = []
        }
        binding {
          role    = "roles/viewer"
          members = ["user:ana@example.com"]
        }
      }
      ${policy('data.google_iam_policy.app.policy_data')}`,
    ],
    [
      'JSON',
      policy('jsonencode({ bindings = [{ role = "roles/owner" }] })') +
        policy(
          'jsonencode({ bindings = [{ role = "roles/owner", members = [] }] })',
        ).replace('"app" {', '"other" {'),
    ],
  ])('passes its role in %s', async (_what, hcl) => {
    const r = await judge(hcl)
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toEqual([])
  })

  it('flags its role if it may have members', async () => {
    const r = await judge(`
      variable "owners" {}
      resource "google_project_iam_binding" "app" {
        project = "app"
        role    = "roles/owner"
        members = var.owners
      }`)
    expect(r.violations).toEqual([
      'google_project_iam_binding.app: role includes "roles/owner"',
    ])
    expect(r.couldNotEvaluate).toHaveLength(2)
  })
})

/**
 * CIS GCP §6.1, as the preset ships it. The provider's default for
 * `ipv4_enabled` is `true`, and Cloud SQL gives an instance a public address
 * unless it is told not to, so one that leaves it out is public.
 */
describe('cisGcp: no public IPv4 address on a Cloud SQL instance', () => {
  const IPV4 = 'settings.ip_configuration.ipv4_enabled'

  const sqlRule = (): Rule[] => {
    const found = cisGcp
      .map((b, i) => b.validate(i))
      .flatMap((r) => (r.ok ? [r.value] : []))
      .filter(
        (r) =>
          r.message ===
          'Cloud SQL instances must not have a public IPv4 address',
      )
    if (found.length !== 1) throw new Error(`${found.length} rules, not 1`)
    return found
  }

  /** What the rule says of an instance with this body. */
  const judgeSql = (body: string, rest = '') =>
    judgeBy(
      sqlRule(),
      `
      resource "google_sql_database_instance" "db" {
        name             = "orders"
        database_version = "POSTGRES_16"
        ${body}
      }
      ${rest}`,
    )

  const PUBLIC = {
    violations: [`google_sql_database_instance.db: must be false: ${IPV4}`],
    couldNotEvaluate: [],
    passed: 0,
  }

  describe('is a violation', () => {
    it.each([
      [
        'with no ip_configuration',
        `settings {
          tier = "db-f1-micro"
        }`,
      ],
      [
        'with an ip_configuration that leaves it out',
        `settings {
          tier = "db-f1-micro"
          ip_configuration {
            private_network = "projects/p/global/networks/n"
            ssl_mode        = "ENCRYPTED_ONLY"
          }
        }`,
      ],
      [
        'when it is null, which is left out',
        `settings {
          tier = "db-f1-micro"
          ip_configuration {
            ipv4_enabled    = null
            private_network = "projects/p/global/networks/n"
          }
        }`,
      ],
      [
        'when it is true',
        `settings {
          tier = "db-f1-micro"
          ip_configuration {
            ipv4_enabled = true
          }
        }`,
      ],
      [
        'on a read replica with no ip_configuration',
        `master_instance_name = "orders-primary"
        settings {
          tier = "db-f1-micro"
        }`,
      ],
      [
        // Made as any other, then the backup's data is put in it.
        'on an instance restored from a backup run',
        `settings {
          tier = "db-f1-micro"
        }
        restore_backup_context {
          backup_run_id = 1
        }`,
      ],
      [
        // The provider sends the block with its default after the copy.
        'on a clone whose ip_configuration leaves it out',
        `settings {
          tier = "db-f1-micro"
          ip_configuration {
            private_network = "projects/p/global/networks/n"
          }
        }
        clone {
          source_instance_name = "orders-primary"
        }`,
      ],
    ])('%s', async (_, body) => {
      expect(await judgeSql(body)).toEqual(PUBLIC)
    })
  })

  describe('passes', () => {
    it.each([
      ['an instance', ''],
      ['a read replica', 'master_instance_name = "orders-primary"'],
      ['a clone', 'clone {\n source_instance_name = "orders-primary"\n}'],
    ])('%s that says false', async (_, body) => {
      expect(
        await judgeSql(`${body}
        settings {
          tier = "db-f1-micro"
          ip_configuration {
            ipv4_enabled    = false
            private_network = "projects/p/global/networks/n"
          }
        }`),
      ).toEqual(passes(1))
    })
  })

  describe('is could-not-evaluate', () => {
    const COPY = {
      violations: [],
      couldNotEvaluate: [
        `google_sql_database_instance.db: ${IPV4} is left out: ` +
          'a clone or a point-in-time restore can take it from its source',
      ],
      passed: 0,
    }

    it.each([
      [
        'on a clone with no settings',
        `clone {
          source_instance_name = "orders-primary"
        }`,
      ],
      [
        'on a clone with no ip_configuration in its settings',
        `settings {
          tier = "db-f1-micro"
        }
        clone {
          source_instance_name = "orders-primary"
        }`,
      ],
      [
        'on a point-in-time restore with no ip_configuration',
        `settings {
          tier = "db-f1-micro"
        }
        point_in_time_restore_context {
          datasource = "projects/p/locations/l/dataSources/d"
        }`,
      ],
      [
        'on one that may be a clone',
        `settings {
          tier = "db-f1-micro"
        }
        dynamic "clone" {
          for_each = var.source
          content {
            source_instance_name = clone.value
          }
        }`,
      ],
      [
        'on a clone that may have an ip_configuration',
        `settings {
          tier = "db-f1-micro"
          dynamic "ip_configuration" {
            for_each = var.networks
            content {
              private_network = ip_configuration.value
            }
          }
        }
        clone {
          source_instance_name = "orders-primary"
        }`,
      ],
      [
        'on a clone that may have no settings, with an ip_configuration in them',
        `dynamic "settings" {
          for_each = var.networks
          content {
            tier = "db-f1-micro"
            ip_configuration {
              private_network = settings.value
            }
          }
        }
        clone {
          source_instance_name = "orders-primary"
        }`,
      ],
    ])('%s', async (_, body) => {
      expect(
        await judgeSql(
          body,
          `variable "source" {
            type = list(string)
          }
          variable "networks" {
            type = list(string)
          }`,
        ),
      ).toEqual(COPY)
    })

    it('when a variable that is not known sets it', async () => {
      const r = await judgeSql(
        `settings {
          tier = "db-f1-micro"
          ip_configuration {
            ipv4_enabled = var.public
          }
        }`,
        'variable "public" {\n type = bool\n}',
      )
      expect(r).toEqual({
        violations: [],
        couldNotEvaluate: [
          'google_sql_database_instance.db: attribute is an unresolved reference',
        ],
        passed: 0,
      })
    })
  })

  it('is not a clone where the block is made for no element', async () => {
    expect(
      await judgeSql(`settings {
          tier = "db-f1-micro"
        }
        dynamic "clone" {
          for_each = []
          content {
            source_instance_name = clone.value
          }
        }`),
    ).toEqual(PUBLIC)
  })
})
