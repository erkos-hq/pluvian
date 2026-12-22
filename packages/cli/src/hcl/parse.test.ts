import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf, ModuleSkip, ParseOutput } from './parse'
import { NormalizedResource } from './model'
import { SharedTexts } from './outside'

const root = (p: string): string => path.join(__dirname, p)

/**
 * Scratch fixture builder (parse-unit layer): mkdir -p, write files, return
 * the temp dir for parseTf. followModules is filesystem-driven (parseDir/
 * findTfFiles), so we exercise it through the public parseTf entry, not the
 * engine — the `check` integration tests cover engine+reporting; these
 * isolate the parse/follow stage.
 *
 * Layout mirrors the real env→module repos (and the integration fixtures):
 * caller in `env/prd/main.tf`, module in `modules/rds/main.tf`, parseTf
 * pointed at the ENV subdir with projectRoot = dir — so the module's files
 * are reached ONLY via followModules, never scanned directly.
 */
function tmpProject(files: Record<string, string>): {
  dir: string
  cleanup: () => void
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-parse-'))
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  }
}

const dirs: Array<() => void> = []
afterEach(() => {
  while (dirs.length) dirs.pop()?.()
})
const scratch = (files: Record<string, string>): string => {
  const s = tmpProject(files)
  dirs.push(s.cleanup)
  return s.dir
}

/** The directories with a `terraform` block: the root's, if it has one, and its
 *  modules'. */
const settingsOf = ({ settings }: ParseOutput) =>
  [settings, ...settings.modules].filter((s) => s.blocks.length > 0)

const ENV = 'env/prd'
const scan = (dir: string) => parseTf(path.join(dir, ENV), dir)

// A module whose SG ingress cidr_blocks comes from a caller-supplied var.
const moduleRds = `
variable "allowed_cidrs" { type = list(string) }

resource "aws_security_group" "this" {
  ingress {
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = var.allowed_cidrs
  }
}
`

const sgs = (v: NormalizedResource[]) =>
  v.filter((x) => x.name === 'this' && x.type === 'aws_security_group')

const caller = (body: string): string => `${body}\n`

const skipByLabel = (
  skips: ModuleSkip[],
  label: string,
): ModuleSkip | undefined => skips.find((s) => s.label === label)

describe('parseTf — module-following (followModules, doc 08)', () => {
  it('follows a local ./../../source and threads a literal caller input into var.*', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source        = "../../modules/rds"
  allowed_cidrs = ["0.0.0.0/0"]
}`),
      'modules/rds/main.tf': moduleRds,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // env/prd has no direct resources → only the followed module resource.
    expect(r.value.resources).toHaveLength(1)
    expect(r.value.skips).toHaveLength(0)
    const sg = sgs(r.value.resources)[0]
    expect(sg?.ingress[0]?.cidrBlocks[0]).toEqual({
      kind: 'literal',
      value: '0.0.0.0/0',
    })
    // Traced back to the module file relative to projectRoot with the call's
    // per-instantiation label suffix.
    expect(sg?.file).toMatch(/modules[/]rds[/]main\.tf \(db\)$/)
  })

  it('says that an override file of a call is not read as a part of it', async () => {
    const read = async (files: Record<string, string>) => {
      const r = await scan(
        scratch({
          'modules/m/main.tf': 'resource "aws_vpc" "v" {}\n',
          [`${ENV}/main.tf`]: 'module "m" {\n  source = "../../modules/m"\n}\n',
          ...files,
        }),
      )
      if (!r.ok) throw new Error(JSON.stringify(r.error))
      return {
        skips: r.value.skips.map((s) => [path.basename(s.file), s.reason]),
        resources: r.value.resources.length,
      }
    }
    const its = (body: string) => ({
      [`${ENV}/m_override.tf`]: `module "m" {\n${body}}\n`,
    })
    const skips = [
      ['m_override.tf', 'what an override file says of the call is not merged'],
    ]
    expect(await read({})).toEqual({ skips: [], resources: 1 })
    expect(await read(its('  on = true\n'))).toEqual({ skips, resources: 1 })
    expect(await read(its('  count = 0\n'))).toEqual({ skips, resources: 1 })
    // One with a `source` is read as a call too.
    expect(await read(its('  source = "../../modules/m"\n'))).toEqual({
      skips,
      resources: 2,
    })
    // Terraform refuses one that overrides nothing: it is read as a call.
    const alone = {
      [`${ENV}/main.tf`]: '',
      ...its('  source = "../../modules/m"\n'),
    }
    expect(await read(alone)).toEqual({ skips: [], resources: 1 })
  })

  it('caller input overrides the module variable default', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source        = "../../modules/rds"
  allowed_cidrs = ["0.0.0.0/0"]
}`),
      'modules/rds/main.tf': `
variable "allowed_cidrs" {
  type    = list(string)
  default = ["10.0.0.0/8"]
}

resource "aws_security_group" "this" {
  ingress {
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = var.allowed_cidrs
  }
}
`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const sg = sgs(r.value.resources)[0]
    expect(sg?.ingress[0]?.cidrBlocks[0]).toEqual({
      kind: 'literal',
      value: '0.0.0.0/0',
    })
  })

  it('uses the module variable default when the caller omits the input', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source = "../../modules/rds"
  tags   = { apm_id = "a" }
}`),
      'modules/rds/main.tf': `
variable "allowed_cidrs" {
  type    = list(string)
  default = ["10.0.0.0/8"]
}
variable "tags" { type = map(string) }

