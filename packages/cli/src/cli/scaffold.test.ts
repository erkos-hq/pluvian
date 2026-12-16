import { describe, it, expect, afterAll } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { scaffoldFiles, initProject } from './scaffold'
import { composeSpec } from './profiles'

describe('scaffoldFiles', () => {
  const files = scaffoldFiles('1.2.3', './terraform', composeSpec())
  const byPath = (p: string) => files.find((f) => f.path === p)

  it('writes pluvian.json pinned to the engine version', () => {
    const cfg = JSON.parse(byPath('pluvian.json')!.content)
    expect(cfg).toEqual({
      version: '1.2.3',
      spec: '.pluvian/spec.ts',
      terraform: './terraform',
    })
  })

  it('scaffolds a spec.ts that imports from the published package', () => {
    const spec = files.find((f) => f.path.endsWith('spec.ts'))!.content
    expect(spec).toContain("from '@erkos/pluvian'")
    expect(spec).toContain('export const spec')
    // Default spec spreads coreSecurity (the secure-by-default baseline).
    expect(spec).toContain('...coreSecurity')
    // no relative import path in the generated file
    expect(spec).not.toContain('../')
  })
})

describe('initProject', () => {
  const tmp: string[] = []
  const mk = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-init-'))
    tmp.push(d)
    return d
  }
  afterAll(() =>
    tmp.forEach((d) => fs.rmSync(d, { recursive: true, force: true })),
  )
  const terraformOf = (dir: string) =>
    JSON.parse(fs.readFileSync(path.join(dir, 'pluvian.json'), 'utf8'))
      .terraform

  it.skipIf(process.platform === 'win32')(
    'writes nothing to where a link in the place of a file leads, also if that is nothing',
    () => {
      const dir = mk()
      const beside = mk()
      fs.mkdirSync(path.join(dir, '.pluvian'))
      const links = ['pluvian.json', '.pluvian/spec.ts', 'terraform']
      for (const name of links)
        fs.symlinkSync(
          path.join(beside, path.basename(name)),
          path.join(dir, name),
        )
      const res = initProject(dir, '0.0.1')
      expect(fs.readdirSync(beside)).toEqual([])
      expect(res.created).not.toContain('pluvian.json')
      expect(res.skipped).toEqual(
        expect.arrayContaining(['pluvian.json', '.pluvian/spec.ts']),
      )
    },
  )

  it('greenfield: creates config, spec, and a ./terraform dir', () => {
    const dir = mk()
    const res = initProject(dir, '0.0.1')
    expect(res.detected).toBe(false)
    expect(res.terraform).toBe('./terraform')
    expect(fs.existsSync(path.join(dir, '.pluvian', 'spec.ts'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'terraform'))).toBe(true)
  })

  it('adds no second pluvian.json beside one in .pluvian/', () => {
    const dir = mk()
    const config = path.join('.pluvian', 'pluvian.json')
    fs.mkdirSync(path.join(dir, '.pluvian'))
    fs.writeFileSync(path.join(dir, config), '{}')
    const res = initProject(dir, '0.0.1')
    expect(fs.existsSync(path.join(dir, 'pluvian.json'))).toBe(false)
    expect(res.skipped).toEqual([config])
    expect(res.created).toContain(path.join('.pluvian', 'spec.ts'))
  })

  it('is fail-safe: a second run overwrites nothing', () => {
    const dir = mk()
    initProject(dir, '0.0.1')
    const { created, skipped } = initProject(dir, '0.0.1')
    expect(created).toHaveLength(0)
    expect(skipped).toContain('pluvian.json')
  })

  it('detects .tf at the project root -> terraform "."', () => {
    const dir = mk()
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "x" "y" {}')
    const res = initProject(dir, '0.0.1')
    expect(res.detected).toBe(true)
    expect(res.terraform).toBe('.')
    expect(terraformOf(dir)).toBe('.')
    // does NOT create a spurious terraform/ dir
    expect(fs.existsSync(path.join(dir, 'terraform'))).toBe(false)
  })

  it('detects .tf in a single subdir -> points there', () => {
    const dir = mk()
    fs.mkdirSync(path.join(dir, 'infra'))
    fs.writeFileSync(path.join(dir, 'infra', 'main.tf'), 'resource "x" "y" {}')
    const res = initProject(dir, '0.0.1')
    expect(res.terraform).toBe('./infra')
  })

  it('detects a folder that only has .tf.json files', () => {
    const dir = mk()
    fs.mkdirSync(path.join(dir, 'stacks', 'prd'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'stacks', 'prd', 'cdk.tf.json'), '{}')
    fs.writeFileSync(path.join(dir, 'package.json'), '{}')
    const res = initProject(dir, '1.2.3')
    expect(res.terraform).toBe('./stacks/prd')
  })

  it('honors an explicit --terraform override', () => {
    const dir = mk()
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "x" "y" {}')
    const res = initProject(dir, '0.0.1', { terraform: './environments/prod' })
    expect(res.terraform).toBe('./environments/prod')
    expect(terraformOf(dir)).toBe('./environments/prod')
  })

  it('detects a per-environment layout as multiple roots', () => {
    const dir = mk()
    for (const env of ['dev', 'stg', 'prd']) {
      fs.mkdirSync(path.join(dir, 'env', env), { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'env', env, 'main.tf'),
        'resource "x" "y" {}',
      )
    }
    const res = initProject(dir, '0.0.1')
    // recognizable env folder names get an environment mapping
    const expected = [
      { path: './env/dev', environment: 'development' },
      { path: './env/prd', environment: 'production' },
      { path: './env/stg', environment: 'staging' },
    ]
    expect(res.terraform).toEqual(expected)
    expect(terraformOf(dir)).toEqual(expected)
    // no spurious terraform/ dir
    expect(fs.existsSync(path.join(dir, 'terraform'))).toBe(false)
  })

  it('does NOT detect modules/ subdirectories as separate roots', () => {
    const dir = mk()
    // Root .tf file
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "x" "y" {}')
    // Module .tf file inside modules/ — should NOT be a separate root
    fs.mkdirSync(path.join(dir, 'modules', 'vpc'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'modules', 'vpc', 'main.tf'),
      'resource "x" "y" {}',
    )
    const res = initProject(dir, '0.0.1')
    expect(res.detected).toBe(true)
    expect(res.terraform).toBe('.')
    expect(terraformOf(dir)).toBe('.')
  })

  it('--profile enterprise: writes the enterprise spec (CIS spread + bespoke)', () => {
    const dir = mk()
    initProject(dir, '0.0.1', { profile: 'enterprise' })
    const spec = fs.readFileSync(path.join(dir, '.pluvian', 'spec.ts'), 'utf8')
    expect(spec).toContain('...cisAws,')
    expect(spec).toContain('enum OrgTag')
    expect(spec).toContain('LifecycleAttribute.PreventDestroy')
  })

  it('--presets cisAws,pciDss: writes exactly that spread (no implicit coreSecurity)', () => {
    const dir = mk()
    initProject(dir, '0.0.1', { presets: ['cisAws', 'pciDss'] })
    const spec = fs.readFileSync(path.join(dir, '.pluvian', 'spec.ts'), 'utf8')
    expect(spec).toContain('...cisAws,')
    expect(spec).toContain('...pciDss,')
    expect(spec).not.toContain('...coreSecurity,')
  })
})
