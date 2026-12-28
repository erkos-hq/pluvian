import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf, scanIgnores } from '../hcl/parse'
import { evaluate, type CheckReport } from '../engine/evaluate'
import type { Rule, RuleBuilder } from '../spec/rule'
import { coreSecurity } from './core-security'
import { cisAws } from './cis-aws'
import { cisAzure } from './cis-azure'
import { cisGcp } from './cis-gcp'

/**
 * The false positives the 2.5.0 dogfood review found (step 8e; ROADMAP "The
 * false positives the 2.5.0 dogfood review found"). Each shipped rule is
 * found by its message and run on `.tf` text, so the vocabulary path the
 * preset names is read as the parser gives it: a violating case and a
 * passing case for each fix.
 */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const find = (preset: readonly RuleBuilder[], message: string): Rule => {
  for (const [i, b] of preset.entries()) {
    const r = b.validate(i)
    if (r.ok && r.value.message === message) return r.value
  }
  throw new Error(`no rule with message "${message}"`)
}

/** `find`, at the first use: a missing rule fails its own tests, not the file. */
const lazy = (preset: readonly RuleBuilder[], message: string) => {
  let r: Rule | undefined
  return (): Rule => (r ??= find(preset, message))
}

/** Parse `files` (paths under a fresh project) from `root` and evaluate `rules`. */
async function check(
  rules: Rule[],
  files: Record<string, string>,
  root = 'env',
): Promise<CheckReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-fp-'))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), content)
  }
  const r = await parseTf(path.join(dir, root), dir)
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

const verdict = (
  r: CheckReport,
): 'violation' | 'could-not-evaluate' | 'pass' =>
  r.violations.length > 0
    ? 'violation'
    : r.couldNotEvaluate.length > 0
      ? 'could-not-evaluate'
      : 'pass'

// ── 1. cisAws: public ACLs are blocked on the access block, not the bucket ──
describe('cisAws — S3 public access block (fix 1)', () => {
  const acls = lazy(cisAws, 'S3 public access blocks must block public ACLs')
  const hasBlock = lazy(cisAws, 'S3 buckets must have a public access block')
  const bucket = `resource "aws_s3_bucket" "b" { bucket = "b" }\n`
  const block = (acl: string) => `
resource "aws_s3_bucket_public_access_block" "b" {
  bucket                  = aws_s3_bucket.b.id
  block_public_acls       = ${acl}
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
`

  it('passes a bucket whose access block blocks public ACLs', async () => {
    const r = await check([acls(), hasBlock()], {
      'env/main.tf': bucket + block('true'),
    })
    expect(verdict(r)).toBe('pass')
  })

  it('flags an access block that allows public ACLs', async () => {
    const r = await check([acls(), hasBlock()], {
      'env/main.tf': bucket + block('false'),
    })
    expect(r.violations.map((v) => v.resource)).toEqual([
      'aws_s3_bucket_public_access_block.b',
    ])
  })

  it('flags a bucket with no access block', async () => {
    const r = await check([acls(), hasBlock()], { 'env/main.tf': bucket })
    expect(r.violations.map((v) => v.resource)).toEqual(['aws_s3_bucket.b'])
  })

  // A rule with no `.id()` is numbered by its place (`rule-<N>`), and a
  // `# pluvian:ignore rule-<N>` waiver names that number: a rule added in the
  // middle would renumber the rules after it.
  it('leaves every other rule its id: the S3 rules have their own, the new one is last', () => {
    expect(acls().id).toBe('s3-block-public-acls')
    expect(hasBlock().id).toBe('s3-public-access-block')
    const ids = cisAws.map((b, i) => {
      const r = b.validate(i)
      if (!r.ok) throw new Error(JSON.stringify(r.error))
      return r.value.id
    })
    expect(ids.filter((id) => id.startsWith('rule-'))).toEqual([
      'rule-1',
      'rule-2',
      'rule-3',
      'rule-4',
      'rule-7',
      'rule-8',
    ])
    expect(ids.at(-1)).toBe('s3-public-access-block')
  })
})

