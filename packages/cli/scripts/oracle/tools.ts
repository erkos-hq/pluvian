/**
 * OpenTofu and the `tfcoremock` provider, pinned and checked by SHA-256 like
 * gitleaks in CI (DECISIONS 2026-12-07, "the gate criterion"). Used only to
 * label the corpus: never in per-PR CI, never shipped.
 *
 * Kept in ~/.cache/pluvian-oracle (or $PLUVIAN_ORACLE_CACHE), which must be
 * the user's alone. macOS and Linux only.
 */
import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

type Platform = 'darwin_arm64' | 'darwin_amd64' | 'linux_amd64' | 'linux_arm64'

interface Pin {
  readonly version: string
  readonly url: (p: string) => string
  readonly sha256: Record<string, string>
}

/** To move to another version, change it here and its four sums below. */
const TOFU = '1.13.11'
const TFCOREMOCK = '0.6.0'

/** From each release's SHA256SUMS (2026-12-14); GitHub's and HashiCorp's agree. */
export const PINS = {
  tofu: {
    version: TOFU,
    url: (p: string) =>
      `https://github.com/opentofu/opentofu/releases/download/v${TOFU}/tofu_${TOFU}_${p}.tar.gz`,
    sha256: {
      darwin_arm64:
        'c8ee182ccaef2385133724d5267143aa209908f959abfa90be327348f21d9c4e',
      darwin_amd64:
        'd0710fc9792e7a5ff5b4d5e04a60c509c0bcb36cb85dbcb7c762e63a8c64597b',
      linux_amd64:
        'a1a6709a90d0e83a8ad8108df9a1aeec7e9d33127670e5a4ccbe244125a79e44',
      linux_arm64:
        'f161e2190a1b1c743748bc73acb2a0d9f139e01334d10fbf5213ced0cf7484aa',
    },
  },
  tfcoremock: {
    version: TFCOREMOCK,
    url: (p: string) =>
      `https://releases.hashicorp.com/terraform-provider-tfcoremock/${TFCOREMOCK}/terraform-provider-tfcoremock_${TFCOREMOCK}_${p}.zip`,
    sha256: {
      darwin_arm64:
        'fc3cf4b7c66cdc832cd928576fdada5e53ce1791b7dfdc56c2b0b5b5c38491a4',
      darwin_amd64:
        '45d6b24a713126878773d1807ec8720f7d329570f39f850130d24707af5cb28a',
      linux_amd64:
        '2d9101ca5c92f80d385c4519c8ab956e472007ae2ff9589e595c52f8fffb1755',
      linux_arm64:
        '4b47667bf7228e831362002d9b2ead90348eb4d5b0f1dd7b4942347c343e27c9',
    },
  },
} as const satisfies Record<string, Pin>

/** The providers the corpus uses: each one is the mock under its name. */
export const PROVIDERS = ['aws', 'random', 'google', 'azurerm'] as const

export function platformOf(
  platform: string = process.platform,
  arch: string = process.arch,
): Platform {
  const name = `${platform}_${arch === 'x64' ? 'amd64' : arch}`
  if (!(name in PINS.tofu.sha256))
    throw new Error(`no pinned OpenTofu for ${name}`)
  return name as Platform
}

export const sha256Of = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex')

/**
 * The CLI configuration: every provider is the mock, from the cache, and no
 * other installation source, so a plan never reaches the network.
 */
export const cliConfig = (providersDir: string): string =>
  `provider_installation {
  dev_overrides {
${PROVIDERS.map((p) => `    "hashicorp/${p}" = ${JSON.stringify(path.join(providersDir, p))}`).join('\n')}
  }
}
`

export interface Tools {
  readonly tofu: string
  readonly cliConfig: string
  readonly versions: string
}

/**
 * Download one archive into a private folder. Its bytes are checked against
 * the pin before they are written: nothing unchecked is ever on disk.
 */
export async function fetchChecked(
  url: string,
  sha256: string,
  into: string,
): Promise<string> {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`download failed (${res.status}): ${url}`)
  const bytes = Buffer.from(await res.arrayBuffer())
  const got = sha256Of(bytes)
  if (got !== sha256)
    throw new Error(`SHA-256 mismatch for ${url}: ${got}, pinned ${sha256}`)
  const file = path.join(into, path.basename(new URL(url).pathname))
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
  return file
}

