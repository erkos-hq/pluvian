import { describe, expect, it } from 'vitest'
import { Environment } from './index'
import { environmentNamed, ENVIRONMENT_NAMES } from './environment-names'

describe('environmentNamed — the environment that a text names', () => {
  it.each([
    ['development', Environment.Development],
    ['dev', Environment.Development],
    ['sandbox', Environment.Development],
    ['staging', Environment.Staging],
    ['stage', Environment.Staging],
    ['stg', Environment.Staging],
    ['production', Environment.Production],
    ['prod', Environment.Production],
    ['prd', Environment.Production],
  ])('%s is %s', (text, environment) => {
    expect(environmentNamed(text)).toBe(environment)
  })

  it.each([
    ['Production', Environment.Production],
    ['PROD', Environment.Production],
    ['Dev', Environment.Development],
    ['STAGING', Environment.Staging],
    ['sandBox', Environment.Development],
  ])('letter case does not count: %s', (text, environment) => {
    expect(environmentNamed(text)).toBe(environment)
  })

  it.each([
    '',
    'qa',
    'test',
    'uat',
    'live',
    'preprod',
    'nonprod',
    'prod-eu',
    'production ',
    ' prod',
    'pro',
    'product',
    // Names that every object has are no names of an environment.
    'constructor',
    '__proto__',
    'toString',
    'hasOwnProperty',
  ])('no environment has the name %j', (text) => {
    expect(environmentNamed(text)).toBeUndefined()
  })

  it('has the three names of the enum, each for itself', () => {
    for (const environment of Object.values(Environment))
      expect(environmentNamed(environment)).toBe(environment)
    expect(ENVIRONMENT_NAMES).toEqual(['development', 'staging', 'production'])
  })
})