// ── 2. coreSecurity: a backend the service always encrypts passes ──────────
describe('coreSecurity — state backend encryption (fix 2)', () => {
  const enc = lazy(coreSecurity, 'State backend must be encrypted')
  const backend = (type: string, body = '') => ({
    'env/main.tf': `terraform {\n  backend "${type}" {\n${body}  }\n}\n`,
  })

  it.each(['gcs', 'azurerm', 'remote'])(
    'passes a %s backend (encrypted at rest by the service)',
    async (type) => {
      expect(verdict(await check([enc()], backend(type)))).toBe('pass')
    },
  )

  it('flags an s3 backend without encrypt = true', async () => {
    const r = await check([enc()], backend('s3', '    bucket = "state"\n'))
    expect(verdict(r)).toBe('violation')
  })

  it('passes an s3 backend with encrypt = true', async () => {
    const r = await check([enc()], backend('s3', '    encrypt = true\n'))
    expect(verdict(r)).toBe('pass')
  })

  it('flags a local backend', async () => {
    expect(verdict(await check([enc()], backend('local')))).toBe('violation')
  })
})

// ── 3 + ephemeral. coreSecurity: secret-looking variable names ─────────────
describe('coreSecurity — secret-looking variables (fix 3, ephemeral)', () => {
  const sens = lazy(
    coreSecurity,
    'Secret-looking variables must be marked sensitive',
  )
  const variable = (name: string, body = '') => ({
    'env/main.tf': `variable "${name}" {\n  type = string\n${body}}\n`,
  })

  it.each(['random_password_override_special', 'secret_string_wo_version'])(
    'passes %s (a setting, not a secret value)',
    async (name) => {
      expect(verdict(await check([sens()], variable(name)))).toBe('pass')
    },
  )

  it('passes a variable marked ephemeral (never in state or plan files)', async () => {
    const r = await check(
      [sens()],
      variable('db_password', '  ephemeral = true\n'),
    )
    expect(verdict(r)).toBe('pass')
  })

  it('still flags db_password', async () => {
    expect(verdict(await check([sens()], variable('db_password')))).toBe(
      'violation',
    )
  })

  it('says which word matched and how to waive this rule only', async () => {
    const r = await check([sens()], variable('secret_one'))
    expect(r.violations).toHaveLength(1)
    const v = r.violations[0]!
    expect(v.detail).toContain('"secret"')
    const hint = `# pluvian:ignore ${v.ruleId}: <reason>`
    expect(v.detail).toContain(hint)
    // The hint, written above the variable, waives this rule and no other.
    const [d] = scanIgnores(`${hint}\nvariable "secret_one" {}\n`, v.file)
    expect(d).toMatchObject({ ruleId: v.ruleId, line: 2 })
  })
})

// ── 4. an attribute left out whose default is the safe value, in every
//       provider version ──────────────────────────────────────────────────
describe('absent attributes with a safe default (fix 4)', () => {
  const acrAdmin = lazy(
    cisAzure,
    'Container registries must disable admin user',
  )
  const legacyAbac = lazy(cisGcp, 'GKE clusters must disable legacy ABAC')
  const acr = (attr = '') => ({
    'env/main.tf': `resource "azurerm_container_registry" "r" {\n  name = "r"\n  sku = "Premium"\n${attr}}\n`,
  })
  const gke = (attr = '') => ({
    'env/main.tf': `resource "google_container_cluster" "c" {\n  name = "c"\n${attr}}\n`,
  })

  it('passes a container registry that leaves admin_enabled out (default false)', async () => {
    expect(verdict(await check([acrAdmin()], acr()))).toBe('pass')
  })

  it('flags admin_enabled = true', async () => {
    const r = await check([acrAdmin()], acr('  admin_enabled = true\n'))
    expect(verdict(r)).toBe('violation')
  })

  it('passes a GKE cluster that leaves enable_legacy_abac out (default false)', async () => {
    expect(verdict(await check([legacyAbac()], gke()))).toBe('pass')
  })

  it('flags enable_legacy_abac = true', async () => {
    const r = await check([legacyAbac()], gke('  enable_legacy_abac = true\n'))
    expect(verdict(r)).toBe('violation')
  })

  // The default depends on the provider version: neither verdict is honest.
  const mssqlTls = lazy(cisAzure, 'MSSQL servers must enforce TLS 1.2 minimum')
  const mssql = (attr = '') => ({
    'env/main.tf': `resource "azurerm_mssql_server" "s" {\n  name = "s"\n${attr}}\n`,
  })

  it.each([
    ['leaves minimum_tls_version out', ''],
    ['sets it to null', '  minimum_tls_version = null\n'],
  ])(
    'cannot evaluate an MSSQL server that %s, and says why',
    async (_, attr) => {
      const r = await check([mssqlTls()], mssql(attr))
      expect(verdict(r)).toBe('could-not-evaluate')
      expect(r.couldNotEvaluate.map((u) => u.reason)).toEqual([
        'minimum_tls_version is left out: azurerm 3.0+ defaults to 1.2; 2.x allows TLS 1.0',
      ])
    },
  )

  // An indexed list call is one element, not the list: pluvian does not
  // index, so it cannot say which. Neither left out nor a pass.
  it('cannot evaluate an indexed list call, and does not call it left out', async () => {
    const tls = await check(
      [mssqlTls()],
      mssql('  minimum_tls_version = tolist(["1.0"])[0]\n'),
    )
    expect(verdict(tls)).toBe('could-not-evaluate')
    expect(tls.couldNotEvaluate.map((u) => u.reason)).toEqual([
      'minimum_tls_version is an unresolved reference',
    ])
    const admin = await check(
      [acrAdmin()],
      acr('  admin_enabled = tolist([true])[0]\n'),
    )
    expect(verdict(admin)).toBe('could-not-evaluate')
  })

  it('flags minimum_tls_version = "1.0" and passes "1.2"', async () => {
    const weak = await check(
      [mssqlTls()],
      mssql('  minimum_tls_version = "1.0"\n'),
    )
    expect(verdict(weak)).toBe('violation')
    const strong = await check(
      [mssqlTls()],
      mssql('  minimum_tls_version = "1.2"\n'),
    )
    expect(verdict(strong)).toBe('pass')
  })
})

