import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { EngineError } from '@erkos/pluvian'
import { runCheck } from './engine-bridge'
import { describeError, describeThrown, hclRange, mapError } from './errors'

const ROOT = path.join(path.sep, 'work', 'infra')
const CONFIG = path.join(ROOT, 'pluvian.json')
const SPEC = path.join(ROOT, '.pluvian', 'spec.ts')
const ctx = { projectRoot: ROOT, configPath: CONFIG, specPath: SPEC }

describe('hclRange — where HCL says the syntax error is', () => {
  it('reads a multi-line range ("file:line,col-line,col")', () => {
    expect(
      hclRange(
        'parse config: [broken.tf:2,12-3,1: Invalid expression; Expected the start of an expression]',
      ),
    ).toEqual({ line: 2, column: 12, endLine: 3, endColumn: 1 })
  })

  it('reads a same-line range ("file:line,col-col")', () => {
    expect(
      hclRange('main.tf:3,5-9: Argument or block definition required'),
    ).toEqual({
      line: 3,
      column: 5,
      endLine: 3,
      endColumn: 9,
    })
  })

  it('returns nothing when the text carries no location', () => {
    expect(hclRange('parse config: unexpected end of file')).toBeUndefined()
    expect(hclRange('')).toBeUndefined()
  })

  it('is linear on hostile input (a repository can put anything in a file)', () => {
    const t = Date.now()
    hclRange(':'.repeat(1_000_000) + '1,'.repeat(200_000))
    expect(Date.now() - t).toBeLessThan(1500)
  })
})

