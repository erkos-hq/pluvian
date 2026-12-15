import { describe, expect, it } from 'vitest'
import { rule } from './rule'

/** The problems of a rule that asks for versions of these providers. */
const problemsOf = (...names: string[]) => {
  const r = rule()
    .allResources()
    .denyFloatingProviderVersion(...names)
    .message('pin it')
    .validate(0)
  return r.ok ? [] : r.error.map((e) => e.problem)
}

// A provider that is not in use needs no version, so a name that no provider can
// have would make the rule pass on every project.
describe('the names in denyFloatingProviderVersion', () => {
  it.each(['aws', 'google-beta', 'azurerm', 'auth0', 'a1-b2-c', 'x'])(
    '%s can be one',
    (name) => {
      expect(problemsOf(name)).toEqual([])
    },
  )

  it.each([
    'AWS',
    'hashicorp/aws',
    'aws ',
    '',
    'aws,google',
    'a_b',
    '-',
    'aws-',
    'a--b',
    '1password',
  ])('%j cannot', (name) => {
    expect(problemsOf('aws', name)).toEqual([
      `.denyFloatingProviderVersion(): argument 2 must be a name as in required_providers, such as "aws" (got "${name}")`,
    ])
  })

  it('each wrong one is a problem', () => {
    expect(problemsOf('AWS', 'Google')).toHaveLength(2)
  })

  it('nor can one with a misspelled member, though it looks like one', () => {
    expect(problemsOf('aws', 'undefined', 'aws-undefined')).toHaveLength(2)
  })
})
