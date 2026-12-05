import { describe, it, expect } from 'vitest'
import { displayAddress, NormalizedResource } from './model'
import { AwsResource } from '../vocabulary'

const res = (instanceKey?: string): NormalizedResource => ({
  type: AwsResource.S3Bucket,
  name: 'x',
  file: 'main.tf',
  line: 1,
  ingress: [],
  tags: { kind: 'resolved', keys: [] },
  attributes: {},
  ...(instanceKey === undefined ? {} : { instanceKey }),
})

describe('displayAddress', () => {
  it('shows the for_each key in brackets', () => {
    expect(displayAddress(res('prd'))).toBe('aws_s3_bucket.x[prd]')
  })

  it('shows an empty-string key — a real for_each key, not "no key"', () => {
    expect(displayAddress(res(''))).toBe('aws_s3_bucket.x[]')
  })

  it('shows the base address when the resource has no instance key', () => {
    expect(displayAddress(res())).toBe('aws_s3_bucket.x')
  })
})
