import { describe, it, expect } from 'vitest'
import {
  reportExitCode,
  renderError,
  renderTerminal,
  renderUnexpected,
  renderJson,
  JSON_SCHEMA_VERSION,
} from './report'
import { CheckReport } from '../engine/evaluate'
import { Effect } from '../vocabulary'

const empty: CheckReport = {
  violations: [],
  passed: 3,
  couldNotEvaluate: [],
  ungoverned: [],
  waived: [],
}

describe('report', () => {
  it('exit code is 0 with no violations, 1 with violations', () => {
    expect(reportExitCode(empty)).toBe(0)
    expect(
      reportExitCode({
        violations: [
          {
            ruleId: 'r',
            message: 'm',
            effect: Effect.Block,
            resource: 'aws_security_group.web',
            file: 'main.tf',
            line: 1,
          },
        ],
        passed: 0,
        couldNotEvaluate: [],
        ungoverned: [],
        waived: [],
      }),
    ).toBe(1)
  })

  it('renderError produces a message for every EngineError kind', () => {
    expect(renderError({ kind: 'ConfigNotFound', path: 'x' })).toMatch(
      /config/i,
    )
    expect(
      renderError({ kind: 'VersionMismatch', required: '1', running: '2' }),
    ).toMatch(/version/i)
    expect(renderError({ kind: 'SpecInvalid', errors: [] })).toMatch(/spec/i)
    expect(
      renderError({ kind: 'SpecLoadFailed', path: 'p', detail: 'd' }),
    ).toMatch(/spec/i)
    expect(renderError({ kind: 'PathNotFound', path: 'p' })).toMatch(
      /not found/i,
    )
    expect(
      renderError({ kind: 'ParseFailed', file: 'f', detail: 'd' }),
    ).toMatch(/parse/i)
  })

  it('says what is wrong in the .terraform folder', () => {
    const detail = 'module "m" is elsewhere.\nDelete the .terraform folder.'
    expect(renderError({ kind: 'DataFolderInvalid', file: 'f', detail })).toBe(
      '✗ f: module "m" is elsewhere.\n    Delete the .terraform folder.',
    )
  })

  describe('a "terraform" path with no Terraform files', () => {
    const reads = [
      '✗ no Terraform files in ./terraform',
      '  pluvian reads only the .tf and .tf.json files directly in that folder, not in its subfolders.',
    ]
    const render = (subfolders: string[], more = false) =>
      renderError({
        kind: 'NoTerraformFiles',
        path: './terraform',
        subfolders,
        more,
      }).split('\n')

    it('says where they are, and what to change', () => {
      const named = [
        ...reads,
        '  These subfolders have some. In pluvian.json, replace "./terraform" with those you want checked:',
        '    ./terraform/dev',
        '    ./terraform/prod',
      ]
      const subfolders = ['./terraform/dev', './terraform/prod']
      expect(render(subfolders)).toEqual(named)
      expect(render(subfolders, true)).toEqual([
        ...named,
        '    (there may be more)',
      ])
    })

    it('names no subfolder when it knows of none', () => {
      expect(render([])).toEqual(reads)
      expect(render([], true)).toEqual([
        ...reads,
        '  They may have some: pluvian did not look in all of them.',
      ])
    })
  })

  it('renderTerminal shows a clean green pass only when nothing is unevaluated', () => {
    const out = renderTerminal(empty)
    expect(out).toMatch(/✓ passed/)
    expect(out).not.toMatch(/could not be evaluated/)
  })

  it('renderTerminal does NOT show a clean ✓ pass when checks could not be evaluated', () => {
    const withCne: CheckReport = {
      violations: [],
      passed: 2,
      couldNotEvaluate: [
        {
          ruleId: 'r',
          resource: 'aws_s3_bucket.a',
          file: 'main.tf',
          line: 1,
          reason: 'tags',
        },
      ],
      ungoverned: [],
      waived: [],
    }
    const out = renderTerminal(withCne)
    expect(out).not.toMatch(/✓ passed/) // caveat, not a clean pass
    expect(out).toMatch(/no violations/)
    expect(out).toMatch(/could not be evaluated/)
  })

  it('renderTerminal says what is behind an unknown value, as text', () => {
    const ESC = String.fromCodePoint(0x1b)
    const unknown = (detail?: string): CheckReport => ({
      ...empty,
      couldNotEvaluate: [
        {
          ruleId: 'no-ssh',
          resource: 'aws_security_group.a',
          file: 'main.tf',
          line: 1,
          reason: 'CIDR not resolvable',
          ...(detail && { detail }),
        },
      ],
    })
    const first =
      '? aws_security_group.a  (main.tf:1): CIDR not resolvable (no-ssh)'
    expect(
      renderTerminal(unknown(`var.cidrs has no value${ESC}[2J`)).split('\n'),
    ).toEqual([
      '── COULD NOT EVALUATE ──',
      first,
      expect.stringMatching(/^ {4}var\.cidrs has no value[^\u001b]*$/),
      '',
      expect.anything(),
    ])
    expect(renderTerminal(unknown()).split('\n').slice(0, 3)).toEqual([
      '── COULD NOT EVALUATE ──',
      first,
      '',
    ])
  })

  // #21: the JSON output schema is FROZEN for 1.0. This test pins the exact
  // top-level shape + per-entry fields so an accidental breaking change
  // (removed/renamed field) fails the build. Additive fields are OK (consumers
  // must ignore unknowns); a removal/rename here is a schema bump.
  describe('renderJson — frozen schema (#21)', () => {
    const full: CheckReport = {
      violations: [
        {
          ruleId: 'rule-1',
          message: 'SSH must not be open',
          rationale: 'CIS 5.2',
          effect: Effect.Block,
          resource: 'aws_security_group.web',
          file: 'terraform/main.tf',
          line: 4,
          approvers: ['alice'],
        },
      ],
      passed: 3,
      couldNotEvaluate: [
        {
          ruleId: 'rule-2',
          resource: 'aws_s3_bucket.a',
          file: 'terraform/main.tf',
          line: 10,
          reason: 'tags unresolved',
        },
      ],
      ungoverned: [],
      waived: [],
    }
    const json = JSON.parse(renderJson(full)) as Record<string, unknown>

    it('emits schemaVersion: 1 at the top', () => {
      expect(json.schemaVersion).toBe(JSON_SCHEMA_VERSION)
      expect(json.schemaVersion).toBe(1)
    })

    it('preserves the frozen top-level fields', () => {
      expect(Object.keys(json).sort()).toEqual([
        'couldNotEvaluate',
        'passed',
        'requiresApproval',
        'schemaVersion',
        'ungoverned',
        'violations',
        'waived',
      ])
    })

    it('violation entries carry the frozen fields', () => {
      const v = (json.violations as Array<Record<string, unknown>>)[0]!
      expect(Object.keys(v).sort()).toEqual([
        'approvers',
        'effect',
        'file',
        'line',
        'message',
        'rationale',
        'resource',
        'ruleId',
      ])
    })

    it('could-not-evaluate entries carry the frozen fields', () => {
      const u = (json.couldNotEvaluate as Array<Record<string, unknown>>)[0]!
      expect(Object.keys(u).sort()).toEqual([
        'file',
        'line',
        'reason',
        'resource',
        'ruleId',
      ])
    })

    it('a could-not-evaluate entry carries `detail` only if there is one', () => {
      const withDetail = { ...full.couldNotEvaluate[0]!, detail: 'var.tags' }
      const { couldNotEvaluate } = JSON.parse(
        renderJson({ ...full, couldNotEvaluate: [withDetail] }),
      ) as Record<string, unknown>
      expect(couldNotEvaluate).toEqual([withDetail])
    })

    it('requiresApproval is derived and present', () => {
      expect(json.requiresApproval).toBe(false)
    })
  })
})

