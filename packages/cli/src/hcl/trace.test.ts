import { describe, it, expect } from 'vitest'
import { moduleInstance } from './trace'

describe('moduleInstance — the module instance a file trace belongs to', () => {
  it('a root file → its directory', () => {
    expect(moduleInstance('tf/storage.tf')).toBe('tf')
    expect(moduleInstance('env/prd/main.tf')).toBe('env/prd')
  })

  it('a root file at the project root → "."', () => {
    expect(moduleInstance('main.tf')).toBe('.')
  })

  it('files of ONE root share the instance (the multi-file bug)', () => {
    expect(moduleInstance('tf/network.tf')).toBe(
      moduleInstance('tf/storage.tf'),
    )
  })

  it('a followed module file → its directory, keeping the call label', () => {
    expect(moduleInstance('env/prd › modules/sg/main.tf (sg)')).toBe(
      'env/prd › modules/sg (sg)',
    )
    // Root at the project root: the trace has no `›` but still a label.
    expect(moduleInstance('modules/sg/main.tf (sg)')).toBe('modules/sg (sg)')
  })

  it('files of ONE module call share the instance', () => {
    expect(moduleInstance('env/prd › modules/net/network.tf (net)')).toBe(
      moduleInstance('env/prd › modules/net/db.tf (net)'),
    )
  })

  it('two calls of the same module stay distinct (v1.9.21 isolation)', () => {
    expect(moduleInstance('env/prd › modules/sg/main.tf (a)')).not.toBe(
      moduleInstance('env/prd › modules/sg/main.tf (b)'),
    )
    expect(moduleInstance('env/prd › modules/sg/main.tf (sg[x])')).not.toBe(
      moduleInstance('env/prd › modules/sg/main.tf (sg[y])'),
    )
  })

  it('a root and a module called from it stay distinct', () => {
    expect(moduleInstance('env/prd/main.tf')).not.toBe(
      moduleInstance('env/prd › modules/sg/main.tf (sg)'),
    )
    // Even when the module dir is ALSO scanned as a root of its own.
    expect(moduleInstance('modules/sg/main.tf')).not.toBe(
      moduleInstance('modules/sg/main.tf (sg)'),
    )
  })

  it('the same module called from two roots stays distinct', () => {
    expect(moduleInstance('env/dev › modules/sg/main.tf (sg)')).not.toBe(
      moduleInstance('env/prd › modules/sg/main.tf (sg)'),
    )
  })

  it('nested modules: only the LAST hop is collapsed to its directory', () => {
    const outer = 'env/prd › modules/outer/main.tf (db)'
    expect(moduleInstance(`${outer} › modules/inner/a.tf (inner[k])`)).toBe(
      `${outer} › modules/inner (inner[k])`,
    )
    expect(moduleInstance(`${outer} › modules/inner/a.tf (inner[k])`)).toBe(
      moduleInstance(`${outer} › modules/inner/b.tf (inner[k])`),
    )
  })

  it('labels with parentheses or ".tf" in a for_each key survive', () => {
    expect(moduleInstance('modules/sg/main.tf (sg[a (b).tf])')).toBe(
      'modules/sg (sg[a (b).tf])',
    )
  })

  it('synthetic / non-file locations are returned unchanged', () => {
    expect(moduleInstance('<project>')).toBe('<project>')
    expect(moduleInstance('env/prd')).toBe('env/prd')
  })
})
