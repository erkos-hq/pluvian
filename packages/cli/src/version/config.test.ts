import { execFileSync } from 'child_process'
import { afterEach, describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { enforceVersion, EngineConfig, readEngineConfig } from './config'

const cfg: EngineConfig = {
  version: '1.2.0',
  spec: '.pluvian/spec.ts',
  terraform: './terraform',
}

const VALID = JSON.stringify({
  spec: '.pluvian/spec.ts',
  terraform: 'terraform',
})

// Each test's folders are deleted after it, even when it fails, so these
// tests leave none behind.
const made: string[] = []
const dir = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-cfg-'))
  made.push(d)
  return d
}
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('enforceVersion', () => {
  it('passes when versions match', () => {
    expect(enforceVersion(cfg, '1.2.0')).toEqual({ ok: true, value: cfg })
  })

  it('fails with a VersionMismatch when they differ', () => {
    const r = enforceVersion(cfg, '1.3.0')
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toEqual({
        kind: 'VersionMismatch',
        required: '1.2.0',
        running: '1.3.0',
      })
    }
  })

  it('passes when no version is pinned', () => {
    const noPin: EngineConfig = { spec: 's', terraform: 't' }
    expect(enforceVersion(noPin, '9.9.9')).toEqual({ ok: true, value: noPin })
  })
})

describe('readEngineConfig (the railway’s first stage)', () => {
  it('reads pluvian.json from the project root', () => {
    const root = dir()
    fs.writeFileSync(path.join(root, 'pluvian.json'), VALID)
    const r = readEngineConfig(root)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.value.config.spec).toBe('.pluvian/spec.ts')
      expect(r.value.baseDir).toBe(root)
    }
  })

  it('falls back to .pluvian/pluvian.json', () => {
    const root = dir()
    fs.mkdirSync(path.join(root, '.pluvian'))
    fs.writeFileSync(path.join(root, '.pluvian', 'pluvian.json'), VALID)
    const r = readEngineConfig(root)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value.baseDir).toBe(path.join(root, '.pluvian'))
  })

  it('stops when both are there, and names both', () => {
    const root = dir()
    fs.mkdirSync(path.join(root, '.pluvian'))
    fs.writeFileSync(path.join(root, 'pluvian.json'), VALID)
    fs.writeFileSync(path.join(root, '.pluvian', 'pluvian.json'), VALID)
    const r = readEngineConfig(root)
    expect(r.ok).toBe(false)
    if (!r.ok && r.error.kind === 'ConfigInvalid') {
      expect(r.error.path).toBe(path.join(root, 'pluvian.json'))
      expect(r.error.detail).toContain(path.join('.pluvian', 'pluvian.json'))
    } else expect.unreachable()
  })

  it('returns ConfigNotFound when neither candidate exists', () => {
    const r = readEngineConfig(dir())
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.kind).toBe('ConfigNotFound')
      if (r.error.kind === 'ConfigNotFound') {
        expect(r.error.path).toMatch(/pluvian\.json$/)
      }
    }
  })

  it('returns ConfigInvalid for malformed JSON instead of throwing', () => {
    const root = dir()
    fs.writeFileSync(path.join(root, 'pluvian.json'), '{ "spec": , }')
    const r = readEngineConfig(root)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.kind).toBe('ConfigInvalid')
      if (r.error.kind === 'ConfigInvalid') {
        expect(r.error.path).toBe(path.join(root, 'pluvian.json'))
        expect(r.error.detail).toBeTruthy()
      }
    }
  })

  it('ConfigInvalid also covers unreadable files (same catch)', () => {
    // A directory named pluvian.json: existsSync is true, readFileSync
    // throws EISDIR — the IO half of the guard, portable across platforms
    // and CI users (no chmod/as-root caveats).
    const root = dir()
    fs.mkdirSync(path.join(root, 'pluvian.json'))
    const r = readEngineConfig(root)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.kind).toBe('ConfigInvalid')
  })

  it.skipIf(process.platform === 'win32').each([
    [
      'a device, which has no end',
      (p: string) => fs.symlinkSync('/dev/zero', p),
    ],
    ['a pipe, which waits', (p: string) => void execFileSync('mkfifo', [p])],
  ])('reads only a file: %s', (_, make) => {
    const root = dir()
    make(path.join(root, 'pluvian.json'))
    const r = readEngineConfig(root)
    expect(r.ok ? undefined : r.error).toMatchObject({
      kind: 'ConfigInvalid',
      detail: 'it is not a file',
    })
  })
})

