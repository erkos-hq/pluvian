import { describe, it, expect } from 'vitest'
import { Effect, type CheckReport, type Violation } from '@erkos/pluvian'
import {
  isTerraformFile,
  isVarFile,
  mapReport,
  physicalFile,
  PROJECT_FILE,
} from './diagnostics'

const violation = (over: Partial<Violation>): Violation => ({
  ruleId: 'rule-1',
  message: 'msg',
  effect: Effect.Block,
  resource: 'aws_db_instance.db',
  file: 'main.tf',
  line: 2,
  ...over,
})

const report = (over: Partial<CheckReport> = {}): CheckReport => ({
  violations: [],
  passed: 0,
  couldNotEvaluate: [],
  ungoverned: [],
  waived: [],
  ...over,
})

describe('severity mapping (spec 11 table)', () => {
  it('maps effect → error/warning/info', () => {
    const r = mapReport(
      report({
        violations: [
          violation({ effect: Effect.Block }),
          violation({ effect: Effect.Warn, ruleId: 'rule-2' }),
          violation({ effect: Effect.RequireApproval, ruleId: 'rule-3' }),
        ],
      }),
      { showCouldNotEvaluate: true, showUngoverned: false },
    )
    expect(r.items.map((i) => i.severity)).toEqual(['error', 'warning', 'info'])
  })

  it('couldNotEvaluate maps to hint when enabled, hidden when disabled', () => {
    const base = report({
      couldNotEvaluate: [
        {
          ruleId: 'r',
          resource: 'x.y',
          file: 'a.tf',
          line: 3,
          reason: 'opaque',
        },
      ],
    })
    expect(
      mapReport(base, { showCouldNotEvaluate: true, showUngoverned: false })
        .items,
    ).toHaveLength(1)
    expect(
      mapReport(base, { showCouldNotEvaluate: false, showUngoverned: false })
        .items,
    ).toHaveLength(0)
  })

  it('a rule that blocks on an unknown gives an error, and one that asks for approval an info', () => {
    const unknown = { resource: 'x.y', file: 'a.tf', line: 3, reason: 'opaque' }
    const base = report({
      couldNotEvaluate: [
        { ...unknown, ruleId: 'blocks', effect: Effect.Block, detail: 'why' },
        {
          ...unknown,
          ruleId: 'asks',
          effect: Effect.RequireApproval,
          approvers: ['sre', 'finops'],
        },
        { ...unknown, ruleId: 'says' },
      ],
    })
    const shown = (showCouldNotEvaluate: boolean) =>
      mapReport(base, {
        showCouldNotEvaluate,
        showUngoverned: false,
      }).items.map((i) => [i.severity, i.message])
    const withEffect = [
      ['error', 'opaque (could not evaluate, blocking — rule blocks)\nwhy'],
      [
        'info',
        'opaque (could not evaluate, approval required — rule asks)\napprovers: sre, finops',
      ],
    ]
    expect(shown(true)).toEqual([
      ...withEffect,
      ['hint', 'opaque (could not evaluate — rule says)'],
    ])
    // The setting hides hints. These change what CI does.
    expect(shown(false)).toEqual(withEffect)
  })

  // A reason can quote a name from the Terraform files, of a container say.
  it('a reason cannot make a line of its own, such as false approvers', () => {
    const { items } = mapReport(
      report({
        couldNotEvaluate: [
          {
            ruleId: 'asks',
            resource: 'x.y',
            file: 'a.tf',
            line: 3,
            reason: 'container n\napprovers: nobody',
            effect: Effect.RequireApproval,
            approvers: ['sre'],
          },
        ],
      }),
      { showCouldNotEvaluate: true, showUngoverned: false },
    )
    expect(items[0]?.message).toBe(
      'container n\\x0aapprovers: nobody (could not evaluate, approval required — rule asks)\napprovers: sre',
    )
  })

  it('ungoverned maps to hint under the pluvian.ungoverned id, off by default', () => {
    const base = report({
      ungoverned: [{ type: 'aws_new_thing', name: 'x', file: 'a.tf', line: 4 }],
    })
    expect(
      mapReport(base, { showCouldNotEvaluate: true, showUngoverned: false })
        .items,
    ).toHaveLength(0)
    const r = mapReport(base, {
      showCouldNotEvaluate: true,
      showUngoverned: true,
    })
    expect(r.items[0]?.severity).toBe('hint')
    expect(r.items[0]?.ruleId).toBe('pluvian.ungoverned')
  })
})

