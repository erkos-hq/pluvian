import { describe, it, expect, afterAll } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { olderInPackageJson, updatePin, withVersion } from './update'

const made: string[] = []
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true })
})
const project = (files: Record<string, string>): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-update-'))
  made.push(dir)
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), text)
  }
  return dir
}
const REST = '"spec": ".pluvian/spec.ts", "terraform": "./terraform"'

describe('withVersion', () => {
  it.each([
    ['as init writes it', '{\n  "version": "2.5.8",\n  "spec": "s"\n}\n'],
    ['on one line', '{"version":"2.5.8","spec":"s"}'],
    ['last, with tabs', '{\n\t"spec" : "s",\n\t"version" : "2.5.8"\n}'],
    ['with Windows line ends', '{\r\n  "version": "2.5.8"\r\n}\r\n'],
    ['after another version', '{"x":{"version":"1.0.0"},"version":"2.5.8"}'],
    ['before another version', '{"version":"2.5.8","x":[{"version":"1.0.0"}]}'],
    [
      'before one that is not the first key',
      '{"version":"2.5.8","x":[{"a":1,"version":"1.0.0"}]}',
    ],
    ['after a list', '{"terraform":["a","b"],"version":"2.5.8"}'],
    ['before a name that starts as it', '{"version":"2.5.8","versions":"1"}'],
    [
      'after a text that looks like it',
      String.raw`{"note":"\"version\": \"1.0.0\" }{","version":"2.5.8"}`,
    ],
  ])('changes the version and nothing else: %s', (_, text) => {
    expect(withVersion(text, '2.7.0')).toBe(text.replace('2.5.8', '2.7.0'))
  })

  it('changes the one that counts, if there are two', () => {
    const text = '{"version":"1.0.0","version":"2.5.8"}'
    expect(withVersion(text, '2.7.0')).toBe(
      '{"version":"1.0.0","version":"2.7.0"}',
    )
  })

  it('knows the key if it is written with an escape', () => {
    const key = `"${String.fromCharCode(92)}u0076ersion"`
    expect(withVersion(`{${key}:"2.5.8"}`, '2.7.0')).toBe(`{${key}:"2.7.0"}`)
  })

  it('replaces a text with an escape in it as a whole', () => {
    const text = String.raw`{"version":"2.5 \"x\" \\"}`
    expect(withVersion(text, '2.7.0')).toBe('{"version":"2.7.0"}')
  })

  it.each([
    [
      '{\n  "spec": "s",\n  "x": { "version": "1.0.0" }\n}\n',
      '{\n  "version": "2.7.0",\n  "spec": "s",\n  "x": { "version": "1.0.0" }\n}\n',
    ],
    ['{"spec":"s"}', '{"version": "2.7.0","spec":"s"}'],
    ['{ "spec": "s" }', '{ "version": "2.7.0", "spec": "s" }'],
    ['\n{"spec":"s"}', '\n{"version": "2.7.0","spec":"s"}'],
  ])('adds it as the first one if there is none', (text, with_) => {
    expect(withVersion(text, '2.7.0')).toBe(with_)
  })

  it('takes a large file', () => {
    const text = `{"note":"${'\\"x'.repeat(500_000)}","version":"2.5.8"}`
    expect(withVersion(text, '2.7.0').endsWith('"version":"2.7.0"}')).toBe(true)
  })
})

