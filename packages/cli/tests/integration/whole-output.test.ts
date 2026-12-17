import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// What the CLI prints arrives whole, or the run fails: the REAL main.ts as a
// subprocess. Node writes to a pipe in the background on macOS and Linux, and a
// pipe holds about 64 KB, so these reports are larger than that.
const CLI_ROOT = path.join(__dirname, '..', '..')
const JITI = path.join(CLI_ROOT, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
const MAIN = path.join(CLI_ROOT, 'src', 'cli', 'main.ts')
const PIPE_HOLDS = 65_536

const FORMATS = [
  ['terminal', []],
  ['json', ['--format', 'json']],
  ['sarif', ['--format', 'sarif']],
] as const

let top: string
beforeAll(() => {
  top = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-whole-'))
})
afterAll(() => fs.rmSync(top, { recursive: true, force: true }))

const RULE = (more: string): string => `
  rule().id('no-ssh').resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH).message('${'no open SSH '.repeat(12)}')${more},`
const spec = (rules: string, after = ''): string =>
  `import { rule, AwsResource, Effect, Port } from '@erkos/pluvian'
export const spec = [${rules}
]
${after}`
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

const project = (name: string, specText: string, groups: number): string => {
  const dir = path.join(top, name)
  fs.mkdirSync(dir)
  const files = {
    'pluvian.json': JSON.stringify({ spec: 'spec.ts', terraform: '.' }),
    'spec.ts': specText,
    'main.tf': Array.from({ length: groups }, (_, i) => group(`g${i}`)).join(
      '',
    ),
  }
  for (const [file, text] of Object.entries(files))
    fs.writeFileSync(path.join(dir, file), text)
  return dir
}

/**
 * `script` is run by bash in an empty folder; `"$@"` in it is the check, and a
 * file it makes there is read with `file`. The paths are in the environment, as
 * CodeQL takes each argument of a shell for a script.
 */
const bash = (dir: string, script: string, args: readonly string[] = []) => {
  const cwd = fs.mkdtempSync(path.join(top, 'out-'))
  const env: NodeJS.ProcessEnv = { ...process.env, PLUVIAN_NO_REEXEC: '1' }
  // Of the job that runs this test.
  for (const k of ['CI', 'GITLAB_CI', 'GITHUB_ENV', 'PLUVIAN_ENV_FILE'])
    delete env[k]
  for (const k of ['FORCE_COLOR', 'NO_COLOR']) delete env[k] // both: a warning
  // Coverage writes a file of its own. Node hands this on if it is missing, so it
  // is there, and empty.
  env.NODE_V8_COVERAGE = ''
  Object.assign(env, { T_NODE: process.execPath, T_JITI: JITI, T_MAIN: MAIN })
  env.T_DIR = dir
  const set = 'set -- "$T_NODE" "$T_JITI" "$T_MAIN" check "$T_DIR" "$@"; '
  const r = spawnSync('bash', ['-c', set + script, 'bash', ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  })
  if (r.error) throw r.error // such as a timeout
  const file = (name: string): string =>
    fs.readFileSync(path.join(cwd, name), 'utf8')
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, file }
}

