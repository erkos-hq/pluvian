import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { check } from './check'

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0))
    fs.rmSync(dir, { recursive: true, force: true })
})

const project = (spec: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-check-'))
  made.push(dir)
  fs.writeFileSync(
    path.join(dir, 'pluvian.json'),
    '{ "spec": "spec.ts", "terraform": "." }',
  )
  fs.writeFileSync(path.join(dir, 'spec.ts'), spec)
  fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "aws_vpc" "a" {}\n')
  return dir
}

describe('check', () => {
  // It would pass everything, and say so.
  it('refuses a spec with no rules', async () => {
    const dir = project('export const spec = []\n')
    expect(await check(dir, '0.0.0')).toEqual({
      ok: false,
      error: {
        kind: 'SpecLoadFailed',
        path: path.join(dir, 'spec.ts'),
        detail: 'its `spec` array has no rules, so nothing would be checked',
      },
    })
  })
})
