import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from '../hcl/parse'
import { evaluate } from './evaluate'
import { Condition, LeftOutCondition, Rule } from '../spec/rule'
import { NormalizedResource, NormalizedValue } from '../hcl/model'
import {
  AwsAttribute,
  AzureAttribute,
  AzureResource,
  Effect,
} from '../vocabulary'

const WHY = 'azurerm 3.0+ defaults to 1.2; 2.x allows TLS 1.0'

const server = (
  attributes: Record<string, NormalizedValue>,
): NormalizedResource => ({
  type: AzureResource.MssqlServer,
  name: 's',
  file: 'main.tf',
  line: 1,
  ingress: [],
  tags: { kind: 'resolved', keys: [] },
  attributes,
})

const ruleOf = (condition: Condition): Rule => ({
  id: 'r',
  target: { kind: 'resource', types: [AzureResource.MssqlServer] },
  conditions: [condition],
  effect: Effect.Block,
  message: 'm',
})

const literal = (value: string | number): NormalizedValue => ({
  kind: 'literal',
  value,
})

// Each condition a left-out attribute violates, with a value that fails it
// and one that passes it.
const CASES: [
  string,
  LeftOutCondition,
  string,
  NormalizedValue,
  NormalizedValue,
][] = [
  [
    'mustEqual',
    { kind: 'mustEqual', attr: AzureAttribute.MinimumTlsVersion, value: '1.2' },
    AzureAttribute.MinimumTlsVersion,
    literal('1.0'),
    literal('1.2'),
  ],
  [
    'mustBeOneOf',
    {
      kind: 'mustBeOneOf',
      attr: AzureAttribute.MinimumTlsVersion,
      values: ['1.2'],
    },
    AzureAttribute.MinimumTlsVersion,
    literal('1.0'),
    literal('1.2'),
  ],
  [
    'mustBeAtLeast',
    { kind: 'mustBeAtLeast', attr: AwsAttribute.BackupRetentionPeriod, min: 7 },
    AwsAttribute.BackupRetentionPeriod,
    literal(1),
    literal(7),
  ],
  [
    'mustBeAtMost',
    { kind: 'mustBeAtMost', attr: AwsAttribute.MaxPasswordAge, max: 90 },
    AwsAttribute.MaxPasswordAge,
    literal(365),
    literal(90),
  ],
]

describe('evaluate — could not evaluate when left out', () => {
  describe.each(CASES)('%s', (_, condition, attr, failing, passing) => {
    const withReason = ruleOf({ ...condition, leftOutReason: WHY })

    it('cannot evaluate a left-out attribute, and says why', () => {
      const r = evaluate([withReason], [server({})])
      expect(r.violations).toEqual([])
      expect(r.couldNotEvaluate.map((u) => u.reason)).toEqual([
        `${attr} is left out: ${WHY}`,
      ])
    })

    it('still flags a value that fails', () => {
      const r = evaluate([withReason], [server({ [attr]: failing })])
      expect(r.violations).toHaveLength(1)
      expect(r.couldNotEvaluate).toEqual([])
    })

    it('still passes a value that passes', () => {
      const r = evaluate([withReason], [server({ [attr]: passing })])
      expect(r.violations).toEqual([])
      expect(r.couldNotEvaluate).toEqual([])
      expect(r.passed).toBe(1)
    })

    it('keeps the reason an unresolved value gives', () => {
      const r = evaluate(
        [withReason],
        [server({ [attr]: { kind: 'unresolved', expr: 'var.x' } })],
      )
      expect(r.couldNotEvaluate.map((u) => u.reason)).not.toContain(
        `${attr} is left out: ${WHY}`,
      )
      expect(r.couldNotEvaluate).toHaveLength(1)
    })

    it('flags a left-out attribute without the reason, as before', () => {
      const r = evaluate([ruleOf(condition)], [server({})])
      expect(r.violations).toHaveLength(1)
    })
  })
})

// A value the normalizer holds as a list (a key in repeated nested blocks, a
// value resolved to a list) is not in `attributes`, and is not left out.
describe('evaluate — a value held as a list is not left out', () => {
  describe.each(CASES)('%s', (_, condition, attr, failing, passing) => {
    it('judges it as without the reason', () => {
      const held: NormalizedResource = {
        ...server({}),
        lists: { [attr]: { kind: 'resolved', items: [failing, passing] } },
      }
      const withReason = evaluate(
        [ruleOf({ ...condition, leftOutReason: WHY })],
        [held],
      )
      const without = evaluate([ruleOf(condition)], [held])
      expect(withReason).toEqual(without)
      expect(withReason.violations).toHaveLength(1)
    })
  })
})

describe('evaluate — left out, from the .tf files', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0))
      fs.rmSync(d, { recursive: true, force: true })
  })
  const check = async (body: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-leftout-'))
    dirs.push(dir)
    fs.writeFileSync(
      path.join(dir, 'main.tf'),
      `resource "azurerm_mssql_server" "s" {\n  name = "s"\n${body}}\n`,
    )
    const r = await parseTf(dir, dir)
    if (!r.ok) throw new Error(JSON.stringify(r.error))
    const rules = [
      ruleOf({
        kind: 'mustBeOneOf',
        attr: AzureAttribute.MinimumTlsVersion,
        values: ['1.2'],
        leftOutReason: WHY,
      }),
      ruleOf({
        kind: 'mustBeOneOf',
        attr: 'foo.bar' as AzureAttribute,
        values: ['1.2'],
        leftOutReason: WHY,
      }),
    ]
    return evaluate(rules, r.value.resources)
  }

  it('flags a value set through a list function', async () => {
    const r = await check('  minimum_tls_version = concat(["1.0"], [])\n')
    expect(r.couldNotEvaluate.map((u) => u.reason)).not.toContain(
      `${AzureAttribute.MinimumTlsVersion} is left out: ${WHY}`,
    )
    expect(r.violations.map((v) => v.detail)).toContain(
      `${AzureAttribute.MinimumTlsVersion} must be one of 1.2`,
    )
  })

  it('flags a key set in repeated nested blocks', async () => {
    const r = await check(
      '  foo {\n    bar = "1.0"\n  }\n  foo {\n    bar = "1.2"\n  }\n',
    )
    expect(r.couldNotEvaluate.map((u) => u.reason)).not.toContain(
      `foo.bar is left out: ${WHY}`,
    )
    expect(r.violations.map((v) => v.detail)).toContain(
      'foo.bar must be one of 1.2 (in the 1st of 2 foo blocks)',
    )
  })
})
