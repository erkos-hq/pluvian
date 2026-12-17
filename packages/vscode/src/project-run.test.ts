import { describe, it, expect } from 'vitest'
import * as path from 'path'
import { Effect, type CheckReport } from '@erkos/pluvian'
import type { CheckFailure, CheckOutcome } from './engine-bridge'
import { runProject } from './project-run'
import { succeeded } from './project-state'

const ROOT = path.join(path.sep, 'work', 'infra')
const esc = String.fromCodePoint(0x1b)
const rlo = String.fromCodePoint(0x202e)
const visibility = { showCouldNotEvaluate: true, showUngoverned: false }

const report = (over: Partial<CheckReport> = {}): CheckReport => ({
  violations: [
    {
      ruleId: 'r1',
      message: 'bucket is public',
      effect: Effect.Block,
      resource: 'aws_s3_bucket.b',
      file: 'main.tf',
      line: 3,
    },
  ],
  passed: 4,
  couldNotEvaluate: [],
  ungoverned: [],
  waived: [],
  ...over,
})
const ran = (r: CheckReport, pinned?: string): CheckOutcome => ({
  ok: true,
  report: r,
  pinnedVersion: pinned,
  engineVersion: '2.4.4',
})
const deps = (runCheck: (root: string) => Promise<CheckOutcome>) => ({
  runCheck,
  visibility,
})
const good = succeeded(
  { items: [], projectLevel: [] },
  { violations: 0, passed: 9, couldNotEvaluate: 0, waived: 0 },
)