// ── 5. cisGcp: Shielded GKE Nodes reads the provider's attribute ───────────
describe('cisGcp — Shielded GKE Nodes (fix 5)', () => {
  const shielded = lazy(cisGcp, 'GKE clusters must enable Shielded GKE Nodes')
  const gke = (attr: string) => ({
    'env/main.tf': `resource "google_container_cluster" "c" {\n  name = "c"\n${attr}}\n`,
  })

  it('passes enable_shielded_nodes = true', async () => {
    const r = await check([shielded()], gke('  enable_shielded_nodes = true\n'))
    expect(verdict(r)).toBe('pass')
  })

  it('flags enable_shielded_nodes = false', async () => {
    const r = await check(
      [shielded()],
      gke('  enable_shielded_nodes = false\n'),
    )
    expect(verdict(r)).toBe('violation')
  })
})

// An Autopilot cluster has both features on, whatever is written. Found after the
// dogfood review: none of its repositories has one.
describe('cisGcp — an Autopilot cluster', () => {
  const RULES = {
    'gke-workload-identity': lazy(
      cisGcp,
      'GKE clusters must enable Workload Identity',
    ),
    'gke-shielded-nodes': lazy(
      cisGcp,
      'GKE clusters must enable Shielded GKE Nodes',
    ),
  }
  const gke = (body: string) =>
    `resource "google_container_cluster" "c" {\n  name = "c"\n${body}}\n`
  const auto = (value: string) => gke(`  enable_autopilot = ${value}\n`)
  const bool = (name: string, value?: string) =>
    `variable "${name}" {\n  type = bool\n${value === undefined ? '' : `  default = ${value}\n`}}\n`
  const main = (tf: string) => ({ 'env/main.tf': tf })
  const override = (first: string, then: string) => ({
    'env/main.tf': auto(first),
    'env/x_override.tf': `resource "google_container_cluster" "c" {\n  enable_autopilot = ${then}\n}\n`,
  })
  const called = (args: string, more = '') => ({
    'env/main.tf': `${more}module "m" {\n  source = "../m"\n${args}}\n`,
    'm/main.tf': bool('a', 'false') + auto('var.a'),
  })
  const both = `  workload_identity_config {
    workload_pool = "p.svc.id.goog"
  }
  enable_shielded_nodes = true
`
  type Case = [name: string, files: Record<string, string>]

  const AUTOPILOT: Case[] = [
    ['true', main(auto('true'))],
    ['"true", a text', main(auto('"true"'))],
    ['a variable', main(bool('a', 'true') + auto('var.a'))],
    [
      'a variable that terraform.tfvars sets',
      {
        ...main(bool('a', 'false') + auto('var.a')),
        'env/terraform.tfvars': 'a = true\n',
      },
    ],
    ['a local', main(`locals {\n  a = true\n}\n${auto('local.a')}`)],
    ['a conditional', main(bool('a', 'true') + auto('var.a ? true : null'))],
    ['what the call of a module gives', called('  a = true\n')],
  ]
  const STANDARD: Case[] = [
    ['false', main(auto('false'))],
    ['null', main(auto('null'))],
    ['left out', main(gke(''))],
    ['a variable', main(bool('a', 'false') + auto('var.a'))],
    // Judged on the entry of the override file, which is not merged (ROADMAP).
    ['false in an override file', override('true', 'false')],
    ['the default of a module', called('')],
  ]
  const NOT_KNOWN: Case[] = [
    ['a variable without a value', main(bool('a') + auto('var.a'))],
    ['a variable that is not declared', main(auto('var.nowhere'))],
    ['a conditional', main(bool('a') + auto('var.a ? true : null'))],
    // What `!` gives is not worked out, also where the variable has a value.
    ['the opposite of a variable', main(bool('s', 'false') + auto('!var.s'))],
    [
      'what the call of a module does not know',
      called('  a = var.b\n', bool('b')),
    ],
  ]

  describe.each(Object.entries(RULES))('%s', (_, one) => {
    const says = async (files: Record<string, string>) => {
      const r = await check([one()], files)
      return { verdict: verdict(r), passed: r.passed }
    }
    it.each(AUTOPILOT)('does not apply: %s', async (_name, files) => {
      expect(await says(files)).toEqual({ verdict: 'pass', passed: 0 })
    })
    it.each(STANDARD)('flags a Standard cluster: %s', async (_name, files) => {
      expect(await says(files)).toEqual({ verdict: 'violation', passed: 0 })
    })
    it.each(NOT_KNOWN)('is could-not-evaluate: %s', async (_name, files) => {
      expect(await says(files)).toEqual({
        verdict: 'could-not-evaluate',
        passed: 0,
      })
    })
    it('passes with the feature on, where that is not known', async () => {
      expect(
        await says(
          main(bool('a') + gke(`  enable_autopilot = var.a\n${both}`)),
        ),
      ).toEqual({ verdict: 'pass', passed: 1 })
    })
    it('goes by each instance', async () => {
      const r = await check(
        [one()],
        main(
          gke(
            '  for_each = { a = true, b = false }\n  enable_autopilot = each.value\n',
          ),
        ),
      )
      expect(r.violations.map((v) => v.resource)).toEqual([
        'google_container_cluster.c[b]',
      ])
    })
  })
})

