import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { check, type CheckReport } from '../../src/index'

// A nested block can be written, or made by a `dynamic` block, and it can be there
// more than once. Here each fixture is checked as it is and with its nested blocks
// rewritten, and both must have the same findings. So a new rule, or a new reader
// of a block, needs no test of its own for these forms.

const FIXTURES = path.resolve(__dirname, 'fixtures')
const ENGINE = path.resolve(__dirname, '../../src/index')

/** A nested block: how far it is in, its name, and what is in it. */
interface Written {
  readonly indent: string
  readonly name: string
  readonly body: readonly string[]
}
type Rewrite = (block: Written) => readonly string[]

/** Terraform has no `dynamic` form of these. */
const NOT_DYNAMIC = /^(?:connection|content|lifecycle|provisioner|timeouts)$/

const START = /^(\s+)([a-z][a-z\d_]*)\s*\{\s*$/
const IN_ONE_LINE = /^(\s+)([a-z][a-z\d_]*)\s*\{\s*(\S.*\S)\s*\}\s*$/

const count = (line: string, sign: RegExp): number =>
  line.match(sign)?.length ?? 0

/** The line that closes the block that starts at `from`. */
function endOf(lines: readonly string[], from: number): number {
  let depth = 0
  for (let i = from; i < lines.length; i++) {
    depth += count(lines[i]!, /[{[(]/g) - count(lines[i]!, /[}\])]/g)
    if (depth === 0) return i
  }
  throw new Error(`no end of the block at line ${from + 1}`)
}

/** The lines of a resource, or of a block in it, with each nested block rewritten,
 *  the innermost first. */
function inside(lines: readonly string[], rewrite: Rewrite): string[] {
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const short = IN_ONE_LINE.exec(line)
    const start = short ?? START.exec(line)
    if (!start || NOT_DYNAMIC.test(start[2]!)) {
      out.push(line)
      continue
    }
    const end = short ? i : endOf(lines, i)
    const body = short
      ? [`${start[1]}  ${start[3]}`]
      : inside(lines.slice(i + 1, end), rewrite)
    out.push(...rewrite({ indent: start[1]!, name: start[2]!, body }))
    i = end
  }
  return out
}

/** A file with each block in its resources and data sources rewritten. */
function rewritten(text: string, rewrite: Rewrite): string {
  const lines = text.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]!)
    if (!/^(?:resource|data) .*\{\s*$/.test(lines[i]!)) continue
    const end = endOf(lines, i)
    out.push(...inside(lines.slice(i + 1, end), rewrite), lines[end]!)
    i = end
  }
  return out.join('\n')
}

const asWritten: Rewrite = ({ indent, name, body }) => [
  `${indent}${name} {`,
  ...body,
  `${indent}}`,
]

const asDynamic =
  (forEach: string): Rewrite =>
  ({ indent, name, body }) => [
    `${indent}dynamic "${name}" {`,
    `${indent}  for_each = ${forEach}`,
    `${indent}  content {`,
    ...body,
    `${indent}  }`,
    `${indent}}`,
  ]

/** The block more than once. */
const both =
  (...forms: Rewrite[]): Rewrite =>
  (block) =>
    forms.flatMap((form) => form(block))

const SAME: Record<string, Rewrite> = {
  'made over a list': asDynamic('[1]'),
  'made over a set': asDynamic('toset(["a"])'),
  'made where a condition is met': asDynamic('var.zz_on ? [1] : []'),
  'made where one of two conditions is met': asDynamic(
    'var.zz_no == "a" || var.zz_on ? { a = 1 } : {}',
  ),
  'written twice': both(asWritten, asWritten),
  'made twice': asDynamic('["a", "b"]'),
  'written and made': both(asDynamic('[1]'), asWritten),
  'made by two dynamic blocks': both(
    asDynamic('[1]'),
    asDynamic('var.zz_on ? [1] : []'),
  ),
  'written, and one that is off': both(
    asWritten,
    asDynamic('var.zz_on ? [] : [1]'),
  ),
}

const VARIABLES = `
variable "zz_on" { default = true }
variable "zz_no" {}
`

const projects = fs
  .readdirSync(FIXTURES)
  .filter((name) => fs.existsSync(path.join(FIXTURES, name, 'pluvian.json')))

let copies = ''
beforeAll(() => {
  copies = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-blocks-'))
})
afterAll(() => {
  fs.rmSync(copies, { recursive: true, force: true })
})

/** A copy of a fixture, and how many of its files have been rewritten. */
function copy(name: string, rewrite?: Rewrite) {
  const dir = fs.mkdtempSync(path.join(copies, `${name}-`))
  fs.cpSync(path.join(FIXTURES, name), dir, { recursive: true })
  let changed = 0
  const folders = new Set<string>()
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
      folders.add(entry.parentPath)
      if (!rewrite) continue
      const text = fs.readFileSync(file, 'utf8')
      const now = rewritten(text, rewrite)
      if (now !== text) changed++
      fs.writeFileSync(file, now)
    }
  }
  for (const folder of folders)
    fs.writeFileSync(path.join(folder, 'zz-variables.tf'), VARIABLES)
  return { dir, changed }
}

type Said = Record<'violation' | 'unknown', readonly string[]>

/** What a report says of resources, without the words and the lines. */
function saidIn({ violations, couldNotEvaluate }: CheckReport): Said {
  type Finding = { ruleId: string; resource: string; file: string }
  const said = (findings: readonly Finding[]): string[] =>
    [
      ...new Set(findings.map((f) => `${f.ruleId} ${f.resource} ${f.file}`)),
    ].sort()
  return { violation: said(violations), unknown: said(couldNotEvaluate) }
}

async function reportOf(dir: string): Promise<Said | undefined> {
  const report = await check(dir, '0.0.1', { enforcePin: false })
  return report.ok ? saidIn(report.value) : undefined
}

/** What is said of each fixture as it is. */
const asItIs = new Map<string, Said | undefined>()
beforeAll(async () => {
  for (const name of projects) asItIs.set(name, await reportOf(copy(name).dir))
}, 60_000)

describe('a project with its nested blocks in another form', () => {
  it.each(Object.entries(SAME))(
    'has the same findings: %s',
    async (_, form) => {
      let changed = 0
      const others = new Map<string, Said | undefined>()
      for (const name of projects) {
        const other = copy(name, form)
        changed += other.changed
        others.set(name, await reportOf(other.dir))
      }
      expect(Object.fromEntries(others)).toEqual(Object.fromEntries(asItIs))
      // So that this does not pass because there is nothing to compare.
      expect(changed).toBeGreaterThan(30)
    },
    60_000,
  )

  it('has no violation that passes, and no pass that is a violation, where a block may not be there', async () => {
    const maybe = asDynamic('var.zz_no ? [1] : []')
    const moved: string[] = []
    let violations = 0
    for (const name of projects) {
      const was = asItIs.get(name)
      const is = await reportOf(copy(name, maybe).dir)
      expect(is !== undefined, name).toBe(was !== undefined)
      if (!was || !is) continue
      violations += was.violation.length
      const found = new Set([...is.violation, ...is.unknown])
      const had = new Set([...was.violation, ...was.unknown])
      moved.push(
        ...[...had].filter((f) => !found.has(f)).map((f) => `lost: ${f}`),
        ...is.violation.filter((f) => !had.has(f)).map((f) => `new: ${f}`),
      )
    }
    expect(moved).toEqual([])
    expect(violations).toBeGreaterThan(5)
  }, 60_000)
})
