import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PINS,
  cliConfig,
  platformOf,
  sha256Of,
  cacheDir,
  checkPrivate,
  ensureTools,
  fetchChecked,
  makePrivate,
  removeDownload,
} from '../../scripts/oracle/tools'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('platformOf', () => {
  it('names the release asset of this machine', () => {
    expect(platformOf('darwin', 'arm64')).toBe('darwin_arm64')
    expect(platformOf('linux', 'x64')).toBe('linux_amd64')
    expect(() => platformOf('win32', 'x64')).toThrow(/no pinned/)
  })
})

describe('PINS', () => {
  it('pins every platform of both tools by SHA-256', () => {
    for (const tool of [PINS.tofu, PINS.tfcoremock])
      for (const p of [
        'darwin_arm64',
        'darwin_amd64',
        'linux_amd64',
        'linux_arm64',
      ])
        expect((tool.sha256 as Record<string, string>)[p]).toMatch(
          /^[0-9a-f]{64}$/,
        )
  })

  it('downloads only over HTTPS from the projects themselves', () => {
    expect(PINS.tofu.url('darwin_arm64')).toBe(
      'https://github.com/opentofu/opentofu/releases/download/v1.13.11/tofu_1.13.11_darwin_arm64.tar.gz',
    )
    expect(PINS.tfcoremock.url('linux_amd64')).toBe(
      'https://releases.hashicorp.com/terraform-provider-tfcoremock/0.6.0/terraform-provider-tfcoremock_0.6.0_linux_amd64.zip',
    )
  })
})

const ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'

describe('sha256Of', () => {
  it('hashes bytes', () => {
    expect(sha256Of(Buffer.from('abc'))).toBe(ABC)
  })
})

// The bytes are checked before they are written: nothing unchecked is ever
// on disk, where tar or unzip would read it.
describe('fetchChecked', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  const serve = (body: string) =>
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(body)))
  const folder = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-cache-test-'))
    made.push(dir)
    return dir
  }

  it('writes an archive that matches its pin', async () => {
    serve('abc')
    const dir = folder()
    const file = await fetchChecked('https://example.com/a/t.zip', ABC, dir)
    expect(file).toBe(path.join(dir, 't.zip'))
    expect(fs.readFileSync(file, 'utf8')).toBe('abc')
  })

  it('writes nothing of one that does not', async () => {
    serve('abd')
    const dir = folder()
    await expect(
      fetchChecked('https://example.com/a/t.zip', ABC, dir),
    ).rejects.toThrow(/SHA-256 mismatch/)
    expect(fs.readdirSync(dir)).toEqual([])
  })
})

describe('cliConfig', () => {
  it('sends every provider the corpus uses to the mock, and installs nothing else', () => {
    const text = cliConfig('/c/providers')
    for (const p of ['aws', 'random', 'google', 'azurerm'])
      expect(text).toContain(`"hashicorp/${p}" = "/c/providers/${p}"`)
    expect(text).not.toMatch(/direct|network_mirror/)
  })
})

// The cache holds programs the oracle runs: only the user may write there.
describe('checkPrivate', () => {
  it('takes a folder only its owner can write to', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-cache-test-'))
    made.push(dir)
    fs.chmodSync(dir, 0o755)
    expect(() => checkPrivate(dir)).not.toThrow()
  })

  it.each([0o775, 0o757])(
    'refuses a folder others can write to (%o)',
    (mode) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-cache-test-'))
      made.push(dir)
      fs.chmodSync(dir, mode)
      expect(() => checkPrivate(dir)).toThrow(/others can write/)
    },
  )
})

// Under a umask of 002, common on Linux, a folder made with no mode is 775,
// and the next run would refuse its own cache.
describe('makePrivate', () => {
  it('makes a folder only its owner can write to, whatever the umask', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-cache-test-'))
    made.push(base)
    const was = process.umask(0o002)
    try {
      const dir = path.join(base, 'a', 'b')
      makePrivate(dir)
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
      expect(() => checkPrivate(dir)).not.toThrow()
    } finally {
      process.umask(was)
    }
  })
})

describe('cacheDir', () => {
  it('is under the home folder unless the variable names one', () => {
    expect(cacheDir({})).toBe(
      path.join(os.homedir(), '.cache', 'pluvian-oracle'),
    )
    expect(cacheDir({ PLUVIAN_ORACLE_CACHE: '/x/y' })).toBe('/x/y')
  })

  // tofu runs in the case's workspace: a relative path would be read from there.
  it('makes a relative folder absolute', () => {
    expect(cacheDir({ PLUVIAN_ORACLE_CACHE: 'c' })).toBe(path.resolve('c'))
  })

  // An empty variable would put the cache, and the programs, in the current folder.
  it('ignores an empty variable', () => {
    expect(cacheDir({ PLUVIAN_ORACLE_CACHE: '' })).toBe(
      path.join(os.homedir(), '.cache', 'pluvian-oracle'),
    )
  })
})

// A signal ends the process without the download's own `finally`: the
// handler removes the folder it was downloading into.
describe('removeDownload', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does nothing when nothing is being downloaded', () => {
    expect(() => removeDownload()).not.toThrow()
  })

  it('removes the folder of a download under way', async () => {
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-cache-test-'))
    made.push(cache)
    let fail: (e: Error) => void = () => undefined
    vi.stubGlobal('fetch', () => new Promise((_, reject) => (fail = reject)))
    const downloads = () =>
      fs.readdirSync(cache).filter((f) => f.startsWith('download-'))
    const running = ensureTools(cache)
    await new Promise((r) => setImmediate(r))
    expect(downloads()).toHaveLength(1)
    removeDownload()
    expect(downloads()).toHaveLength(0)
    fail(new Error('stopped'))
    await expect(running).rejects.toThrow('stopped')
  })
})