resource "aws_security_group" "this" {
  ingress {
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = var.allowed_cidrs
  }
}
`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const sg = sgs(r.value.resources)[0]
    // Default threads in — concrete, not "could not evaluate".
    expect(sg?.ingress[0]?.cidrBlocks[0]).toEqual({
      kind: 'literal',
      value: '10.0.0.0/8',
    })
  })

  it('resolves an IAM policy consumed via a module output (data.aws_iam_policy_document in the child)', async () => {
    // The child module composes a policy from a data.aws_iam_policy_document
    // and exposes it via an output; the PARENT consumes `module.m.policy_json`.
    // The parent's policy must resolve to the child's parsed statements
    // (was: unresolved → could-not-evaluate).
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "m" {
  source = "../../modules/mod"
}

resource "aws_iam_policy" "parent" {
  name   = "parent"
  policy = module.m.policy_json
}`),
      'modules/mod/main.tf': `
data "aws_iam_policy_document" "p" {
  statement {
    effect  = "Allow"
    actions = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["*"]
    }
  }
}

output "policy_json" {
  value = data.aws_iam_policy_document.p.json
}
`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const parent = r.value.resources.find(
      (x) => x.type === 'aws_iam_policy' && x.name === 'parent',
    )
    const pol = parent?.policy
    expect(pol?.kind).toBe('parsed')
    if (pol?.kind === 'parsed') {
      expect(pol.statements[0]?.actions).toContain('*')
      expect(pol.statements[0]?.principals).toContain('*')
    }
  })

  it('resolves a policy a child module consumes from its OWN data.aws_iam_policy_document (regression)', async () => {
    // The child composes + consumes its own data doc — this already worked
    // (data sources are module-local). Pinned so the module-output threading
    // change never regresses the direct-child case.
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "m" {
  source = "../../modules/mod"
}`),
      'modules/mod/main.tf': `
data "aws_iam_policy_document" "p" {
  statement {
    effect  = "Allow"
    actions = ["*"]
  }
}

resource "aws_iam_policy" "child" {
  name   = "child"
  policy = data.aws_iam_policy_document.p.json
}
`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const child = r.value.resources.find(
      (x) => x.type === 'aws_iam_policy' && x.name === 'child',
    )
    expect(child?.policy?.kind).toBe('parsed')
  })

  it('a module output that is NOT a data-policy ref stays unresolved (conservative boundary)', async () => {
    // Only outputs whose value is a sole data.aws_iam_policy_document.<n>.json
    // feed the module-output index. A plain-string / jsonencode(var) output is
    // NOT indexed → the consumer degrades to unresolved (no false resolve).
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "m" {
  source = "../../modules/mod"
}

resource "aws_iam_policy" "parent" {
  name   = "parent"
  policy = module.m.not_a_policy
}`),
      'modules/mod/main.tf': `
output "not_a_policy" {
  value = "definitely-not-a-policy-doc"
}
`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const parent = r.value.resources.find(
      (x) => x.type === 'aws_iam_policy' && x.name === 'parent',
    )
    expect(parent?.policy?.kind).toBe('unresolved')
  })

  it('resolves a policy re-exported through a NESTED module output (passthrough)', async () => {
    // outer re-exports inner's policy output; the ROOT consumes
    // module.outer.policy_json. The grandchild (inner) owns the data doc.
    // Requires followModules to recurse into nested modules BEFORE the child
    // (outer) normalizes, so outer's `output = module.inner.x` resolves.
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "outer" {
  source = "../../modules/outer"
}

resource "aws_iam_policy" "parent" {
  name   = "parent"
  policy = module.outer.policy_json
}`),
      'modules/outer/main.tf': `
module "inner" {
  source = "../inner"
}

output "policy_json" {
  value = module.inner.policy_json
}
`,
      'modules/inner/main.tf': `
data "aws_iam_policy_document" "p" {
  statement {
    effect  = "Allow"
    actions = ["*"]
  }
}

output "policy_json" {
  value = data.aws_iam_policy_document.p.json
}
`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const parent = r.value.resources.find(
      (x) => x.type === 'aws_iam_policy' && x.name === 'parent',
    )
    const pol = parent?.policy
    expect(pol?.kind).toBe('parsed')
    if (pol?.kind === 'parsed') {
      expect(pol.statements[0]?.actions).toContain('*')
    }
  })

  it('per-instantiation isolation: two calls keep separate scopes AND distinct trace labels', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "good" {
  source        = "../../modules/rds"
  allowed_cidrs = ["10.0.0.0/8"]
}
module "bad" {
  source        = "../../modules/rds"
  allowed_cidrs = ["0.0.0.0/0"]
}`),
      'modules/rds/main.tf': moduleRds,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // Two resources (one per call), each evaluated with its own caller scope
    // and tagged with the calling label so findings distinguish instantiations.
    const list = sgs(r.value.resources)
    expect(list).toHaveLength(2)
    const cidrs = list.map((s) => s.ingress[0]?.cidrBlocks[0]).sort()
    expect(cidrs).toEqual([
      { kind: 'literal', value: '0.0.0.0/0' },
      { kind: 'literal', value: '10.0.0.0/8' },
    ])
    const labels = list.map((s) => s.file.match(/\(([^)]+)\)$/)?.[1]).sort()
    expect(labels).toEqual(['bad', 'good'])
  })

  it('resolves a caller input that is itself a var (resolved in caller scope)', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "my_cidrs" {
  type    = list(string)
  default = ["0.0.0.0/0"]
}

module "db" {
  source        = "../../modules/rds"
  allowed_cidrs = var.my_cidrs
}`),
      'modules/rds/main.tf': moduleRds,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const sg = sgs(r.value.resources)[0]
    expect(sg?.ingress[0]?.cidrBlocks[0]).toEqual({
      kind: 'literal',
      value: '0.0.0.0/0',
    })
  })

  it('skips a remote (git::/registry) source — not followed, recorded as a skip (doc 08 DoD)', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source        = "git::https://example.com/rds.git"
  allowed_cidrs = ["0.0.0.0/0"]
}`),
      'modules/rds/main.tf': moduleRds,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // Remote source not followed; env/prd has no direct resources.
    expect(r.value.resources).toHaveLength(0)
    // But the gap is recorded (never a silent pass).
    expect(r.value.skips).toHaveLength(1)
    const skip = skipByLabel(r.value.skips, 'db')
    expect(skip?.source).toBe('git::https://example.com/rds.git')
    expect(skip?.reason).toMatch(/remote/)
  })

  it('skips a source that escapes the scanned project root — confinement, recorded as a skip', async () => {
    // A dir OUTSIDE the project root holds a valid module; even though
    // `../../../<sibling>` resolves to a real module on disk, followModules
    // must not leave the scanned project.
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source        = "../../../pluvian-outside-mod"
  allowed_cidrs = ["0.0.0.0/0"]
}`),
      'modules/rds/main.tf': moduleRds,
    })
    const sibling = path.join(path.dirname(dir), 'pluvian-outside-mod')
    fs.mkdirSync(sibling, { recursive: true })
    fs.writeFileSync(path.join(sibling, 'main.tf'), moduleRds)
    dirs.push(() => fs.rmSync(sibling, { recursive: true, force: true }))

    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.resources).toHaveLength(0)
    const skip = skipByLabel(r.value.skips, 'db')
    expect(skip?.reason).toMatch(/outside the scanned project/)
  })

  it('skips a non-existent module dir — recorded as a skip (not silently passed)', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source        = "../../no-such-module"
  allowed_cidrs = ["0.0.0.0/0"]
}`),
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.resources).toHaveLength(0)
    const skip = skipByLabel(r.value.skips, 'db')
    expect(skip?.reason).toMatch(/not found/)
  })

  it('threads only non-meta inputs — count/version/providers do not become var.*', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source        = "../../modules/rds"
  version       = "1.2.3"
  count         = 1
  providers     = { aws = aws }
  depends_on    = [aws_vpc.main]
  allowed_cidrs = ["0.0.0.0/0"]
}`),
      'modules/rds/main.tf': moduleRds,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const list = sgs(r.value.resources)
    expect(list).toHaveLength(1)
    expect(list[0]?.ingress[0]?.cidrBlocks[0]).toEqual({
      kind: 'literal',
      value: '0.0.0.0/0',
    })
  })

  it('count = 0 disables the module silently — no resources, no skip note (correct, not a gap)', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source        = "../../modules/rds"
  count         = 0
  allowed_cidrs = ["0.0.0.0/0"]
}`),
      'modules/rds/main.tf': moduleRds,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.resources).toHaveLength(0)
    // count=0 is intentional absence — no could-not-evaluate gap recorded.
    expect(r.value.skips).toHaveLength(0)
  })

  it('count = var.disabled (resolving to 0) disables the module silently', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "disabled" {
  type    = number
  default = 0
}

module "db" {
  source        = "../../modules/rds"
  count         = var.disabled
  allowed_cidrs = ["0.0.0.0/0"]
}`),
      'modules/rds/main.tf': moduleRds,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.resources).toHaveLength(0)
    expect(r.value.skips).toHaveLength(0)
  })

  it('count = var.dont_know (unresolvable) is followed once (honest, no expansion)', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "dont_know" {
  type = bool
  # no default
}

module "db" {
  source        = "../../modules/rds"
  count         = var.dont_know
  allowed_cidrs = ["0.0.0.0/0"]
}`),
      'modules/rds/main.tf': moduleRds,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // Cannot prove count==0 → follow once (honest; no key expansion in v1).
    expect(r.value.resources).toHaveLength(1)
    expect(r.value.skips).toHaveLength(0)
  })

  it('skip notes cite the caller file path relative to projectRoot and the block line', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`# line 1 comment
# line 2
module "db" {
  source        = "git::https://example.com/rds.git"
  allowed_cidrs = ["0.0.0.0/0"]
}`),
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const skip = skipByLabel(r.value.skips, 'db')
    expect(skip?.file).toMatch(/env[/]prd[/]main\.tf$/)
    // `module "db"` is on line 3 of the caller file.
    expect(skip?.line).toBe(3)
  })
})