describe('renderError — text from pluvian.json is data, not a command or a terminal sequence', () => {
  // Built from code points so this file never contains the raw characters.
  const ESC = String.fromCodePoint(0x1b)
  const BIDI = String.fromCodePoint(0x202e)
  const CONTROL = new RegExp(
    '[' + ESC + BIDI + String.fromCodePoint(0x7, 0xd) + ']',
  )

  it('suggests the corrective command for an exact pin', () => {
    const out = renderError({
      kind: 'VersionMismatch',
      required: '2.4.4',
      running: '2.5.0',
    })
    expect(out).toContain('run: npx @erkos/pluvian@2.4.4 check')
  })

  it.each(['2.4.3; touch /tmp/x # check', '^2.4.4', 'latest', '2.4.4 --yes'])(
    'never builds a copy-paste command from the non-exact pin %j',
    (required) => {
      const out = renderError({
        kind: 'VersionMismatch',
        required,
        running: '2.5.0',
      })
      expect(out).not.toMatch(/^\s*run:/m)
      expect(out).not.toContain('npx @erkos/pluvian@' + required)
      expect(out).toMatch(/exact version/i)
    },
  )

  it('escapes terminal control and bidi characters in a pin and in the running version', () => {
    const out = renderError({
      kind: 'VersionMismatch',
      required: ESC + '[2J' + BIDI + 'x',
      running: '2.5.0' + ESC,
    })
    expect(out).not.toMatch(CONTROL)
    expect(out).toContain('\\x1b[2J')
  })

  it('escapes every field it echoes, for every error kind', () => {
    const evil = `${ESC}]0;pwned${String.fromCodePoint(7)}${BIDI}`
    const errors = [
      { kind: 'ConfigNotFound', path: evil },
      { kind: 'ConfigInvalid', path: evil, detail: evil },
      { kind: 'SpecLoadFailed', path: evil, detail: evil },
      {
        kind: 'SpecInvalid',
        errors: [{ ruleIndex: 0, ruleId: evil, problem: 'p' }],
      },
      { kind: 'SpecInvalid', errors: [{ ruleIndex: 0, problem: evil }] },
      { kind: 'PathNotFound', path: evil },
      { kind: 'NoTerraformFiles', path: evil, subfolders: ['s'], more: false },
      { kind: 'NoTerraformFiles', path: 'p', subfolders: [evil], more: true },
      { kind: 'ParseFailed', file: evil, detail: evil },
      { kind: 'DataFolderInvalid', file: evil, detail: evil },
    ] as const
    for (const e of errors) {
      const out = renderError(e as unknown as Parameters<typeof renderError>[0])
      expect(out, e.kind).not.toMatch(CONTROL)
      expect(out, e.kind).toContain('\\x1b]0;pwned')
    }
  })

  it('keeps a multi-line detail (a code frame) readable while still escaping control characters in it', () => {
    const out = renderError({
      kind: 'SpecLoadFailed',
      path: 'p',
      detail: 'line one\n  line two' + ESC + '[31m',
    })
    // Continuation lines are indented under the message, so text in the detail
    // can never start a line of its own (a forged `  run: …` suggestion).
    expect(out).toContain('line one\n      line two')
    expect(out).not.toMatch(CONTROL)
  })

  it('cannot forge a top-level line from inside a multi-line detail', () => {
    const out = renderError({
      kind: 'ConfigInvalid',
      path: 'p',
      detail: 'Unexpected token\nrun: npx evil check',
    })
    expect(out.split('\n').filter((l) => /^\s{0,3}run:/.test(l))).toEqual([])
  })

  it('shows a CRLF detail (a spec checked out on Windows) as plain lines', () => {
    const out = renderError({
      kind: 'SpecLoadFailed',
      path: 'p',
      detail: 'one\r\ntwo',
    })
    expect(out).toContain('one\n    two')
    expect(out).not.toMatch(CONTROL)
  })
})

