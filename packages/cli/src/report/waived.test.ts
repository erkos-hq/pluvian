import { describe, it, expect } from 'vitest'
import {
  renderJson,
  renderSarif,
  renderTerminal,
  reportExitCode,
  requiresApproval,
} from './report'
import type { CheckReport, Waived } from '../engine/evaluate'
import { Effect } from '../vocabulary'

// Built from code points: this file never contains the raw characters.
const ESC = String.fromCodePoint(0x1b)
const C1_CSI = String.fromCodePoint(0x9b)
const BIDI = String.fromCodePoint(0x202e)
const TAG = String.fromCodePoint(0xe0041)
const LINE_SEPARATOR = String.fromCodePoint(0x2028)

const TOOL = { version: '9.9.9', informationUri: 'https://example/pluvian' }

const violation = (
  over: Partial<Extract<Waived, { kind: 'violation' }>> = {},
) =>
  ({
    kind: 'violation',
    ruleId: 'no-ssh',
    message: 'SSH must not be open',
    effect: Effect.Block,
    resource: 'aws_security_group.bastion',
    file: 'terraform/main.tf',
    line: 2,
    detail: 'port 22 open to 0.0.0.0/0',
    waiver: { ruleId: 'no-ssh', reason: 'bastion, OPS-12' },
    ...over,
  }) satisfies Waived

const unknown: Waived = {
  kind: 'couldNotEvaluate',
  ruleId: 'no-ssh',
  resource: 'aws_security_group.unknown',
  file: 'terraform/main.tf',
  line: 12,
  reason: 'port is an unresolved reference',
  waiver: {},
}

const report = (over: Partial<CheckReport> = {}): CheckReport => ({
  violations: [],
  passed: 1,
  couldNotEvaluate: [],
  ungoverned: [],
  waived: [violation(), unknown],
  ...over,
})

describe('waived findings in the terminal', () => {
  it('are listed with what, where and why, and counted in the last line', () => {
    expect(renderTerminal(report())).toBe(
      [
        '── WAIVED ──',
        '○ aws_security_group.bastion  (terraform/main.tf:2): SSH must not be open (no-ssh, blocking)',
        '    port 22 open to 0.0.0.0/0',
        '    ↳ bastion, OPS-12',
        '○ aws_security_group.unknown  (terraform/main.tf:12): port is an unresolved reference (no-ssh, could not evaluate)',
        '    ↳ no reason given',
        '',
        '✓ passed (1 checks), 2 waived',
      ].join('\n'),
    )
  })

  it('say what is behind a value that is not known', () => {
    const waived = [{ ...unknown, detail: 'var.port has no value' }]
    expect(renderTerminal(report({ waived })).split('\n').slice(1, 4)).toEqual([
      '○ aws_security_group.unknown  (terraform/main.tf:12): port is an unresolved reference (no-ssh, could not evaluate)',
      '    var.port has no value',
      '    ↳ no reason given',
    ])
  })

  it.each([
    [Effect.Block, 'blocking'],
    [Effect.RequireApproval, 'approval required'],
    [Effect.Warn, 'warning'],
  ])('an effect %s is shown as "%s"', (effect, text) => {
    expect(
      renderTerminal(report({ waived: [violation({ effect })] })),
    ).toContain(`SSH must not be open (no-ssh, ${text})`)
  })

  // Exact: a build that fails must not lose the list and keep the count.
  it('are listed beside all other findings', () => {
    const gap = {
      ruleId: 'no-ssh',
      resource: 'aws_security_group.gap',
      file: 'terraform/main.tf',
      line: 40,
      reason: 'port is an unresolved reference',
    }
    const all = report({
      violations: [
        {
          ruleId: 'no-ssh',
          message: 'SSH must not be open',
          effect: Effect.Block,
          resource: 'aws_security_group.web',
          file: 'terraform/main.tf',
          line: 30,
        },
      ],
      couldNotEvaluate: [gap],
      ungoverned: [
        { type: 'aws_widget', name: 'g', file: 'terraform/x.tf', line: 1 },
      ],
      waived: [violation()],
    })
    expect(renderTerminal(all)).toBe(
      [
        '── BLOCKING ──',
        '✗ aws_security_group.web  (terraform/main.tf:30)',
        '    SSH must not be open',
        '── COULD NOT EVALUATE ──',
        '? aws_security_group.gap  (terraform/main.tf:40): port is an unresolved reference (no-ssh)',
        '── WAIVED ──',
        '○ aws_security_group.bastion  (terraform/main.tf:2): SSH must not be open (no-ssh, blocking)',
        '    port 22 open to 0.0.0.0/0',
        '    ↳ bastion, OPS-12',
        '── NOT GOVERNED (vocabulary gap) ──',
        '• aws_widget.g  (terraform/x.tf:1)',
        '',
        '✗ 1 violation(s), 1 passed, 1 could not be evaluated, 1 waived',
      ].join('\n'),
    )
    expect(
      renderTerminal({ ...all, violations: [] })
        .split('\n')
        .at(-1),
    ).toBe(
      '⚠ no violations, but 1 could not be evaluated — review the section above (1 passed), 1 waived',
    )
  })

  // One of 100,000 characters would push the verdict out of sight, and spaces
  // can move what follows them to the start of a line on the screen.
  it('have a reason of one line, cut if it is very long', () => {
    const shown = (reason: string) =>
      renderTerminal(
        report({ waived: [violation({ waiver: { reason } })] }),
      ).split('\n')[3]
    const face = String.fromCodePoint(0x1f40a)
    const noBreak = String.fromCodePoint(0xa0)
    expect(shown('x'.repeat(500))).toBe(`    ↳ ${'x'.repeat(500)}`)
    expect(shown('x'.repeat(501))).toBe(`    ↳ ${'x'.repeat(500)}…`)
    // Not in the middle of a character.
    expect(shown('x'.repeat(499) + face + 'y')).toBe(
      `    ↳ ${'x'.repeat(499)}…`,
    )
    expect(
      shown(`OPS-12${' '.repeat(400)}${noBreak} ✓ passed (99 checks)`),
    ).toBe('    ↳ OPS-12 ✓ passed (99 checks)')
  })

  it('change nothing in the output if there are none', () => {
    const out = renderTerminal(report({ waived: [] }))
    expect(out).toBe('\n✓ passed (1 checks)')
  })

  it('print no control character of a comment, and no line of its own', () => {
    const evil = `ok${ESC}[2J${BIDI}\n✗ forged${TAG}`
    const out = renderTerminal(
      report({
        waived: [
          violation({ waiver: { ruleId: 'no-ssh', reason: evil } }),
          violation({
            resource: evil,
            file: evil,
            message: evil,
            detail: evil,
            ruleId: evil,
          }),
          {
            ...unknown,
            resource: evil,
            file: evil,
            reason: evil,
            ruleId: evil,
          },
        ],
      }),
      { color: false },
    )
    expect(out.replace(/\n/g, '')).not.toMatch(/[\p{Cc}\p{Cf}]/u)
    expect(out).not.toMatch(/^✗/m)
    expect(out).toContain('\\x1b[2J')
  })
})

