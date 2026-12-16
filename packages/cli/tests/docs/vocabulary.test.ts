// A rule copied from the docs has to load: `validate()` refuses a member that
// its enum does not have, and a method that the builder does not have is no
// function. The user docs, the DSL spec and the authoring skill had such samples.
// The skill and the governance spec also had a list of exceptions that nothing
// reads, and the DSL spec had enum members that were never shipped.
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

/** The TypeScript samples of a page. */
const typescript = (text: string): string[] =>
  [...text.matchAll(/^ *```(?:ts|typescript)\n(.*?)^ *```/gms)].map(
    ([, code = '']) => code,
  )

/** The code samples of a page that have a rule. */
const samples = (text: string): string[] =>
  typescript(text).filter((code) => code.includes('rule()'))

/** Each list a sample exports that the loader does not read: only `spec` is. */
const unread = (code: string): string[] =>
  [...code.matchAll(/^ *export const (\w+)(?::[^=\n]+)? = \[/gm)]
    .map(([, name = '']) => name)
    .filter((name) => name !== 'spec')

/** Each member of an enum a sample writes out that the shipped enum of that
 *  name does not have, or has with another value. */
const unshipped = (code: string): string[] =>
  [...code.matchAll(/^ *(?:export )?enum (\w+) \{\n(.*?)^ *\}/gms)].flatMap(
    ([, name = '', body = '']) => {
      const shipped = (pluvian as Record<string, unknown>)[name]
      return [...body.matchAll(/^ *(\w+) *= *(?:'([^']*)'|(\d+))/gm)]
        .filter(
          ([, member = '', text, number]) =>
            (shipped as Record<string, unknown> | undefined)?.[member] !==
            (text ?? Number(number)),
        )
        .map(([, member = '']) => `${name}.${member}`)
    },
  )

/** Each method called in a sample's chains that the builder does not have. */
const unknown = (code: string): string[] =>
  [...code.matchAll(/(?:^[ \t]*|\))\.(\w+)\(/gm)]
    .map(([, method = '']) => method)
    .filter((method) => !(method in pluvian.rule()))

const dslSpec = join(repoRoot, 'docs', 'specs', '02-spec-dsl.md')

const rulePages = [
  ...pages,
  dslSpec,
  join(repoRoot, 'docs', 'specs', '04-governance-model.md'),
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

  it('finds a list that the loader does not read', () => {
    expect(
      unread(
        'export const spec = [\n]\nexport const exceptions = [\n]\nexport const more: Rule[] = [\n]',
      ),
    ).toEqual(['exceptions', 'more'])
  })

  it('export only what the loader reads', () => {
    expect(
      rulePages.flatMap((page) =>
        typescript(readFileSync(page, 'utf8')).flatMap(unread),
      ),
    ).toEqual([])
  })

  it('finds a member that was not shipped, or with another value', () => {
    const code = [
      'enum Port {',
      '  SSH   = 22,',
      '  RDP   = 3390, // wrong',
      '  Redis = 6379,',
      '}',
      'export enum Planet {',
      "  Mars = 'mars',",
      '}',
    ].join('\n')
    expect(unshipped(code)).toEqual(['Port.RDP', 'Port.Redis', 'Planet.Mars'])
  })

  it('have the starter vocabulary of the DSL spec as it ships', () => {
    const code = typescript(readFileSync(dslSpec, 'utf8'))
    expect(code.filter((c) => /^ *enum /m.test(c)).length).toBeGreaterThan(0)
    expect(code.flatMap(unshipped)).toEqual([])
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