describe('parseTf — nested modules (doc 08 tranche 5: module → module)', () => {
  // env → modules/outer → modules/inner. The inner module declares a SG
  // whose cidr_blocks comes from a var the OUTER module threads in from a
  // var the ENV threads in. Two hops of scope-threading must land in the SG.
  const innerModule = `
variable "cidrs" { type = list(string) }

resource "aws_security_group" "this" {
  ingress {
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = var.cidrs
  }
}
`
  const outerModule = `
variable "allowed_cidrs" { type = list(string) }

module "inner_db" {
  source = "../inner"
  cidrs  = var.allowed_cidrs
}
`

  it('follows a nested module chain — callers inputs thread two hops to a concrete verdict', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source        = "../../modules/outer"
  allowed_cidrs = ["0.0.0.0/0"]
}`),
      'modules/outer/main.tf': outerModule,
      'modules/inner/main.tf': innerModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // Only the inner module has a resource; it must be reached two hops down.
    const list = sgs(r.value.resources)
    expect(list).toHaveLength(1)
    expect(list[0]?.ingress[0]?.cidrBlocks[0]).toEqual({
      kind: 'literal',
      value: '0.0.0.0/0',
    })
    // Trace traverses BOTH hops with the per-instantiation label chain — the
    // outer (db) label appears before the inner (inner_db) leaf resource.
    const trace = list[0]?.file ?? ''
    expect(trace).toMatch(/\(db\)/)
    expect(trace).toMatch(/modules[/]inner[/]main\.tf \(inner_db\)$/)
    expect(trace).toMatch(/modules[/]outer[/]main\.tf/)
    expect(r.value.skips).toHaveLength(0)
  })

  it('two independent paths to the same leaf module are evaluated once per path', async () => {
    // env → outer_a → inner (cidrs from root var A)
    // env → outer_b → inner (cidrs from root var B)
    // Per-instance isolation + nested recursion: inner is evaluated twice,
    // each with the scoped cidrs of its path, producing 2 distinct SGs.
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "a" {
  source        = "../../modules/outer"
  allowed_cidrs = ["10.0.0.0/8"]
}
module "b" {
  source        = "../../modules/outer"
  allowed_cidrs = ["0.0.0.0/0"]
}`),
      'modules/outer/main.tf': outerModule,
      'modules/inner/main.tf': innerModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const list = sgs(r.value.resources)
    expect(list).toHaveLength(2)
    const cidrs = list
      .map((s) => (s.ingress[0]?.cidrBlocks[0] as { value?: string }).value)
      .sort()
    expect(cidrs).toEqual(['0.0.0.0/0', '10.0.0.0/8'])
  })

  it('detects a module cycle and records a skip rather than looping', async () => {
    // outer calls inner, inner calls outer (a mutual cycle). followModules
    // must bound via the path-stack and emit a cycle skip — NOT recurse
    // forever or false-violate.
    const cycleOuter = `
module "back" {
  source = "../inner"
}
`
    const cycleInner = `
module "back" {
  source = "../outer"
}
`
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source = "../../modules/outer"
}`),
      'modules/outer/main.tf': cycleOuter,
      'modules/inner/main.tf': cycleInner,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // No resources on either side (only module blocks), and at least one
    // cycle skip is recorded.
    expect(r.value.resources).toHaveLength(0)
    expect(r.value.skips.length).toBeGreaterThanOrEqual(1)
    expect(r.value.skips.some((s) => /cycle/i.test(s.reason))).toBe(true)
  })
})

describe('parseTf — for_each on module blocks (doc 08 tranche 5)', () => {
  const forEachModule = `
variable "env_name" { type = string }

resource "aws_security_group" "this" {
  ingress {
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = ["${'${each.value}'}"]
  }
  tags = { env = "${'${each.value}'}" }
}
`

  it('expands for_each over a literal map — one instance per key, each.value threaded', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source   = "../../modules/rds"
  for_each = {
    dev = "10.0.0.0/8"
    prd = "0.0.0.0/0"
  }
  env_name = each.key
}`),
      'modules/rds/main.tf': forEachModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // Two SG instances — one per for_each key — each with its own cidr.
    const list = sgs(r.value.resources)
    expect(list).toHaveLength(2)
    const cidrs = list
      .map((s) => (s.ingress[0]?.cidrBlocks[0] as { value?: string }).value)
      .sort()
    expect(cidrs).toEqual(['0.0.0.0/0', '10.0.0.0/8'])
    // Per-key trace label: (db[<key>]) — distinguishable instantiations.
    const labelOf = (s: { file: string }) =>
      s.file.match(/\((db\[[^\]]+\])\)/)?.[1]
    expect(list.map(labelOf).sort()).toEqual(['db[dev]', 'db[prd]'])
    expect(r.value.skips).toHaveLength(0)
  })

  it('expands for_each over a var-resolved list — caller default threads to elements', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "envs" {
  type    = list(string)
  default = ["dev", "prd"]
}

module "db" {
  source   = "../../modules/rds"
  for_each = var.envs
}`),
      'modules/rds/main.tf': forEachModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const list = sgs(r.value.resources)
    expect(list).toHaveLength(2)
    // Per-instance trace shows the for_each element as the key (toset rule).
    const labels = list
      .map((s) => s.file.match(/\(db\[([^\]]+)\]\)/)?.[1])
      .sort()
    expect(labels).toEqual(['dev', 'prd'])
  })

  it('for_each = toset([...]) now expands per element (compound-input closure)', async () => {
    // The ROADMAP "compound caller inputs" gap is closed: toset/tolist/concat/
    // flatten over resolvable list arguments are statically evaluated, so
    // `for_each = toset(["dev","prd"])` expands to two real instances with
    // each.value threaded — exactly like the bare-list and var-resolved-list
    // cases above. (Was: followed once honestly, each.value unresolved — the
    // documented limitation, now lifted.)
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "db" {
  source   = "../../modules/rds"
  for_each = toset(["dev", "prd"])
}`),
      'modules/rds/main.tf': forEachModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const list = sgs(r.value.resources)
    expect(list).toHaveLength(2)
    // Per-instance trace carries the element as the [key] suffix.
    const labels = list
      .map((s) => s.file.match(/\(db\[([^\]]+)\]\)/)?.[1])
      .sort()
    expect(labels).toEqual(['dev', 'prd'])
    // each.value resolves to the element per instance (the set elements are
    // "dev"/"prd", threaded into cidr_blocks = ["${each.value}"]).
    const cidrs = list
      .map((s) => (s.ingress[0]?.cidrBlocks[0] as { value?: string }).value)
      .sort()
    expect(cidrs).toEqual(['dev', 'prd'])
    expect(r.value.skips).toHaveLength(0)
  })

  it('for_each = var.x (var no default — unresolvable) — followed once (honest)', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "unset" {
  type = list(string)
}

module "db" {
  source   = "../../modules/rds"
  for_each = var.unset
}`),
      'modules/rds/main.tf': forEachModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(sgs(r.value.resources)).toHaveLength(1)
  })
})

// E1 (2.5.0, step 7b): `each.*` belongs to the block that declares the
// `for_each`. A module call's arguments are written in the CALLER's file, and
// their `each.*` is that call's element — never an enclosing call's, and never
// the element of a resource's own `for_each` inside the child. Before the fix
// a nested call resolved its arguments against the scope of the enclosing
// instance, which already had the OUTER element bound: `inner[x]` read the
// outer value and a plaintext listener passed silently.
describe('parseTf — each.* comes from the block that declares for_each (E1)', () => {
  const listenerModule = `
variable "proto" { type = string }

resource "aws_lb_listener" "l" {
  protocol = var.proto
}
`
  /** listener protocol per instance label (`inner[x]` → `HTTP`), `?` = unresolved. */
  const protocols = (rs: NormalizedResource[]): Record<string, string> =>
    Object.fromEntries(
      rs
        .filter((x) => x.type === 'aws_lb_listener')
        .map((x) => {
          const label = x.file.match(/\(([^()]*)\)$/)?.[1] ?? x.file
          const p = x.attributes.protocol
          const key =
            x.instanceKey !== undefined ? `${label}{${x.instanceKey}}` : label
          return [key, p?.kind === 'literal' ? String(p.value) : '?']
        }),
    )

  it('a nested keyed call reads its OWN element, not the enclosing one', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "outer" {
  source   = "../../modules/outer"
  for_each = { a = "HTTPS" }
}`),
      'modules/outer/main.tf': `module "inner" {
  source   = "../inner"
  for_each = { x = "HTTP", y = "HTTPS" }
  proto    = each.value
}`,
      'modules/inner/main.tf': listenerModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(protocols(r.value.resources)).toEqual({
      'inner[x]': 'HTTP',
      'inner[y]': 'HTTPS',
    })
  })

  it('a nested call with an unresolvable for_each binds no each.* (not the enclosing one)', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "outer" {
  source   = "../../modules/outer"
  for_each = { a = "HTTPS" }
}`),
      'modules/outer/main.tf': `variable "unset" { type = map(string) }

module "inner" {
  source   = "../inner"
  for_each = var.unset
  proto    = each.value
}`,
      'modules/inner/main.tf': listenerModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // Followed once, honestly: the protocol is unknown, not the outer "HTTPS".
    expect(protocols(r.value.resources)).toEqual({ inner: '?' })
  })

  it("a call argument is not re-read against a child resource's own for_each", async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "m" {
  source   = "../../modules/inner"
  for_each = { a = "HTTPS" }
  proto    = each.value
}`),
      'modules/inner/main.tf': `variable "proto" { type = string }

resource "aws_lb_listener" "l" {
  for_each = toset(["k"])
  protocol = var.proto
}`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // var.proto is the CALL's element ("HTTPS"), not the resource's key "k".
    expect(protocols(r.value.resources)).toEqual({ 'm[a]{k}': 'HTTPS' })
  })

  it("a resource's unresolvable for_each binds no each.* inside a for_each'd module", async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "m" {
  source   = "../../modules/inner"
  for_each = { a = "HTTPS" }
}`),
      'modules/inner/main.tf': `variable "unset" { type = map(string) }

resource "aws_lb_listener" "l" {
  for_each = var.unset
  protocol = each.value
}`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // The resource's OWN element is unknown — not the module call's "HTTPS".
    expect(protocols(r.value.resources)).toEqual({ 'm[a]': '?' })
  })

  // An argument left unresolved was stored raw and re-read in the CHILD's
  // scope, where `var.p` is the child's own variable: the outer field was lost.
  it("an enclosing call's each.value.<field> passed down through a variable keeps the enclosing element", async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "outer" {
  source   = "../../modules/outer"
  for_each = { a = { p = "HTTP" } }
  p        = each.value.p
}`),
      'modules/outer/main.tf': `variable "p" { type = string }

module "inner" {
  source   = "../inner"
  for_each = { x = "HTTPS" }
  proto    = var.p
}`,
      'modules/inner/main.tf': listenerModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // var.p is the OUTER element's field — the inner element is irrelevant.
    expect(protocols(r.value.resources)).toEqual({ 'inner[x]': 'HTTP' })
  })

  it("a nested call's each.key is its own key, not the enclosing one", async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "outer" {
  source   = "../../modules/outer"
  for_each = { a = "unused" }
}`),
      'modules/outer/main.tf': `module "inner" {
  source   = "../inner"
  for_each = { HTTP = { p = "x" }, HTTPS = { p = "y" } }
  proto    = each.key
}`,
      'modules/inner/main.tf': listenerModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(protocols(r.value.resources)).toEqual({
      'inner[HTTP]': 'HTTP',
      'inner[HTTPS]': 'HTTPS',
    })
  })
})

// Found by the 7b security gate (pre-existing, same class as E1): an argument
// whose each.* could not be substituted was stored raw, and a child resource
// with its OWN for_each re-bound `each` and read the resource's element.
describe('parseTf — a call argument never re-binds to a child resource’s for_each', () => {
  it('valid Terraform: a field of an element that is a variable reaches the child', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "cfg" {
  default = { protocol = "HTTP" }
}

module "m" {
  source   = "../../modules/inner"
  for_each = { a = var.cfg }
  proto    = each.value.protocol
}`),
      'modules/inner/main.tf': `variable "proto" { type = string }

resource "aws_lb_listener" "l" {
  for_each = { web = { protocol = "HTTPS" } }
  protocol = var.proto
}`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const l = r.value.resources.find((x) => x.type === 'aws_lb_listener')
    // The call's element is HTTP (a plaintext listener) — not the resource's HTTPS.
    expect(l?.attributes.protocol).toEqual({ kind: 'literal', value: 'HTTP' })
  })

  it('an unresolvable call for_each leaves the argument unknown inside a keyed child resource', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "protos" { type = map(string) }

module "m" {
  source   = "../../modules/inner"
  for_each = var.protos
  proto    = each.value
}`),
      'modules/inner/main.tf': `variable "proto" { type = string }

resource "aws_lb_listener" "l" {
  for_each = toset(["HTTPS"])
  protocol = var.proto
}`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const l = r.value.resources.find((x) => x.type === 'aws_lb_listener')
    expect(l?.attributes.protocol?.kind).toBe('unresolved')
  })
})

// Found by the 7b quality gate (pre-existing): a caller var inside a LIST
// argument was passed raw and read against the child's same-named variable.
describe('parseTf — a caller var inside a list argument is the caller’s', () => {
  it('cidrs = [var.cidr] reaches the child as the caller’s value', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "cidr" {
  default = "0.0.0.0/0"
}

module "db" {
  source        = "../../modules/rds"
  allowed_cidrs = [var.cidr]
}`),
      'modules/rds/main.tf': `variable "cidr" {
  default = "10.0.0.0/8"
}
${moduleRds}`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const sg = sgs(r.value.resources)[0]
    expect(sg?.ingress[0]?.cidrBlocks[0]).toEqual({
      kind: 'literal',
      value: '0.0.0.0/0',
    })
  })
})