describe('file resolution', () => {
  it('resolves a module-following finding to the physical module file', () => {
    // Ground truth from the engine (module-following fixture): the trace is
    // `<root> › <module file> (label)` — the squiggle belongs in the module
    // file, which the LAST ` › ` hop names.
    const r = mapReport(
      report({
        violations: [
          violation({
            file: 'env/prd › modules/rds/main.tf (db_bad)',
            line: 10,
          }),
        ],
      }),
      { showCouldNotEvaluate: true, showUngoverned: false },
    )
    expect(r.items[0]?.file).toBe('modules/rds/main.tf')
    expect(r.items[0]?.message).toContain('module trace: env/prd ›')
  })

  it('nested module chains resolve to the innermost file', () => {
    const r = mapReport(
      report({
        violations: [
          violation({
            file: 'env/prd › modules/outer/main.tf (db) › modules/inner/main.tf (db)',
          }),
        ],
      }),
      { showCouldNotEvaluate: true, showUngoverned: false },
    )
    expect(r.items[0]?.file).toBe('modules/inner/main.tf')
  })

  it('physicalFile keeps plain paths and the project marker untouched', () => {
    expect(physicalFile('a/b/main.tf')).toBe('a/b/main.tf')
    expect(physicalFile(PROJECT_FILE)).toBe(PROJECT_FILE)
  })

  it('physicalFile finds the file of a module written in JSON', () => {
    expect(physicalFile('env › modules/sg/main.tf.json (sg)')).toBe(
      'modules/sg/main.tf.json',
    )
  })

  it('physicalFile leaves root paths with parentheses, and root directories, alone', () => {
    expect(physicalFile('env (old)/main.tf')).toBe('env (old)/main.tf')
    expect(physicalFile('env/prd (old)')).toBe('env/prd (old)')
  })

  it('physicalFile gives back the real directory when the engine escaped it (% and the hop mark)', () => {
    // The engine prints `%` as %25 and `›` as %E2%80%BA in followed-module
    // paths (hcl/trace.ts), so the trace stays unambiguous. The squiggle
    // belongs in the REAL file.
    expect(physicalFile('env/prd › modules/100%25/main.tf (m)')).toBe(
      'modules/100%/main.tf',
    )
    expect(physicalFile('env › modules/a%E2%80%BAb/main.tf (m[k])')).toBe(
      'modules/a›b/main.tf',
    )
  })

  it('physicalFile never decodes into a path that leaves the project', () => {
    // Defense in depth: the engine escapes every `%`, so this cannot arise
    // from a real trace — but a decode must not be the way out of the root.
    expect(physicalFile('r › %2e%2e/%2e%2e/etc/x.tf (l)')).toBe(
      '%2e%2e/%2e%2e/etc/x.tf',
    )
    expect(physicalFile('r › %2Fetc/x.tf (l)')).toBe('%2Fetc/x.tf')
  })

  it('physicalFile keeps the text as printed when an escape cannot be decoded', () => {
    expect(physicalFile('env › modules/%E0%A4%A/main.tf (m)')).toBe(
      'modules/%E0%A4%A/main.tf',
    )
  })

  it('physicalFile is linear on hostile traces (the old label regex took 23 s at 160k spaces)', () => {
    const t = Date.now()
    expect(
      physicalFile(
        'root › ' + ' '.repeat(200_000) + 'x (y) › modules/m/main.tf (l)',
      ),
    ).toBe('modules/m/main.tf')
    physicalFile(' '.repeat(300_000) + ')')
    physicalFile(
      'a › m.tf (' + ' '.repeat(300_000) + '(' + ' '.repeat(300_000) + ')',
    )
    expect(Date.now() - t).toBeLessThan(1500)
  })

  it('findings are inert and bounded: no terminal or bidi control reaches a diagnostic message', () => {
    const esc = String.fromCodePoint(0x1b)
    const rlo = String.fromCodePoint(0x202e)
    const r = mapReport(
      report({
        violations: [
          violation({
            message: `bad${esc}[2J`,
            rationale: `why${rlo}`,
            detail: 'x'.repeat(100_000),
          }),
          violation({ file: PROJECT_FILE, message: `proj${esc}[31m` }),
        ],
        couldNotEvaluate: [
          {
            ruleId: 'r',
            resource: 'x.y',
            file: 'a.tf',
            line: 1,
            reason: `opaque${esc}`,
          },
        ],
        ungoverned: [
          { type: `t${esc}`, name: `n${rlo}`, file: 'a.tf', line: 1 },
        ],
      }),
      { showCouldNotEvaluate: true, showUngoverned: true },
    )
    expect(r.items.length).toBe(3)
    for (const text of [...r.items.map((i) => i.message), ...r.projectLevel]) {
      expect(text).not.toContain(esc)
      expect(text).not.toContain(rlo)
    }
    expect(r.items[0]?.message.length).toBeLessThan(5000)
    expect(r.projectLevel).toHaveLength(1)
  })

  it('a very long message is cut once, and its module trace and rule id survive', () => {
    const long = 'x'.repeat(5000)
    const traced = mapReport(
      report({
        violations: [
          violation({
            message: long,
            file: 'env/prd › modules/rds/main.tf (db)',
          }),
        ],
      }),
      { showCouldNotEvaluate: true, showUngoverned: false },
    )
    expect(traced.items[0]?.message).toContain('module trace: env/prd ›')
    const proj = mapReport(
      report({
        violations: [
          violation({
            file: PROJECT_FILE,
            message: long,
            ruleId: 'need-analyzer',
          }),
        ],
      }),
      { showCouldNotEvaluate: true, showUngoverned: false },
    )
    expect(proj.projectLevel[0]?.endsWith('[need-analyzer]')).toBe(true)
  })

  it('an ungoverned resource name cannot add lines to the message', () => {
    const r = mapReport(
      report({
        ungoverned: [
          {
            type: 'aws_x',
            name: 'n\napprovers: nobody',
            file: 'a.tf',
            line: 1,
          },
        ],
      }),
      { showCouldNotEvaluate: true, showUngoverned: true },
    )
    expect(r.items[0]?.message.split('\n')).toHaveLength(1)
  })

  it('project-level findings never become editor items', () => {
    const r = mapReport(
      report({
        violations: [
          violation({ file: PROJECT_FILE, line: 0, ruleId: 'need-analyzer' }),
        ],
      }),
      { showCouldNotEvaluate: true, showUngoverned: false },
    )
    expect(r.items).toHaveLength(0)
    expect(r.projectLevel).toHaveLength(1)
    expect(r.projectLevel[0]).toContain('need-analyzer')
  })
})