describe('readEngineConfig — pluvian.json must have the documented shape', () => {
  const invalid = (json: string): string | undefined => {
    const root = dir()
    fs.writeFileSync(path.join(root, 'pluvian.json'), json)
    const r = readEngineConfig(root)
    expect(r.ok).toBe(false)
    if (r.ok) return undefined
    expect(r.error.kind).toBe('ConfigInvalid')
    return r.error.kind === 'ConfigInvalid' ? r.error.detail : undefined
  }
  const valid = (json: string) => {
    const root = dir()
    fs.writeFileSync(path.join(root, 'pluvian.json'), json)
    return readEngineConfig(root)
  }

  it.each(['null', '[]', '"pluvian"', '42', 'true'])(
    'rejects a top level that is not an object: %s',
    (json) => {
      expect(invalid(json)).toMatch(/JSON object/)
    },
  )

  it('reports a missing spec and a missing terraform, both at once', () => {
    const detail = invalid('{}')
    expect(detail).toMatch(/"spec"/)
    expect(detail).toMatch(/"terraform"/)
  })

  it.each([
    ['spec is a number', '{"spec":5,"terraform":"t"}', /"spec"/],
    ['spec is empty', '{"spec":"","terraform":"t"}', /"spec"/],
    ['terraform is a number', '{"spec":"s","terraform":5}', /"terraform"/],
    [
      'terraform is an empty list',
      '{"spec":"s","terraform":[]}',
      /"terraform"/,
    ],
    ['a root has no path', '{"spec":"s","terraform":[{}]}', /"terraform"/],
    [
      'a root path is a number',
      '{"spec":"s","terraform":[{"path":3}]}',
      /"terraform"/,
    ],
    [
      'a root environment is a number',
      '{"spec":"s","terraform":{"path":"p","environment":5}}',
      /"terraform"/,
    ],
    [
      'a root environment is no name of an environment',
      '{"spec":"s","terraform":{"path":"p","environment":"qa"}}',
      /"environment"/,
    ],
    [
      'a root environment is empty',
      '{"spec":"s","terraform":["a",{"path":"b","environment":""}]}',
      /"environment"/,
    ],
    [
      'a list entry is null',
      '{"spec":"s","terraform":["a",null]}',
      /"terraform"/,
    ],
    [
      'version is a number',
      '{"version":2,"spec":"s","terraform":"t"}',
      /"version"/,
    ],
    [
      'version is null',
      '{"version":null,"spec":"s","terraform":"t"}',
      /"version"/,
    ],
    [
      'version is a list',
      '{"version":["2.4.4"],"spec":"s","terraform":"t"}',
      /"version"/,
    ],
  ])('rejects: %s', (_name, json, field) => {
    expect(invalid(json)).toMatch(field)
  })

  it('names the offending type, never echoes a rejected value', () => {
    const detail = invalid(
      '{"version":{"secret":"hunter2"},"spec":"s","terraform":"t"}',
    )
    expect(detail).toMatch(/object/)
    expect(detail).not.toContain('hunter2')
  })

  it('says which names a root environment can have, and not the one it has', () => {
    const detail = invalid(
      '{"spec":"s","terraform":{"path":"p","environment":"hunter2"}}',
    )
    expect(detail).toBe(
      'the "environment" of a root in "terraform" must be development, staging or production (or dev, sandbox, stg, stage, prd, prod), in any letter case',
    )
    expect(detail).not.toContain('hunter2')
  })

  it.each([
    '{"spec":"s","terraform":{"path":"p","environment":"Production"}}',
    '{"spec":"s","terraform":{"path":"p","environment":"STG"}}',
    '{"spec":"s","terraform":"t"}',
    '{"version":"2.4.4","spec":"s","terraform":"t"}',
    '{"version":"^2","spec":"s","terraform":"t"}', // a non-exact pin is a mismatch, not a bad shape
    '{"spec":"s","terraform":{"path":"p"}}',
    '{"spec":"s","terraform":{"path":"p","environment":"prod"}}',
    '{"spec":"s","terraform":["a",{"path":"b","environment":"dev"}]}',
    '{"spec":"s","terraform":"t","somethingNew":true}', // unknown keys stay allowed
  ])('accepts %s', (json) => {
    expect(valid(json).ok).toBe(true)
  })
})
