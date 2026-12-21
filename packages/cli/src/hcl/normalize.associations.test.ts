import { describe, it, expect } from 'vitest'
import { normalize, buildScope } from './normalize'

const raw = `resource "aws_s3_bucket" "main" {}
resource "aws_s3_bucket_server_side_encryption_configuration" "main" {
  bucket = local.bucket_id
}
resource "aws_s3_bucket_server_side_encryption_configuration" "var_ref" {
  bucket = var.bucket_id
}`

describe('normalize — cross-resource ref resolution through var/local', () => {
  it('is the resource ref that a local chains to', () => {
    // `bucket = local.bucket_id` where `local.bucket_id = aws_s3_bucket.main.id`.
    // resolveValue follows the chain: the bottom expr is the resource ref.
    const parsed = {
      locals: [{ bucket_id: '${aws_s3_bucket.main.id}' }],
      resource: {
        aws_s3_bucket: { main: [{}] },
        aws_s3_bucket_server_side_encryption_configuration: {
          main: [{ bucket: '${local.bucket_id}' }],
        },
      },
    }
    const scope = buildScope([parsed as never])
    const r = normalize(parsed as never, 'main.tf', raw, scope).find(
      (x) =>
        x.type === 'aws_s3_bucket_server_side_encryption_configuration' &&
        x.name === 'main',
    )
    const bucket = r?.attributes.bucket
    expect(bucket?.kind).toBe('unresolved')
    if (bucket?.kind === 'unresolved') {
      expect(bucket.expr).toBe('${aws_s3_bucket.main.id}')
    }
  })

  it('is the one at the end of a local→var→local chain', () => {
    const parsed = {
      locals: [
        { a: '${local.b}' },
        { b: '${var.c}' },
        { c: '${aws_s3_bucket.x.id}' },
      ],
      variable: { c: [{ default: '${local.c}' }] },
      resource: {
        aws_s3_bucket: { x: [{}] },
        aws_s3_bucket_server_side_encryption_configuration: {
          y: [{ bucket: '${local.a}' }],
        },
      },
    }
    const scope = buildScope([parsed as never])
    const r = normalize(parsed as never, 'main.tf', raw, scope).find(
      (x) => x.name === 'y',
    )
    const bucket = r?.attributes.bucket
    expect(bucket?.kind).toBe('unresolved')
    if (bucket?.kind === 'unresolved')
      expect(bucket.expr).toBe('${aws_s3_bucket.x.id}')
  })

  it('is the variable where the var/local chain is unresolvable', () => {
    // `bucket = var.bucket_id` with no default and no module input — the
    // chain bottoms out at the unresolvable `${var.bucket_id}`, so no
    // resource ref is reachable. This is the case the engine must degrade
    // to couldNotEvaluate on (today it false-violates).
    const parsed = {
      variable: { bucket_id: [{ type: '${string}' }] }, // no default
      resource: {
        aws_s3_bucket_server_side_encryption_configuration: {
          var_ref: [{ bucket: '${var.bucket_id}' }],
        },
      },
    }
    const scope = buildScope([parsed as never])
    const r = normalize(parsed as never, 'main.tf', raw, scope).find(
      (x) => x.name === 'var_ref',
    )
    const bucket = r?.attributes.bucket
    expect(bucket?.kind).toBe('unresolved')
    if (bucket?.kind === 'unresolved') {
      expect(bucket.expr).toBe('${var.bucket_id}')
    }
  })

  it('is the variable where a local chains to an unresolvable one', () => {
    // `bucket = local.x` where `local.x = var.y` (no default) — the chain
    // bottoms out at `${var.y}`. No resource ref reachable.
    const parsed = {
      locals: [{ x: '${var.y}' }],
      variable: { y: [{ type: '${string}' }] },
      resource: {
        aws_s3_bucket_server_side_encryption_configuration: {
          z: [{ bucket: '${local.x}' }],
        },
      },
    }
    const scope = buildScope([parsed as never])
    const r = normalize(parsed as never, 'main.tf', raw, scope).find(
      (x) => x.name === 'z',
    )
    const bucket = r?.attributes.bucket
    expect(bucket?.kind).toBe('unresolved')
    if (bucket?.kind === 'unresolved') {
      expect(bucket.expr).toBe('${var.y}')
    }
  })

  it('is a literal where the chain bottoms out at one', () => {
    const parsed = {
      locals: [{ bucket_id: 'my-bucket-name' }],
      resource: {
        aws_s3_bucket_server_side_encryption_configuration: {
          y: [{ bucket: '${local.bucket_id}' }],
        },
      },
    }
    const scope = buildScope([parsed as never])
    const r = normalize(parsed as never, 'main.tf', raw, scope).find(
      (x) => x.name === 'y',
    )
    // A literal string is not a resource ref; resolveValue already
    // resolves it to a literal NormalizedValue (so attributes.bucket.kind
    // is 'literal', not 'unresolved').
    expect(r?.attributes.bucket).toEqual({
      kind: 'literal',
      value: 'my-bucket-name',
    })
  })

  it('leaves a compound interpolation as it is', () => {
    // `bucket = "prefix-${var.x}"` is not a sole ref; resolveValue leaves
    // it unresolved with the compound expr.
    const parsed = {
      resource: {
        aws_s3_bucket_server_side_encryption_configuration: {
          y: [{ bucket: 'prefix-${var.x}' }],
        },
      },
    }
    const r = normalize(parsed as never, 'main.tf', raw).find(
      (x) => x.name === 'y',
    )
    const bucket = r?.attributes.bucket
    expect(bucket?.kind).toBe('unresolved')
    if (bucket?.kind === 'unresolved') {
      expect(bucket.expr).toBe('prefix-${var.x}')
    }
  })

  // A side that is no resource leaves the value as it is written.
  it.each([
    ['aws_s3_bucket.a.id', '${aws_s3_bucket.a.id}'],
    ['aws_s3_bucket.réseau.id', '${aws_s3_bucket.réseau.id}'],
    ['module.a.id', '${module.a.id}'],
    ['var.id', undefined],
    ['local.id', undefined],
    ['data.aws_s3_bucket.a.id', undefined],
    ['upper(aws_s3_bucket.a.id)', undefined],
  ])(
    'takes the resource on the side that a local chose: %s',
    (side, chosen) => {
      const written = `\${local.on ? ${side} : null}`
      const parsed = {
        locals: [{ on: true, id: '${var.id}' }],
        resource: { aws_s3_bucket_policy: { p: [{ bucket: written }] } },
      }
      const scope = buildScope([parsed as never])
      const [r] = normalize(parsed as never, 'main.tf', raw, scope)
      expect(r?.attributes['bucket']).toMatchObject({
        kind: 'unresolved',
        expr: chosen ?? written,
      })
    },
  )
})