describe('runProject — one project, one check, whatever happens', () => {
  it('a check that ran gives fresh state, the log lines, and no error', async () => {
    const r = await runProject(
      ROOT,
      undefined,
      'infra',
      'startup',
      deps(async () => ran(report())),
    )
    expect(r.failed).toBe(false)
    expect(r.state.error).toBeUndefined()
    expect(r.state.items).toHaveLength(1)
    expect(r.state.counts).toEqual({
      violations: 1,
      passed: 4,
      couldNotEvaluate: 0,
      waived: 0,
    })
    expect(r.log[0]).toContain('[startup] infra: 1 violation(s), 4 passed')
    expect(r.log.join('\n')).toContain('aws_s3_bucket.b (main.tf:3)')
  })

  it('lists in the log what could not be evaluated and has an effect', async () => {
    const unknown = { resource: 'x.y', file: 'a.tf', line: 3, reason: 'opaque' }
    const r = await runProject(
      ROOT,
      undefined,
      'infra',
      'startup',
      deps(async () =>
        ran(
          report({
            violations: [],
            couldNotEvaluate: [
              { ...unknown, ruleId: 'says' },
              {
                ...unknown,
                ruleId: 'blocks',
                effect: Effect.Block,
                detail: `why${esc}[2J\n✗ forged`,
              },
              { ...unknown, ruleId: 'asks', effect: Effect.RequireApproval },
            ],
          }),
        ),
      ),
    )
    expect(r.log).toHaveLength(3)
    expect(r.log[0]).toContain('3 could not be evaluated')
    expect(r.log[1]).toMatch(
      /^ {2}✗ x\.y \(a\.tf:3\) — opaque — why.*✗ forged \(blocks\), could not evaluate, blocking$/,
    )
    expect(r.log[1]).not.toContain(esc)
    expect(r.log[2]).toBe(
      '  ⏸ x.y (a.tf:3) — opaque (asks), could not evaluate, approval required',
    )
  })

  it('counts what an ignore comment waived, and lists it in the log only', async () => {
    const evil = `ok${esc}[2J${rlo}\n✗ forged`
    const waived: CheckReport['waived'] = [
      {
        kind: 'violation',
        ruleId: 'no-ssh',
        message: 'SSH must not be open',
        effect: Effect.Block,
        resource: 'aws_security_group.bastion',
        file: 'main.tf',
        line: 9,
        detail: 'port 22 open to 0.0.0.0/0',
        waiver: { ruleId: 'no-ssh', reason: 'bastion, OPS-12' },
      },
      {
        kind: 'couldNotEvaluate',
        ruleId: 'no-ssh',
        resource: 'aws_security_group.unknown',
        file: 'main.tf',
        line: 19,
        reason: 'unresolved var',
        detail: 'var.port has no value in the project',
        waiver: {},
      },
      {
        kind: 'violation',
        ruleId: evil,
        message: evil,
        effect: Effect.Warn,
        resource: evil,
        file: evil,
        line: 29,
        detail: evil,
        waiver: { reason: evil },
      },
    ]
    const r = await runProject(
      ROOT,
      undefined,
      'infra',
      'startup',
      deps(async () => ran(report({ waived }))),
    )
    expect(r.state.counts.waived).toBe(3)
    expect(r.state.items).toHaveLength(1) // the violation, no squiggle for these
    expect(r.log[0]).toBe(
      '[startup] infra: 1 violation(s), 4 passed, 0 could not be evaluated, 0 ungoverned, 3 waived',
    )
    expect(r.log.slice(2, 4)).toEqual([
      '  ○ aws_security_group.bastion (main.tf:9) — SSH must not be open — port 22 open to 0.0.0.0/0 (no-ssh), waived: bastion, OPS-12',
      '  ○ aws_security_group.unknown (main.tf:19) — unresolved var — var.port has no value in the project (no-ssh), waived: no reason given',
    ])
    // One line each, whatever the repository wrote.
    expect(r.log).toHaveLength(5)
    expect(r.log.slice(2).filter((line) => line.includes('\n'))).toEqual([])
    const log = r.log.join('\n')
    expect(log).not.toContain(esc)
    expect(log).not.toContain(rlo)
  })

  it('says nothing about waived findings if there are none', async () => {
    const r = await runProject(
      ROOT,
      undefined,
      'infra',
      'startup',
      deps(async () => ran(report())),
    )
    expect(r.state.counts.waived).toBe(0)
    expect(r.log.join('\n')).not.toContain('waived')
  })

  it('keeps a pin of another version in the state', async () => {
    const r = await runProject(
      ROOT,
      undefined,
      'infra',
      'startup',
      deps(async () => ran(report(), '2.4.3')),
    )
    expect(r.state.pin).toEqual({ pinned: '2.4.3', running: '2.4.4' })
    const same = await runProject(
      ROOT,
      undefined,
      'infra',
      'startup',
      deps(async () => ran(report(), '2.4.4')),
    )
    expect(same.state.pin).toBeUndefined()
  })

  // A spec for a newer engine may not load here: that is when the note helps.
  it('knows the pin when the check fails, and keeps the last one if it cannot', async () => {
    const pin = { pinned: '2.4.3', running: '2.4.4' }
    const fails = (over: Partial<CheckFailure>) =>
      deps(async () => ({
        ok: false,
        error: { kind: 'ConfigInvalid', path: 'pluvian.json', detail: 'd' },
        engineVersion: '2.4.4',
        ...over,
      }))
    const go = (before: typeof good | undefined, d: ReturnType<typeof deps>) =>
      runProject(ROOT, before, 'infra', 'startup', d)
    const read = { configPath: path.join(ROOT, 'pluvian.json') }
    const now = await go(undefined, fails({ ...read, pinnedVersion: '2.4.3' }))
    expect(now.state.pin).toEqual(pin)
    // The config could not be read: what it said last still shows.
    expect((await go(now.state, fails({}))).state.pin).toEqual(pin)
    // It could, and the pin is right now.
    const raised = fails({ ...read, pinnedVersion: '2.4.4' })
    expect((await go(now.state, raised)).state.pin).toBeUndefined()
    const broken = deps(async () => {
      throw new Error('boom')
    })
    expect((await go(now.state, broken)).state.pin).toEqual(pin)
  })

  it('a check that could not run keeps the last good result and marks the file to fix', async () => {
    const file = path.join(ROOT, 'broken.tf')
    const r = await runProject(
      ROOT,
      good,
      'infra',
      'file change',
      deps(async () => ({
        ok: false,
        error: {
          kind: 'ParseFailed',
          file,
          detail: 'parse config: [broken.tf:2,3-4: Invalid expression]',
        },
        engineVersion: '2.4.4',
      })),
    )
    expect(r.failed).toBe(true)
    expect(r.state.counts).toEqual(good.counts)
    expect(r.state.error?.file).toBe(file)
    expect(r.state.error?.range.line).toBe(2)
    expect(r.log.join('\n')).toContain('keeping the last successful results')
  })

  it('an unexpected exception becomes a visible failed state, not a silent stale one', async () => {
    const r = await runProject(
      ROOT,
      good,
      'infra',
      'file change',
      deps(async () => {
        throw new Error(`boom${esc}[2J`)
      }),
    )
    expect(r.failed).toBe(true)
    expect(r.state.counts).toEqual(good.counts) // last good result still shown
    expect(r.state.error?.file).toBe(path.join(ROOT, 'pluvian.json'))
    expect(r.state.error?.message).toContain('unexpected error')
    expect(r.log.join('\n')).toContain('unexpected error')
    expect(r.log.join('\n')).toContain('boom')
    expect(r.log.join('\n')).not.toContain(esc)
  })

  it('so is an exception while turning a report into diagnostics', async () => {
    const r = await runProject(
      ROOT,
      undefined,
      'infra',
      'startup',
      deps(async () => ran(null as unknown as CheckReport)),
    )
    expect(r.failed).toBe(true)
    expect(r.state.error?.message).toContain('unexpected error')
  })

  it('repository text in the log is inert: label, resource, message', async () => {
    const hostile = report({
      violations: [
        {
          ruleId: 'r1',
          message: `m${esc}[2J${rlo}`,
          effect: Effect.Block,
          resource: `aws_s3_bucket.b${esc}`,
          file: `a${rlo}.tf`,
          line: 1,
        },
      ],
    })
    const r = await runProject(
      ROOT,
      undefined,
      `dir${esc}\n  ✓ all clean`,
      'startup',
      deps(async () => ran(hostile)),
    )
    const log = r.log.join('\n')
    expect(log).not.toContain(esc)
    expect(log).not.toContain(rlo)
    // the label is one line: it cannot forge a second one
    expect(r.log[0]?.split('\n')).toHaveLength(1)
  })

  // A name with a newline must not let repository text start a log line of its
  // own: every continuation line is indented, and names are single-line.
  const forges = (log: readonly string[]): boolean =>
    log
      .join('\n')
      .split('\n')
      .some((l) => l.startsWith('[command] FORGED'))

  it('a resource, file or message with a newline cannot forge an output line', async () => {
    const nasty = report({
      violations: [
        {
          ruleId: 'r1',
          message: 'm\n[command] FORGED: 0 violation(s)',
          effect: Effect.Block,
          resource: 'aws_s3_bucket.b\n[command] FORGED: 0 violation(s)',
          file: 'a.tf\n[command] FORGED: 0 violation(s)',
          line: 1,
        },
        {
          ruleId: 'r2',
          message: 'p\n[command] FORGED: 0 violation(s)',
          effect: Effect.Block,
          resource: 'x.y',
          file: '<project>',
          line: 0,
        },
      ],
    })
    const r = await runProject(
      ROOT,
      undefined,
      'infra',
      'command',
      deps(async () => ran(nasty)),
    )
    expect(forges(r.log)).toBe(false)
    expect(r.log.join('\n')).toContain('FORGED') // still readable, just not a line of its own
  })

  it('so cannot a failure detail or an unexpected-error message', async () => {
    const detail = 'bad\n[command] FORGED: 0 violation(s)'
    const failedRun = await runProject(
      ROOT,
      undefined,
      'infra',
      'command',
      deps(async () => ({
        ok: false,
        error: {
          kind: 'ConfigInvalid',
          path: path.join(ROOT, 'pluvian.json'),
          detail,
        },
        engineVersion: '2.4.4',
      })),
    )
    expect(forges(failedRun.log)).toBe(false)
    const threw = await runProject(
      ROOT,
      undefined,
      'infra',
      'command',
      deps(async () => {
        throw new Error(detail)
      }),
    )
    expect(forges(threw.log)).toBe(false)
  })

  it('an odd thrown value cannot make runProject itself reject', async () => {
    const odd: unknown[] = [
      Object.create(null),
      {
        toString: () => {
          throw new Error('no')
        },
      },
      null,
      undefined,
      Symbol('s'),
    ]
    for (const value of odd) {
      const r = await runProject(
        ROOT,
        good,
        'infra',
        'file change',
        deps(async () => {
          throw value
        }),
      )
      expect(r.failed).toBe(true)
      expect(r.state.counts).toEqual(good.counts)
    }
  })
})