// ── 6. a link through a conditional ────────────────────────────────────────
describe('associations through a conditional (fix 6)', () => {
  const lifecycle = lazy(
    cisAws,
    'ECR repositories must have a lifecycle policy',
  )
  const inline = lazy(
    coreSecurity,
    'IAM users must not have inline policies — use managed policies',
  )
  const ecrModule = `
variable "create_repo" { default = false }
variable "repo" { default = null }
locals {
  repo = var.create_repo ? aws_ecr_repository.this[0].name : var.repo
}
resource "aws_ecr_repository" "this" {
  count = var.create_repo ? 1 : 0
  name  = "r"
}
resource "aws_ecr_lifecycle_policy" "this" {
  repository = local.repo
  policy     = "{}"
}
`
  const ecrCall = (args: string) => ({
    'env/main.tf': `module "m" {\n  source = "../modules/ecr"\n${args}}\n`,
    'modules/ecr/main.tf': ecrModule,
  })

  it('follows the branch a plain true/false condition takes', async () => {
    const r = await check([lifecycle()], ecrCall('  create_repo = true\n'))
    expect(verdict(r)).toBe('pass')
  })

  it('is could-not-evaluate when nothing decides the condition', async () => {
    const r = await check([lifecycle()], {
      'env/main.tf': `variable "create" { type = bool }
module "m" {
  source      = "../modules/ecr"
  create_repo = var.create
}
`,
      'modules/ecr/main.tf': ecrModule,
    })
    expect(verdict(r)).toBe('could-not-evaluate')
  })

  const usersModule = (condition: string) => `
variable "first" {}
variable "port" {}
resource "aws_iam_user" "a" { name = "a" }
resource "aws_iam_user" "b" { name = "b" }
resource "aws_iam_user_policy" "p" {
  name   = "p"
  policy = "{}"
  user   = ${condition} ? aws_iam_user.a.name : aws_iam_user.b.name
}
`
  const usersCall = (condition: string, args: string, rootExtra = '') => ({
    'env/main.tf': `${rootExtra}
module "u" {
  source = "../modules/users"
${args}}
`,
    'modules/users/main.tf': usersModule(condition),
  })

  it('flags only the user a plain true/false condition chooses', async () => {
    const r = await check(
      [inline()],
      usersCall('var.first', '  first = true\n  port = 22\n'),
    )
    expect(r.violations.map((v) => v.resource)).toEqual(['aws_iam_user.a'])
    expect(r.couldNotEvaluate).toEqual([])
  })

  it('is could-not-evaluate for both users when nothing decides it', async () => {
    const r = await check(
      [inline()],
      usersCall(
        'var.first',
        '  first = var.first\n  port = 22\n',
        'variable "first" { type = bool }',
      ),
    )
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate.map((c) => c.resource).sort()).toEqual([
      'aws_iam_user.a',
      'aws_iam_user.b',
    ])
  })

  it("does not decide by a root variable's default (-var-file can override it)", async () => {
    const r = await check([inline()], {
      'env/main.tf': `variable "first" { default = true }
resource "aws_iam_user" "a" { name = "a" }
resource "aws_iam_user" "b" { name = "b" }
resource "aws_iam_user_policy" "p" {
  name   = "p"
  policy = "{}"
  user   = var.first ? aws_iam_user.a.name : aws_iam_user.b.name
}
`,
    })
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(2)
  })

  // A root variable's default reaches the module as the value bound to its
  // argument: the module cannot tell it from one written in the call.
  it("does not decide by a root variable's default passed into a module", async () => {
    const r = await check(
      [inline()],
      usersCall(
        'var.first',
        '  first = var.first\n  port = 22\n',
        'variable "first" { default = true }',
      ),
    )
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(2)
  })

  it("does not decide by a root variable's default passed through a local", async () => {
    const r = await check(
      [inline()],
      usersCall(
        'var.first',
        '  first = local.first\n  port = 22\n',
        'variable "first" { default = true }\nlocals { first = var.first }',
      ),
    )
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(2)
  })

  it("does not decide by a root variable's default passed down two modules", async () => {
    const r = await check([inline()], {
      'env/main.tf': `variable "first" { default = true }
module "mid" {
  source = "../modules/mid"
  first  = var.first
}
`,
      'modules/mid/main.tf': `variable "first" {}
module "u" {
  source = "../users"
  first  = var.first
  port   = 22
}
`,
      'modules/users/main.tf': usersModule('var.first'),
    })
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(2)
  })

  it("does not decide by a module for_each over a root variable's default", async () => {
    const r = await check(
      [inline()],
      usersCall(
        'var.first',
        '  for_each = var.users\n  first = each.value\n  port = 22\n',
        'variable "users" { default = { x = true } }',
      ),
    )
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(2)
  })

  it('decides by a module for_each over values written in the files', async () => {
    const r = await check(
      [inline()],
      usersCall(
        'var.first',
        '  for_each = { x = true }\n  first = each.value\n  port = 22\n',
      ),
    )
    expect(r.violations.map((v) => v.resource)).toEqual(['aws_iam_user.a'])
    expect(r.couldNotEvaluate).toEqual([])
  })

  it("decides by a call's own written for_each inside a module iterated over a root default", async () => {
    const r = await check([inline()], {
      'env/main.tf': `variable "envs" { default = { p = 1 } }
module "mid" {
  source   = "../modules/mid"
  for_each = var.envs
}
`,
      'modules/mid/main.tf': `module "u" {
  source   = "../users"
  for_each = { x = true }
  first    = each.value
  port     = 22
}
`,
      'modules/users/main.tf': usersModule('var.first'),
    })
    expect(r.violations.map((v) => v.resource)).toEqual(['aws_iam_user.a'])
    expect(r.couldNotEvaluate).toEqual([])
  })

  // A resource's own `for_each` element (`each.*`) reads from outside when
  // the `for_each` does: here a local names it (Terraform rejects `each` in
  // a local, but a file may hold one), and the root variable's default
  // chose the link.
  it("decides nothing from a resource's own element over a root variable", async () => {
    const r = await check([inline()], {
      'env/main.tf': `variable "users" { default = { a = true } }
locals {
  c = each.value
}
resource "aws_iam_user" "a" { name = "a" }
resource "aws_iam_user" "b" { name = "b" }
resource "aws_iam_user_policy" "p" {
  for_each = var.users
  name     = "p"
  policy   = "{}"
  user     = local.c ? aws_iam_user.a.name : aws_iam_user.b.name
}
`,
    })
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate.length).toBeGreaterThan(0)
  })

  // A resource's `for_each` is judged in the scope it is written in, where
  // `each.*` is the module call's element: from outside when the call's
  // `for_each` reads a root variable.
  it.each([
    ['a root variable', 'var.users', []],
    ['a written local', 'local.users', ['aws_iam_user.a']],
  ])(
    "decides from a resource's element over the call's element only when written (%s)",
    async (_, over, flagged) => {
      const r = await check([inline()], {
        'env/main.tf': `variable "users" { default = { k = { x = true } } }
locals {
  users = { k = { x = true } }
}
module "u" {
  source   = "../modules/users"
  for_each = ${over}
}
`,
        'modules/users/main.tf': `locals {
  c = each.value
}
resource "aws_iam_user" "a" { name = "a" }
resource "aws_iam_user" "b" { name = "b" }
resource "aws_iam_user_policy" "p" {
  for_each = each.value
  name     = "p"
  policy   = "{}"
  user     = local.c ? aws_iam_user.a.name : aws_iam_user.b.name
}
`,
      })
      expect(r.violations.map((v) => v.resource)).toEqual(flagged)
      expect(r.couldNotEvaluate.length > 0).toBe(flagged.length === 0)
    },
  )

  it('never decides a comparison (Terraform converts types pluvian does not)', async () => {
    const r = await check(
      [inline()],
      usersCall('var.port == 22', '  first = true\n  port = 22\n'),
    )
    expect(r.violations).toEqual([])
    expect(r.couldNotEvaluate).toHaveLength(2)
  })
})