// Found by the 7b quality gate (pre-existing): a data source is not expanded
// per element, but its own `for_each` still means its `each.*` is not the
// module call's.
describe('parseTf — a data source with its own for_each does not see the call’s each.*', () => {
  it('an unexpanded data for_each leaves each.* unknown', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "m" {
  source   = "../../modules/ami"
  for_each = { a = "self" }
}`),
      'modules/ami/main.tf': `variable "unset" { type = map(string) }

data "aws_ami" "x" {
  for_each = var.unset
  owners   = [each.value]
}`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const ami = r.value.resources.find((x) => x.type === 'data.aws_ami')
    expect(ami).toBeDefined()
    expect(JSON.stringify(ami)).not.toContain('"self"')
  })
})

// Found by the 7b security gate: the unknown placeholder is itself a `var`
// reference, so a module must never be able to give that name a value.
describe('parseTf — the unknown argument placeholder cannot be given a value', () => {
  const encrypted = (rs: NormalizedResource[]) =>
    rs.find((x) => x.type === 'aws_db_instance')?.attributes.storage_encrypted

  const child = (extra: string) => `variable "storage_encrypted" {}
${extra}
resource "aws_db_instance" "x" {
  storage_encrypted = var.storage_encrypted
}`

  it('not by a child variable of that name', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "enc" {}

module "db" {
  source            = "../../modules/m"
  storage_encrypted = var.enc
}`),
      'modules/m/main.tf':
        child(`variable "__pluvian_unknown_module_argument__" {
  default = true
}`),
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(encrypted(r.value.resources)?.kind).toBe('unresolved')
  })

  it('not by a caller argument of that name', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "enc" {}

module "db" {
  source                              = "../../modules/m"
  storage_encrypted                   = var.enc
  __pluvian_unknown_module_argument__ = true
}`),
      'modules/m/main.tf': child(''),
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(encrypted(r.value.resources)?.kind).toBe('unresolved')
  })

  // Found by the 7b round-3 gates: the unknown is looked up in the CALLER's
  // scope too, and the caller can be the root module.
  it('not by a root variable of that name', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]:
        caller(`variable "__pluvian_unknown_module_argument__" {
  default = true
}

variable "dbs" {}

module "db" {
  source            = "../../modules/m"
  for_each          = var.dbs
  storage_encrypted = each.value
}`),
      'modules/m/main.tf': child(''),
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(encrypted(r.value.resources)?.kind).toBe('unresolved')
  })
})

// The child's own `each.*` (pluvian convention, tranche 5) is the caller's
// element resolved where it is written — never caller text read against the
// child's variables of the same name.
describe('parseTf — the child’s each.* is the caller’s element', () => {
  it('a key that is a caller ref (`toset(local.names)`, names = [var.a]) is the caller’s value in the child', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "a" {
  default = "HTTP"
}

locals {
  names = [var.a]
}

module "m" {
  source   = "../../modules/l"
  for_each = toset(local.names)
}`),
      'modules/l/main.tf': `variable "a" {
  default = "HTTPS"
}

resource "aws_lb_listener" "l" {
  protocol = each.key
}`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const l = r.value.resources.find((x) => x.type === 'aws_lb_listener')
    expect(l?.attributes.protocol).toEqual({ kind: 'literal', value: 'HTTP' })
  })

  it('for_each = { a = var.cfg } with an unset caller var is unknown in the child', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`variable "cfg" {}

module "db" {
  source   = "../../modules/m"
  for_each = { a = var.cfg }
}`),
      'modules/m/main.tf': `variable "cfg" {
  default = true
}

resource "aws_db_instance" "x" {
  storage_encrypted = each.value
}`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const db = r.value.resources.find((x) => x.type === 'aws_db_instance')
    expect(db?.attributes.storage_encrypted?.kind).toBe('unresolved')
  })
})

