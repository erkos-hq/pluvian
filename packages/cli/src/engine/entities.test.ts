import { afterEach, describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { evaluate } from './evaluate'
import { parseTf } from '../hcl/parse'
import {
  Effect,
  GcpAttribute,
  GcpResource,
  type AnyResource,
} from '../vocabulary'

/**
 * A rule of one's own on the member of a bucket, against the access control
 * lists, which spell a member in their own way (`group-x` for `group:x`). The
 * rules `cisGcp` ships are in `presets/cis-gcp.test.ts`: the two members they
 * deny are the same in both.
 */

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true })
})

/** What a rule that denies these members says of a `main.tf`. */
async function judge(
  denied: string[],
  tf: string,
  type: AnyResource = GcpResource.StorageBucketIamMember,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-entities-'))
  made.push(dir)
  fs.writeFileSync(path.join(dir, 'main.tf'), `variable "x" {}\n${tf}`)
  const parsed = await parseTf(dir, dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  const r = evaluate(
    [
      {
        id: 'r',
        target: { kind: 'resource', types: [type] },
        conditions: [
          { kind: 'denyValue', attr: GcpAttribute.Member, values: denied },
        ],
        effect: Effect.Block,
        message: 'm',
      },
    ],
    parsed.value.resources,
  )
  return {
    violations: r.violations.map((v) => v.detail),
    couldNotEvaluate: r.couldNotEvaluate.map((c) => c.reason),
    passed: r.passed,
  }
}

const violation = (detail: string) => ({
  violations: [detail],
  couldNotEvaluate: [],
  passed: 0,
})
const unknown = (reason: string) => ({
  violations: [],
  couldNotEvaluate: [reason],
  passed: 0,
})
const PASS = { violations: [], couldNotEvaluate: [], passed: 1 }
const UNRESOLVED = unknown('member has an unresolved item')

const accessControl = (entity: string) => `
  resource "google_storage_bucket_access_control" "a" {
    bucket = "a"
    role   = "READER"
    entity = "${entity}"
  }`
const pairs = (type: string) => (entity: string) => `
  resource "${type}" "a" {
    bucket      = "a"
    role_entity = ["OWNER:domain-known.example", "READER:${entity}"]
  }`

/** The three types, each as what writes one entity into it. */
const LISTS: [string, (entity: string) => string][] = [
  ['google_storage_bucket_access_control', accessControl],
  ['google_storage_bucket_acl', pairs('google_storage_bucket_acl')],
  [
    'google_storage_default_object_acl',
    pairs('google_storage_default_object_acl'),
  ],
]

const ID = '00b4903a9740e42c29800f53bd5a9a62a2f96eb3f64a4313a115df3f3a776bf7'

describe.each(LISTS)('a rule on a member, against %s', (_, list) => {
  describe.each([
    {
      iam: 'user:ana@example.com',
      entity: 'user-ana@example.com',
      misses: [
        'user-joana@example.com',
        'user-ana@example.com.br',
        'group-ana@example.com',
      ],
      unresolved: ['user-${var.x}', '${var.x}-ana@example.com'],
      unresolvedMisses: ['user-${var.x}@example.org', 'domain-${var.x}'],
    },
    {
      iam: 'serviceAccount:app@p.iam.gserviceaccount.com',
      entity: 'user-app@p.iam.gserviceaccount.com',
      misses: [
        'user-app@q.iam.gserviceaccount.com',
        'group-app@p.iam.gserviceaccount.com',
      ],
      unresolved: ['user-${var.x}', 'user-app@${var.x}'],
      unresolvedMisses: ['user-${var.x}@q.iam.gserviceaccount.com'],
    },
    {
      iam: 'group:all@example.com',
      entity: 'group-all@example.com',
      misses: ['group-ball@example.com', 'user-all@example.com'],
      unresolved: ['group-${var.x}', 'group-${var.x}@example.com'],
      unresolvedMisses: ['group-${var.x}@example.org', 'user-${var.x}'],
    },
    {
      iam: 'domain:example.com',
      entity: 'domain-example.com',
      misses: ['domain-example.com.br', 'group-example.com'],
      unresolved: ['domain-${var.x}', 'domain-example.${var.x}'],
      unresolvedMisses: ['domain-${var.x}.org', 'user-${var.x}'],
    },
    {
      iam: 'projectOwner:my-project',
      entity: 'project-owners-my-project',
      misses: ['project-owners-other', 'project-editors-my-project'],
      unresolved: ['project-owners-${var.x}', 'project-${var.x}'],
      unresolvedMisses: ['project-owners-my-pr${var.x}a', 'user-${var.x}'],
    },
    {
      iam: 'projectEditor:my-project',
      entity: 'project-editors-my-project',
      misses: ['project-editors-other', 'project-viewers-my-project'],
      unresolved: ['project-editors-${var.x}'],
      unresolvedMisses: ['project-viewers-${var.x}'],
    },
    {
      iam: 'projectViewer:my-project',
      entity: 'project-viewers-my-project',
      misses: ['project-viewers-other', 'project-owners-my-project'],
      unresolved: ['project-viewers-${var.x}'],
      unresolvedMisses: ['project-owners-${var.x}'],
    },
  ])('that denies $iam', ({ iam, entity, ...others }) => {
    it('flags it as the list spells it', async () => {
      expect(await judge([iam], list(entity))).toEqual(
        violation(`member includes "${entity}" ("${iam}" in IAM)`),
      )
    })

    it.each(others.misses)('passes %s', async (miss) => {
      expect(await judge([iam], list(miss))).toEqual(PASS)
    })

    it.each([...others.unresolved, '${var.x}'])(
      'cannot evaluate %s',
      async (text) => {
        expect(await judge([iam], list(text))).toEqual(UNRESOLVED)
      },
    )

    it.each(others.unresolvedMisses)('passes %s', async (text) => {
      expect(await judge([iam], list(text))).toEqual(PASS)
    })
  })

  // The 2.5.5 docs said to name both forms, so a rule may name this one.
  it.each([
    [['group-all@example.com']],
    [['group:all@example.com', 'group-all@example.com']],
  ])('flags the form that a rule itself names: %j', async (denied) => {
    expect(await judge(denied, list('group-all@example.com'))).toEqual(
      violation('member includes "group-all@example.com"'),
    )
  })

  it('cannot evaluate a project by its number, against its ID', async () => {
    expect(
      await judge(
        ['projectOwner:my-project'],
        list('project-owners-123456789012'),
      ),
    ).toEqual(
      unknown(
        'member includes "project-owners-123456789012", which may be "projectOwner:my-project"',
      ),
    )
  })

  it('cannot evaluate a group by its ID, against its email', async () => {
    expect(await judge(['group:all@example.com'], list(`group-${ID}`))).toEqual(
      unknown(
        `member includes "group-${ID}", which may be "group:all@example.com"`,
      ),
    )
  })
})

describe('a project in an access control list', () => {
  const say = (denied: string, entity: string) =>
    judge([denied], accessControl(entity))

  it.each([
    // The number is there, or some of it: the ID alone would rule these out.
    ['projectOwner:my-project', 'project-owners-12${var.x}'],
    ['projectOwner:my-project', 'project-owners-${var.x}34'],
    ['projectOwner:my-project', 'project-${var.x}-1234'],
    ['projectOwner:my-project', '${var.x}ners-1234'],
    ['projectOwner:my-project', 'project-${var.x}ers-123'],
    ['projectOwner:my-project', 'project-${var.x}owners-1234'], // x may be ""
  ])('is not known: %s against %s', async (denied, entity) => {
    expect(await say(denied, entity)).toEqual(UNRESOLVED)
  })

  it.each([
    ['projectOwner:my-project', 'project-editors-123'],
    ['projectOwner:my-project', 'project-owners-other${var.x}'],
    ['projectOwner:my-project', 'project-${var.x}-other'],
    // A number has no `-`, and the one before it is not the end of the value's.
    ['projectOwner:my-project', 'project-owners-${var.x}-1234'],
    ['projectOwner:my-project', 'project-owners-my-app-1234'],
    ['projectOwner:my-project', 'project-${var.x}ers-123a'],
    // Naming the list's own form, the rule asks for that text and no other.
    ['project-owners-my-project', 'project-owners-123'],
  ])('is another: %s against %s', async (denied, entity) => {
    expect(await say(denied, entity)).toEqual(PASS)
  })
})

it('flags a project of a domain, whose ID has a colon', async () => {
  const r = await judge(
    ['projectOwner:example.com:my-project'],
    accessControl('project-owners-example.com:my-project'),
  )
  expect(r).toEqual(
    violation(
      'member includes "project-owners-example.com:my-project" ("projectOwner:example.com:my-project" in IAM)',
    ),
  )
})

describe('a user or a group by an ID in an access control list', () => {
  const say = (denied: string, entity: string) =>
    judge([denied], accessControl(entity))

  it.each([
    ['user:ana@example.com', `user-${ID}`],
    ['serviceAccount:app@p.iam.gserviceaccount.com', `user-${ID}`],
    ['group:all@example.com', 'group-mygroup'],
    // The teams of a project are groups with an ID too.
    ['projectOwner:my-project', `group-${ID}`],
    ['projectEditor:my-project', `group-${ID}`],
    ['projectViewer:my-project', `group-${ID}`],
  ])('may be the denied one: %s against %s', async (denied, entity) => {
    expect(await say(denied, entity)).toEqual(
      unknown(`member includes "${entity}", which may be "${denied}"`),
    )
  })

  it.each([
    ['user:ana@example.com', 'user-00b4${var.x}'],
    ['user:ana@example.com', 'user-${var.x}6bf7'],
    ['projectOwner:my-project', 'group-00b4${var.x}'],
  ])('may be one, in part: %s against %s', async (denied, entity) => {
    expect(await say(denied, entity)).toEqual(UNRESOLVED)
  })

  it.each([
    ['group:all@example.com', `user-${ID}`],
    ['user:ana@example.com', `group-${ID}`],
    ['projectOwner:my-project', `user-${ID}`],
    ['projectOwner:my-project', 'group-all@example.com'],
    ['projectOwner:my-project', 'group-${var.x}@example.com'],
    ['domain:example.com', `group-${ID}`],
    ['allUsers', `group-${ID}`],
    ['user:ana@example.com', 'user-00b4${var.x}@example.org'],
    ['user:ana@example.com', 'user-'],
    ['group-all@example.com', `group-${ID}`],
  ])('is another: %s against %s', async (denied, entity) => {
    expect(await say(denied, entity)).toEqual(PASS)
  })
})

describe('what stays as it is written', () => {
  const member = (text: string) => `
    resource "google_storage_bucket_iam_member" "a" {
      bucket = "a"
      role   = "roles/storage.objectViewer"
      member = "${text}"
    }`
  const binding = (text: string) => `
    resource "google_storage_bucket_iam_binding" "a" {
      bucket  = "a"
      role    = "roles/storage.objectViewer"
      members = ["${text}"]
    }`

  it.each([
    ['an _iam_member', member],
    ['an _iam_binding', binding],
  ])('a member in %s', async (_, write) => {
    for (const text of ['group-all@example.com', `group-${ID}`])
      expect(await judge(['group:all@example.com'], write(text))).toEqual(PASS)
    expect(
      await judge(['group-all@example.com'], write('group:all@example.com')),
    ).toEqual(PASS)
  })

  it('a list whose text is the denied one to the letter', async () => {
    const r = await judge(
      ['group:all@example.com'],
      accessControl('group:all@example.com'),
    )
    expect(r).toEqual(violation('member includes "group:all@example.com"'))
  })

  it('a service account that is a whole value, against a project', async () => {
    const r = await judge(
      ['projectOwner:my-project'],
      accessControl('${google_service_account.app.email}'),
    )
    expect(r).toEqual(PASS)
  })
})

it('reads a list the same for a rule on the list itself', async () => {
  const say = (denied: string, entity: string) =>
    judge(
      [denied],
      accessControl(entity),
      GcpResource.StorageBucketAccessControl,
    )
  expect(await say('group:all@example.com', 'group-all@example.com')).toEqual(
    violation(
      'member includes "group-all@example.com" ("group:all@example.com" in IAM)',
    ),
  )
  expect(await say('group:all@example.com', 'group-${var.x}')).toEqual(
    UNRESOLVED,
  )
})

// A violation is surely there, so it counts before what is not known.
it('flags a denied member beside one that is not known', async () => {
  const r = await judge(
    ['projectOwner:my-project', 'group:all@example.com'],
    `resource "google_storage_bucket_acl" "a" {
      bucket = "a"
      role_entity = [
        "OWNER:project-owners-123",
        "READER:\${var.x}",
        "READER:group-all@example.com",
      ]
    }`,
  )
  expect(r).toEqual(
    violation(
      'member includes "group-all@example.com" ("group:all@example.com" in IAM)',
    ),
  )
})

it('cannot evaluate what may be any of the denied members, not only the first', async () => {
  const denied = ['user:ana@example.com', 'group:all@example.com']
  expect(await judge(denied, accessControl('group-mygroup'))).toEqual(
    unknown(
      'member includes "group-mygroup", which may be "group:all@example.com"',
    ),
  )
  expect(await judge(denied, accessControl('group-00b4${var.x}'))).toEqual(
    UNRESOLVED,
  )
})

// The spec is loaded without its types.
it('does not fail on a denied value that is no text', async () => {
  const denied = [undefined, 'group:all@example.com'] as unknown as string[]
  expect(await judge(denied, accessControl('group-all@example.com'))).toEqual(
    violation(
      'member includes "group-all@example.com" ("group:all@example.com" in IAM)',
    ),
  )
})
