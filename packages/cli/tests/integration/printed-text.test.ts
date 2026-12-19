import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// A CI runner reads what a job prints, and takes some of it as commands for
// itself. Text from the repository must not be one, whatever prints it: the REAL
// main.ts as a subprocess, judged line by line as the runners do.
const CLI_ROOT = path.join(__dirname, '..', '..')
const JITI = path.join(CLI_ROOT, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
const MAIN = path.join(CLI_ROOT, 'src', 'cli', 'main.ts')

// What each runner looks for, after its source (read 2026-12-16):
// actions/runner, ActionCommand.cs: TryParse, and TryParseV2. The second one wants
// another :: in the line, but compares by culture: characters that it ignores may
// be between the colons. So here the first :: counts, whatever follows.
const github = (line: string): boolean =>
  line.trimStart().startsWith('::') || line.includes('##[')
// microsoft/azure-pipelines-agent, Command.cs: TryParse. (A ##vso without the
// bracket is no command: the agent warns about it in the log.)
const azure = (line: string): boolean => line.includes('##vso[')
// TeamCity's service messages.
const teamcity = (line: string): boolean => line.includes('##teamcity[')

const commands = (output: string): string[] =>
  output.split(/\r\n|\n|\r/).filter((l) => github(l) || azure(l) || teamcity(l))

const AZURE = '##vso[task.setvariable variable=x]y'
const BRACKET = '##[add-mask]y'
const COLON = '::add-mask::y'
const IGNORED = `::add-mask:${String.fromCodePoint(0xfe0f)}:y`
const TEXTS = [AZURE, BRACKET, COLON, IGNORED, '##teamcity[a]y']

const SPEC = `import { rule, AwsResource, Port } from '@erkos/pluvian'
export const spec = [
  rule().id('no-ssh').resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH).message('no open SSH'),
]
`
const CONFIG = { spec: 'spec.ts', terraform: 'terraform' }
const group = (
  name: string,
): string => `resource "aws_security_group" "${name}" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
`

const made: string[] = []
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true })
})

const project = (files: Record<string, string>): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-printed-'))
  made.push(dir)
  const all = {
    'pluvian.json': JSON.stringify(CONFIG),
    'spec.ts': SPEC,
    ...files,
  }
  for (const [name, text] of Object.entries(all)) {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  return dir
}

