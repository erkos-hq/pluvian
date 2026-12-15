// A rule copied from the user docs has to load: `validate()` refuses a member
// that its enum does not have. Two examples here had one.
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
