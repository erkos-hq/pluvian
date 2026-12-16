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
