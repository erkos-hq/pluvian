import { describe, it, expect } from 'vitest'
import { isOverrideFile, isTfFile, isTfJson } from './tf-files'

describe('the files Terraform reads', () => {
  it.each(['main.tf', 'main.tf.json', 'a.b.tf', 'tf.tf.json'])(
    '%s is one',
    (name) => expect(isTfFile(name)).toBe(true),
  )

  it.each([
    'main.json',
    'main.tfvars',
    'main.tfvars.json',
    'main.tftest.json',
    'main.tf.json.bak',
    'maintf.json',
    '.main.tf',
    '.main.tf.json',
  ])('%s is none', (name) => expect(isTfFile(name)).toBe(false))

  it('tells JSON from the native syntax', () => {
    expect(isTfJson('main.tf.json')).toBe(true)
    expect(isTfJson('main.json.tf')).toBe(false)
  })

  it.each([
    'override.tf',
    'a_override.tf',
    'override.tf.json',
    'a_override.tf.json',
  ])('%s overrides the others', (name) =>
    expect(isOverrideFile(name)).toBe(true),
  )

  it.each(['main.tf', 'a-override.tf', 'aoverride.tf.json', 'override.json'])(
    '%s does not',
    (name) => expect(isOverrideFile(name)).toBe(false),
  )
})
