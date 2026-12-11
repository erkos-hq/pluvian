import { afterEach, describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  isOverrideFile,
  isTfFile,
  isTfJson,
  subfoldersWithTf,
} from './tf-files'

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

describe('the subfolders that have Terraform files', () => {
  const made: string[] = []
  afterEach(() => {
    for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true })
  })
  const tree = (...files: string[]): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-subfolders-'))
    made.push(dir)
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), '')
    }
    return dir
  }
  const found = (dir: string): string[] => subfoldersWithTf(dir).names

  it('are found at any depth, and in order', () => {
    const dir = tree('prod/main.tf', 'dev/app/a.tf.json', 'dev/app/b.tf')
    expect(found(dir)).toEqual(['dev/app', 'prod'])
  })

  it('are not the folder itself', () => {
    expect(found(tree('main.tf', 'dev/main.tf'))).toEqual(['dev'])
  })

  it('are none where Terraform reads no file', () => {
    expect(
      found(tree('a/main.tofu', 'b/.main.tf', 'c/README.md', 'd/x.tf/README')),
    ).toEqual([])
  })

  it('leave out modules, dependencies and folders that start with a dot', () => {
    const dir = tree(
      'modules/vpc/main.tf',
      'dev/modules/vpc/main.tf',
      'node_modules/cdk/main.tf',
      '.terraform/x/main.tf',
      'dev/main.tf',
    )
    expect(found(dir)).toEqual(['dev'])
  })

  // Environments can be links to the same code. What is below one is not
  // looked at: it may lead back up.
  it('can be links, with nothing below them', () => {
    const dir = tree('real/main.tf', 'real/below/main.tf', 'env/stg/main.tf')
    fs.symlinkSync(
      path.join(dir, 'real'),
      path.join(dir, 'env', 'prod'),
      'junction',
    )
    fs.symlinkSync(dir, path.join(dir, 'env', 'up'), 'junction')
    expect(found(path.join(dir, 'env'))).toEqual(['prod', 'stg'])
  })

  it('are none in a folder that cannot be read', () => {
    expect(found(path.join(tree('dev/main.tf'), 'gone'))).toEqual([])
  })

  it('are ten at most, and then there are more', () => {
    const dirs = Array.from({ length: 11 }, (_, i) => `s${i + 10}/main.tf`)
    expect(subfoldersWithTf(tree(...dirs.slice(1))).more).toBe(false)
    const { names, more } = subfoldersWithTf(tree(...dirs))
    expect(names).toHaveLength(10)
    expect(names.at(-1)).toBe('s19')
    expect(more).toBe(true)
  })

  // This is only for a message, and the editor waits for it.
  it('are looked for up to a limit, the nearest first', () => {
    const dir = tree('a/b/c/d/main.tf', 'z/main.tf')
    // Before z, five things are read: this folder, a and z in it, a, b in it.
    expect(subfoldersWithTf(dir, 5)).toEqual({ names: [], more: true })
    expect(subfoldersWithTf(dir, 6)).toEqual({ names: ['z'], more: true })
    expect(subfoldersWithTf(dir).more).toBe(false)
  })
})