/** The cache folder: `$PLUVIAN_ORACLE_CACHE` if it names one. */
export const cacheDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.resolve(
    env.PLUVIAN_ORACLE_CACHE ||
      path.join(os.homedir(), '.cache', 'pluvian-oracle'),
  )

/** Make a folder, and those above it that are missing, for its owner alone. */
export function makePrivate(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  // The mode above is masked by the umask; this one is not.
  fs.chmodSync(dir, 0o700)
}

/**
 * Refuse a folder others can write to. The archives are checked when they are
 * downloaded, the programs unpacked from them are not checked again: anyone
 * who could write to the cache could run code as the user.
 */
export function checkPrivate(dir: string): void {
  const st = fs.statSync(dir)
  const uid = process.getuid?.()
  if ((st.mode & 0o022) !== 0 || (uid !== undefined && st.uid !== uid))
    throw new Error(
      `refusing the oracle cache ${dir}: others can write to it, or it is not yours`,
    )
}

/** The folder a download is under way in, if one is. */
let downloading: string | undefined

/**
 * Remove the folder of a download under way: a signal ends the process
 * without the download's `finally`, and the folder would stay in the cache.
 */
export function removeDownload(): void {
  if (downloading) fs.rmSync(downloading, { recursive: true, force: true })
  downloading = undefined
}

/** The pinned tools, downloaded and checked once per version. */
export async function ensureTools(cache: string = cacheDir()): Promise<Tools> {
  const p = platformOf()
  const home = path.join(
    cache,
    `tofu-${PINS.tofu.version}_tfcoremock-${PINS.tfcoremock.version}_${p}`,
  )
  const tofu = path.join(home, 'tofu')
  const providers = path.join(home, 'providers')
  const config = path.join(home, 'tofurc')
  if (!fs.existsSync(cache)) makePrivate(cache)
  checkPrivate(cache)
  if (fs.existsSync(home)) checkPrivate(home)
  if (!fs.existsSync(config)) {
    const work = fs.mkdtempSync(path.join(cache, 'download-'))
    downloading = work
    try {
      const tgz = await fetchChecked(
        PINS.tofu.url(p),
        PINS.tofu.sha256[p],
        work,
      )
      const zip = await fetchChecked(
        PINS.tfcoremock.url(p),
        PINS.tfcoremock.sha256[p],
        work,
      )
      // The install is made whole in the private download folder, its CLI
      // configuration last, then moved into place in one rename: nothing is
      // written to a path that was checked before, and the configuration
      // being there means the rest is.
      const mockDir = path.join(work, 'mock')
      const out = path.join(work, 'out')
      fs.mkdirSync(mockDir, { mode: 0o700 })
      makePrivate(out)
      execFileSync('/usr/bin/tar', ['-xzf', tgz, '-C', out, 'tofu'])
      execFileSync('/usr/bin/unzip', ['-q', '-o', zip, '-d', mockDir])
      const mock = fs
        .readdirSync(mockDir)
        .find((f) => f.startsWith('terraform-provider-tfcoremock'))
      if (!mock) throw new Error('no provider binary in the tfcoremock archive')
      for (const name of PROVIDERS) {
        const dir = path.join(out, 'providers', name)
        fs.mkdirSync(dir, { recursive: true, mode: 0o755 })
        const bin = path.join(dir, `terraform-provider-${name}`)
        fs.copyFileSync(path.join(mockDir, mock), bin)
        fs.chmodSync(bin, 0o755)
      }
      fs.writeFileSync(path.join(out, 'tofurc'), cliConfig(providers), {
        flag: 'wx',
        mode: 0o600,
      })
      // An install without its configuration was cut short: replace it.
      fs.rmSync(home, { recursive: true, force: true })
      fs.renameSync(out, home)
      checkPrivate(home)
    } finally {
      downloading = undefined
      fs.rmSync(work, { recursive: true, force: true })
    }
  }
  return {
    tofu,
    cliConfig: config,
    versions: `OpenTofu ${PINS.tofu.version}, tfcoremock ${PINS.tfcoremock.version}`,
  }
}