const run = (dir: string, args: string[]) => {
  const env: NodeJS.ProcessEnv = { ...process.env, PLUVIAN_NO_REEXEC: '1' }
  delete env.GITHUB_ENV // of the job that runs this test
  const r = spawnSync(process.execPath, [JITI, MAIN, ...args], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

describe('text from the repository is no command for the CI runner (end-to-end)', () => {
  // A module source, a reason, a resource name, a type and a file name at once.
  const everywhere = project({
    'terraform/main.tf':
      TEXTS.map((x, i) => `module "m${i}" {\n  source = "acme/${x}"\n}\n`).join(
        '',
      ) +
      TEXTS.map((x) => `resource "aws_${x}" "g" {}\n`).join('') +
      TEXTS.map(group).join('') +
      TEXTS.map(
        (x, i) => `# pluvian:ignore no-ssh: ${x}\n${group(`w${i}`)}`,
      ).join(''),
    [`terraform/${BRACKET}.tf`]: group('in_file'),
  })

  it('in the terminal report', () => {
    const r = run(everywhere, ['check'])
    expect(r.code).toBe(1)
    expect(commands(r.stdout + r.stderr)).toEqual([])
    // It is shown, and can be told from what the file says.
    expect(r.stdout).toContain('↳ \\x23#vso[task.setvariable variable=x]y')
    expect(r.stdout).toContain(`${TEXTS.length} waived`)
  })

  it.each(['json', 'sarif'])('in %s, and the values are the same', (format) => {
    const r = run(everywhere, ['check', '--format', format])
    expect(r.code).toBe(1)
    expect(commands(r.stdout + r.stderr)).toEqual([])
    type Found = { waiver: { reason?: string } }[]
    const parsed = JSON.parse(r.stdout) as {
      waived?: Found
      runs?: { properties: { waived: Found } }[]
    }
    const waived = parsed.waived ?? parsed.runs![0]!.properties.waived
    expect(waived.map((w) => w.waiver.reason)).toEqual(TEXTS)
  })

  it.each([
    ['a version pin', { ...CONFIG, version: AZURE }],
    ['a root that is not there', { ...CONFIG, terraform: AZURE }],
    ['a root that is not there', { ...CONFIG, terraform: BRACKET }],
  ])('in an error about %s', (_, config) => {
    const r = run(project({ 'pluvian.json': JSON.stringify(config) }), [
      'check',
    ])
    expect(r.code).toBe(2)
    expect(commands(r.stdout + r.stderr)).toEqual([])
    expect(r.stderr).toContain('\\x23#')
  })

  it.each(TEXTS)('in an error that quotes the file: %s', (x) => {
    const r = run(project({ 'pluvian.json': `[\n${x}\n]` }), ['check'])
    expect(r.code).toBe(2)
    expect(commands(r.stdout + r.stderr)).toEqual([])
  })

  // The parser's message has the name of the file, line break and all.
  it.skipIf(process.platform === 'win32').each([COLON, IGNORED])(
    'in an error about a file with a line break in its name: %s',
    (x) => {
      const r = run(project({ [`terraform/a\n${x}.tf`]: 'locals {' }), [
        'check',
      ])
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('\\x3a:add-mask')
      expect(commands(r.stdout + r.stderr)).toEqual([])
    },
  )

  it('in the folders that an error lists', () => {
    const r = run(
      project({
        'pluvian.json': JSON.stringify({ ...CONFIG, terraform: '.' }),
        [`${BRACKET}/main.tf`]: '',
      }),
      ['check'],
    )
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('\\x23#[add-mask]y')
    expect(commands(r.stdout + r.stderr)).toEqual([])
  })

  // The finding of a rule for one environment shows what the tag says.
  it.each(['terminal', 'json', 'sarif'])(
    'in an environment tag that a finding shows, in %s',
    (format) => {
      const dir = project({
        'spec.ts': `import { rule, AwsResource, AwsAttribute, Environment } from '@erkos/pluvian'
export const spec = [
  rule().id('prod-encrypted').resource(AwsResource.DbInstance)
    .environment(Environment.Production)
    .mustBeTrue(AwsAttribute.StorageEncrypted).message('encrypt it'),
]
`,
        'terraform/main.tf': TEXTS.map(
          (x, i) =>
            `resource "aws_db_instance" "d${i}" {\n  tags = { environment = "${x}" }\n}\n`,
        ).join(''),
      })
      const r = run(
        dir,
        format === 'terminal' ? ['check'] : ['check', '--format', format],
      )
      expect(r.code).toBe(0)
      expect(commands(r.stdout + r.stderr)).toEqual([])
      expect(r.stdout).toContain('task.setvariable variable=x]y')
      expect(r.stdout).toContain('environment is not known')
    },
  )

  it('in what init says', () => {
    const dir = project({ [`${BRACKET}/main.tf`]: group('a') })
    fs.rmSync(path.join(dir, 'pluvian.json'))
    const r = run(dir, ['init'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('\\x23#[add-mask]y')
    expect(commands(r.stdout + r.stderr)).toEqual([])
  })
})

describe('the CLI', () => {
  it('prints in one place, so that nothing is left out', () => {
    const files = ['src', 'bin'].flatMap((top) =>
      fs
        .readdirSync(path.join(CLI_ROOT, top), {
          recursive: true,
          encoding: 'utf8',
        })
        .map((f) => path.join(top, f))
        .filter((f) => /\.[jt]s$/.test(f) && !f.endsWith('.test.ts'))
        .sort(),
    )
    const prints = files.flatMap((f) =>
      fs
        .readFileSync(path.join(CLI_ROOT, f), 'utf8')
        .split('\n')
        .filter((l) =>
          /\bprocess\.std(out|err)\b|\bwriteSync\(|\bwriteFileSync\((\w+\.fd|\d)|\bconsole\.|stdio: 'inherit'/.test(
            l,
          ),
        )
        .map((l) => `${f.split(path.sep).join('/')}: ${l.trim()}`),
    )
    expect(prints).toEqual([
      'src/cli/main.ts: const output = createOutput(process.stdout, process.stderr)',
      // Only looks.
      'src/cli/main.ts: const color = process.stdout.isTTY === true && !process.env.NO_COLOR',
      'src/cli/output.ts: fs.writeFileSync(to.fd, inert)',
      // The pinned version, which prints by its own rules.
      "src/cli/reexec.ts: stdio: 'inherit',",
    ])
  })
})