describe('renderTerminal — names from the repository are inert text', () => {
  const ESC = String.fromCodePoint(0x1b)
  const BEL = String.fromCodePoint(0x7)
  const BIDI = String.fromCodePoint(0x202e)
  const evil = `${ESC}]0;PWNED${BEL}${ESC}[2J${BIDI}`
  const hostile: CheckReport = {
    violations: [
      {
        ruleId: 'r1',
        message: `bad ${evil}`,
        rationale: `why ${evil}`,
        effect: Effect.Block,
        resource: `aws_s3_bucket.${evil}`,
        file: `${evil}/main.tf`,
        line: 3,
        approvers: [`sec${evil}`],
      },
      {
        ruleId: 'r2',
        message: 'warn',
        effect: Effect.Warn,
        resource: 'aws_s3_bucket.b',
        file: 'main.tf',
        line: 9,
      },
    ],
    passed: 1,
    couldNotEvaluate: [
      {
        ruleId: `r3${evil}`,
        resource: `aws_instance.${evil}`,
        file: `${evil}.tf`,
        line: 1,
        reason: `module source ${evil}`,
      },
    ],
    ungoverned: [
      { type: `t${evil}`, name: `n${evil}`, file: `${evil}.tf`, line: 2 },
    ],
    waived: [],
  }
  // Only a terminal's own control characters count; newlines separate the lines.
  const ours = new RegExp(ESC + '\\[[0-9;]*m', 'g')
  const control = /[\p{Cc}\p{Cf}]/u

  it('prints no control or bidi character from any repository-derived field (plain output)', () => {
    const out = renderTerminal(hostile, { color: false })
    expect(out.replace(/\n/g, '')).not.toMatch(control)
    expect(out).toContain('\\x1b]0;PWNED')
    expect(out).toContain('\\u202e')
  })

  it('with color on, the only escape sequences are the renderer’s own colors', () => {
    const out = renderTerminal(hostile, { color: true })
    expect(out).toContain(ESC + '[') // the colors are still there
    expect(out.replace(ours, '').replace(/\n/g, '')).not.toMatch(control)
  })

  it('leaves ordinary findings byte-for-byte as before', () => {
    const plain: CheckReport = {
      violations: [
        {
          ruleId: 'r',
          message: 'SSH open to the world — restrict the CIDR',
          rationale: 'Exposure → lateral movement',
          effect: Effect.Block,
          resource: 'aws_security_group.web',
          file: 'terraform/main.tf',
          line: 2,
          approvers: ['security-team'],
        },
      ],
      passed: 0,
      couldNotEvaluate: [],
      ungoverned: [],
      waived: [],
    }
    const out = renderTerminal(plain, { color: false })
    expect(out).toContain('✗ aws_security_group.web  (terraform/main.tf:2)')
    expect(out).toContain('    SSH open to the world — restrict the CIDR')
    expect(out).toContain('    ↳ Exposure → lateral movement')
    expect(out).toContain('    approvers: security-team')
  })
})