describe('updatePin', () => {
  const read = (dir: string, name = 'pluvian.json'): string =>
    fs.readFileSync(path.join(dir, name), 'utf8')

  // Named from where the command runs, as `update infra` runs beside it.
  const fileOf = (dir: string, name = 'pluvian.json'): string =>
    path.join(dir, name)

  it('raises an older pin', () => {
    const dir = project({ 'pluvian.json': `{ "version": "2.5.8", ${REST} }` })
    expect(updatePin(dir, '2.7.0')).toEqual({
      ok: true,
      value: { file: fileOf(dir), from: '2.5.8', changed: true },
    })
    expect(read(dir)).toBe(`{ "version": "2.7.0", ${REST} }`)
  })

  it('finds it in .pluvian/', () => {
    const file = path.join('.pluvian', 'pluvian.json')
    const dir = project({ [file]: `{ "version": "2.5.8", ${REST} }` })
    expect(updatePin(dir, '2.7.0')).toMatchObject({
      value: { file: fileOf(dir, file) },
    })
    expect(read(dir, file)).toContain('2.7.0')
    expect(fs.existsSync(path.join(dir, 'pluvian.json'))).toBe(false)
  })

  it('adds a pin where there is none', () => {
    const dir = project({ 'pluvian.json': `{ ${REST} }` })
    expect(updatePin(dir, '2.7.0')).toEqual({
      ok: true,
      value: { file: fileOf(dir), from: undefined, changed: true },
    })
    expect(read(dir)).toBe(`{ "version": "2.7.0", ${REST} }`)
  })

  it.each(['^2.5.0', 'latest', '2', ''])(
    'replaces a pin that is no exact version: %j',
    (pin) => {
      const dir = project({
        'pluvian.json': `{ "version": "${pin}", ${REST} }`,
      })
      expect(updatePin(dir, '2.7.0')).toMatchObject({
        value: { changed: true },
      })
      expect(read(dir)).toBe(`{ "version": "2.7.0", ${REST} }`)
    },
  )

  it('leaves the file alone if the pin is the same', () => {
    const dir = project({ 'pluvian.json': `{ "version": "2.7.0", ${REST} }` })
    const file = path.join(dir, 'pluvian.json')
    fs.utimesSync(file, 1, 1)
    expect(updatePin(dir, '2.7.0')).toMatchObject({
      value: { from: '2.7.0', changed: false },
    })
    expect(fs.statSync(file).mtimeMs).toBe(1000)
  })

  it.each(['2.7.1', '2.10.0', '3.0.0-rc.1'])(
    'never lowers a pin: %s',
    (pin) => {
      const text = `{ "version": "${pin}", ${REST} }`
      const dir = project({ 'pluvian.json': text })
      const r = updatePin(dir, '2.7.0')
      expect(r.ok).toBe(false)
      const error = r.ok ? '' : r.error
      expect(error).toContain(pin)
      expect(error).toContain(
        `run in "${dir}": npx @erkos/pluvian@x.y.z update`,
      )
      expect(error).toContain(`edit "version" in "${fileOf(dir)}"`)
      expect(read(dir)).toBe(text)
    },
  )

  it('names init if there is no pluvian.json', () => {
    const r = updatePin(project({}), '2.7.0')
    const error = r.ok ? '' : r.error
    expect(error).toMatch(/config not found/)
    // The project may be in another folder, and a new one here would be wrong.
    expect(error).toMatch(
      /another folder.*\n.*run in its folder: npx @erkos\/pluvian@2\.7\.0 init/,
    )
  })

  it.each([
    ['broken', '{ "version": "2.5.8", '],
    ['of another shape', '{ "version": 2.5, "spec": "s", "terraform": "." }'],
  ])('changes nothing in a file that is %s', (_, text) => {
    const dir = project({ 'pluvian.json': text })
    const r = updatePin(dir, '2.7.0')
    expect(r.ok ? 'init' : r.error).not.toContain('init')
    expect(read(dir)).toBe(text)
  })

  it('changes nothing in a file that it cannot write back as it was', () => {
    const dir = project({})
    const bytes = Buffer.from(
      `{ "version": "2.5.8", "note": "caf\u00e9", ${REST} }`,
      'latin1',
    )
    fs.writeFileSync(fileOf(dir), bytes)
    const r = updatePin(dir, '2.7.0')
    expect(r.ok ? '' : r.error).toMatch(/UTF-8.*\n.*"version"/)
    expect(fs.readFileSync(fileOf(dir)).equals(bytes)).toBe(true)
  })

  it.skipIf(process.platform === 'win32')(
    'names the file and the reason as inert text',
    () => {
      const name = `${String.fromCodePoint(0x1b)}x`
      const file = path.join(name, 'pluvian.json')
      const at = (version: string): string => {
        const dir = project({ [file]: `{ "version": "${version}", ${REST} }` })
        fs.chmodSync(path.join(dir, file), 0o444)
        return path.join(dir, name)
      }
      const versions = ['9.0.0', ...(process.getuid?.() === 0 ? [] : ['2.5.8'])]
      for (const version of versions) {
        const r = updatePin(at(version), '2.7.0')
        const error = r.ok ? '' : r.error
        expect(error).toContain(String.raw`\x1bx`)
        expect(error).not.toContain(name)
      }
    },
  )

  it('changes nothing if both files are there', () => {
    const text = `{ "version": "2.5.8", ${REST} }`
    const second = path.join('.pluvian', 'pluvian.json')
    const dir = project({ 'pluvian.json': text, [second]: text })
    expect(updatePin(dir, '2.7.0').ok).toBe(false)
    expect([read(dir), read(dir, second)]).toEqual([text, text])
  })

  it.skipIf(process.platform === 'win32').each([
    ['the file', 'pluvian.json', 'other.json'],
    ['its folder', '.pluvian', '.'],
  ])('writes through no link, and names where it leads: %s', (_, link, to) => {
    const text = `{ "version": "2.5.8", ${REST} }`
    const beside = project({ 'other.json': text, 'pluvian.json': text })
    const dir = project({})
    fs.symlinkSync(path.join(beside, to), path.join(dir, link))
    const r = updatePin(dir, '2.7.0')
    const error = r.ok ? '' : r.error
    expect(error).toContain(fs.realpathSync(beside))
    expect(error).toContain('Edit "version" in that file')
    expect([read(beside), read(beside, 'other.json')]).toEqual([text, text])
  })

  it.skipIf(process.platform === 'win32')(
    'shows where a link leads as inert text',
    () => {
      const name = `${String.fromCodePoint(0x1b)}x.json`
      const dir = project({ [name]: `{ "version": "2.5.8", ${REST} }` })
      fs.symlinkSync(name, path.join(dir, 'pluvian.json'))
      const r = updatePin(dir, '2.7.0')
      const error = r.ok ? '' : r.error
      expect(error).toContain(String.raw`\x1bx.json`)
      expect(error).not.toContain(name)
    },
  )

  it.skipIf(process.platform === 'win32')(
    'takes a project that is reached by a link',
    () => {
      const dir = project({ 'pluvian.json': `{ "version": "2.5.8", ${REST} }` })
      const link = path.join(project({}), 'link')
      fs.symlinkSync(dir, link)
      expect(updatePin(link, '2.7.0').ok).toBe(true)
      expect(read(dir)).toContain('2.7.0')
    },
  )

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'says so if the file cannot be written',
    () => {
      const dir = project({ 'pluvian.json': `{ "version": "2.5.8", ${REST} }` })
      fs.chmodSync(path.join(dir, 'pluvian.json'), 0o444)
      const r = updatePin(dir, '2.7.0')
      expect(r.ok ? '' : r.error).toContain(`cannot write "${fileOf(dir)}"`)
    },
  )
})