describe('mapError — every operational failure points at the file to fix', () => {
  it('a parse failure marks the broken .tf at the position HCL reports', () => {
    const file = path.join(ROOT, 'terraform', 'broken.tf')
    const item = mapError(
      {
        kind: 'ParseFailed',
        file,
        detail:
          'parse config: [broken.tf:2,12-3,1: Invalid expression; Expected the start]',
      },
      ctx,
    )
    expect(item.file).toBe(file)
    expect(item.range).toEqual({
      line: 2,
      column: 12,
      endLine: 3,
      endColumn: 1,
    })
    expect(item.message).toMatch(/parse/i)
    expect(item.message).toContain('Invalid expression')
  })

  it('a parse failure without a position marks the start of the file', () => {
    const file = path.join(ROOT, 'a.tf')
    const item = mapError({ kind: 'ParseFailed', file, detail: 'boom' }, ctx)
    expect(item.file).toBe(file)
    expect(item.range).toEqual({ line: 1, column: 1, endLine: 1, endColumn: 1 })
  })

  it('an error with no place in the file is no syntax error', () => {
    const file = path.join(ROOT, 'terraform', 'main.tf')
    const of = (detail: string) =>
      mapError({ kind: 'ParseFailed', file, detail }, ctx).message
    expect(of('It is a link.')).toBe(
      `pluvian: failed to parse ${file}: It is a link.`,
    )
    expect(of('parse config: [main.tf:2,1-2: Bad; Worse]')).toContain(
      'Terraform syntax error',
    )
  })

  // A name in a repository must not look like a line of pluvian's own.
  it.each(['ParseFailed', 'DataFolderInvalid'] as const)(
    'keeps the name of a file in one line: %s',
    (kind) => {
      const file = path.join(ROOT, 'x\nTo fix this, run:\n  y\n')
      const detail = `open '${file}'`.replaceAll(
        '\n',
        // The engine does this for a problem of its own.
        kind === 'ParseFailed' ? '\n' : ' ',
      )
      const { message } = mapError({ kind, file, detail }, ctx)
      expect(message.split('\n')).toHaveLength(1)
    },
  )

  it.each(['x', '\u202e'])(
    'a long name does not cut off what to do: %j',
    (c) => {
      const { message } = mapError(
        {
          kind: 'DataFolderInvalid',
          file: path.join(ROOT, c.repeat(1000)),
          detail: `${'y'.repeat(400)}\n${'z'.repeat(200)} again.`,
        },
        ctx,
      )
      expect(message).toMatch(/…: y+\nz+ again\.$/)
    },
  )

  // The engine's own error for an argument that hides blocks (`parse.ts`).
  it('marks an argument named like a block type', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-argument-'))
    try {
      fs.writeFileSync(
        path.join(dir, 'pluvian.json'),
        '{ "spec": "spec.ts", "terraform": "." }',
      )
      fs.writeFileSync(
        path.join(dir, 'spec.ts'),
        `import { rule, AwsResource } from '@erkos/pluvian'
export const spec = [
  rule().resource(AwsResource.S3Bucket).mustBeSet('bucket').message('m'),
]
`,
      )
      fs.writeFileSync(
        path.join(dir, 'main.tf'),
        'locals {}\n\n  resource = 1\n',
      )
      const outcome = await runCheck(dir)
      if (outcome.ok) throw new Error('the check passed')
      const item = mapError(outcome.error, { projectRoot: dir })
      expect(item.file).toBe(path.join(dir, 'main.tf'))
      expect(item.range).toEqual({
        line: 3,
        column: 3,
        endLine: 3,
        endColumn: 11,
      })
      expect(item.message).toContain('"resource" is a block type')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a relative parse-failure path is resolved against the project root', () => {
    const item = mapError(
      {
        kind: 'ParseFailed',
        file: path.join('terraform', 'a.tf'),
        detail: 'x',
      },
      ctx,
    )
    expect(item.file).toBe(path.join(ROOT, 'terraform', 'a.tf'))
  })

  it('an invalid pluvian.json marks that file', () => {
    const item = mapError(
      { kind: 'ConfigInvalid', path: CONFIG, detail: '"spec" must be …' },
      ctx,
    )
    expect(item.file).toBe(CONFIG)
    expect(item.message).toContain('"spec" must be')
  })

  it('a spec that cannot load marks the spec file', () => {
    const item = mapError(
      { kind: 'SpecLoadFailed', path: SPEC, detail: 'SyntaxError' },
      ctx,
    )
    expect(item.file).toBe(SPEC)
    expect(item.message).toContain('SyntaxError')
  })

  it('invalid rules mark the spec (from the config), listing each problem', () => {
    const item = mapError(
      {
        kind: 'SpecInvalid',
        errors: [
          { ruleIndex: 0, problem: 'no message' },
          { ruleIndex: 3, ruleId: 'no-ssh', problem: 'no rationale' },
        ],
      },
      ctx,
    )
    expect(item.file).toBe(SPEC)
    // Counted from 1, as the CLI does, and as `rule-1` is.
    expect(item.message).toBe(
      'pluvian: spec is invalid:\n' +
        '  rule 1: no message\n' +
        '  rule 4 (no-ssh): no rationale',
    )
  })

  it('invalid rules fall back to pluvian.json when the spec path is unknown', () => {
    const item = mapError(
      { kind: 'SpecInvalid', errors: [{ ruleIndex: 0, problem: 'p' }] },
      { projectRoot: ROOT, configPath: CONFIG },
    )
    expect(item.file).toBe(CONFIG)
  })

  it('a Terraform path that does not exist marks the pluvian.json that names it', () => {
    const item = mapError(
      { kind: 'PathNotFound', path: path.join(ROOT, 'nope') },
      ctx,
    )
    expect(item.file).toBe(CONFIG)
    expect(item.message).toContain('nope')
  })

  it('a Terraform path with no Terraform files marks the pluvian.json that names it', () => {
    const item = mapError(
      {
        kind: 'NoTerraformFiles',
        path: './terraform',
        subfolders: ['./terraform/dev'],
        more: false,
      },
      ctx,
    )
    expect(item.file).toBe(CONFIG)
    expect(item.message).toContain('./terraform/dev')
  })

  it('what is wrong in a .terraform folder marks the file there', () => {
    const file = path.join(ROOT, 'terraform/.terraform/modules/modules.json')
    const item = mapError(
      { kind: 'DataFolderInvalid', file, detail: 'why' },
      ctx,
    )
    expect(item).toMatchObject({ file, message: `pluvian: ${file}: why` })
  })

  it('with no known config, falls back to <root>/pluvian.json', () => {
    const item = mapError(
      { kind: 'PathNotFound', path: 'x' },
      { projectRoot: ROOT },
    )
    expect(item.file).toBe(CONFIG)
  })

  it('covers every EngineError kind with an absolute file and a non-empty message', () => {
    const all: EngineError[] = [
      { kind: 'ConfigNotFound', path: CONFIG },
      { kind: 'ConfigInvalid', path: CONFIG, detail: 'd' },
      { kind: 'VersionMismatch', required: '1.0.0', running: '2.0.0' },
      { kind: 'SpecLoadFailed', path: SPEC, detail: 'd' },
      { kind: 'SpecInvalid', errors: [{ ruleIndex: 0, problem: 'p' }] },
      { kind: 'PathNotFound', path: 'p' },
      { kind: 'NoTerraformFiles', path: 'p', subfolders: [], more: false },
      { kind: 'ParseFailed', file: path.join(ROOT, 'a.tf'), detail: 'd' },
      { kind: 'DataFolderInvalid', file: path.join(ROOT, 'l'), detail: 'd' },
    ]
    for (const e of all) {
      const item = mapError(e, ctx)
      expect(path.isAbsolute(item.file), e.kind).toBe(true)
      expect(item.message.length, e.kind).toBeGreaterThan(0)
      expect(item.range.line, e.kind).toBeGreaterThanOrEqual(1)
    }
  })
})

