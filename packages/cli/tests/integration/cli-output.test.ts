import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// End-to-end for what the CLI prints about pluvian.json and about `init`: the
// REAL main.ts as a subprocess (via jiti). Nothing here reaches npm — a pin that
// is not exact is never handed to it, and a malformed config stops earlier.
const CLI_ROOT = path.join(__dirname, '..', '..')
const JITI = path.join(CLI_ROOT, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
const MAIN = path.join(CLI_ROOT, 'src', 'cli', 'main.ts')

// Built from code points: this file never contains the raw characters.
const ESC = String.fromCodePoint(0x1b)
const BIDI = String.fromCodePoint(0x202e)
const C1_CSI = String.fromCodePoint(0x9b)

const made: string[] = []
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true })
})

const project = (config?: unknown): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-cli-out-'))
  made.push(dir)
  if (config !== undefined)
    fs.writeFileSync(path.join(dir, 'pluvian.json'), JSON.stringify(config))
  return dir
}

const run = (
  dir: string,
  args: string[],
  extra: Record<string, string | undefined> = {},
  node: string[] = [],
) => {
  const env = { ...process.env }
  for (const k of Object.keys(env))
    if (k.startsWith('PLUVIAN_') || k.toLowerCase().startsWith('npm_'))
      delete env[k]
  for (const [k, v] of Object.entries(extra))
    if (v === undefined) delete env[k]
    else env[k] = v
  const r = spawnSync(process.execPath, [...node, JITI, MAIN, ...args], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

describe('pluvian.json problems are reported, not thrown (end-to-end)', () => {
  it('a pluvian.json without "spec" is a ConfigInvalid with the field named — not "unexpected error"', () => {
    const r = run(project({ terraform: 'terraform' }), ['check'])
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(
      /✗ invalid pluvian config .*pluvian\.json: .*"spec"/,
    )
    expect(r.stderr).not.toMatch(/unexpected error|TypeError/i)
    expect(r.stdout).toBe('')
  })

  it('a version that is not a string is a ConfigInvalid, not a crash or a silent mismatch', () => {
    const r = run(project({ version: 2, spec: 's.ts', terraform: 't' }), [
      'check',
    ])
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/"version" must be a string/)
  })
})

describe('a spec with a misspelled enum member (end-to-end)', () => {
  // As `npx` runs it: nothing checks the types of the spec before the engine.
  it('is refused with exit code 2, naming the rule, the method and the argument', () => {
    const dir = project({ spec: 'spec.ts', terraform: '.' })
    fs.writeFileSync(
      path.join(dir, 'main.tf'),
      'resource "aws_db_instance" "a" {}\n',
    )
    fs.writeFileSync(
      path.join(dir, 'spec.ts'),
      "import { rule, AwsResource, AwsAttribute } from '@erkos/pluvian'\n" +
        'export const spec = [\n' +
        '  rule().resource(AwsResource.DbInstance)\n' +
        '    .mustBeTrue(AwsAttribute.StorageEncrypted).message("encrypt it"),\n' +
        '  rule().id("no-secrets").resource(AwsResource.DbInstance)\n' +
        '    .denyLiteral(AwsAttribute.Pasword).message("no secrets"),\n' +
        ']\n',
    )
    const r = run(dir, ['check'])
    expect(r).toEqual({
      code: 2,
      stdout: '',
      stderr:
        '✗ spec has invalid rules:\n' +
        '  rule 2 (no-secrets): .denyLiteral(): argument 1 is undefined. Is an enum member misspelled, or no longer there?\n',
    })
  })
})

describe('why a check could not be evaluated (end-to-end)', () => {
  const dir = () => {
    const at = project({ spec: 'spec.ts', terraform: '.' })
    fs.writeFileSync(
      path.join(at, 'main.tf'),
      'variable "admin_cidr" {}\n' +
        [
          '[var.admin_cidr]',
          '[var.admn_cidr]',
          'split(",", "hunter2,${var.x}")',
        ]
          .map(
            (from, i) =>
              `resource "aws_security_group" "g${i}" {\n` +
              '  ingress {\n    from_port = 22\n    to_port = 22\n' +
              `    cidr_blocks = ${from}\n  }\n}\n`,
          )
          .join(''),
    )
    fs.writeFileSync(
      path.join(at, 'spec.ts'),
      "import { rule, AwsResource, Port } from '@erkos/pluvian'\n" +
        'export const spec = [\n' +
        '  rule().id("no-ssh").resource(AwsResource.SecurityGroup)\n' +
        '    .denyIngress(Port.SSH).message("no SSH"),\n' +
        ']\n',
    )
    return at
  }
  const whys = [
    'var.admin_cidr has no value in the project',
    'var.admn_cidr is not declared in this folder',
    'an expression that pluvian does not work out',
  ]

  it('is told for each, with the names and without the expression', () => {
    const r = run(dir(), ['check'])
    expect(r.code).toBe(0)
    expect(r.stdout.split('\n').filter((l) => /^ {4}\S/.test(l))).toEqual(
      whys.map((why) => `    ${why}`),
    )
    expect(r.stdout).not.toContain('hunter2')
  })

  it('is in the JSON and SARIF files too', () => {
    const at = dir()
    const json = JSON.parse(run(at, ['check', '--format', 'json']).stdout)
    expect(
      json.couldNotEvaluate.map((u: { detail?: string }) => u.detail),
    ).toEqual(whys)
    const sarif = JSON.parse(run(at, ['check', '--format', 'sarif']).stdout)
    const texts = sarif.runs[0].results.map(
      (r: { message: { text: string } }) => r.message.text,
    )
    expect(texts).toEqual(whys.map((why) => expect.stringMatching(`: ${why}$`)))
  })
})

describe('a rule with .onCouldNotEvaluate() (end-to-end)', () => {
  const tf = (comment = '') =>
    `variable "cidr" {}\n${comment}resource "aws_security_group" "g" {\n` +
    '  ingress {\n    from_port = 22\n    to_port = 22\n' +
    '    cidr_blocks = [var.cidr]\n  }\n}\n'
  const dir = (effect: string, main = tf()) => {
    const at = project({ spec: 'spec.ts', terraform: '.' })
    fs.writeFileSync(path.join(at, 'main.tf'), main)
    fs.writeFileSync(
      path.join(at, 'spec.ts'),
      "import { rule, AwsResource, Port, Effect } from '@erkos/pluvian'\n" +
        'export const spec = [\n' +
        '  rule().id("no-ssh").resource(AwsResource.SecurityGroup)\n' +
        `    .denyIngress(Port.SSH).message("no SSH")${effect},\n` +
        ']\n',
    )
    return at
  }
  const BLOCK = '.onCouldNotEvaluate(Effect.Block)'
  const FORMATS = [[], ['--format', 'json'], ['--format', 'sarif']]

  it('ends with 1 for Block in each format, and with 0 without it', () => {
    const codes = (at: string) =>
      FORMATS.map((format) => run(at, ['check', ...format]).code)
    expect(codes(dir(BLOCK))).toEqual([1, 1, 1])
    expect(codes(dir(''))).toEqual([0, 0, 0])
    expect(run(dir(BLOCK), ['check']).stdout).toBe(
      '── COULD NOT EVALUATE, BLOCKING ──\n' +
        '✗ aws_security_group.g  (main.tf:2): ingress port or cidr is an unresolved reference (no-ssh)\n' +
        '    var.cidr has no value in the project\n\n' +
        '✗ no violations, but 1 could not be evaluated (blocking: 1) — review the section above (0 passed)\n',
    )
  })

  it('gives the approval signal for RequireApproval, and ends with 0', () => {
    const at = dir('.onCouldNotEvaluate(Effect.RequireApproval)')
    const r = run(at, ['check'], { CI: 'true', GITHUB_ENV: undefined })
    expect(r.code).toBe(0)
    expect(fs.readFileSync(path.join(at, 'pluvian.env'), 'utf8')).toBe(
      'PLUVIAN_REQUIRES_APPROVAL=true\n',
    )
  })

  it('an ignore comment waives it', () => {
    const r = run(
      dir(BLOCK, tf('# pluvian:ignore no-ssh: the VPN, OPS-12\n')),
      ['check'],
    )
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('(no-ssh, could not evaluate, blocking)')
  })

  it('a module that pluvian cannot read does not count', () => {
    const r = run(
      dir(
        BLOCK,
        'module "m" {\n  source = "terraform-aws-modules/vpc/aws"\n}\n',
      ),
      ['check'],
    )
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('? module.m  (main.tf:1): not followed: ')
  })

  it('a value that has no effect here is refused with 2', () => {
    const r = run(dir('.onCouldNotEvaluate(Effect.Warn)'), ['check'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain(
      'rule 1 (no-ssh): .onCouldNotEvaluate(): argument 1 must be one of "block", "require_approval" (got "warn")',
    )
  })

  it('is given to each rule of a preset', () => {
    const at = dir('')
    fs.writeFileSync(
      path.join(at, 'spec.ts'),
      "import { coreSecurity, Effect } from '@erkos/pluvian'\n" +
        'export const spec = coreSecurity.map((r) => r.onCouldNotEvaluate(Effect.Block))\n',
    )
    const json = run(at, ['check', '--format', 'json'])
    expect(json.code).toBe(1)
    const { couldNotEvaluate } = JSON.parse(json.stdout)
    expect(couldNotEvaluate.length).toBeGreaterThan(0)
    for (const u of couldNotEvaluate) expect(u.effect).toBe('block')
  })
})

describe('a rule for one environment (end-to-end)', () => {
  const tf = (comment = '') =>
    `${comment}resource "aws_db_instance" "d" {\n  storage_encrypted = false\n}\n`
  const dir = (terraform: unknown, main = tf(), effect = '') => {
    const at = project({ spec: 'spec.ts', terraform })
    fs.writeFileSync(path.join(at, 'main.tf'), main)
    fs.writeFileSync(
      path.join(at, 'spec.ts'),
      "import { rule, AwsResource, AwsAttribute, Environment, Effect } from '@erkos/pluvian'\n" +
        'export const spec = [\n' +
        '  rule().id("prod-encrypted").resource(AwsResource.DbInstance)\n' +
        '    .environment(Environment.Production)\n' +
        `    .mustBeTrue(AwsAttribute.StorageEncrypted).message("encrypt it")${effect},\n` +
        ']\n',
    )
    return at
  }
  const BLOCK = '.onCouldNotEvaluate(Effect.Block)'

  it('says that the environment is not known, and ends with 0', () => {
    const r = run(dir('.'), ['check'])
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(
      '── COULD NOT EVALUATE ──\n' +
        '? aws_db_instance.d  (main.tf:1): environment is not known (prod-encrypted)\n' +
        '    no environment tag, and pluvian.json gives this root no environment. If it is production: must be true: storage_encrypted\n\n' +
        '⚠ no violations, but 1 could not be evaluated — review the section above (0 passed)\n',
    )
  })

  it('ends with 1 if the rule blocks on what it cannot evaluate', () => {
    const r = run(dir('.', tf(), BLOCK), ['check'])
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('── COULD NOT EVALUATE, BLOCKING ──')
  })

  it('an ignore comment waives that finding', () => {
    const r = run(
      dir(
        '.',
        tf('# pluvian:ignore prod-encrypted: a test database, OPS-7\n'),
        BLOCK,
      ),
      ['check'],
    )
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('(prod-encrypted, could not evaluate, blocking)')
    expect(r.stdout).not.toContain('COULD NOT EVALUATE')
  })

  it('goes by the environment that pluvian.json gives the root, by its name', () => {
    const r = run(dir([{ path: '.', environment: 'PROD' }]), ['check'])
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('✗ aws_db_instance.d  (main.tf:1)')
    expect(
      run(dir([{ path: '.', environment: 'Dev' }]), ['check']).stdout,
    ).toBe('\n✓ passed (0 checks)\n')
  })

  it('refuses an environment in pluvian.json that is no name of one, with 2', () => {
    const r = run(dir([{ path: '.', environment: 'qa-1' }]), ['check'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain(
      'the "environment" of a root in "terraform" must be development, staging or production (or dev, sandbox, stg, stage, prd, prod), in any letter case',
    )
    expect(r.stderr).not.toContain('qa-1')
    expect(r.stdout).toBe('')
  })
})

describe('waived findings (end-to-end)', () => {
  // All findings of the project are waived, one that blocks and one that needs
  // an approval among them.
  const dir = path.join(__dirname, 'fixtures', 'waived-findings')

  it('are in the report, and change neither the exit code nor the approval', () => {
    const r = run(dir, ['check'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain(
      '○ aws_security_group.generated  (terraform/generated.tf.json:4): SSH must not be open to the internet (no-ssh, blocking)\n' +
        '    port 22 open to 0.0.0.0/0\n    ↳ written by a tool\n',
    )
    expect(r.stdout).toContain('\n✓ passed (1 checks), 7 waived\n')
    expect(r.stdout).not.toContain('PLUVIAN_REQUIRES_APPROVAL')
  })

  it('are in the JSON and SARIF files too', () => {
    const json = run(dir, ['check', '--format', 'json'])
    const sarif = run(dir, ['check', '--format', 'sarif'])
    expect([json.code, sarif.code]).toEqual([0, 0])
    const report = JSON.parse(json.stdout)
    expect(report).toMatchObject({ schemaVersion: 1, requiresApproval: false })
    expect(report.waived).toHaveLength(7)
    const [sarifRun] = JSON.parse(sarif.stdout).runs
    expect(sarifRun.results).toEqual([])
    expect(sarifRun.properties.waived).toEqual(report.waived)
  })
})

describe('a hostile pin is printed as inert text and never as a command (end-to-end)', () => {
  const pinned = (version: string) =>
    run(project({ version, spec: 's.ts', terraform: 't' }), ['check'])

  it('does not turn a shell fragment into a copy-paste `run:` line', () => {
    const r = pinned('2.4.3; touch /tmp/pluvian-x # check')
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('✗ pluvian version mismatch')
    expect(r.stderr).not.toMatch(/^\s*run:/m)
    expect(r.stderr).toMatch(/exact version/)
  })

  it('escapes terminal control, C1 and bidi characters in the refusal AND in the note line', () => {
    const r = pinned(`${ESC}[2J${C1_CSI}31m${BIDI}9.9.9`)
    expect(r.code).toBe(2)
    for (const raw of [ESC, C1_CSI, BIDI]) expect(r.stderr).not.toContain(raw)
    expect(r.stderr).toContain('\\x1b[2J')
    expect(r.stderr).toMatch(/note: .*\\u202e/)
  })

  it('keeps suggesting the command for an exact pin when re-exec is opted out', () => {
    const dir = project({ version: '9.9.9', spec: 's.ts', terraform: 't' })
    const env = { ...process.env, PLUVIAN_NO_REEXEC: '1' }
    const r = spawnSync(process.execPath, [JITI, MAIN, 'check'], {
      cwd: dir,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('run: npx @erkos/pluvian@9.9.9 check')
  })
})

describe('init output never points at an unversioned or unshipped thing', () => {
  it('names the current major, never `latest`, and links the CI docs instead of a source file', () => {
    const r = run(project(), ['init'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('npx @erkos/pluvian@2 check')
    expect(r.stdout).not.toMatch(/npx @erkos\/pluvian check/)
    expect(r.stdout).not.toContain('src/templates')
    expect(r.stdout).toContain(
      'https://github.com/erkos-hq/pluvian/blob/main/docs/user/tutorial.md#9-wire-it-to-ci',
    )
  })

  it('prints a detected Terraform directory name as inert text', () => {
    const dir = project()
    const evil = `a${ESC}]0;PWNED${String.fromCodePoint(7)}b`
    fs.mkdirSync(path.join(dir, evil))
    fs.writeFileSync(
      path.join(dir, evil, 'main.tf'),
      'resource "aws_s3_bucket" "b" {}\n',
    )
    const r = run(dir, ['init'])
    expect(r.code).toBe(0)
    expect(r.stdout).not.toContain(ESC)
    expect(r.stdout).toContain('\\x1b]0;PWNED')
  })

  it.each(['--profile', '--presets'])(
    'echoes an unknown %s value as inert text (an argument is not trusted either)',
    (flag) => {
      const evil = `${ESC}]0;ARGPWN${String.fromCodePoint(7)}`
      const r = run(project(), ['init', flag, evil])
      expect(r.code).toBe(2)
      expect(r.stderr).not.toContain(ESC)
      expect(r.stderr).toContain('\\x1b]0;ARGPWN')
    },
  )
})

const OWN = (
  JSON.parse(fs.readFileSync(path.join(CLI_ROOT, 'package.json'), 'utf8')) as {
    version: string
  }
).version
const BASE = { spec: '.pluvian/spec.ts', terraform: '.' }

describe('init in a project that is there (end-to-end)', () => {
  const CORE = `import { coreSecurity } from '@erkos/pluvian'
export const spec = [...coreSecurity]
`
  const withSpec = (spec = CORE, config: unknown = BASE): string => {
    const dir = project(config)
    fs.mkdirSync(path.join(dir, '.pluvian'))
    fs.writeFileSync(path.join(dir, '.pluvian', 'spec.ts'), spec)
    return dir
  }
  const files = (dir: string): string[] =>
    (fs.readdirSync(dir, { recursive: true }) as string[]).sort()

  it('prints the lines to add for a preset, and ends with 2', () => {
    const r = run(withSpec(), ['init', '--presets', 'coreSecurity,nist80053'])
    expect(r.code).toBe(2)
    expect(r.stdout).toContain('"pluvian.json" (already exists)\n')
    expect(r.stdout).toContain(
      'spec.ts" (already exists, and names coreSecurity)\n',
    )
    expect(r.stderr).toContain('NOT added: nist80053')
    expect(r.stderr).toContain('spec.ts" does not name it')
    expect(r.stderr).toContain("import { nist80053 } from '@erkos/pluvian'")
    expect(r.stderr).toMatch(
      /\/\/ the rules that are there\n +\.\.\.nist80053,\n/,
    )
    expect(r.stderr).toMatch(/end of the list/)
    expect(r.stderr).toContain('such as rule-12')
    // It may come from a file that the spec imports.
    expect(r.stderr).toMatch(/from another file/)
    expect(r.stderr).not.toContain('...coreSecurity')
    const two = run(withSpec(), ['init', '--presets', 'soc2,nist80053'])
    expect(two.stderr).toContain('spec.ts" does not name them')
  })

  it.each([
    ['is said if the spec does not name it', '[]', 'soc2', true],
    ['is not if it does', '[...coreSecurity]', 'soc2', false],
    ['is not if it is asked for', '[]', 'coreSecurity,soc2', false],
  ])('that a preset goes on top of coreSecurity %s', (_, list, asked, said) => {
    const dir = withSpec(`export const spec = ${list}\n`)
    const r = run(dir, ['init', '--presets', asked])
    expect(r.code).toBe(2)
    expect(/on top of coreSecurity/.test(r.stderr)).toBe(said)
  })

  it('ends with 0 if the spec names each of them, and says so', () => {
    const r = run(withSpec(), ['init', '--presets', 'coreSecurity'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('and names coreSecurity')
    expect(r.stderr).toBe('')
  })

  it('links the rules of its own that a profile has', () => {
    const url =
      'https://github.com/erkos-hq/pluvian/blob/main/examples/startup/.pluvian/spec.ts'
    const named = run(withSpec(), ['init', '--profile', 'startup'])
    expect(named.code).toBe(0)
    expect(named.stdout).toContain(url)
    const other = run(withSpec(), ['init', '--profile=regulated'])
    expect(other.code).toBe(2)
    expect(other.stderr).toContain(url.replace('startup', 'regulated'))
    // A new spec has them.
    const fresh = run(project(), ['init', '--profile', 'startup'])
    expect(fresh.code).toBe(0)
    expect(fresh.stdout).not.toContain(url)
  })

  it('makes the usual spec if pluvian.json names it, and goes by that file', () => {
    const dir = project(BASE)
    const r = run(dir, ['init'])
    expect(r.code).toBe(0)
    expect(files(dir)).toContain(path.join('.pluvian', 'spec.ts'))
    // Which folders are checked is in that file, and not what init would pick.
    expect(r.stdout).not.toMatch(/Using|terraform\//)
    expect(r.stdout).toContain('Then run: npx @erkos/pluvian@2 check')
    expect(r.stdout).toContain('created  ".pluvian')
  })

  it('names the spec that counts in the text on types', () => {
    const r = run(withSpec('', { ...BASE, spec: '.pluvian/spec.ts' }), ['init'])
    expect(r.stdout).toContain('spec.ts" (already exists)\n')
    const dir = project({ ...BASE, spec: 'rules.ts' })
    fs.writeFileSync(path.join(dir, 'rules.ts'), '')
    expect(run(dir, ['init']).stdout).toContain('type-checking of "rules.ts"')
  })

  it('makes no other spec than pluvian.json names, and says what to do', () => {
    const dir = project({ ...BASE, spec: 'rules/spec.ts' })
    const r = run(dir, ['init'])
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/"rules\/spec\.ts", which is not there/)
    expect(r.stdout).toContain('Make that file')
    expect(files(dir)).toEqual(['pluvian.json'])
    // No check can run yet, and there is no .pluvian/spec.ts.
    expect(r.stdout).not.toMatch(/Then run|\.pluvian\/spec\.ts/)
  })

  it('gives the lines of a whole spec if that one is not there', () => {
    const dir = project({ ...BASE, spec: 'rules/spec.ts' })
    const r = run(dir, ['init', '--presets', 'soc2'])
    expect(r.code).toBe(2)
    expect((r.stdout + r.stderr).match(/which is not there/g)).toHaveLength(1)
    expect(r.stderr).not.toMatch(/end of the list|rules that are there/)
    expect(r.stderr).toContain('Add coreSecurity too')
  })

  it.each([
    [false, ['--presets', 'soc2']],
    [true, ['--presets', 'soc2']],
    [false, []],
    [true, []],
  ])(
    'prints the name of that spec as inert text (it is there: %s; %s)',
    (there, args) => {
      const spec = `${ESC}]0;SPECPWN${String.fromCodePoint(7)}.ts`
      const dir = project({ ...BASE, spec })
      if (there) fs.writeFileSync(path.join(dir, spec), '')
      const r = run(dir, ['init', ...args])
      expect(r.code).toBe(args.length > 0 ? 2 : 0)
      expect(r.stdout + r.stderr).not.toContain(ESC)
      expect(r.stdout + r.stderr).toContain('\\x1b]0;SPECPWN')
    },
  )

  it('makes nothing if pluvian.json cannot be read, as it cannot know the spec', () => {
    const dir = project({ ...BASE, terraform: 5 })
    const r = run(dir, ['init', '--presets', 'soc2'])
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/invalid pluvian config.*"terraform"/)
    expect(files(dir)).toEqual(['pluvian.json'])
  })

  it.skipIf(process.platform === 'win32')(
    'makes nothing if pluvian.json is a link that leads nowhere',
    () => {
      const dir = project()
      fs.symlinkSync('gone.json', path.join(dir, 'pluvian.json'))
      const r = run(dir, ['init'])
      expect(r.code).toBe(2)
      expect(r.stderr).toMatch(/"pluvian\.json" is a link that leads nowhere/)
      expect(files(dir)).toEqual(['pluvian.json'])
    },
  )

  it('says that --terraform changes nothing in a pluvian.json that is there', () => {
    const dir = project()
    const config = path.join('.pluvian', 'pluvian.json')
    fs.mkdirSync(path.join(dir, '.pluvian'))
    fs.writeFileSync(path.join(dir, config), JSON.stringify(BASE))
    const r = run(dir, ['init', '--terraform', './infra'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('--terraform has no effect')
    expect(r.stderr).toContain(`${config}" is there already`)
    expect(r.stderr).toContain('Edit "terraform" in that file')
    expect(files(dir)).toEqual(['.pluvian', config])
  })

  it('takes --terraform for a new project', () => {
    const dir = project()
    const r = run(dir, ['init', '--terraform', './infra'])
    expect(r.code).toBe(0)
    const text = fs.readFileSync(path.join(dir, 'pluvian.json'), 'utf8')
    expect(JSON.parse(text)).toMatchObject({ terraform: './infra' })
  })

  it('works in the folder that it is given, and names it', () => {
    const dir = project()
    const r = run(dir, ['init', 'infra'])
    expect(r.code).toBe(0)
    expect(files(dir)).toContain(path.join('infra', 'pluvian.json'))
    expect(r.stdout).toContain('run in "infra": npx @erkos/pluvian@2 check')
    // With a config there, and with Terraform there.
    fs.mkdirSync(path.join(dir, 'b'))
    fs.writeFileSync(path.join(dir, 'b', 'main.tf'), '')
    for (const folder of ['infra', 'b'])
      expect(run(dir, ['init', folder]).stdout).toContain(
        `Then run in "${folder}": npx @erkos/pluvian@2 check`,
      )
  })

  it('names the version that ran for a local install', () => {
    const r = run(project(), ['init'])
    expect(r.stdout).toContain(`npm i -D @erkos/pluvian@${OWN} `)
  })

  it.each([
    ['init', '--preset', 'nist80053'],
    ['update', '--dry-run'],
  ])('%s stops at an option that it does not know: %s', (...args) => {
    const dir = project()
    const r = run(dir, args)
    expect(r.code).toBe(2)
    expect(r.stderr).toContain(args[1])
    expect(files(dir)).toEqual([])
  })

  it.each([
    ['init', '--help'],
    ['update', '-h'],
  ])('%s %s prints how to call it, and does nothing', (...args) => {
    const dir = project()
    const r = run(dir, args)
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('pluvian update [projectRoot]')
    expect(files(dir)).toEqual([])
  })
})

describe('update (end-to-end)', () => {
  const pin = (dir: string): unknown =>
    (
      JSON.parse(fs.readFileSync(path.join(dir, 'pluvian.json'), 'utf8')) as {
        version?: string
      }
    ).version

  it('raises the pin, and says what to read and to run', () => {
    const dir = project({ version: '2.5.8', ...BASE })
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      '{"devDependencies":{"@erkos/pluvian":"2.5.8"}}',
    )
    const r = run(dir, ['update'])
    expect(r.code).toBe(0)
    expect(pin(dir)).toBe(OWN)
    expect(r.stdout).toContain(`2.5.8 → ${OWN}`)
    expect(r.stdout).toContain(
      'https://github.com/erkos-hq/pluvian/blob/main/packages/cli/CHANGELOG.md',
    )
    expect(r.stdout).toContain(`npm i -D @erkos/pluvian@${OWN}`)
    expect(r.stdout).toContain('Then run: npx @erkos/pluvian@2 check')
    expect(r.stdout).toContain('each version after 2.5.8, up to')
    expect(r.stdout).toContain('"Before you upgrade"')
    const again = run(dir, ['update'])
    expect(again.code).toBe(0)
    expect(again.stdout).toContain(`"pluvian.json" pins ${OWN} already`)
    expect(again.stdout).toContain('npx @erkos/pluvian@x.y.z update')
    expect(again.stdout).toContain('CHANGELOG.md')
    expect(again.stdout).toContain('npm i -D')
  })

  it('takes the folder of the project', () => {
    const dir = project({ version: '2.5.8', ...BASE })
    const [parent, name] = [path.dirname(dir), path.basename(dir)]
    const r = run(parent, ['update', name])
    expect(r.code).toBe(0)
    expect(pin(dir)).toBe(OWN)
    expect(r.stdout).toContain(
      `updated  "${path.join(name, 'pluvian.json')}": 2.5.8 → ${OWN}`,
    )
    expect(r.stdout).toContain(`Then run in "${name}": npx`)
    expect(r.stdout).not.toContain('package.json')
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      '{"dependencies":{"@erkos/pluvian":"2.0.0"}}',
    )
    const again = run(parent, ['update', name])
    expect(again.stdout).toContain(
      `run in "${name}": npx @erkos/pluvian@x.y.z update`,
    )
    expect(again.stdout).toContain('an older pluvian, 2.0.0.')
    expect(again.stdout).toContain(`run in "${name}": npm i -D`)
  })

  it('says so if there was no version', () => {
    const dir = project(BASE)
    const r = run(dir, ['update'])
    expect(r.code).toBe(0)
    expect(pin(dir)).toBe(OWN)
    expect(r.stdout).toContain(`"pluvian.json": no version → ${OWN}`)
  })

  it.skipIf(process.platform === 'win32')(
    'names the folder as inert text',
    () => {
      const dir = project()
      const name = `${ESC}]0;x`
      fs.mkdirSync(path.join(dir, name))
      fs.writeFileSync(
        path.join(dir, name, 'pluvian.json'),
        JSON.stringify({ version: '2.5.8', ...BASE }),
      )
      const r = run(dir, ['update', name])
      expect(r.code).toBe(0)
      expect(r.stdout).toContain('updated  "\\x1b]0;x')
      expect(r.stdout).not.toContain(ESC)
    },
  )

  it.each([
    ['2.5.8', 'To raise the pin, run'],
    ['^2.5.8', 'To write one, run'],
    ['99.0.0', undefined],
  ])(
    'is named if check refuses the pin, with the folder: %s',
    (version, to) => {
      const dir = project()
      fs.mkdirSync(path.join(dir, 'infra'))
      fs.writeFileSync(
        path.join(dir, 'infra', 'pluvian.json'),
        JSON.stringify({ version, ...BASE }),
      )
      const no = { PLUVIAN_NO_REEXEC: '1' }
      const r = run(dir, ['check', 'infra'], no)
      expect(r.code).toBe(2)
      if (to === undefined) expect(r.stderr).not.toContain('update')
      else
        expect(r.stderr).toContain(
          `${to} in "infra": npx @erkos/pluvian@${OWN} update`,
        )
    },
  )

  it('shows an old pin that is no version as inert text', () => {
    const dir = project({ version: `${ESC}[2J${BIDI}`, ...BASE })
    const r = run(dir, ['update'])
    expect(r.code).toBe(0)
    expect(pin(dir)).toBe(OWN)
    expect(r.stdout).not.toContain(ESC)
    expect(r.stdout).not.toContain(BIDI)
    expect(r.stdout).not.toContain('each version after')
    expect(r.stdout).toContain('What is in each version')
  })

  it.each([
    ['a newer pin', { version: '99.0.0', ...BASE }, '99.0.0'],
    ['no pluvian.json', undefined, 'init'],
  ])('ends with 2 and changes nothing: %s', (_, config, named) => {
    const dir = project(config)
    const r = run(dir, ['update'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain(named)
    if (config) expect(pin(dir)).toBe('99.0.0')
    else expect(fs.readdirSync(dir)).toEqual([])
  })

  it('adds no preset, and names the command that says how', () => {
    const dir = project({ version: '2.5.8', ...BASE })
    const r = run(dir, ['update', '--presets', 'nist80053'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain(
      `npx @erkos/pluvian@${OWN} init --presets nist80053`,
    )
    expect(pin(dir)).toBe('2.5.8')
  })
})

// The GitHub Actions template has no step of its own for the approval signal:
// it relies on pluvian appending it to $GITHUB_ENV (src/cli/main.ts).
describe('the approval signal on GitHub Actions (end-to-end)', () => {
  it('appends PLUVIAN_REQUIRES_APPROVAL to $GITHUB_ENV, once', () => {
    const dir = project()
    fs.cpSync(path.join(CLI_ROOT, '..', '..', 'demo'), dir, { recursive: true })
    const githubEnv = path.join(dir, 'github-env')
    fs.writeFileSync(githubEnv, '')
    const r = run(dir, ['check'], {
      CI: 'true',
      GITHUB_ACTIONS: 'true',
      GITHUB_ENV: githubEnv,
      GITLAB_CI: undefined,
    })
    expect([0, 1], r.stderr).toContain(r.code)
    expect(fs.readFileSync(githubEnv, 'utf8')).toBe(
      'PLUVIAN_REQUIRES_APPROVAL=false\n',
    )
  })
})

describe('the approval file in CI (end-to-end)', () => {
  const inCi = {
    CI: 'true',
    GITHUB_ENV: undefined,
    GITLAB_CI: undefined,
    // With both set, Node prints a warning of its own.
    FORCE_COLOR: undefined,
    NO_COLOR: undefined,
  }
  const JSON_OUT = ['--format', 'json']
  const demo = (): string => {
    const dir = project()
    fs.cpSync(path.join(CLI_ROOT, '..', '..', 'demo'), dir, { recursive: true })
    return dir
  }
  const LINE = 'PLUVIAN_REQUIRES_APPROVAL=false\n'

  it.skipIf(process.platform === 'win32').each([
    ['the terminal report', []],
    ['JSON', JSON_OUT],
  ])('is not written through a link, with %s', (_, format) => {
    const dir = demo()
    const kept = path.join(project(), 'kept')
    const name = `a${ESC}[2J.env`
    fs.writeFileSync(kept, 'keep me')
    fs.symlinkSync(kept, path.join(dir, name))
    const before = run(demo(), ['check', ...format], inCi)
    const r = run(dir, ['check', ...format], {
      ...inCi,
      PLUVIAN_ENV_FILE: name,
    })
    expect(fs.readFileSync(kept, 'utf8')).toBe('keep me')
    expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe(LINE)
    // The verdict is the same. The note is not in the machine output.
    expect(r.code).toBe(before.code)
    expect(r.stdout).toBe(before.stdout)
    expect(before.stderr).toBe('')
    expect(r.stderr).toBe(
      '  note: "a\\x1b[2J.env" was a link. It is a file now, and nothing was written to where it led.\n',
    )
  })

  it.skipIf(process.platform === 'win32')(
    'is not written through a link in the project, from another folder',
    () => {
      const dir = demo()
      const kept = path.join(project(), 'kept')
      const file = path.join(dir, 'pluvian.env')
      fs.writeFileSync(kept, 'keep me')
      fs.symlinkSync(kept, file)
      run(project(), ['check', dir], { ...inCi, PLUVIAN_ENV_FILE: file })
      expect(fs.readFileSync(kept, 'utf8')).toBe('keep me')
      expect(fs.readFileSync(file, 'utf8')).toBe(LINE)
    },
  )

  it.each([
    ['the terminal report', []],
    ['JSON', JSON_OUT],
  ])('stops after %s if it cannot be written, and says why', (_, format) => {
    const dir = demo()
    fs.mkdirSync(path.join(dir, 'pluvian.env'))
    const r = run(dir, ['check', ...format], inCi)
    expect(r.code).toBe(2)
    expect(r.stdout).not.toBe('')
    expect(r.stdout).toBe(run(demo(), ['check', ...format], inCi).stdout)
    expect(r.stderr).toBe(
      '✗ cannot write the approval signal to "pluvian.env": it is a folder\n',
    )
  })

  it.each([
    ['in a folder that is not there', 'none/x.env'],
    ['for a reason of the system', 'x'.repeat(300)],
    ['that is empty', ''],
  ])('stops for a path %s, and prints it as text', (_, name) => {
    const dir = demo()
    const r = run(dir, ['check'], {
      ...inCi,
      PLUVIAN_ENV_FILE: name && `${ESC}[2J${name}`,
    })
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/^✗ cannot write the approval signal to ".*": ./)
    expect(r.stderr).not.toContain(ESC)
    expect(fs.existsSync(path.join(dir, 'pluvian.env'))).toBe(false)
  })

  it('says true if a finding needs approval, for GitHub too', () => {
    const dir = project({ spec: 'spec.ts', terraform: '.' })
    fs.writeFileSync(
      path.join(dir, 'main.tf'),
      'resource "aws_s3_bucket" "b" {\n  acl = "public-read"\n}\n',
    )
    fs.writeFileSync(
      path.join(dir, 'spec.ts'),
      `import { rule, AwsResource, Acl, Effect } from ${JSON.stringify(path.join(CLI_ROOT, 'src', 'index'))}
export const spec = [
  rule().resource(AwsResource.S3Bucket).denyAcl(Acl.PublicRead).onViolation(Effect.RequireApproval).message('ask first'),
]
`,
    )
    const githubEnv = path.join(dir, 'github-env')
    fs.writeFileSync(githubEnv, 'OTHER=1\n')
    run(dir, ['check'], { ...inCi, GITHUB_ENV: githubEnv })
    const yes = 'PLUVIAN_REQUIRES_APPROVAL=true\n'
    expect(fs.readFileSync(path.join(dir, 'pluvian.env'), 'utf8')).toBe(yes)
    expect(fs.readFileSync(githubEnv, 'utf8')).toBe(`OTHER=1\n${yes}`)
  })

  it.each([
    ['with CI set', { CI: 'true' }, [], true],
    ['with only GITLAB_CI set', { GITLAB_CI: 'true' }, [], true],
    ['with SARIF', { CI: 'true' }, ['--format', 'sarif'], false],
    ['outside of CI', {}, [], false],
  ])('%s: written or not', (_, ci, format, written) => {
    const dir = demo()
    run(dir, ['check', ...format], { ...inCi, CI: undefined, ...ci })
    expect(fs.existsSync(path.join(dir, 'pluvian.env'))).toBe(written)
  })
})

describe('a check that cannot be finished is never a pass (end-to-end)', () => {
  const PORT_OPEN = `resource "aws_security_group" "g" {
  ingress {
    from_port   = 22
    to_port     = 22
    cidr_blocks = ["0.0.0.0/0"]
  }
}
`
  const SPEC = `import { rule, AwsResource, Port } from ${JSON.stringify(path.join(CLI_ROOT, 'src', 'index'))}
export const spec = [
  rule().id('no-ssh').resource(AwsResource.SecurityGroup).denyIngress(Port.SSH).message('no SSH'),
]
`
  const withFiles = (files: Record<string, string> = {}): string => {
    const dir = project({ spec: 'spec.ts', terraform: '.' })
    const all = { 'spec.ts': SPEC, 'main.tf': PORT_OPEN, ...files }
    for (const [name, text] of Object.entries(all))
      fs.writeFileSync(path.join(dir, name), text)
    return dir
  }

  // The parser runs out of stack on such a text, and can stop working for good:
  // parsing again then never ends, and Node leaves with exit code 0.
  it.each([
    ['brackets', '('.repeat(2500) + '1' + ')'.repeat(2500)],
    ['signs', '!'.repeat(20000) + 'true'],
  ])('a `.tf.json` text nested too deep: %s', (_, expression) => {
    const text = JSON.stringify({ '//': '${' + expression + '}' })
    const r = run(withFiles({ 'z.tf.json': text }), ['check'])
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/z\.tf\.json.*Maximum call stack size exceeded/s)
  })

  it('a parser that never answers', () => {
    const dir = withFiles()
    const stuck = path.join(dir, 'stuck.cjs')
    const parser = require.resolve('@cdktf/hcl2json')
    fs.writeFileSync(
      stuck,
      `require(${JSON.stringify(parser)})
require.cache[${JSON.stringify(parser)}].exports = { parse: () => new Promise(() => {}) }
`,
    )
    const r = run(dir, ['check'], {}, ['--require', stuck])
    expect(r.code).toBe(2)
    expect(r.stdout).toBe('')
    expect(r.stderr).toMatch(/stopped before it was done/)
  })
})