describe('renderUnexpected — the last-resort message is inert too', () => {
  it('escapes control characters in an error message (fs errors embed file paths)', () => {
    const ESC = String.fromCodePoint(0x1b)
    const out = renderUnexpected(new Error(`ENOENT: no such file '${ESC}]0;x'`))
    expect(out).toMatch(/^✗ unexpected error: /)
    expect(out).toContain('\\x1b]0;x')
    expect(out).not.toContain(ESC)
  })

  it('accepts anything that can be thrown', () => {
    expect(renderUnexpected('plain string')).toContain('plain string')
    expect(renderUnexpected(undefined)).toContain('undefined')
  })

  it('never throws itself — an object with no usable toString is still reported', () => {
    const hostile = {
      toString() {
        throw new Error('no')
      },
    }
    for (const thrown of [Object.create(null), hostile]) {
      expect(renderUnexpected(thrown)).toMatch(/^✗ unexpected error: /)
    }
  })

  it('indents continuation lines, so a newline in a path cannot forge a line-start `run:`', () => {
    const out = renderUnexpected(
      new Error("ENOENT: open '/x\nrun: npx evil check'"),
    )
    expect(out.split('\n').filter((l) => /^\s{0,3}run:/.test(l))).toEqual([])
    expect(out).toContain("\n    run: npx evil check'")
  })
})