describe('parseTf — direct (non-module) behavior', () => {
  it('returns PathNotFound when the terraform directory is missing', async () => {
    const r = await parseTf(root('./no/such/terraform/dir'))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.kind).toBe('PathNotFound')
  })

  // Terraform reads the files directly in a directory. With the code one level
  // down, nothing was read, and the check passed.
  describe('a root with no Terraform files', () => {
    const errorOf = async (
      files: Record<string, string>,
      root = 'terraform',
    ) => {
      const dir = scratch(files)
      const r = await parseTf(path.join(dir, root), dir)
      return r.ok ? undefined : r.error
    }

    it('is an error that names the subfolders that have some', async () => {
      expect(
        await errorOf({
          'terraform/prod/main.tf': '',
          'terraform/dev/main.tf.json': '{}',
          'elsewhere/main.tf': '',
        }),
      ).toEqual({
        kind: 'NoTerraformFiles',
        path: './terraform',
        subfolders: ['./terraform/dev', './terraform/prod'],
        more: false,
      })
    })

    it('is an error when the subfolders have none either', async () => {
      expect(await errorOf({ 'terraform/README.md': '' })).toEqual({
        kind: 'NoTerraformFiles',
        path: './terraform',
        subfolders: [],
        more: false,
      })
    })

    it('is an error when only OpenTofu files are in it', async () => {
      expect((await errorOf({ 'terraform/main.tofu': '' }))?.kind).toBe(
        'NoTerraformFiles',
      )
    })

    it('names the project itself as "."', async () => {
      expect(await errorOf({ 'dev/main.tf': '' }, '.')).toEqual({
        kind: 'NoTerraformFiles',
        path: '.',
        subfolders: ['./dev'],
        more: false,
      })
    })

    it('names one that starts with two dots', async () => {
      expect(await errorOf({ '..m/x/main.tf': '' }, '..m')).toMatchObject({
        path: './..m',
        subfolders: ['./..m/x'],
      })
    })

    // With `.pluvian/pluvian.json`, paths start in `.pluvian`.
    it('names a root outside the config’s folder as the config does', async () => {
      const dir = scratch({ 'terraform/dev/main.tf': '', '.pluvian/x': '' })
      const r = await parseTf(
        path.join(dir, 'terraform'),
        path.join(dir, '.pluvian'),
      )
      expect(r).toEqual({
        ok: false,
        error: {
          kind: 'NoTerraformFiles',
          path: '../terraform',
          subfolders: ['../terraform/dev'],
          more: false,
        },
      })
    })

    it.each([
      ['an empty file', { 'terraform/main.tf': '' }],
      ['one in JSON', { 'terraform/main.tf.json': '{}' }],
      ['an override file', { 'terraform/override.tf': '' }],
      [
        'one beside subfolders',
        { 'terraform/versions.tf': '', 'terraform/dev/main.tf': '' },
      ],
    ])('is not one with %s', async (_, files) => {
      expect(await errorOf(files as Record<string, string>)).toBeUndefined()
    })

    // Terraform makes nothing of such a module, so there is nothing to find.
    it('is not a module that has none', async () => {
      const files = {
        'terraform/main.tf': 'module "x" {\n  source = "./x"\n}\n',
        'terraform/x/README.md': '',
      }
      expect(await errorOf(files)).toBeUndefined()
    })
  })
})

