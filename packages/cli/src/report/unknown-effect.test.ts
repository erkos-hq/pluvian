import { describe, it, expect } from 'vitest'
import {
  hasBlocking,
  renderJson,
  renderSarif,
  renderTerminal,
  reportExitCode,
  requiresApproval,
} from './report'
import type { CheckReport, Unevaluable, Violation } from '../engine/evaluate'
import { Effect } from '../vocabulary'

const TOOL = { version: '9.9.9', informationUri: 'https://example/pluvian' }
const ESC = String.fromCodePoint(0x1b)

const unknown = (over: Partial<Unevaluable> = {}): Unevaluable => ({
  ruleId: 'no-ssh',
  resource: 'aws_security_group.g',
  file: 'main.tf',
  line: 3,
  reason: 'port is an unresolved reference',
  ...over,
})
const blocks = unknown({
  resource: 'aws_security_group.blocks',
  effect: Effect.Block,
  detail: 'var.port has no value in the project',
})
const asks = unknown({
  resource: 'aws_security_group.asks',
  effect: Effect.RequireApproval,
  approvers: ['sre', 'finops'],
})
const violation = (effect: Effect): Violation => ({
  ruleId: 'r',
  message: 'm',
  effect,
  resource: 'aws_db_instance.d',
  file: 'main.tf',
  line: 1,
})
const report = (
  couldNotEvaluate: Unevaluable[],
  over: Partial<CheckReport> = {},
): CheckReport => ({
  violations: [],
  passed: 5,
  couldNotEvaluate,
  ungoverned: [],
  waived: [],
  ...over,
})

describe('a check that could not be evaluated, and has an effect', () => {
  it('fails the build with Block, and only then', () => {
    expect(reportExitCode(report([unknown()]))).toBe(0)
    expect(reportExitCode(report([asks]))).toBe(0)
    expect(reportExitCode(report([unknown(), asks, blocks]))).toBe(1)
    expect(hasBlocking(report([blocks]))).toBe(true)
  })

  it('asks for approval with RequireApproval, and only then', () => {
    expect(requiresApproval(report([unknown()]))).toBe(false)
    expect(requiresApproval(report([blocks]))).toBe(false)
    expect(requiresApproval(report([blocks, asks]))).toBe(true)
  })

  it('does nothing more if an ignore comment waived it', () => {
    const waived = [blocks, asks].map((u) => ({
      kind: 'couldNotEvaluate' as const,
      ...u,
      waiver: { reason: 'OPS-12' },
    }))
    const r = report([], { waived })
    expect([reportExitCode(r), requiresApproval(r)]).toEqual([0, false])
    expect(renderTerminal(r)).toBe(
      [
        '── WAIVED ──',
        '○ aws_security_group.blocks  (main.tf:3): port is an unresolved reference (no-ssh, could not evaluate, blocking)',
        '    var.port has no value in the project',
        '    ↳ OPS-12',
        '○ aws_security_group.asks  (main.tf:3): port is an unresolved reference (no-ssh, could not evaluate, approval required)',
        '    ↳ OPS-12',
        '',
        '✓ passed (5 checks), 2 waived',
      ].join('\n'),
    )
  })
})

describe('in the terminal', () => {
  it('has a section of its own, the most severe first', () => {
    expect(renderTerminal(report([unknown(), asks, blocks]))).toBe(
      [
        '── COULD NOT EVALUATE, BLOCKING ──',
        '✗ aws_security_group.blocks  (main.tf:3): port is an unresolved reference (no-ssh)',
        '    var.port has no value in the project',
        '── COULD NOT EVALUATE, APPROVAL REQUIRED ──',
        '⏸ aws_security_group.asks  (main.tf:3): port is an unresolved reference (no-ssh)',
        '    approvers: sre, finops',
        '── COULD NOT EVALUATE ──',
        '? aws_security_group.g  (main.tf:3): port is an unresolved reference (no-ssh)',
        '',
        '✗ no violations, but 3 could not be evaluated (blocking: 1, approval required: 1) — review the sections above (5 passed)',
        '⏸ approval required before apply (PLUVIAN_REQUIRES_APPROVAL)',
      ].join('\n'),
    )
  })

  it('the last line has no ✗ if nothing blocks', () => {
    expect(
      renderTerminal(report([asks]))
        .split('\n')
        .slice(-2),
    ).toEqual([
      '⚠ no violations, but 1 could not be evaluated (approval required: 1) — review the section above (5 passed)',
      '⏸ approval required before apply (PLUVIAN_REQUIRES_APPROVAL)',
    ])
    expect(
      renderTerminal(report([unknown()]))
        .split('\n')
        .at(-1),
    ).toBe(
      '⚠ no violations, but 1 could not be evaluated — review the section above (5 passed)',
    )
  })

  it('beside violations, the last line says which of them block', () => {
    const warn = { violations: [violation(Effect.Warn)] }
    expect(renderTerminal(report([blocks, unknown()], warn))).toMatch(
      /\n✗ 1 violation\(s\), 5 passed, 2 could not be evaluated \(blocking: 1\)$/,
    )
    expect(renderTerminal(report([unknown()], warn))).toMatch(
      /\n⚠ 1 violation\(s\), 5 passed, 1 could not be evaluated$/,
    )
  })

  it('an approver is printed as text, never as a command', () => {
    const evil = unknown({
      effect: Effect.RequireApproval,
      approvers: [`a${ESC}[2J`],
    })
    expect(renderTerminal(report([evil]))).not.toContain(ESC)
  })
})

describe('in JSON and SARIF', () => {
  it('JSON has the effect and who approves, and says that approval is needed', () => {
    const json = JSON.parse(renderJson(report([unknown(), asks, blocks])))
    expect(json).toMatchObject({ schemaVersion: 1, requiresApproval: true })
    expect(json.couldNotEvaluate).toEqual([unknown(), asks, blocks])
  })

  it('SARIF has an error for Block, a warning for approval, and else a note', () => {
    const [run] = JSON.parse(
      renderSarif(
        report([
          unknown({ ruleId: 'says' }),
          { ...asks, ruleId: 'asks' },
          { ...blocks, ruleId: 'blocks' },
        ]),
        TOOL,
      ),
    ).runs
    expect(
      run.results.map(
        (r: { ruleId: string; level: string; properties: object }) => [
          r.ruleId,
          r.level,
          r.properties,
        ],
      ),
    ).toEqual([
      [
        'says',
        'note',
        { resource: 'aws_security_group.g', kind: 'couldNotEvaluate' },
      ],
      [
        'asks',
        'warning',
        {
          resource: 'aws_security_group.asks',
          kind: 'couldNotEvaluate',
          effect: 'require_approval',
          approvers: ['sre', 'finops'],
        },
      ],
      [
        'blocks',
        'error',
        {
          resource: 'aws_security_group.blocks',
          kind: 'couldNotEvaluate',
          effect: 'block',
        },
      ],
    ])
    expect(
      run.tool.driver.rules.map(
        (r: { id: string; defaultConfiguration: { level: string } }) => [
          r.id,
          r.defaultConfiguration.level,
        ],
      ),
    ).toEqual([
      ['says', 'note'],
      ['asks', 'warning'],
      ['blocks', 'error'],
    ])
  })
})
