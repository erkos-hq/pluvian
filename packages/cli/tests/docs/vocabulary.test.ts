// A rule copied from the docs has to load: `validate()` refuses a member that
// its enum does not have, and a method that the builder does not have is no
// function. The user docs, the DSL spec and the authoring skill had such samples.
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import * as pluvian from '../../src/index'

const repoRoot = join(__dirname, '..', '..', '..', '..')
const userDocs = join(repoRoot, 'docs', 'user')

const pages = [
  join(repoRoot, 'README.md'),
  ...readdirSync(userDocs, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.md'))
    .map((name) => join(userDocs, name)),
]

/** Each `Enum.Member` of a text that the vocabulary does not have. */
const missing = (text: string): string[] =>
  // Two letters at least: `AwsResource.X` stands for any.
  [...text.matchAll(/\b([A-Z]\w+)\.([A-Z]\w+)/g)]
    .filter(([, name = '', member = '']) => {
      const found = (pluvian as Record<string, unknown>)[name]
      return (
        typeof found === 'object' &&
        found !== null &&
        !Object.hasOwn(found, member)
      )
    })
    .map(([match]) => match)

/** The code samples of a page that have a rule. */
const samples = (text: string): string[] =>
  [...text.matchAll(/^ *```(?:ts|typescript)\n(.*?)^ *```/gms)]
    .map(([, code = '']) => code)
    .filter((code) => code.includes('rule()'))

/** Each method called in a sample's chains that the builder does not have. */
const unknown = (code: string): string[] =>
  [...code.matchAll(/(?:^[ \t]*|\))\.(\w+)\(/gm)]
    .map(([, method = '']) => method)
    .filter((method) => !(method in pluvian.rule()))

const rulePages = [
  ...pages,
  join(repoRoot, 'docs', 'specs', '02-spec-dsl.md'),
  join(repoRoot, '.claude', 'skills', 'pluvian-spec-authoring', 'SKILL.md'),
]

describe('the rules in the docs', () => {
  it('finds a method that is not there, on its own line or not', () => {
    const page = [
      '```ts',
      'rule()',
      '  .mustHave(A)',
      "  .message('m')",
      '```',
      '- In a list:',
      '  ```ts',
      '  rule().resource(B).mustNot(A)',
      '  ```',
      '`.mustHaveNone()`',
    ].join('\n')
    expect(samples(page).flatMap(unknown)).toEqual(['mustHave', 'mustNot'])
  })

  it('call only methods, and name only members, that there are', () => {
    const rules = rulePages.flatMap((page) =>
      samples(readFileSync(page, 'utf8')),
    )
    expect(rules.length).toBeGreaterThan(20)
    expect(
      rules.flatMap((code) => [...unknown(code), ...missing(code)]),
    ).toEqual([])
  })
})

describe('the vocabulary in the user docs', () => {
  it('finds a member that is not there', () => {
    expect(
      missing('`AwsAttribute.Pasword`, AwsAttribute.Password, Other.Thing'),
    ).toEqual(['AwsAttribute.Pasword'])
  })

  it('has every member they name', () => {
    expect(pages.length).toBeGreaterThan(10)
    expect(
      pages.flatMap((page) => missing(readFileSync(page, 'utf8'))),
    ).toEqual([])
  })
})