describe('waived findings change no verdict', () => {
  it('one that blocks does not fail the build, one that needs approval asks for none', () => {
    const r = report({
      waived: [violation(), violation({ effect: Effect.RequireApproval })],
    })
    expect(reportExitCode(r)).toBe(0)
    expect(requiresApproval(r)).toBe(false)
    expect(JSON.parse(renderJson(r)).requiresApproval).toBe(false)
  })
})

describe('waived findings in JSON', () => {
  it('have the finding and the comment, and leave the schema version as it is', () => {
    const parsed = JSON.parse(renderJson(report()))
    expect(parsed.schemaVersion).toBe(1)
    expect(parsed.waived).toEqual([violation(), unknown])
    expect(JSON.parse(renderJson(report({ waived: [] }))).waived).toEqual([])
  })
})

describe('waived findings in SARIF', () => {
  const run = (r: CheckReport) => JSON.parse(renderSarif(r, TOOL)).runs[0]

  // GitHub code scanning opens an alert for each result, a suppressed one too.
  it('are no results, so that no dashboard opens an alert for one', () => {
    const { results, tool } = run(report())
    expect(results).toEqual([])
    expect(tool.driver.rules).toEqual([])
  })

  it('are in the properties of the run', () => {
    expect(run(report()).properties).toEqual({ waived: [violation(), unknown] })
    expect(run(report({ waived: [] })).properties).toEqual({ waived: [] })
  })
})

describe('JSON and SARIF show hidden characters, and keep each value', () => {
  // JSON.stringify escapes only those below U+0020.
  const text = `a${ESC}b${C1_CSI}c${BIDI}d${TAG}e${LINE_SEPARATOR}f é 日本 ✅ "q" \\u202e`
  const r = report({ waived: [violation({ waiver: { reason: text } })] })
  const hidden = /[\p{Cc}\p{Cf}\u{2028}\u{2029}\u{e0000}-\u{e007f}]/u

  it.each([
    ['JSON', () => renderJson(r)],
    ['SARIF', () => renderSarif(r, TOOL)],
  ])('%s', (_, render) => {
    const out = render()
    expect(out.replace(/\n/g, '')).not.toMatch(hidden)
    expect(out).toContain(
      'a\\u001bb\\u009bc\\u202ed\\udb40\\udc41e\\u2028f é 日本 ✅',
    )
    const parsed = JSON.parse(out)
    const { waived } = parsed.runs ? parsed.runs[0].properties : parsed
    expect(waived[0].waiver.reason).toBe(text)
  })

  it('for a finding that counts too', () => {
    const { kind, waiver, ...open } = violation({ resource: `x${BIDI}` })
    void [kind, waiver]
    for (const out of [
      renderJson(report({ violations: [open] })),
      renderSarif(report({ violations: [open] }), TOOL),
    ]) {
      expect(out).not.toContain(BIDI)
      expect(out).toContain('x\\u202e')
    }
  })
})