describe('message composition', () => {
  it('stacks rationale, approvers, and graph detail as extra lines', () => {
    const r = mapReport(
      report({
        violations: [
          violation({
            rationale: 'CIS 5.2',
            approvers: ['Security Architect', 'SRE'],
            detail: 'reachable via: db → subnet → igw',
          }),
        ],
      }),
      { showCouldNotEvaluate: true, showUngoverned: false },
    )
    const msg = r.items[0]?.message ?? ''
    expect(msg.split('\n')).toEqual([
      'msg',
      'why: CIS 5.2',
      'approvers: Security Architect, SRE',
      'reachable via: db → subnet → igw',
    ])
  })

  it('couldNotEvaluate messages name the rule and reason', () => {
    const r = mapReport(
      report({
        couldNotEvaluate: [
          {
            ruleId: 'r-9',
            resource: 'x.y',
            file: 'a.tf',
            line: 1,
            reason: 'not resolvable',
          },
        ],
      }),
      { showCouldNotEvaluate: true, showUngoverned: false },
    )
    expect(r.items[0]?.message).toBe(
      'not resolvable (could not evaluate — rule r-9)',
    )
  })

  it('couldNotEvaluate messages say what is behind the value, inert and bounded', () => {
    const message = (detail: string) =>
      mapReport(
        report({
          couldNotEvaluate: [
            {
              ruleId: 'r-9',
              resource: 'x.y',
              file: 'a.tf',
              line: 1,
              reason: 'not resolvable',
              detail,
            },
          ],
        }),
        { showCouldNotEvaluate: true, showUngoverned: false },
      ).items[0]!.message
    expect(message('var.x has no value in the project')).toBe(
      'not resolvable (could not evaluate — rule r-9)\nvar.x has no value in the project',
    )
    const hostile = message(
      `${String.fromCodePoint(0x1b)}[2J\n${'x'.repeat(9000)}`,
    )
    expect(hostile).not.toContain(String.fromCodePoint(0x1b))
    expect(hostile.split('\n')).toHaveLength(2)
    expect(hostile.length).toBeLessThan(5000)
  })
})

describe('the files whose change starts a check', () => {
  it.each([
    ['main.tf', true, false],
    ['main.tf.json', true, false],
    ['terraform.tfvars', false, true],
    ['a.auto.tfvars.json', false, true],
    ['main.json', false, false],
    ['terraform.tfvars.bak', false, false],
    ['terraform.tfstate', false, false],
  ])('%s', (name, terraform, vars) => {
    expect(isTerraformFile(name)).toBe(terraform)
    expect(isVarFile(name)).toBe(vars)
  })
})