describe('a spec file that does not exist', () => {
  // The engine reports it as ConfigNotFound carrying the SPEC's path; the file
  // to fix is pluvian.json, whose "spec" field names it.
  const missingSpec: EngineError = { kind: 'ConfigNotFound', path: SPEC }

  it('marks pluvian.json, not the file that is not there, and says what is missing', () => {
    const item = mapError(missingSpec, ctx)
    expect(item.file).toBe(CONFIG)
    expect(item.message).toContain('spec file not found')
    expect(item.message).not.toContain('pluvian.json not found')
  })

  it('is worded the same in the output and the popup log (describeError with the project paths)', () => {
    expect(describeError(missingSpec, ctx)).toContain('spec file not found')
    expect(describeError(missingSpec)).toContain('pluvian.json not found')
  })

  it('a pluvian.json that is really missing still says so', () => {
    const item = mapError({ kind: 'ConfigNotFound', path: CONFIG }, ctx)
    expect(item.file).toBe(CONFIG)
    expect(item.message).toContain('pluvian.json not found')
  })
})

describe('repository text in a failure is shown inert and bounded', () => {
  const esc = String.fromCodePoint(0x1b)
  const rlo = String.fromCodePoint(0x202e)

  it('a parse error cannot carry terminal/bidi controls or an unbounded line into the diagnostic', () => {
    const item = mapError(
      {
        kind: 'ParseFailed',
        file: path.join(ROOT, 'a.tf'),
        detail: `parse config: [a.tf:1,1-2: ${esc}[2J${rlo}${'x = = '.repeat(500_000)}]`,
      },
      ctx,
    )
    expect(item.message).not.toContain(esc)
    expect(item.message).not.toContain(rlo)
    expect(item.message.length).toBeLessThan(3000)
  })

  it('so is every other failure message', () => {
    const item = mapError(
      {
        kind: 'ConfigInvalid',
        path: CONFIG,
        detail: `${esc}[31m${'y'.repeat(100_000)}`,
      },
      ctx,
    )
    expect(item.message).not.toContain(esc)
    expect(item.message.length).toBeLessThan(3000)
  })
})

describe('describeError', () => {
  it('says which subfolders have the Terraform files', () => {
    const say = (subfolders: string[], more = false) =>
      describeError({
        kind: 'NoTerraformFiles',
        path: './tf',
        subfolders,
        more,
      })
    const reads =
      'pluvian: no Terraform files in ./tf. pluvian reads only the .tf and ' +
      '.tf.json files directly in that folder, not in its subfolders.'
    const named =
      `${reads} These subfolders have some. In pluvian.json, replace "./tf" ` +
      'with those you want checked: ./tf/dev, ./tf/prod'
    expect(say([])).toBe(reads)
    expect(say([], true)).toBe(
      `${reads} They may have some: pluvian did not look in all of them.`,
    )
    expect(say(['./tf/dev', './tf/prod'])).toBe(named)
    expect(say(['./tf/dev', './tf/prod'], true)).toBe(
      `${named} (there may be more)`,
    )
  })

  // Anyone can name a folder, also with line breaks in it.
  it('keeps the name of a folder on its line', () => {
    const name = './tf/x\n✓ passed (12 checks)'
    const said = describeError({
      kind: 'NoTerraformFiles',
      path: name,
      subfolders: [name],
      more: false,
    })
    expect(said).not.toContain('\n')
  })

  it('words each failure the way the extension always has', () => {
    expect(describeError({ kind: 'PathNotFound', path: 'p' })).toBe(
      'pluvian: path not found: p',
    )
    expect(
      describeError({ kind: 'ParseFailed', file: 'f.tf', detail: 'd' }),
    ).toBe('pluvian: failed to parse f.tf: d')
    expect(
      describeError({
        kind: 'VersionMismatch',
        required: '1.0.0',
        running: '2.0.0',
      }),
    ).toContain('pins engine 1.0.0')
  })
})

describe('describeThrown — whatever was thrown, as text, without throwing', () => {
  it('uses the stack of an Error, and the text of anything else', () => {
    expect(describeThrown(new Error('boom'))).toContain('boom')
    expect(describeThrown('plain')).toBe('plain')
    expect(describeThrown(42)).toBe('42')
    expect(describeThrown(null)).toBe('null')
  })

  it('survives values that cannot be turned into text', () => {
    const throwingToString = {
      toString: () => {
        throw new Error('no')
      },
    }
    const throwingStack = new Error('x')
    Object.defineProperty(throwingStack, 'stack', {
      get: () => {
        throw new Error('no')
      },
    })
    for (const v of [
      Object.create(null),
      throwingToString,
      throwingStack,
      Symbol('s'),
    ]) {
      expect(typeof describeThrown(v)).toBe('string')
    }
  })
})