// ── DynamoDB: the message says what the rule asks for ──────────────────────
describe('coreSecurity — DynamoDB encryption message', () => {
  it('asks for a KMS key, since a table is always encrypted', () => {
    const r = find(
      coreSecurity,
      'DynamoDB tables must use a KMS key for encryption at rest',
    )
    expect(r.rationale).toContain('AWS-owned key')
  })
})

// ── Function calls read from the .tf files (2.5.0, step 8e2) ──────────────
// What hcl2json hands back for a call is source text, comments and heredocs
// included; these run it through the parser, not hand-written strings.
describe('coreSecurity — function calls read from the .tf files', () => {
  const tags = lazy(
    coreSecurity,
    'Required tags: team, cost_center, environment',
  )
  const password = lazy(
    coreSecurity,
    'RDS passwords must be a reference, not a literal',
  )
  const bucket = (tagsValue: string, eol = '\n') => ({
    'env/main.tf':
      `resource "aws_s3_bucket" "b" {\n  bucket = "b"\n  tags = ${tagsValue}\n}\n`.replace(
        /\n/g,
        eol,
      ),
  })

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('keeps the argument after a comment holding "(" (%s)', async (_, eol) => {
    const r = await check(
      [tags()],
      bucket(
        'merge({\n    team = "t" # owner (old team\n  }, { cost_center = "c", environment = "e" })',
        eol,
      ),
    )
    expect(verdict(r)).toBe('pass')
  })

  it('does not count a key written in a comment', async () => {
    const r = await check(
      [tags()],
      bucket(
        'merge({\n    team        = var.team\n    environment = "e"\n    # cost_center = "c"\n  })',
      ),
    )
    expect(r.violations.map((v) => v.detail)).toEqual([
      'missing tags: cost_center',
    ])
  })

  it('reads a heredoc holding ")" as one value', async () => {
    const r = await check(
      [tags()],
      bucket(
        'merge({\n    team = <<EOT\n)\nEOT\n  }, { cost_center = "c", environment = "e" })',
      ),
    )
    expect(verdict(r)).toBe('pass')
  })

  // A marker line inside an interpolation, or one HCL does not trim to the
  // marker, does not end the heredoc: the text after it is still its body,
  // not more arguments.
  it('does not end a heredoc at a marker line inside an interpolation', async () => {
    const r = await check(
      [tags()],
      bucket(
        'merge({\n    environment = "e"\n    team = <<true\n${\ntrue\n}\n, { "cost_center" = "c" }, {\ntrue\n  })',
      ),
    )
    expect(r.violations.map((v) => v.detail)).toEqual([
      'missing tags: cost_center',
    ])
  })

  it('does not end a heredoc at a marker line HCL does not trim to it', async () => {
    const r = await check(
      [tags()],
      bucket(
        'merge({\n    environment = "e"\n    team = <<EOT\n\ufeffEOT\n}, { cost_center = "c" }, {\nEOT\n  })',
      ),
    )
    expect(verdict(r)).not.toBe('pass')
  })

  // Key-like text in a string, a heredoc or a nested object is not a tag the
  // object sets (the silent pass this used to be).
  it.each([
    [
      'a string',
      '{ team = var.team, environment = "e", note = "cost_center = c" }',
    ],
    [
      'a heredoc',
      '{\n    team        = var.team\n    environment = "e"\n    note        = <<EOT\ncost_center = c\nEOT\n  }',
    ],
    [
      'a nested object',
      '{ team = var.team, environment = "e", meta = { cost_center = "c" } }',
    ],
    [
      'a conditional with a block comment in it',
      '{ team = var.team, environment = "e", x = var.c ? /*\n*/ "cost_center" : "y" }',
    ],
  ])('does not take a tag from %s', async (_, object) => {
    const r = await check([tags()], bucket(`merge(${object})`))
    expect(r.violations.map((v) => v.detail)).toEqual([
      'missing tags: cost_center',
    ])
  })

  it.each([
    [
      'quoted',
      '{ "team" = var.team, "cost_center" = "c", environment = var.env }',
    ],
    [
      'before a colon',
      '{ team: var.team, cost_center: "c", environment: "e" }',
    ],
  ])('reads a tag key written %s', async (_, object) => {
    const r = await check([tags()], bucket(`merge(${object})`))
    expect(verdict(r)).toBe('pass')
  })

  // `"kubernetes.io/cluster/${var.name}"` is unknown, but it cannot be
  // `cost_center`: the tag is missing (the EKS module's node security group,
  // in the dogfood corpus).
  it('reads a tag as missing when no template key can be it', async () => {
    const r = await check(
      [tags()],
      bucket(
        'merge({ team = var.team, environment = "e", "kubernetes.io/cluster/${var.name}" = "owned" })',
      ),
    )
    expect(r.violations.map((v) => v.detail)).toEqual([
      'missing tags: cost_center',
    ])
  })

  // A `for` expression's iterator can look like a key: `cost_center :` in
  // its body is a conditional, not an entry (a line end after `for`).
  it('cannot evaluate tags a for expression sets', async () => {
    const r = await check(
      [tags()],
      bucket(
        'merge({ team = var.team, environment = "e" }, { for' +
          '\n    cost_center, v in var.m : cost_center => v == "" ?\n    cost_center : v })',
      ),
    )
    expect(verdict(r)).toBe('could-not-evaluate')
  })

  // `${~` strips the spaces before it: this key is `cost_center`.
  it('reads a tag a strip marker joins as maybe set', async () => {
    const r = await check(
      [tags()],
      bucket(
        'merge({ team = var.team, environment = "e", "cost_  ${~ var.cc}" = "c" })',
      ),
    )
    expect(verdict(r)).toBe('could-not-evaluate')
  })

  it('cannot evaluate a tag a template key can be', async () => {
    const r = await check(
      [tags()],
      bucket(
        'merge({ team = var.team, environment = "e", "cost_${var.x}" = "c" })',
      ),
    )
    expect(verdict(r)).toBe('could-not-evaluate')
  })

  it('cannot evaluate a tag whose key is a template', async () => {
    const r = await check(
      [tags()],
      bucket('merge({ team = var.team, environment = "e", "${var.k}" = "c" })'),
    )
    expect(verdict(r)).toBe('could-not-evaluate')
  })

  // An indexed call is one element; pluvian does not index, so it cannot
  // say which: could-not-evaluate, where 2.4 read the call's list.
  it('cannot evaluate a password read from an indexed list call', async () => {
    const db = (value: string) => ({
      'env/main.tf': `resource "aws_db_instance" "d" {\n  password = ${value}\n}\n`,
    })
    expect(verdict(await check([password()], db('"hunter2"')))).toBe(
      'violation',
    )
    expect(
      verdict(await check([password()], db('tolist(["hunter2"])[0]'))),
    ).toBe('could-not-evaluate')
  })
})
