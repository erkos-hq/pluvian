import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/**
 * The scope without what a call gave is made when something reads it, and not
 * before: few values say an environment or a region, and a module can have
 * thousands of instances. Counted here, as no verdict shows it.
 */
vi.mock('./without-given', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./without-given')>()
  return { ...actual, withoutGiven: vi.fn(actual.withoutGiven) }
})

import { parseTf } from './parse'
import { withoutGiven } from './without-given'

const asked = vi.mocked(withoutGiven)
const dirs: string[] = []
beforeEach(() => {
  // No value is given back: vitest would take the mock for a cleanup to call.
  asked.mockClear()
})
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** The environment of each resource `x`, by the key of its instance. */
async function environments(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-lazy-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  const parsed = await parseTf(dir, dir)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error))
  return Object.fromEntries(
    parsed.value.resources
      .filter((r) => r.name === 'x')
      .map((r) => [r.instanceKey ?? '', r.environment?.kind]),
  )
}

// The root gives a text that it does not work out, beside two that it writes.
const ROOT = `
variable "pre" {}
module "m" {
  source = "./m"
  sets   = { a = "production", b = "staging", c = "\${var.pre}uction" }
}`
// The module has a `pre` of its own, with which that text would be a name.
const each = (tags: string) => `
variable "sets" {}
variable "pre" {
  default = "prod"
}
variable "own" {
  default = "production"
}
resource "aws_db_instance" "x" {
  for_each = var.sets
  engine   = "postgres"
  tags     = ${tags}
}`

describe('the scope without what a call gave', () => {
  it('is not made where no value that names an environment reads what the call gave', async () => {
    // The module passes on what it was given, and has a resource for each
    // element of it: arguments and elements are marked. The tag is written,
    // or names a variable of the module that the call does not give.
    const read = await environments({
      'main.tf': ROOT,
      'm/main.tf': `${each('{ environment = var.own }')}
module "n" {
  source   = "./n"
  for_each = var.sets
  sets     = var.sets
  env      = each.value
}`,
      'm/n/main.tf': `
variable "env" {}${each('{ environment = "staging" }')}`,
    })
    expect(read).toEqual({ a: 'literal', b: 'literal', c: 'literal' })
    expect(asked).not.toHaveBeenCalled()
  })

  it('is made once for the block that has the `for_each`, not for each element', async () => {
    const read = await environments({
      'main.tf': ROOT,
      'm/main.tf': each('{ environment = each.value }'),
    })
    expect(read).toEqual({ a: 'literal', b: 'literal', c: 'unresolved' })
    // Each instance asks for its own scope, which has its element. The scope
    // of the block has none: there the elements are looked up, once.
    const ofBlock = asked.mock.calls.filter(([scope]) => !scope.has('each.key'))
    expect(ofBlock).toHaveLength(1)
    expect(asked.mock.calls.length - ofBlock.length).toBe(3)
  })
})
