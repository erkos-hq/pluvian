import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { bundledEngineVersion, initCommand, runCheck } from './engine-bridge'

// The repo's demo project: pluvian.json + .pluvian/spec.ts (one graph rule)
// + terraform/main.tf with a public-subnet EFS mount target. Expected
// outcome is pinned by the demo itself: 1 violation, 1 passed.
const demo = path.join(__dirname, '..', '..', '..', 'demo')

describe('runCheck (real engine, real project, in-process)', () => {
  it('returns the demo project’s known verdict', async () => {
    const outcome = await runCheck(demo)
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.report.violations).toHaveLength(1)
      expect(outcome.report.violations[0]?.resource).toBe(
        'aws_efs_mount_target.public_mt',
      )
      expect(outcome.report.violations[0]?.file).toBe('terraform/main.tf')
      expect(outcome.report.passed).toBe(1)
      // The demo pins no version: nothing to compare against.
      expect(outcome.pinnedVersion).toBeUndefined()
      expect(outcome.engineVersion).toBe(bundledEngineVersion)
    }
  })

  it('reports an operational error for a directory without pluvian.json', async () => {
    const outcome = await runCheck(path.join(__dirname))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.error.kind).toBe('ConfigNotFound')
  })

  // The extension host is one process for the whole session, and a save of
  // the spec re-runs the check: it must use the spec as it is now (spec 11:
  // "spec edits must reflect immediately"), not as the first run read it.
  it('uses the spec as it is now after the spec is edited', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-vsc-'))
    try {
      fs.cpSync(demo, root, { recursive: true })
      const specPath = path.join(root, '.pluvian', 'spec.ts')
      const first = await runCheck(root)
      expect(first.ok).toBe(true)
      if (first.ok)
        expect(first.report.violations[0]?.message).toBe(
          'EFS mount targets must not be in a public subnet',
        )

      fs.writeFileSync(
        specPath,
        fs
          .readFileSync(specPath, 'utf8')
          .replace(
            'EFS mount targets must not be in a public subnet',
            'EFS mount targets stay out of public subnets',
          ),
      )
      const second = await runCheck(root)
      expect(second.ok).toBe(true)
      if (second.ok)
        expect(second.report.violations[0]?.message).toBe(
          'EFS mount targets stay out of public subnets',
        )
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('runCheck failures carry the paths the editor needs to mark the right file', () => {
  it('a half-typed .tf is a ParseFailed with the project’s config and spec paths', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-vsc-'))
    try {
      fs.cpSync(demo, root, { recursive: true })
      const config = path.join(root, 'pluvian.json')
      fs.writeFileSync(
        config,
        JSON.stringify({
          ...JSON.parse(fs.readFileSync(config, 'utf8')),
          version: '2.0.0',
        }),
      )
      const broken = path.join(root, 'terraform', 'broken.tf')
      fs.writeFileSync(
        broken,
        'resource "aws_s3_bucket" "b" {\n  bucket = \n}\n',
      )
      const outcome = await runCheck(root)
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) {
        expect(outcome.error.kind).toBe('ParseFailed')
        expect(outcome.configPath).toBe(path.join(root, 'pluvian.json'))
        expect(outcome.specPath).toBe(path.join(root, '.pluvian', 'spec.ts'))
        expect(outcome.pinnedVersion).toBe('2.0.0')
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('without a readable pluvian.json there are no paths to offer', async () => {
    const outcome = await runCheck(path.join(__dirname))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.configPath).toBeUndefined()
      expect(outcome.specPath).toBeUndefined()
    }
  })
})

describe('initCommand', () => {
  it('names the bundled engine’s major — never an unversioned (= latest) npx', () => {
    const major = bundledEngineVersion.split('.')[0]
    expect(initCommand()).toBe(`npx @erkos/pluvian@${major} init`)
    expect(initCommand()).not.toMatch(/npx @erkos\/pluvian init/)
  })
})