describe.skipIf(process.platform === 'win32')(
  'what the CLI prints arrives whole (end-to-end)',
  () => {
    let large: string
    let warnings: string
    beforeAll(() => {
      large = project('large', spec(RULE('')), 1500)
      warnings = project(
        'warnings',
        spec(RULE('.onViolation(Effect.Warn)')),
        1500,
      )
    })

    it.each(FORMATS)('the %s report, through a pipe', (_, args) => {
      const r = bash(
        large,
        '"$@" > whole; echo $? > to-file; { "$@"; echo $? > to-pipe; } | cat > piped',
        args,
      )
      expect(r.file('whole').length).toBeGreaterThan(3 * PIPE_HOLDS)
      // Not toBe: a difference would print both of them.
      expect(r.file('piped').length).toBe(r.file('whole').length)
      expect(r.file('piped') === r.file('whole')).toBe(true)
      expect([r.file('to-file'), r.file('to-pipe')]).toEqual(['1\n', '1\n'])
      expect(r.stderr).toBe('')
    })

    it('to a reader that takes its time', () => {
      const r = bash(
        large,
        '"$@" > whole; { "$@"; echo $? > code; } | { sleep 2; cat; } > piped',
      )
      expect(r.file('piped').length).toBe(r.file('whole').length)
      expect(r.file('code')).toBe('1\n')
    })

    // The rest of a line that it cut would start a line, and could be a command.
    it.each(
      [
        {
          what: 'the approval file',
          before: 'export CI=1; mkdir pluvian.env',
          error: 'approval signal',
        },
        {
          what: '$GITHUB_ENV',
          before: 'export GITHUB_ENV=.',
          error: 'unexpected error: Error: EISDIR',
        },
      ].flatMap((c) => [
        { ...c, format: 'terminal', args: [] },
        { ...c, format: 'json', args: ['--format', 'json'] },
      ]),
    )(
      'with an error about $what after it, and not in the middle of it: $format',
      ({ before, error, args }) => {
        const r = bash(
          large,
          `${before}; "$@" > whole 2>&1; { "$@" 2>&1; echo $? > code; } | cat > piped`,
          args,
        )
        expect(r.file('whole').length).toBeGreaterThan(3 * PIPE_HOLDS)
        expect(r.file('piped') === r.file('whole')).toBe(true)
        expect(r.file('piped').trimEnd().split('\n').at(-1)).toContain(error)
        expect(r.file('code')).toBe('2\n')
      },
    )

    // That file is opened again, so a write to it goes past what still waits.
    it.each([
      ['PLUVIAN_ENV_FILE', 'terminal', []],
      ['PLUVIAN_ENV_FILE', 'json', ['--format', 'json']],
      ['GITHUB_ENV', 'terminal', []],
    ])('with $%s in the same pipe after it: %s', (name, _, args) => {
      const r = bash(
        large,
        `"$@" > whole; mkfifo pipe; cat pipe > piped & export CI=1 ${name}="$PWD/pipe"; "$@" > pipe; echo $? > code; wait`,
        args,
      )
      const line = 'PLUVIAN_REQUIRES_APPROVAL=false\n'
      expect(r.file('piped').length).toBe(r.file('whole').length + line.length)
      expect(r.file('piped') === r.file('whole') + line).toBe(true)
      expect(r.file('code')).toBe('1\n')
    })

    it('errors too, through a pipe', () => {
      const wrong = `\n  rule().resource(AwsResource.SecurityGroup),`
      const r = bash(
        project('wrong', spec(wrong.repeat(1500)), 1),
        '"$@" 2> whole; { "$@" 2>&1; echo $? > code; } | cat > piped',
      )
      expect(r.file('whole').length).toBeGreaterThan(PIPE_HOLDS)
      expect(r.file('piped').length).toBe(r.file('whole').length)
      expect(r.file('code')).toBe('2\n')
    })

    it.each([
      ['after the first bytes', 'head -c 100 > /dev/null'],
      ['before the first byte', 'true'],
    ])(
      'a reader that leaves %s changes nothing about the verdict',
      (_, reader) => {
        for (const [dir, code] of [
          [large, '1\n'],
          [warnings, '0\n'],
        ] as const) {
          const r = bash(dir, `{ "$@"; echo $? > code; } | ${reader}`)
          expect(r.file('code')).toBe(code)
          expect(r.stderr).toBe('')
        }
      },
    )

    // 100 blocks, of 512 or 1,024 bytes: the disk is full in the middle. The
    // limit is for every file, so jiti must not write its cache here.
    it.each(FORMATS)(
      'a file that cannot take all of the %s report: exit code 2, and it says so',
      (_, args) => {
        const r = bash(
          warnings,
          'export JITI_FS_CACHE=false; ulimit -f 100; "$@" > part',
          args,
        )
        expect(r.file('part').length).toBeGreaterThan(0)
        expect(r.code).toBe(2)
        expect(r.stderr).toMatch(
          /^✗ cannot write all of the output: EFBIG\b.*\n$/,
        )
      },
    )

    it.skipIf(!fs.existsSync('/dev/full'))(
      'a device that is full: exit code 2, and it says so',
      () => {
        const r = bash(warnings, '"$@" > /dev/full')
        expect(r.code).toBe(2)
        expect(r.stderr).toMatch(
          /^✗ cannot write all of the output: ENOSPC\b.*\n$/,
        )
      },
    )

    it('a timer that the spec leaves running does not keep it from ending', () => {
      const r = bash(
        project('timer', spec(RULE(''), 'setTimeout(() => {}, 120_000)\n'), 1),
        '{ "$@"; echo $? > code; } | cat',
      )
      expect(r.file('code')).toBe('1\n')
      expect(r.stdout).toContain('1 violation(s)')
    })
  },
)