// Provider default_tags declared at the root are inherited by every resource,
// including those reached through followed modules (Terraform provider
// inheritance). A child module with NO provider block of its own inherits the
// root's defaults — so a mustHaveTags rule on the module's resource should
// pass when the tag is supplied by the root provider, not flag a violation.
describe('parseTf — provider default_tags inheritance into modules', () => {
  const taglessModule = `
resource "aws_s3_bucket" "this" {
  bucket = "mod-bucket"
}
`

  it('a followed module inherits the root provider default_tags', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`provider "aws" {
  default_tags {
    tags = {
      Env = "prod"
    }
  }
}

module "b" {
  source = "../../modules/bucket"
}`),
      'modules/bucket/main.tf': taglessModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.resources).toHaveLength(1)
    const b = r.value.resources[0]!
    // The module resource has no tags block, but inherits Env from the root
    // provider → resolved with [Env], not resolved-empty.
    expect(b.tags.kind).toBe('resolved')
    if (b.tags.kind === 'resolved') expect(b.tags.keys).toEqual(['Env'])
  })

  it('a child module with its own provider defaults merges with inherited (union, child wins)', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`provider "aws" {
  default_tags {
    tags = {
      Env = "prod"
    }
  }
}

module "b" {
  source = "../../modules/bucket"
}`),
      'modules/bucket/main.tf': `provider "aws" {
  default_tags {
    tags = {
      Team = "infra"
    }
  }
}

resource "aws_s3_bucket" "this" {
  bucket = "mod-bucket"
}`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const b = r.value.resources[0]!
    expect(b.tags.kind).toBe('resolved')
    if (b.tags.kind === 'resolved')
      expect(b.tags.keys.sort()).toEqual(['Env', 'Team'])
  })

  it('a nested (two-deep) module inherits the root provider defaults through the chain', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`provider "aws" {
  default_tags {
    tags = {
      Env = "prod"
    }
  }
}

module "outer" {
  source = "../../modules/outer"
}`),
      'modules/outer/main.tf': `module "inner" {
  source = "../inner"
}`,
      'modules/inner/main.tf': taglessModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const b = r.value.resources[0]!
    expect(b.tags.kind).toBe('resolved')
    if (b.tags.kind === 'resolved') expect(b.tags.keys).toEqual(['Env'])
  })

  it('a root with no provider block leaves a tagless module resource resolved-empty', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "b" {
  source = "../../modules/bucket"
}`),
      'modules/bucket/main.tf': taglessModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const b = r.value.resources[0]!
    expect(b.tags.kind).toBe('resolved')
    if (b.tags.kind === 'resolved') expect(b.tags.keys).toEqual([])
  })
})

// A module call's `providers = { aws = aws.dr }` remaps the child's DEFAULT
// provider to the parent's `aws.dr` alias — so a child resource with no
// explicit `provider` arg inherits alias "dr" (#13, closes #9 across module
// boundaries). An explicit `provider = aws.x` on a child resource wins and is
// NOT remapped.
describe('parseTf — module providers map remaps child provider alias (#13)', () => {
  const childModule = `
resource "aws_instance" "default_prov" {
  ami = "ami-1"
}

resource "aws_instance" "explicit_prov" {
  ami      = "ami-2"
  provider = aws.staging
}
`

  it("a child resource on the default provider inherits the parent's alias", async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`provider "aws" {
  alias  = "dr"
  region = "us-west-2"
}

module "m" {
  source   = "../../modules/mod"
  providers = {
    aws = aws.dr
  }
}`),
      'modules/mod/main.tf': childModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const def = r.value.resources.find((x) => x.name === 'default_prov')
    // default-provider child → remapped to "dr"
    expect(def?.providerAlias).toBe('dr')
  })

  it('an explicit provider on a child resource is NOT remapped', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`provider "aws" {
  alias  = "dr"
  region = "us-west-2"
}

module "m" {
  source   = "../../modules/mod"
  providers = {
    aws = aws.dr
  }
}`),
      'modules/mod/main.tf': childModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const expl = r.value.resources.find((x) => x.name === 'explicit_prov')
    // explicit `provider = aws.staging` wins → "staging", not remapped to "dr"
    expect(expl?.providerAlias).toBe('staging')
  })

  // Terraform refuses it, so it is no name. Parentheses round a reference go,
  // and must not make one of it first.
  it('a provider in parentheses is no name', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: `
resource "aws_instance" "a" {
  ami      = (var.ami)
  provider = (aws.west)
}
resource "aws_instance" "b" {
  provider = aws.west
}
`,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const alias = (name: string) =>
      r.value.resources.find((x) => x.name === name)?.providerAlias
    expect(alias('a')).not.toBe('west')
    expect(alias('b')).toBe('west')
  })

  it('a module call with no providers map leaves child defaults un-aliased', async () => {
    const dir = scratch({
      [`${ENV}/main.tf`]: caller(`module "m" {
  source = "../../modules/mod"
}`),
      'modules/mod/main.tf': childModule,
    })
    const r = await scan(dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const def = r.value.resources.find((x) => x.name === 'default_prov')
    expect(def?.providerAlias).toBeUndefined()
  })
})

// One root's modules share what each text names (`SharedTexts`, outside.ts):
// a module's text is scanned once, not once per instance.
describe('parseTf — shared texts', () => {
  it("sets the root's shared texts (passed on to its modules: call-args)", async () => {
    const keep = vi.spyOn(SharedTexts.prototype, 'keep')
    try {
      const dir = scratch({
        [`${ENV}/main.tf`]: `locals {
  x = "a"
}
module "m" {
  source = "../../modules/m"
  a      = "\${local.x}-b"
}
`,
        'modules/m/main.tf': `variable "a" {}
`,
      })
      const r = await scan(dir)
      expect(r.ok).toBe(true)
      expect(keep).toHaveBeenCalledWith('${local.x}-b', [
        { root: 'local', key: 'local.x' },
      ])
    } finally {
      keep.mockRestore()
    }
  })
})

describe("parseTf — a finding's line is the block's own", () => {
  // Above each real block: the same block commented out both ways, and its
  // text in a heredoc. Each real header ends in `# live <n>`.
  const decoys = (header: string, n: number): string =>
    [
      `# ${header} {`,
      '# }',
      '/*',
      `${header} {`,
      '}',
      '*/',
      `output "decoy_${n}" {`,
      '  value = <<EOT',
      `${header} {`,
      '}',
      'EOT',
      '}',
    ].join('\n')
  const HEADERS = [
    'resource "aws_security_group" "web"',
    'data "aws_ami" "base"',
    'resource "acme_thing" "unknown"',
    'data "acme_thing" "unknown"',
    'output "secret"',
    'variable "password"',
    'locals',
    'terraform',
    'module "remote"',
  ]
  const BODY: Record<string, string> = {
    locals: 'token = "x"',
    'module "remote"': 'source = "git::https://example.com/net.git"',
  }
  const MAIN = HEADERS.map(
    (h, n) => `${decoys(h, n)}\n${h} { # live ${n}\n  ${BODY[h] ?? ''}\n}\n`,
  ).join('\n')
  const live = (n: number): number =>
    MAIN.split('\n').findIndex((l) => l.endsWith(`# live ${n}`)) + 1

  it.each([
    ['in a root file', (dir: string) => dir, ''],
    ['in a followed module', (dir: string) => path.join(dir, 'env'), 'mod/'],
  ])('%s', async (_, scanned, at) => {
    const dir = scratch({
      [`${at}main.tf`]: MAIN,
      ...(at && { 'env/main.tf': 'module "m" {\n  source = "../mod"\n}\n' }),
    })
    const r = await parseTf(scanned(dir), dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const v = r.value
    const main = <T extends { file: string }>(found: readonly T[]): T[] =>
      found.filter((f) => f.file.includes(`${at}main.tf`))
    const named = <T extends { name: string }>(
      found: readonly T[],
      n: string,
    ) => found.find((f) => f.name === n)
    expect({
      resource: named(v.resources, 'web')?.line,
      data: named(v.resources, 'base')?.line,
      ungoverned: v.ungoverned.map((u) => u.line),
      output: named(v.outputs, 'secret')?.line,
      variable: named(v.bindings, 'password')?.line,
      local: named(v.bindings, 'token')?.line,
      settings: main(settingsOf(v)).map((s) => s.line),
      call: v.moduleCalls.find((m) => m.label === 'remote')?.line,
      skip: skipByLabel(v.skips, 'remote')?.line,
    }).toEqual({
      resource: live(0),
      data: live(1),
      ungoverned: [live(2), live(3)],
      output: live(4),
      variable: live(5),
      local: live(6),
      settings: [live(7)],
      call: live(8),
      skip: live(8),
    })
  })

  it('a local is reported on its own `locals` block', async () => {
    const dir = scratch({
      'main.tf': 'locals {\n  a = 1\n}\n\nlocals {\n  b = 2\n  c = 3\n}\n',
    })
    const r = await parseTf(dir, dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.bindings.map((b) => [b.name, b.line])).toEqual([
      ['a', 1],
      ['b', 5],
      ['c', 5],
    ])
  })

  it('a directory gives the `terraform` blocks of its files together', async () => {
    const blocks = 'terraform {\n}\n\nterraform {\n}\n'
    const dir = scratch({
      'a.tf': `${blocks}module "m" {\n  source = "./m"\n}\n`,
      'b.tf': `\n${blocks}`,
      'm/main.tf': `\n\n${blocks}module "n" {\n  source = "./n"\n}\n`,
      'm/n/main.tf': `\n\n\n${blocks}`,
    })
    const r = await parseTf(dir, dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(
      settingsOf(r.value).map((s) => [
        `${s.file}:${s.line}`,
        ...s.blocks.map((b) => `${b.file}:${b.line}`),
      ]),
    ).toEqual([
      ['a.tf:1', 'a.tf:1', 'a.tf:4', 'b.tf:2', 'b.tf:5'],
      ['m/main.tf (m):3', 'm/main.tf (m):3', 'm/main.tf (m):6'],
      [
        'm/main.tf (m) › m/n/main.tf (n):4',
        'm/main.tf (m) › m/n/main.tf (n):4',
        'm/main.tf (m) › m/n/main.tf (n):7',
      ],
    ])
  })

  it('every call of a module has its own', async () => {
    const dir = scratch({
      'main.tf':
        'module "m" {\n  source   = "./m"\n  for_each = toset(["a", "b"])\n}\n',
      'm/backend.tf': 'terraform {\n}\n',
      'm/versions.tf': 'terraform {\n}\n',
    })
    const r = await parseTf(dir, dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(settingsOf(r.value).map((s) => s.blocks.map((b) => b.file))).toEqual(
      [
        ['m/backend.tf (m[a])', 'm/versions.tf (m[a])'],
        ['m/backend.tf (m[b])', 'm/versions.tf (m[b])'],
      ],
    )
  })

  // Whether a provider is in use decides if it must be pinned.
  describe('the providers in use', () => {
    const used = (files: Record<string, string>) => usedIn(scratch(files))
    const usedIn = async (dir: string) => {
      const r = await parseTf(dir, dir)
      if (!r.ok) throw new Error(JSON.stringify(r.error))
      const { settings } = r.value
      return [settings, ...settings.modules].map(
        (s) => (s.off ? 'off: ' : '') + [...s.providers].sort().join(' '),
      )
    }
    const call = (label: string, source: string, more = '') =>
      `module "${label}" {\n  source = "${source}"\n${more}}\n`

    it('are those of all files of a directory, for each module', async () => {
      expect(
        await used({
          'a.tf': `provider "aws" {\n}\n${call('m', './m')}`,
          'b.tf': 'data "google_project" "p" {\n}\n',
          'm/main.tf': `resource "azurerm_x" "y" {\n}\n${call('n', '../n')}`,
          'n/main.tf': 'resource "random_id" "r" {\n}\n',
        }),
      ).toEqual(['aws google', 'azurerm', 'random'])
    })

    it('are of every block of every file, also of an override file', async () => {
      const both = (first: string, second: string) =>
        used({ 'main.tf': `${first}\n${second}\n`, 'n/a.tf': '' })
      const check = (label: string, type: string) =>
        `check "${label}" {\n  data "${type}" "d" {\n  }\n}`
      expect(await both(call('a', 'a/b/c'), call('b', 'a/b/aws'))).toEqual([
        'aws c',
      ])
      expect(
        await both(
          'import {\n  to = x_y.z\n  id = "z"\n}',
          'import {\n  to = aws_x.y\n  id = "y"\n}',
        ),
      ).toEqual(['aws x'])
      expect(
        await both(
          'removed {\n  from = x_y.z\n}',
          'removed {\n  from = aws_x.y\n}',
        ),
      ).toEqual(['aws x'])
      expect(await both(check('a', 'x_y'), check('b', 'aws_x'))).toEqual([
        'aws x',
      ])
      expect(
        await both(
          'resource "x_y" "a" {\n}',
          'resource "x_y" "b" {\n  provider = aws\n}',
        ),
      ).toEqual(['aws x'])
      expect(
        await used({
          'main.tf': 'resource "x_y" "z" {\n}\n',
          'x_override.tf': 'resource "x_y" "z" {\n  provider = aws\n}\n',
        }),
      ).toEqual(['aws x'])
      expect(
        await used({
          'main.tf': call('m', './m'),
          'm/a.tf': 'resource "aws_x" "y" {\n}\n',
          'm/b.tf': 'resource "x_y" "z" {\n}\n',
        }),
      ).toEqual(['', 'aws x'])
    })

    // Terraform installs its providers all the same.
    describe('of a module that is off', () => {
      const OFF = '  count = 0\n'
      const files = (more: string) => ({
        'main.tf': `variable "n" {\n  default = 0\n}\n${call('m', './m', more)}`,
        'm/main.tf': `resource "google_x" "y" {\n}\n${call('n', '../n')}`,
        'n/main.tf': `resource "azurerm_x" "y" {\n}\n${call('far', 'a/b/aws')}`,
      })

      it.each([OFF, '  count = var.n\n', '  for_each = toset([])\n'])(
        'count, and those of the modules it calls: %j',
        async (more) => {
          expect(await used(files(more))).toEqual([
            '',
            'off: google',
            'off: aws azurerm',
          ])
        },
      )

      it('are not off in one that is on', async () => {
        expect(await used(files(''))).toEqual(['', 'google', 'aws azurerm'])
        expect(
          await used({ ...files(''), 'm/main.tf': call('n', '../n', OFF) }),
        ).toEqual(['', '', 'off: aws azurerm'])
      })

      // Which call it is makes no difference, so a directory is read once.
      it('are there once, however many calls there are', async () => {
        expect(
          await used({
            ...files(OFF),
            'b.tf': call('b', './m', OFF) + call('c', './n', OFF),
            'n/main.tf': call('back', '../m'),
          }),
        ).toEqual(['', 'off: google', 'off: '])
      })

      // Each of these was left out by a fault that no other test caught.
      it('are read from all its files and calls, with its pins', async () => {
        const pin = (name: string) =>
          `terraform {\n  required_providers {\n    ${name} = { version = "~> 5.0" }\n  }\n}\n`
        const dir = scratch({
          'main.tf': call('m', './m', OFF) + call('far', 'a/b/c', OFF),
          'm/calls.tf': call('n', '../n') + call('o', '../o', OFF),
          'm/main.tf': 'resource "aws_x" "y" {\n}\n',
          'm/more.tf': `resource "google_x" "y" {\n}\n${call('p', '../p')}`,
          'm/versions.tf': pin('aws'),
          'm/x_override.tf': pin('google'),
          'n/main.tf': 'resource "n_x" "y" {\n}\n',
          'o/main.tf': 'resource "o_x" "y" {\n}\n',
          'p/main.tf': 'resource "p_x" "y" {\n}\n',
          'a/b/c/main.tf': 'resource "c_x" "y" {\n}\n',
        })
        const r = await parseTf(dir, dir)
        if (!r.ok) throw new Error(JSON.stringify(r.error))
        const { modules } = r.value.settings
        expect(modules.map((s) => [...s.providers].sort().join(' '))).toEqual([
          'aws google',
          'n',
          'o',
          'p',
        ])
        expect(modules[0]?.blocks.map((b) => [b.file, b.override])).toEqual([
          ['m/versions.tf', false],
          ['m/x_override.tf', true],
        ])
      })

      it('are not those of a directory outside the project', async () => {
        const dir = scratch({
          'root/main.tf': call('m', '../out', OFF),
          'out/main.tf': 'resource "aws_x" "y" {\n}\n',
        })
        const root = path.join(dir, 'root')
        const inside = await parseTf(root, dir)
        expect(inside.ok && inside.value.settings.modules).toHaveLength(1)
        const outside = await parseTf(root, root)
        expect(outside.ok && outside.value.settings.modules).toEqual([])
      })

      // Each way through the links is another path to the same directory.
      it('are read once where links lead back to it', async () => {
        const dir = scratch({
          'main.tf': call('m', './m', OFF),
          'm/main.tf': `${call('a', './up/m')}${call('b', './up2/m')}`,
        })
        fs.symlinkSync('..', path.join(dir, 'm/up'))
        fs.symlinkSync('..', path.join(dir, 'm/up2'))
        const r = await parseTf(dir, dir)
        expect(r.ok && r.value.settings.modules).toHaveLength(1)
      })

      // A link is the folder it leads to: `../n` is beside that one.
      it.each([
        ['a', 'b'],
        ['b', 'a'],
      ])('are those of the real folder, in any order', async (one, other) => {
        const dir = scratch({
          'main.tf':
            call(one, './x/link', OFF) + call(other, './shared/m', OFF),
          'shared/m/main.tf': call('n', '../n'),
          'shared/n/main.tf': 'resource "aws_x" "y" {\n}\n',
          'x/n/main.tf': 'resource "google_x" "y" {\n}\n',
        })
        fs.symlinkSync('../shared/m', path.join(dir, 'x/link'))
        expect(
          (await usedIn(dir)).filter((names) => names !== 'off: ').sort(),
        ).toEqual(['', 'off: aws'])
      })

      it('are all that is read of it', async () => {
        const dir = scratch({
          'main.tf':
            call('off', './m', OFF) +
            call('far', 'a/b/aws', OFF) +
            call('gone', './gone', OFF) +
            call('out', '../../out', OFF) +
            call('file', './main.tf', OFF),
          'm/main.tf': `# pluvian:ignore: x\nresource "aws_vpc" "v" {\n}\noutput "o" {\n  value = 1\n}\n${call('n', 'a/b/c')}${call('l', '../n')}`,
          'n/main.tf': 'resource "aws_vpc" "v" {\n}\n',
        })
        const r = await parseTf(dir, dir)
        if (!r.ok) throw new Error(JSON.stringify(r.error))
        expect(r.value).toMatchObject({
          resources: [],
          outputs: [],
          skips: [],
          ignores: [],
        })
        const labels = r.value.moduleCalls.map((m) => m.label).sort()
        expect(labels).toEqual(['far', 'file', 'gone', 'off', 'out'])
      })

      it.each([
        ['m', OFF],
        ['n', OFF],
        ['n', '  for_each = {}\n'],
      ])('stop the check if %s cannot be parsed: %j', async (m, more) => {
        const dir = scratch({ ...files(more), [`${m}/bad.tf`]: 'resource {{' })
        const r = await parseTf(dir, dir)
        expect(r).toMatchObject({ ok: false, error: { kind: 'ParseFailed' } })
      })
    })

    // Terraform refuses such a file: no name to read, and no crash.
    it.each([
      'resource "x_y" "z" {\n  provider = { toString = 1 }\n}\n',
      'resource "x_y" "z" {\n  provider {\n    toString = 1\n  }\n}\n',
      'import {\n  to = { toString = 1 }\n  id = "x"\n}\nresource "x_y" "z" {\n}\n',
      'removed {\n  from = { toString = 1 }\n}\nresource "x_y" "z" {\n}\n',
      'module "m" {\n  source = "a/b/x"\n  providers = {\n    aws = { toString = 1 }\n  }\n}\n',
    ])('are none where the name is no text: %j', async (text) => {
      expect(await used({ 'main.tf': text })).toEqual(['x'])
    })

    const TOO_LONG =
      'source leads by a path that is too long, or another one for each program'

    it.each([
      ['a file', './main.tf', 'module path not found'],
      ['below a file', './main.tf/m', 'module path not found'],
      ['a loop of links', './loop', 'module path not found'],
      ['a name that is too long', `./${'x'.repeat(300)}`, TOO_LONG],
      ['no name of a file', './m\\u0000', 'module path not found'],
    ])('a module whose source is %s is not found', async (_, source, why) => {
      const dir = scratch({
        'main.tf': call('m', source) + call('off', source, '  count = 0\n'),
      })
      fs.symlinkSync('loop', path.join(dir, 'loop'))
      const r = await parseTf(dir, dir)
      expect(
        r.ok && r.value.skips.map((s) => `${s.label}: ${s.reason}`),
      ).toEqual([`m: ${why}`])
    })

    // Node gives two such files the same name, and one of them is not read.
    it.each(['a\ufffd.tf', 'm/a\ufffd.tf.json'])(
      'a file whose name is no valid text is an error: %j',
      async (name) => {
        const dir = scratch({ 'main.tf': call('m', './m'), 'm/b.tf': '' })
        const file = path.join(dir, name)
        fs.writeFileSync(file, '{}')
        const detail =
          'The name of this file has a character that is not valid.'
        expect(await parseTf(dir, dir)).toMatchObject({
          ok: false,
          error: { kind: 'ParseFailed', file, detail },
        })
      },
    )

    // Permissions do not stop root.
    it.skipIf(process.getuid?.() === 0)(
      'a root that cannot be read is an error',
      async () => {
        const dir = scratch({ 'env/main.tf': '' })
        const root = path.join(dir, 'env')
        fs.chmodSync(root, 0)
        try {
          const error = { kind: 'ParseFailed', file: root }
          expect(await parseTf(root, dir)).toMatchObject({ ok: false, error })
        } finally {
          fs.chmodSync(root, 0o755)
        }
      },
    )

    it.skipIf(process.getuid?.() === 0)(
      'a module in a directory that cannot be read is an error',
      async () => {
        const dir = scratch({ 'main.tf': call('m', './m'), 'm/main.tf': '' })
        fs.chmodSync(path.join(dir, 'm'), 0)
        try {
          const error = { kind: 'ParseFailed', file: path.join(dir, 'm') }
          expect(await parseTf(dir, dir)).toMatchObject({ ok: false, error })
        } finally {
          fs.chmodSync(path.join(dir, 'm'), 0o755)
        }
      },
    )

    // It is reported as not followed. What it is called can say what it uses.
    it.each([
      ['terraform-aws-modules/vpc/aws', 'aws'],
      ['a/b/google//modules/c', 'google'],
      ['app.terraform.io/a/b/azurerm', 'azurerm'],
      ['tf.example.com:8443/a/b/azurerm', 'azurerm'],
      ['git::https://example.com/a/terraform-aws-vpc.git//x?ref=v1', 'aws'],
      ['git@github.com:a/terraform-google-x.git', 'google'],
      ['github.com/a/terraform-azurerm-x', 'azurerm'],
      ['github.com/terraform-aws-modules/terraform-google-x', 'aws google'],
      ['github.com/a/terraform-google', 'google'],
      ['git::https://example.com/a/terraform-google.git?ref=v1', 'google'],
      ['git@github.com:terraform-google-modules/net.git', 'google'],
      ['terraform-google-modules/x/null', 'google null'],
      ['github.com/a/b?ref=fix/terraform-google-x', ''],
      ['github.com/a/my-terraform-google-x', ''],
      ['github.com/a/b/google-net', ''],
      ['github.com/a/b/google', ''],
      // GitLab has a registry, and GitHub Enterprise another host.
      ['gitlab.com/a/b/google', 'google'],
      ['github.company.com/a/b/google', 'google'],
      ['tf.example.com/a/b/google-net', ''],
      ['tf.example.com/a/b/google?x=1', 'google'],
      ['github.com/terraform-google/net', 'google'],
      ['bitbucket.org/a/b/google', ''],
      ['github.com/a/aws', ''],
      ['git@github.com:a/b/aws', ''],
      ['https://example.com/a/b/aws', ''],
      ['/a/b/aws', ''],
      ['./my/terraform-aws-x', ''],
      ['../b/aws', ''],
      ['../b/terraform-aws-x', ''],
    ])('of a module at %s that is not followed: %j', async (source, names) => {
      const main = call('m', source)
      expect(await used({ 'main.tf': main })).toEqual([names])
      // The directory that calls it uses them, as with its own resources.
      expect(
        await used({ 'main.tf': call('m', './m'), 'm/main.tf': main }),
      ).toEqual(['', names])
    })
  })

  // Without one the rules on it were skipped when a module had such a block.
  it('a root without a `terraform` block has an entry', async () => {
    const dir = scratch({
      'main.tf': 'module "m" {\n  source = "./m"\n}\n',
      'm/main.tf': 'terraform {\n}\n',
      'env/main.tf': 'module "m" {\n  source = "../m"\n}\n',
    })
    for (const [root, module] of [
      ['.', 'm/main.tf (m)'],
      ['env', 'env › m/main.tf (m)'],
    ] as const) {
      const r = await parseTf(path.join(dir, root), dir)
      expect(r.ok).toBe(true)
      if (!r.ok) return
      expect(r.value.settings).toMatchObject({
        blocks: [],
        file: root,
        line: 1,
      })
      expect(settingsOf(r.value).map((s) => s.file)).toEqual([module])
    }
  })

  it('knows an override file by its name, as Terraform does', async () => {
    const text = 'terraform {\n}\n'
    const dir = scratch({
      'main.tf': `${text}module "m_override" {\n  source = "./mod_override"\n}\n`,
      'my_override.tf': text,
      'myoverride.tf': text,
      'UP_OVERRIDE.tf': text,
      'override.tf': text,
      'override_x.tf': text,
      'mod_override/main.tf': text,
      'mod_override/override.tf': text,
    })
    const r = await parseTf(dir, dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const blocks = settingsOf(r.value).flatMap((s) => s.blocks)
    expect(blocks.filter((b) => b.override).map((b) => b.file)).toEqual([
      'my_override.tf',
      'override.tf',
      'mod_override/override.tf (m_override)',
    ])
    expect(blocks).toHaveLength(8)
  })

  it('every instance of a `count` or `for_each` resource is on its line', async () => {
    const dir = scratch({
      'main.tf':
        '# one\nresource "aws_s3_bucket" "n" {\n  count = 2\n}\nresource "aws_s3_bucket" "e" {\n  for_each = toset(["a", "b"])\n}\n',
    })
    const r = await parseTf(dir, dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.resources.map((x) => [x.name, x.line])).toEqual([
      ['e', 5],
      ['e', 5],
      ['n', 2],
      ['n', 2],
    ])
  })

  it('a module file keeps its own directives, for every instance', async () => {
    const dir = scratch({
      'main.tf':
        'module "m" {\n  source   = "./mod"\n  for_each = toset(["a", "b"])\n}\n',
      'mod/a.tf': 'resource "aws_s3_bucket" "a" {\n}\n',
      'mod/b.tf': '\n# pluvian:ignore: x\nresource "aws_s3_bucket" "b" {\n}\n',
    })
    const r = await parseTf(dir, dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    // A finding on one of its resources names the instance.
    const named = r.value.ignores.filter((d) => d.file.includes('('))
    expect(named).toEqual([
      { file: 'mod/b.tf (m[a])', line: 3, ruleId: undefined, reason: 'x' },
      { file: 'mod/b.tf (m[b])', line: 3, ruleId: undefined, reason: 'x' },
    ])
  })
})

// hcl2json gives an argument and the blocks of the same name under one key,
// and keeps the argument only: `resource = 1` hid every resource in its file.
// Terraform takes no argument outside a block, so such a file is an error.
describe('parseTf — an argument outside any block', () => {
  const OPEN = 'resource "aws_security_group" "open" {\n}\n'

  it.each([
    'resource',
    'data',
    'output',
    'variable',
    'module',
    'provider',
    'terraform',
    'locals',
  ])('`%s = …` is refused, with its place', async (name) => {
    const dir = scratch({ 'main.tf': `${OPEN}\n  ${name} = {}\n` })
    const r = await parseTf(dir, dir)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toEqual({
      kind: 'ParseFailed',
      file: path.join(dir, 'main.tf'),
      detail: `main.tf:4,3-${3 + name.length}: Unsupported argument; "${name}" is a block type. As an argument outside any block it would hide the file's ${name} blocks, and Terraform does not accept it.`,
    })
  })

  it('also in a module that is followed', async () => {
    const dir = scratch({
      'main.tf': 'module "m" {\n  source = "./mod"\n}\n',
      'mod/main.tf': `resource = 1\n${OPEN}`,
    })
    const r = await parseTf(dir, dir)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toMatchObject({
      kind: 'ParseFailed',
      file: path.join(dir, 'mod', 'main.tf'),
    })
  })

  // Every argument of every file is looked at, not the first one only.
  it.each([
    [
      'after one that hides nothing',
      { 'main.tf': `note = 1\nresource = 1\n${OPEN}` },
      'main.tf:2,1-9: ',
    ],
    [
      'in the second file',
      { 'a.tf': 'locals {\n}\n', 'b.tf': `resource = 1\n${OPEN}` },
      'b.tf:1,1-9: ',
    ],
  ])('also %s', async (_, files, place) => {
    const dir = scratch(files)
    const r = await parseTf(dir, dir)
    expect(r.ok).toBe(false)
    if (r.ok || r.error.kind !== 'ParseFailed') return
    expect(r.error.detail.startsWith(place)).toBe(true)
  })

  it('not inside a block, and not with a name that hides nothing', async () => {
    const dir = scratch({
      'main.tf': `note = 1\nresources = 1\nResource = 1\n${OPEN}resource "aws_s3_bucket" "b" {\n  provider = aws.dr\n  data     = {}\n}\n`,
    })
    const r = await parseTf(dir, dir)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.resources.map((x) => x.name).sort()).toEqual(['b', 'open'])
  })
})

// Terraform does not read a file whose name starts with a dot. pluvian did: what
// it says counted for the rest of the directory.
it('parseTf — a hidden file is not read', async () => {
  const dir = scratch({
    '.old.tf': 'terraform {\n}\nresource "aws_s3_bucket" "old" {\n}\n',
    '.broken.tf': 'resource {',
    'main.tf':
      'resource "aws_s3_bucket" "b" {\n}\nmodule "m" {\n  source = "./m"\n}\n',
    'm/.old.tf': 'resource "aws_s3_bucket" "old" {\n}\n',
    'm/main.tf': 'resource "aws_s3_bucket" "m" {\n}\n',
  })
  const r = await parseTf(dir, dir)
  expect(r.ok).toBe(true)
  if (!r.ok) return
  expect(r.value.resources.map((x) => x.name).sort()).toEqual(['b', 'm'])
  expect(settingsOf(r.value)).toEqual([])
})

it('parseTf — other unusual names are read', async () => {
  const bucket = (name: string) => `resource "aws_s3_bucket" "${name}" {\n}\n`
  const dir = scratch({
    '.work/env/main.tf': bucket('in_hidden_directory'),
    '.work/env/_backend.tf': bucket('underscore'),
    '.work/env/#x.tf': bucket('hash'),
    '.work/env/a.b.tf': bucket('dots'),
  })
  const r = await parseTf(path.join(dir, '.work/env'), dir)
  expect(r.ok).toBe(true)
  if (!r.ok) return
  expect(r.value.resources.map((x) => x.name).sort()).toEqual([
    'dots',
    'hash',
    'in_hidden_directory',
    'underscore',
  ])
})
