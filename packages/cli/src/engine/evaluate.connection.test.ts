import { describe, it, expect } from 'vitest'
import { evaluate } from './evaluate'
import { normalize, buildScope } from '../hcl/normalize'
import { ROOT_SCOPE } from '../hcl/unwritten'
import { rule, Rule } from '../spec/rule'
import { AwsResource } from '../vocabulary'

const valid = (b: ReturnType<typeof rule>): Rule =>
  (b.validate(0) as { ok: true; value: Rule }).value

const noConnSecret = valid(
  rule()
    .resource(AwsResource.Instance)
    .denyPlaintextConnectionSecret()
    .message('connection blocks must not hardcode secrets — use a reference'),
)

const raw = `resource "aws_instance" "x" {
  ami = "ami-1"
  connection {
    private_key = "-----BEGIN RSA PRIVATE KEY-----\\nMII\\n-----END RSA PRIVATE KEY-----"
    password    = "hunter2"
  }
}`

describe('evaluate (denyPlaintextConnectionSecret) — #18', () => {
  it('flags a connection block with a plaintext private_key + password', () => {
    const parsed = {
      resource: {
        aws_instance: {
          x: [
            {
              ami: 'ami-1',
              connection: [
                {
                  type: 'ssh',
                  private_key:
                    '-----BEGIN RSA PRIVATE KEY-----\nMII\n-----END RSA PRIVATE KEY-----',
                  password: 'hunter2',
                },
              ],
            },
          ],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      raw,
      buildScope([parsed as never]),
    )
    const r = evaluate([noConnSecret], res)
    expect(r.violations).toHaveLength(1)
    expect(r.violations[0]?.resource).toBe('aws_instance.x')
  })

  it('cannot say where a conditional can give a written text', () => {
    const password = (text: string) => {
      const parsed = {
        variable: { id: [{}], on: [{ default: true }], pw: [{}] },
        locals: [{ pw: '${var.on ? "S3cret-${var.id}" : "x"}' }],
        resource: {
          aws_instance: { x: [{ connection: [{ password: text }] }] },
        },
      } as never
      const r = evaluate(
        [noConnSecret],
        normalize(parsed, 'main.tf', '', buildScope([parsed])),
      )
      return r.violations.length > 0
        ? 'violation'
        : r.couldNotEvaluate.length > 0
          ? 'unknown'
          : 'pass'
    }
    for (const [text, expected] of [
      ['${var.on ? "S3cret-${var.id}" : "x"}', 'unknown'],
      ['${local.pw}', 'unknown'],
      ['${var.id == "a" ? "S3cret" : var.pw}', 'unknown'],
      ['${var.id == "a" ? var.pw : ("S3cret")}', 'unknown'],
      ['${var.id == "a" ? var.pw : var.id == "b" ? "S3cret" : ""}', 'unknown'],
      ['${(\n  var.id == "a"\n  ? ""\n  : "S3cret"\n)}', 'unknown'],
      ['${var.id == "a" ? "" : <<EOT\nS3cret\nEOT\n}', 'unknown'],
      ['${var.on ? "S3cret" : "x"}', 'violation'],
      // No text of their own.
      ['${var.id == "a" ? var.pw : ""}', 'pass'],
      ['${var.id == "a" ? "${var.pw}" : file("b")}', 'pass'],
      ['${file("a")}', 'pass'],
      ['${var.pw}', 'pass'],
    ])
      expect([text, password(text!)]).toEqual([text, expected])
  })

  it('cannot say what an unknown element of a `for_each` is', () => {
    const password = (text: string, more: Record<string, unknown>) => {
      const parsed = {
        variable: { all: [{}], pw: [{}] },
        resource: {
          aws_instance: { x: [{ ...more, connection: [{ password: text }] }] },
        },
      } as never
      const r = evaluate(
        [noConnSecret],
        normalize(
          parsed,
          'main.tf',
          '',
          buildScope([parsed]).set(ROOT_SCOPE, true),
        ),
      )
      expect(r.violations).toEqual([])
      return r.couldNotEvaluate.length > 0 ? 'unknown' : 'pass'
    }
    const overAll = { for_each: '${var.all}' }
    for (const [text, expected] of [
      ['${each.value}', 'unknown'],
      ['${each.value.password}', 'unknown'],
      ['${each.value["password"]}', 'unknown'],
      ['${(each . value)}', 'unknown'],
      ['S3cret-${each.key}', 'unknown'],
      ['S3cret-file(${each.value})', 'unknown'],
      ['${var.pw == "" ? each.value : var.pw}', 'unknown'],
      ['${var.pw == "" ? var.pw : "${each.value}"}', 'unknown'],
      // Where it only says which file, variable or output it is.
      ['${file("${each.key}.pem")}', 'pass'],
      ['${trimspace(file("${path.module}/${lower(each.key)}.pem"))}', 'pass'],
      ['${filebase64(each.value)}', 'pass'],
      ['${var.all[each.key]}', 'pass'],
      ['${module.keys[each.key].pem}', 'pass'],
      ['${module.for-each.pem}', 'pass'],
      ['${each.key == "a" ? var.pw : file("b.pem")}', 'pass'],
    ] as const)
      expect([text, password(text, overAll)]).toEqual([text, expected])

    // An element that is known, and is a reference.
    const known = { for_each: { a: '${var.pw}' } }
    expect(password('${each.value}', known)).toBe('pass')

    // How many there are is not known.
    const count = { count: '${var.all}' }
    expect(password('S3cret-${count.index}', count)).toBe('unknown')
    expect(password('${var.all[count.index]}', count)).toBe('pass')
  })

  it('passes a connection block whose secret-shaped fields are references', () => {
    const parsed = {
      resource: {
        aws_instance: {
          x: [
            {
              ami: 'ami-1',
              connection: [
                {
                  type: 'ssh',
                  private_key: '${var.ssh_key}',
                  password:
                    '${aws_secretsmanager_secret_version.pw.secret_string}',
                },
              ],
            },
          ],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      raw,
      buildScope([parsed as never]),
    )
    const r = evaluate([noConnSecret], res)
    expect(r.violations).toHaveLength(0)
    expect(r.passed).toBe(1)
  })

  it('passes a resource with no connection block', () => {
    const parsed = { resource: { aws_instance: { x: [{ ami: 'ami-1' }] } } }
    const res = normalize(
      parsed as never,
      'main.tf',
      raw,
      buildScope([parsed as never]),
    )
    const r = evaluate([noConnSecret], res)
    expect(r.violations).toHaveLength(0)
  })

  it('does not flag non-secret connection fields (host/type/user)', () => {
    const parsed = {
      resource: {
        aws_instance: {
          x: [
            {
              ami: 'ami-1',
              connection: [
                { type: 'ssh', host: '${self.public_ip}', user: 'ec2-user' },
              ],
            },
          ],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      raw,
      buildScope([parsed as never]),
    )
    const r = evaluate([noConnSecret], res)
    expect(r.violations).toHaveLength(0)
  })

  it('matches the full secret-name pattern (token/credential/api_key)', () => {
    const parsed = {
      resource: {
        aws_instance: {
          x: [
            {
              ami: 'ami-1',
              connection: [
                { auth_token: 'abc', api_key: 'xyz', credential: 'c' },
              ],
            },
          ],
        },
      },
    }
    const res = normalize(
      parsed as never,
      'main.tf',
      raw,
      buildScope([parsed as never]),
    )
    const r = evaluate([noConnSecret], res)
    expect(r.violations).toHaveLength(1)
  })
})
