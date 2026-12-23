import { parse as hcl2json } from '@cdktf/hcl2json'
import { describe, expect, it } from 'vitest'
import { evaluate } from '../engine/evaluate'
import {
  buildScope,
  normalizeOutputs,
  type Hcl2JsonRoot,
} from '../hcl/normalize'
import { ROOT_SCOPE } from '../hcl/unwritten'
import { loadSpec } from '../spec/load'
import { coreSecurity } from './core-security'

const loaded = loadSpec(coreSecurity)
if (!loaded.ok) throw new Error(JSON.stringify(loaded.error))
const rules = loaded.value.filter(
  (r) => r.message === 'Secret outputs must set sensitive = true',
)

/** The outputs with one of these values each that the rule finds. */
async function found(values: readonly string[]): Promise<string[]> {
  const text = values
    .map((value, i) => `output "o${i}" {\n  value = ${value}\n}\n`)
    .join('')
  const parsed = (await hcl2json('main.tf', text)) as Hcl2JsonRoot
  const scope = buildScope([parsed]).set(ROOT_SCOPE, true)
  const outputs = normalizeOutputs(parsed, 'main.tf', text, scope)
  const { violations } = evaluate(rules, [], outputs)
  return violations.map((v) => values[Number(v.resource.slice(8))]!)
}

describe('coreSecurity: secrets in outputs', () => {
  it('has one rule for them', () => {
    expect(rules).toHaveLength(1)
  })

  it('finds each secret attribute that it names', async () => {
    const secrets = [
      'aws_db_instance.a.password',
      'aws_db_instance.a.master_password',
      'aws_rds_cluster.a.master_password',
      'aws_iam_access_key.a.secret',
      'aws_iam_access_key.a.ses_smtp_password_v4',
      'aws_secretsmanager_secret_version.a.secret_string',
      'data.aws_secretsmanager_secret_version.a.secret_string',
    ]
    expect(await found(secrets)).toEqual(secrets)
  })

  it('finds no other attribute of those, and no parameter: most hold the ID of an image', async () => {
    expect(
      await found([
        'aws_db_instance.a.endpoint',
        'aws_rds_cluster.a.master_username',
        'aws_iam_access_key.a.id',
        'data.aws_secretsmanager_secret_version.a.arn',
        'data.aws_ssm_parameter.a.value',
      ]),
    ).toEqual([])
  })
})
