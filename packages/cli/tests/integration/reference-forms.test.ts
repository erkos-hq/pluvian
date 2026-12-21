import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { check } from '../../src/index'

// Terraform reads the names of a reference, not its text, so a project says the
// same with its references written in another form. Here each fixture is checked
// as it is and with its references rewritten, and both reports must be the same.
// So a new reader of references needs no test of its own for the other forms.
//
// A reference can also be a part of a larger value. Such a value may not be
// known, so the report can say less, but no violation may become a pass.

const FIXTURES = path.resolve(__dirname, 'fixtures')
const ENGINE = path.resolve(__dirname, '../../src/index')

/** A reference: what it starts with, then its steps. The name of a provider
 *  configuration (`aws.west`) is none. */
const REFERENCE =
  /(?<![\w.\]-])(?:(?:var|local|data|module|each|count|path|self|terraform)(?=\.)|[a-z][a-z\d]*_\w+(?=\.))(?:\.(?:[A-Za-z_][\w-]*|\*|\d+)|\[(?:\d+|\*|"[^"\]]*"|[a-z]+\.[a-z]+)\])+/g

/** What a line has that is no code: a text, a comment. */
const TEXT_OR_COMMENT = /("(?:[^"\\]|\\.)*"|(?:#|\/\/).*$)/

type Rewrite = (reference: string) => string

/** The references of a line, rewritten. One in a text must be in a `${…}`. */
const inLine = (line: string, rewrite: Rewrite): string =>
  line
    .split(TEXT_OR_COMMENT)
    .map((part, i) =>
      i % 2 === 0
        ? part.replace(REFERENCE, rewrite)
        : part.startsWith('"')
          ? part.replace(/(?<!\$)\$\{[^}"]*\}/g, (code) =>
              code.replace(REFERENCE, rewrite),
            )
          : part,
    )
    .join('')

/** A reference that is the whole value of an argument. */
const WHOLE_VALUE = new RegExp(
  `^(\\s*[\\w-]+\\s*=\\s*)(${REFERENCE.source})(\\s*)$`,
)

const FORMS: Record<string, (line: string) => string> = {
  'spaces round the dots and in an index': (line) =>
    inLine(line, (r) =>
      r.replace(/\.(?=[A-Za-z_*\d])/g, ' . ').replace(/\[(.*?)\]/g, ' [ $1 ]'),
    ),
  'a comment in it': (line) =>
    inLine(line, (r) => r.replace('.', ' /* a.b */ .')),
  'the prefix of a resource': (line) =>
    inLine(line, (r) =>
      /^[a-z\d]+_\w+\.[A-Za-z_]/.test(r) ? `resource.${r}` : r,
    ),
  'parentheses round the value': (line) =>
    line.replace(WHOLE_VALUE, '$1($2)$3'),
}

const projects = fs
  .readdirSync(FIXTURES)
  .filter((name) => fs.existsSync(path.join(FIXTURES, name, 'pluvian.json')))

let copies = ''
beforeAll(() => {
  copies = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-forms-'))
})
afterAll(() => {
  fs.rmSync(copies, { recursive: true, force: true })
})

/** A copy of a fixture, and how many of its lines have been rewritten. */
function copy(name: string, form: (line: string) => string) {
  const dir = fs.mkdtempSync(path.join(copies, `${name}-`))
  fs.cpSync(path.join(FIXTURES, name), dir, { recursive: true })
  let rewritten = 0
  const entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = path.join(entry.parentPath, entry.name)
    if (file.endsWith('.ts')) {
      const spec = fs.readFileSync(file, 'utf8')
      fs.writeFileSync(
        file,
        spec.replace(/'(?:\.\.\/)+src\/index'/, JSON.stringify(ENGINE)),
      )
    } else if (file.endsWith('.tf')) {
      const lines = fs.readFileSync(file, 'utf8').split('\n')
      const now = lines.map(form)
      rewritten += now.filter((line, i) => line !== lines[i]).length
      fs.writeFileSync(file, now.join('\n'))
    }
  }
  return { dir, rewritten }
}

/** The report of a project, without where its folder is. */
async function report(dir: string): Promise<unknown> {
  const text = JSON.stringify(await check(dir, '0.0.1', { enforcePin: false }))
  return JSON.parse(text.replaceAll(dir, '')) as unknown
}

describe('a project with its references written in another form', () => {
  it.each(Object.entries(FORMS))(
    'has the same report: %s',
    async (_, form) => {
      let rewritten = 0
      for (const name of projects) {
        const asItIs = copy(name, (line) => line)
        const other = copy(name, form)
        rewritten += other.rewritten
        expect(await report(other.dir), name).toEqual(await report(asItIs.dir))
      }
      // So that this does not pass because there is nothing to compare.
      expect(rewritten).toBeGreaterThan(100)
    },
    120_000,
  )
})

/** Forms that hold a reference to a resource, in the place of it. `local.no` is
 *  not known: it is written into each folder. */
const LARGER: Record<string, (reference: string) => string> = {
  'one of a list': (r) => `one([${r}])`,
  'the first that there is': (r) => `try(${r}, null)`,
  'one side of a conditional': (r) => `(local.no ? ${r} : null)`,
  'the other side of one': (r) => `(local.no ? null : ${r})`,
  'an item by its index': (r) => `[${r}][0]`,
  'an item that is not known': (r) => `element([${r}, var.no], 0)`,
}
const A_RESOURCE = /^[a-z][a-z\d]*_\w+\.[A-Za-z_][\w-]*[.[]/

/** An argument that takes a value: Terraform takes no expression in the others. */
const ARGUMENT =
  /^\s*(?!(?:for_each|count|depends_on|provider|ignore_changes|source|triggers)\b)[\w-]+\s*=\s*[^\s{]/

const NOT_KNOWN = `
variable "no" {}
locals {
  no = var.no
}
`

/** The findings of a graph rule by the resource that they are of. */
const ofGraphRules = /^(?:reachable to|shares a) /

describe('a project with its references in a larger value', () => {
  it.each(Object.entries(LARGER))(
    'has no violation of a graph rule that becomes a pass: %s',
    async (_, form) => {
      let violations = 0
      const inForm = (line: string): string =>
        ARGUMENT.test(line)
          ? inLine(line, (r) => (A_RESOURCE.test(r) ? form(r) : r))
          : line
      for (const name of projects) {
        const asItIs = copy(name, (line) => line)
        const other = copy(name, inForm)
        const folders = fs
          .readdirSync(other.dir, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.name.endsWith('.tf'))
          .map((entry) => entry.parentPath)
        for (const folder of new Set(folders))
          fs.writeFileSync(path.join(folder, 'zz-no.tf'), NOT_KNOWN)
        const before = await check(asItIs.dir, '0.0.1', { enforcePin: false })
        const after = await check(other.dir, '0.0.1', { enforcePin: false })
        expect(after.ok, name).toBe(before.ok)
        if (!before.ok || !after.ok) continue
        const of = (f: { ruleId: string; resource: string; file: string }) =>
          `${name}: ${f.ruleId} ${f.resource} ${f.file}`
        const said = new Set(
          [...after.value.violations, ...after.value.couldNotEvaluate].map(of),
        )
        const were = before.value.violations.filter((v) =>
          ofGraphRules.test(v.detail ?? ''),
        )
        violations += were.length
        expect(were.map(of).filter((v) => !said.has(v))).toEqual([])
      }
      expect(violations).toBeGreaterThan(5)
    },
    120_000,
  )
})