describe('olderInPackageJson', () => {
  it.each([
    ['dependencies', '^2.5.8', '2.5.8'],
    ['devDependencies', '2.5.8', '2.5.8'],
    ['devDependencies', '^v2.5.8', '2.5.8'],
    ['devDependencies', '~2.7.0-rc.1', '2.7.0-rc.1'],
    ['devDependencies', '2.7.0', undefined],
    ['devDependencies', '^2.7.0', undefined],
    ['devDependencies', '12.7.0', undefined],
    ['devDependencies', '3.1.0', undefined],
    // It may well be the version that runs.
    ['devDependencies', '>=2.0.0', undefined],
    ['devDependencies', 'workspace:*', undefined],
    ['devDependencies', 'file:../cli', undefined],
    ['peerDependencies', '2.5.8', undefined],
  ])('%s with %s: %s', (group, range, older) => {
    const pkg = JSON.stringify({ [group]: { '@erkos/pluvian': range } })
    const dir = project({ 'package.json': pkg })
    expect(olderInPackageJson(dir, '2.7.0')).toBe(older)
  })

  it.each([['nothing'], ['[]'], ['null'], ['{"devDependencies":null}'], ['{']])(
    'finds none in a package.json with %s',
    (text) => {
      const files: Record<string, string> =
        text === 'nothing' ? {} : { 'package.json': text }
      expect(olderInPackageJson(project(files), '2.7.0')).toBeUndefined()
    },
  )

  it.skipIf(process.platform === 'win32')('reads only a file', () => {
    const dir = project({})
    fs.symlinkSync('/dev/zero', path.join(dir, 'package.json'))
    expect(olderInPackageJson(dir, '2.7.0')).toBeUndefined()
  })
})
