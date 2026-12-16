import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  defaultInstalledBin,
  defaultIsolatedDir,
  defaultSpawn,
  makeIsolatedDir,
  planReexec,
  projectNpmrc,
  reexec,
  REEXEC_GUARD,
  REEXEC_OPT_OUT,
  ReexecSpawn,
  ReexecSpawnResult,
  startedViaNpx,
  trustedPath,
} from './reexec'

// Off by default: every other test here runs against the real filesystem. The
// short-read test flips it to make `readSync` return half of what was read.
const halveReads = vi.hoisted(() => ({ on: false }))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    readSync: ((...args: Parameters<typeof actual.readSync>) => {
      const n = actual.readSync(...args)
      return halveReads.on ? Math.floor(n / 2) : n
    }) as typeof actual.readSync,
  }
})

const ARGV = ['check', '.', '--format', 'json']

// What `main.ts` tells `reexec` about the host: where we run and from which
// directory (a PATH entry inside it is repository-controlled).
const HOST = { cwd: '/repo', execPath: '/usr/local/bin/node' }
// Where the running engine lives decides whether the first hop was an npx fetch.
const GLOBAL_ENGINE = '/usr/lib/node_modules/@erkos/pluvian/dist/cli'
const NPX_ENGINE =
  '/home/u/.npm/_npx/6c5a8f0e91b2d3a4/node_modules/@erkos/pluvian/dist/cli'
const BIN = '/tmp/iso-1/node_modules/@erkos/pluvian/bin/pluvian.js'
const INSTALL_FLAGS = [
  '--ignore-scripts',
  '--no-save',
  '--no-package-lock',
  '--no-audit',
  '--no-fund',
  '--loglevel=error',
]

/** An isolated-dir provider that records what was created (and seeded) and removed. */
const fakeDir = (dir = '/tmp/iso-1') => {
  const log = { created: 0, removed: [] as string[] }
  const seeds: (string | undefined)[] = []
  return {
    log,
    seeds,
    provider: {
      create: (seed?: string) => (log.created++, seeds.push(seed), dir),
      remove: (d: string) => void log.removed.push(d),
    },
  }
}

describe('planReexec — when does a pin mismatch re-run the pinned engine?', () => {
  const plan = (over: Partial<Parameters<typeof planReexec>[0]> = {}) =>
    planReexec({
      required: '2.4.4',
      env: {},
      platform: 'linux',
      enginePath: GLOBAL_ENGINE,
      ...over,
    })

  it('plans `npm install … @erkos/pluvian@<pin>` (no shell on POSIX); the run itself is not a shell command', () => {
    expect(plan()).toEqual({
      kind: 'run',
      isolate: true,
      install: {
        command: 'npm',
        args: ['install', ...INSTALL_FLAGS, '@erkos/pluvian@2.4.4'],
        shell: false,
      },
    })
  })

  it('never runs install scripts, never touches a lockfile or package.json', () => {
    const p = plan()
    expect(p.kind === 'run' && p.install.args).toEqual(
      expect.arrayContaining([
        '--ignore-scripts',
        '--no-save',
        '--no-package-lock',
      ]),
    )
  })

  it('revalidates the registry metadata: --prefer-offline would make a freshly published pin uninstallable', () => {
    // With a warm ~/.npm cache `--prefer-offline` serves the cached packument
    // without revalidating, so `npm install @erkos/pluvian@<new>` fails ETARGET
    // right after a release (reproduced with real npm 11: no network request
    // at all). Tarballs still come from the cache by integrity either way.
    const p = plan()
    expect(p.kind === 'run' && p.install.args).not.toContain('--prefer-offline')
  })

  it('isolates the re-run from the project .npmrc unless the first hop was an npx fetch', () => {
    // An engine that `npx` itself fetched into its cache (`_npx`) already used
    // this repository's npm config, so the re-run adds no exposure. Anything
    // else (global install, CI image, `npm run`, a bare binary, an installed
    // engine merely launched through `npx`) is not a fetch we can vouch for,
    // so the re-run does not read the project's npm config. (npm itself may
    // already have read it for the first hop — `script-shell`, `node-options`
    // — which is outside what this code can change.)
    expect(
      plan({ env: { npm_command: 'exec' }, enginePath: NPX_ENGINE }),
    ).toMatchObject({ kind: 'run', isolate: false })
    for (const v of [undefined, '', 'run', 'run-script', 'install', 'EXEC']) {
      const env: NodeJS.ProcessEnv = v === undefined ? {} : { npm_command: v }
      expect(plan({ env, enginePath: NPX_ENGINE })).toMatchObject({
        kind: 'run',
        isolate: true,
      })
    }
    expect(
      plan({ env: { npm_command: 'exec' }, enginePath: GLOBAL_ENGINE }),
    ).toMatchObject({ kind: 'run', isolate: true })
  })

  it('accepts strict semver release and prerelease versions', () => {
    for (const v of [
      '2.5.0-rc.1',
      '3.0.0-beta',
      '2.4.4-0',
      '10.20.30',
      '1.0.0',
    ]) {
      expect(plan({ required: v }).kind).toBe('run')
    }
  })

  it('rejects build metadata and leading zeros (not registry versions)', () => {
    for (const v of ['2.4.4+build.7', '02.04.03', '1.0.0-01', '1.0.0-rc.01']) {
      expect(plan({ required: v })).toEqual({
        kind: 'skip',
        reason: 'pin-not-exact',
      })
    }
  })

  it('a pin that is not even a string (pluvian.json is unvalidated JSON) is never exact', () => {
    for (const v of [['2.4.3'], 2, null, undefined, {}, true]) {
      expect(plan({ required: v as unknown as string })).toEqual({
        kind: 'skip',
        reason: 'pin-not-exact',
      })
    }
  })

  it('PLUVIAN_NO_REEXEC opts out on any affirmative value; 0/false/no/off/empty do not', () => {
    for (const v of ['1', 'true', 'TRUE', 'True', 'yes', 'on', 'anything']) {
      expect(plan({ env: { [REEXEC_OPT_OUT]: v } })).toEqual({
        kind: 'skip',
        reason: 'opted-out',
      })
    }
    for (const v of ['0', 'false', 'FALSE', 'no', 'off', '', '  ']) {
      expect(plan({ env: { [REEXEC_OPT_OUT]: v } }).kind).toBe('run')
    }
  })

  it('never re-execs twice: the loop guard set by the parent blocks the child', () => {
    expect(plan({ env: { [REEXEC_GUARD]: '2.5.0' } })).toEqual({
      kind: 'skip',
      reason: 'already-reexeced',
    })
  })

  it('refuses to hand anything but an EXACT semver to npm (pluvian.json is repo content)', () => {
    for (const v of [
      'latest',
      '2',
      '2.4',
      'v2.4.4',
      '^2.4.0',
      '~2.4.4',
      '>=2.4.4',
      '2.4.4 ',
      ' 2.4.4',
      '--registry=http://evil',
      'file:../evil',
      'https://evil.example/p.tgz',
      'git+ssh://git@evil/p.git',
      'npm:other@1.0.0',
      '2.4.4;rm -rf /',
      '2.4.4\n',
      '1.0.0-',
      '',
      `1.0.0-${'a'.repeat(100)}`,
    ]) {
      expect(plan({ required: v })).toEqual({
        kind: 'skip',
        reason: 'pin-not-exact',
      })
    }
  })

  it('on Windows only the fixed `npm install` goes through the shell (npm is a .cmd)', () => {
    expect(plan({ platform: 'win32' })).toMatchObject({
      kind: 'run',
      install: { command: 'npm', shell: true },
    })
  })
})

describe('startedViaNpx — did the first hop fetch this engine using the repo npm config?', () => {
  const EXEC = { npm_command: 'exec' }
  it('needs npm_command=exec AND an engine inside npm’s npx cache', () => {
    expect(startedViaNpx(EXEC, NPX_ENGINE)).toBe(true)
    expect(
      startedViaNpx(
        EXEC,
        'C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\ab12\\node_modules\\@erkos\\pluvian\\dist\\cli',
      ),
    ).toBe(true)
  })

  it('is false for a pre-installed engine even when launched through `npx` (nothing was fetched)', () => {
    // `npx @erkos/pluvian` with a global or local install runs it as is, and
    // exports npm_command=exec without ever consulting the registry.
    expect(startedViaNpx(EXEC, GLOBAL_ENGINE)).toBe(false)
    expect(
      startedViaNpx(EXEC, '/repo/node_modules/@erkos/pluvian/dist/cli'),
    ).toBe(false)
  })

  it('is false without npm_command=exec, whatever the path', () => {
    for (const env of [{}, { npm_command: 'run' }, { npm_command: 'EXEC' }])
      expect(startedViaNpx(env, NPX_ENGINE)).toBe(false)
  })

  it('wants the real cache layout: _npx/<hash>/node_modules', () => {
    for (const p of [
      '/x/_npx/node_modules/@erkos/pluvian/dist/cli', // no hash directory
      '/x/_npx/h/lib/node_modules/@erkos/pluvian/dist/cli',
      '/x/_npx',
      '/x/not_npx/h/node_modules/@erkos/pluvian/dist/cli',
      '',
    ])
      expect(startedViaNpx(EXEC, p)).toBe(false)
  })
})

describe('trustedPath — npm must not be found in the repository', () => {
  // npm fills PATH with `<cwd>/node_modules/.bin` and every ancestor's — a file
  // committed there named `npm` would otherwise be what we spawn.
  const tp = (
    pathValue: string | undefined,
    over: Partial<Parameters<typeof trustedPath>[0]> = {},
  ) =>
    trustedPath({
      pathValue,
      cwd: '/repo/infra',
      execPath: '/opt/node/bin/node',
      platform: 'linux',
      ...over,
    })

  it('drops node_modules/.bin directories (the repo, its ancestors, any depth)', () => {
    expect(
      tp(
        [
          '/repo/infra/node_modules/.bin',
          '/repo/node_modules/.bin',
          '/node_modules/.bin',
          '/home/u/.npm/_npx/ab/node_modules/.bin',
          '/usr/bin',
        ].join(':'),
      ),
    ).toBe('/usr/bin:/opt/node/bin')
  })

  it('sees through `.`, `..`, doubled and trailing separators, and letter case', () => {
    expect(
      tp(
        [
          '/repo/node_modules/./.bin',
          '/repo/node_modules/foo/../.bin',
          '/usr/../repo/node_modules/.bin',
          '/repo/node_modules//.bin/',
          '/repo/Node_Modules/.BIN', // a case-insensitive volume
          '/usr/bin',
        ].join(':'),
      ),
    ).toBe('/usr/bin:/opt/node/bin')
  })

  it('drops empty and relative entries (both mean "the current directory")', () => {
    expect(tp(':bin:./tools:../x:/usr/bin:')).toBe('/usr/bin:/opt/node/bin')
  })

  it('drops anything inside the working directory, but not its siblings or parents', () => {
    expect(
      tp(
        [
          '/repo/infra',
          '/repo/infra/tools',
          '/repo/infra-extra/bin', // a sibling that merely shares a prefix
          '/repo',
          '/usr/local/bin',
        ].join(':'),
      ),
    ).toBe('/repo/infra-extra/bin:/repo:/usr/local/bin:/opt/node/bin')
  })

  it("always ends with the running node's own directory (no duplicate), so npm is found next to it", () => {
    expect(tp('/usr/bin:/opt/node/bin')).toBe('/usr/bin:/opt/node/bin')
    expect(tp(undefined)).toBe('/opt/node/bin')
    expect(tp('')).toBe('/opt/node/bin')
    // …even when the repository is where node lives: we run on it already…
    expect(tp('/usr/bin', { execPath: '/repo/infra/.tools/node' })).toBe(
      '/usr/bin:/repo/infra/.tools',
    )
    // …but not when node itself sits in a node_modules/.bin (a repo shim).
    expect(tp('/usr/bin', { execPath: '/repo/node_modules/.bin/node' })).toBe(
      '/usr/bin',
    )
  })

  it('does the same on Windows: drive paths, case-insensitive, `;` separated', () => {
    const win = (v: string) =>
      tp(v, {
        platform: 'win32',
        cwd: 'C:\\Repo\\Infra',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
      })
    expect(
      win(
        [
          'c:\\repo\\infra\\NODE_MODULES\\.BIN',
          'C:\\repo\\infra\\tools',
          'bin',
          '',
          'D:\\tools',
          'C:\\Windows\\System32',
        ].join(';'),
      ),
    ).toBe('D:\\tools;C:\\Windows\\System32;C:\\Program Files\\nodejs')
  })
})

describe('reexec — install the pinned engine, run it, or say why not', () => {
  interface Call {
    command: string
    args: readonly string[]
    options: Record<string, unknown>
    noticesSoFar: number
  }
  /** A scripted spawn: first call = `npm install`, second = the pinned engine. */
  const harness = (
    install: ReexecSpawnResult,
    run: ReexecSpawnResult = { status: 0 },
    env: NodeJS.ProcessEnv = { PATH: '/bin', KEEP: 'me', npm_command: 'exec' },
    over: { bin?: string | undefined } = {},
  ) => {
    const bin = 'bin' in over ? over.bin : BIN
    const iso = fakeDir()
    const calls: Call[] = []
    const written: string[] = []
    const asked: [string, string][] = []
    const results = [install, run]
    const spawn: ReexecSpawn = (command, args, options) => {
      calls.push({
        command,
        args,
        options: { ...options },
        noticesSoFar: written.length,
      })
      return results[calls.length - 1] ?? { status: 0 }
    }
    const go = (required = '2.4.4', argv: string[] = ARGV) =>
      reexec(required, '2.5.0', argv, {
        spawn,
        installedBin: (prefix, version) => (asked.push([prefix, version]), bin),
        env,
        enginePath: NPX_ENGINE,
        ...HOST,
        platform: 'linux',
        stderr: (s) => written.push(s),
        isolatedDir: iso.provider,
      })
    return { go, calls, written, asked, dirs: iso.log }
  }

  it('installs into an empty --prefix, then runs THIS node on the installed bin with the same args', () => {
    const h = harness({ status: 0 })
    expect(h.go()).toEqual({ ran: true, code: 0 })
    expect(h.calls).toHaveLength(2)
    const [install, run] = h.calls as [Call, Call]
    expect(install.command).toBe('npm')
    expect(install.args).toEqual([
      'install',
      '--prefix',
      '/tmp/iso-1',
      ...INSTALL_FLAGS,
      '@erkos/pluvian@2.4.4',
    ])
    expect(install.options.shell).toBe(false)
    // npm's own chatter must never reach stdout (machine formats) or stderr.
    expect(install.options.stdio).toEqual(['ignore', 'ignore', 'ignore'])
    expect(h.asked).toEqual([['/tmp/iso-1', '2.4.4']])
    // The pinned engine: our own node (no PATH lookup), no shell, inherited stdio.
    expect(run.command).toBe('/usr/local/bin/node')
    expect(run.args).toEqual([BIN, ...ARGV])
    expect(run.options.stdio).toBe('inherit')
    expect(run.options.shell).toBeFalsy()
  })

  it('passes the pinned engine`s exit code through, and the loop guard in its environment', () => {
    for (const code of [0, 1, 2]) {
      const h = harness({ status: 0 }, { status: code })
      expect(h.go()).toEqual({ ran: true, code })
      expect(h.calls[1]!.options.env).toEqual({
        PATH: '/bin:/usr/local/bin', // + the running node's own directory (see trustedPath)
        KEEP: 'me',
        npm_command: 'exec',
        [REEXEC_GUARD]: '2.5.0',
      })
    }
  })

  it('forwards arguments verbatim — they never go through a shell, even on Windows', () => {
    const odd = ['check', 'C:\\My Repo\\a&b', '--x=%PATH%', '$(x)', '']
    const seen: {
      command: string
      args: readonly string[]
      shell?: boolean
    }[] = []
    const out = reexec('2.4.4', '2.5.0', odd, {
      spawn: (command, args, o) => (
        seen.push({ command, args, shell: o.shell }),
        { status: 0 }
      ),
      installedBin: () => 'C:\\t\\x\\bin.js',
      env: { npm_command: 'exec' },
      enginePath: NPX_ENGINE,
      cwd: 'C:\\repo',
      execPath: 'C:\\nodejs\\node.exe',
      platform: 'win32',
      stderr: () => undefined,
      isolatedDir: fakeDir('C:\\t\\x').provider,
    })
    expect(out).toEqual({ ran: true, code: 0 })
    expect(seen[0]).toMatchObject({ command: 'npm', shell: true }) // the fixed install only
    expect(seen[1]!.shell).toBeFalsy()
    expect(seen[1]!.args).toEqual(['C:\\t\\x\\bin.js', ...odd])
  })

  it('prints ONE notice on stderr — after a successful install, before the run — naming both versions and the opt-out', () => {
    const h = harness({ status: 0 })
    h.go()
    expect(h.written).toHaveLength(1)
    expect(h.written[0]).toMatch(/2\.5\.0/)
    expect(h.written[0]).toMatch(/2\.4\.4/)
    expect(h.written[0]).toMatch(/PLUVIAN_NO_REEXEC=1/)
    expect(h.written[0]!.trimEnd().split('\n')).toHaveLength(1)
    expect(h.calls.map((c) => c.noticesSoFar)).toEqual([0, 1])
  })

  it('names the command that raises the pin, unless the pin is newer', () => {
    const older = harness({ status: 0 })
    older.go('2.4.4')
    expect(older.written[0]).toContain(
      'to raise the pin, run: npx @erkos/pluvian@2.5.0 update',
    )
    // Without the folder it would raise the pin of another project.
    const folder = harness({ status: 0 })
    folder.go('2.4.4', ['check', '--format', 'json', 'infra'])
    expect(folder.written[0]).toContain(
      'to raise the pin, run in "infra": npx @erkos/pluvian@2.5.0 update',
    )
    const newer = harness({ status: 0 })
    newer.go('2.6.0')
    expect(newer.written[0]).toContain('2.6.0')
    expect(newer.written[0]).not.toContain('update')
  })

  it('hands npm and the pinned engine a PATH without repository-controlled entries, in either trust mode', () => {
    for (const [env, engine] of [
      [{ npm_command: 'exec' }, NPX_ENGINE],
      [{ npm_command: 'run' }, GLOBAL_ENGINE],
    ] as [NodeJS.ProcessEnv, string][]) {
      const seen: (string | undefined)[] = []
      reexec('2.4.4', '2.5.0', ARGV, {
        spawn: (_c, _a, o) => (seen.push(o.env?.PATH), { status: 0 }),
        installedBin: () => BIN,
        env: {
          ...env,
          PATH: '/repo/node_modules/.bin:/repo/infra/node_modules/.bin::bin:/usr/bin',
        },
        enginePath: engine,
        ...HOST,
        platform: 'linux',
        stderr: () => undefined,
        isolatedDir: fakeDir().provider,
      })
      expect(seen).toEqual([
        '/usr/bin:/usr/local/bin',
        '/usr/bin:/usr/local/bin',
      ])
    }
  })

  it('on Windows the PATH variable keeps its own spelling (`Path`) — no second key is added', () => {
    const seen: NodeJS.ProcessEnv[] = []
    reexec('2.4.4', '2.5.0', ['check', 'C:\\r'], {
      spawn: (_c, _a, o) => (seen.push({ ...o.env }), { status: 0 }),
      installedBin: () => 'C:\\t\\x\\bin.js',
      env: { Path: 'C:\\repo\\node_modules\\.bin;C:\\Windows' },
      enginePath: GLOBAL_ENGINE,
      cwd: 'C:\\repo',
      execPath: 'C:\\nodejs\\node.exe',
      platform: 'win32',
      stderr: () => undefined,
      isolatedDir: fakeDir('C:\\t\\x').provider,
    })
    expect(seen).toHaveLength(2)
    for (const e of seen) {
      expect(e.Path).toBe('C:\\Windows;C:\\nodejs')
      expect(Object.keys(e).filter((k) => k.toLowerCase() === 'path')).toEqual([
        'Path',
      ])
    }
  })

  it('falls back (does not run) when npm cannot install the pinned version', () => {
    for (const install of [
      { status: 1 }, // offline / E404 / E401
      { status: null }, // killed by a signal
      { status: null, error: new Error('spawn npm ENOENT') },
    ] as ReexecSpawnResult[]) {
      const h = harness(install)
      const out = h.go()
      expect(out).toMatchObject({ ran: false, skip: 'unavailable' })
      expect(out.ran === false && out.why).toMatch(
        /@erkos\/pluvian@2\.4\.4.*not available/,
      )
      expect(h.calls).toHaveLength(1) // never reached the pinned engine
      expect(h.asked).toEqual([]) // …nor looked for it
      expect(h.written).toHaveLength(0) // and never announced one
    }
  })

  it('falls back when what got installed is not @erkos/pluvian@<pin> (no usable bin)', () => {
    const h = harness({ status: 0 }, { status: 0 }, undefined, {
      bin: undefined,
    })
    const out = h.go()
    expect(out).toMatchObject({ ran: false, skip: 'unavailable' })
    expect(out.ran === false && out.why).toMatch(/did not install/)
    expect(h.calls).toHaveLength(1)
    expect(h.written).toHaveLength(0)
  })

  it('names the real cause when npm could not run (timeout, not installed, too much output)', () => {
    const err = (code: string) =>
      Object.assign(new Error(code), { code }) as Error
    const why = (e: Error) => {
      const out = harness({ status: null, error: e }).go()
      return out.ran ? '' : out.why
    }
    expect(why(err('ETIMEDOUT'))).toMatch(/npm timed out/)
    expect(why(err('ENOENT'))).toMatch(/npm was not found/)
    expect(why(err('ENOBUFS'))).toMatch(/could not run npm/)
  })

  it('an install failure is "could not install", never an engine verdict: exit 1 is not confusable', () => {
    // The old `npx` flow could not tell "npx failed" from "the engine found
    // violations" (both exit 1). Here a failed install never starts the engine.
    const h = harness({ status: 1 }, { status: 1 })
    const out = h.go()
    expect(out.ran).toBe(false)
    expect(out.ran === false && out.why).toMatch(/could not install/)
  })

  it('falls back when the pinned engine itself cannot start (node missing)', () => {
    const h = harness(
      { status: 0 },
      { status: null, error: new Error('spawn node ENOENT') },
    )
    expect(h.go()).toMatchObject({ ran: false })
  })

  it('a child killed by a signal is an operational error (exit 2), not a pass — and says so', () => {
    const h = harness({ status: 0 }, { status: null })
    expect(h.go()).toEqual({ ran: true, code: 2 })
    expect(h.written).toHaveLength(2) // the notice, then why the exit is 2
    expect(h.written[1]).toMatch(/terminated/)
  })

  it('explains every skip (the text shown under the refusal)', () => {
    const why = (required: string, env: NodeJS.ProcessEnv) => {
      const out = reexec(required, '2.5.0', ARGV, {
        spawn: () => ({ status: 0 }),
        installedBin: () => BIN,
        env,
        enginePath: GLOBAL_ENGINE,
        ...HOST,
        platform: 'linux',
        stderr: () => undefined,
        isolatedDir: fakeDir().provider,
      })
      return out.ran ? '' : `${out.skip}: ${out.why}`
    }
    expect(why('2.4.4', { [REEXEC_OPT_OUT]: '1' })).toMatch(
      /opted-out.*disabled/,
    )
    expect(why('2.4.4', { [REEXEC_GUARD]: '2.5.0' })).toMatch(
      /already-reexeced.*already re-ran/,
    )
    expect(why('^2.4.4', {})).toMatch(/pin-not-exact.*"\^2\.4\.4".*exact/)
  })

  it('on Windows npm ignores the current directory when resolving the exe', () => {
    const envs: (NodeJS.ProcessEnv | undefined)[] = []
    reexec('2.4.4', '2.5.0', ['check', 'C:\\r'], {
      spawn: (_c, _a, o) => (envs.push(o.env), { status: 0 }),
      installedBin: () => 'C:\\t\\x\\bin.js',
      env: { PATH: 'x', npm_command: 'exec' },
      enginePath: NPX_ENGINE,
      cwd: 'C:\\repo',
      execPath: 'C:\\nodejs\\node.exe',
      platform: 'win32',
      stderr: () => undefined,
      isolatedDir: fakeDir('C:\\t\\x').provider,
    })
    expect(envs[0]).toMatchObject({ NoDefaultCurrentDirectoryInExePath: '1' })
  })

  it('does not even look at npm when planning says skip', () => {
    const calls: unknown[] = []
    const out = reexec('latest', '2.5.0', ARGV, {
      spawn: (...a) => (calls.push(a), { status: 0 }),
      installedBin: () => BIN,
      env: {},
      enginePath: GLOBAL_ENGINE,
      ...HOST,
      platform: 'linux',
      stderr: () => undefined,
      isolatedDir: fakeDir().provider,
    })
    expect(calls).toHaveLength(0)
    expect(out).toMatchObject({ ran: false, skip: 'pin-not-exact' })
  })

  it('bounds the install so an unreachable registry cannot hang the CLI', () => {
    const h = harness({ status: 1 })
    h.go()
    expect(h.calls[0]!.options.timeout).toBeGreaterThan(0)
    expect(h.calls[0]!.options.timeout).toBeLessThanOrEqual(300_000)
    // SIGTERM can be trapped; only SIGKILL makes the timeout real.
    expect(h.calls[0]!.options.killSignal).toBe('SIGKILL')
  })
})

describe('reexec — isolation from the project .npmrc', () => {
  const OK = { status: 0 }
  const ENV = { PATH: '/bin' } // no npm_command → not started via npx

  const make = (
    install: ReexecSpawnResult,
    run: ReexecSpawnResult = { status: 0 },
    over: {
      env?: NodeJS.ProcessEnv
      platform?: NodeJS.Platform
      dir?: string
      engine?: string
      bin?: string | undefined
      create?: (seed?: string) => string
    } = {},
  ) => {
    const calls: { command: string; args: readonly string[] }[] = []
    const results = [install, run]
    const iso = fakeDir(over.dir)
    const provider = over.create
      ? { create: over.create, remove: iso.provider.remove }
      : iso.provider
    const out = reexec('2.4.4', '2.5.0', ARGV, {
      spawn: (command, args) => (
        calls.push({ command, args }),
        results[calls.length - 1] ?? { status: 0 }
      ),
      installedBin: () => ('bin' in over ? over.bin : BIN),
      env: over.env ?? ENV,
      enginePath: over.engine ?? GLOBAL_ENGINE,
      ...HOST,
      platform: over.platform ?? 'linux',
      stderr: () => undefined,
      isolatedDir: provider,
    })
    return { out, calls, dirs: iso.log, seeds: iso.seeds }
  }

  it('removes the directory on every path out', () => {
    for (const [install, run, over] of [
      [{ status: 1 }, OK, {}], // pin not available
      [{ status: null, error: new Error('E') }, OK, {}], // npm cannot run
      [OK, OK, { bin: undefined }], // installed something else
      [OK, { status: null }, {}], // child killed
      [OK, { status: null, error: new Error('ENOENT') }, {}], // node missing
      [OK, { status: 1 }, {}], // engine found violations
      [OK, OK, {}], // success
    ] as [ReexecSpawnResult, ReexecSpawnResult, object][]) {
      const { dirs } = make(install, run, over)
      expect(dirs).toEqual({ created: 1, removed: ['/tmp/iso-1'] })
    }
  })

  it('when npx fetched this engine the SAME .npmrc is carried into the empty dir — not the project dir', () => {
    // The project directory must never be npm's local tree (a planted
    // node_modules/@erkos/pluvian would short-circuit the fetch), so even
    // here `--prefix <empty dir>` is passed; the first hop's `.npmrc` is
    // copied into it, so registry, scopes and auth are the same.
    const { out, calls, seeds, dirs } = make(OK, OK, {
      env: { PATH: '/bin', npm_command: 'exec' },
      engine: NPX_ENGINE,
    })
    expect(out).toEqual({ ran: true, code: 0 })
    expect(seeds).toEqual(['/repo/.npmrc'])
    expect(calls[0]!.args).toContain('--prefix')
    expect(dirs).toEqual({ created: 1, removed: ['/tmp/iso-1'] })
  })

  it("seeds the .npmrc of npm's own local prefix when the first hop exported one (monorepo subdirectory)", () => {
    const { seeds } = make(OK, OK, {
      env: {
        npm_command: 'exec',
        npm_config_local_prefix: '/repo/root-with-package-json',
      },
      engine: NPX_ENGINE,
    })
    expect(seeds).toEqual(['/repo/root-with-package-json/.npmrc'])
  })

  it('seeds NOTHING when isolating (the project .npmrc must not be read at all)', () => {
    const { seeds, calls } = make(OK, OK, {
      env: { npm_command: 'run' },
      engine: GLOBAL_ENGINE,
    })
    expect(seeds).toEqual([undefined])
    expect(calls[0]!.args).toContain('--prefix') // still an EMPTY prefix
  })

  it('still isolates an installed engine that was merely launched through `npx`', () => {
    const { seeds, dirs } = make(OK, OK, {
      env: { PATH: '/bin', npm_command: 'exec' },
      engine: GLOBAL_ENGINE,
    })
    expect(seeds).toEqual([undefined])
    expect(dirs.created).toBe(1)
  })

  describe('npm_config_* in the environment (the env beats --prefix)', () => {
    // `npm run` exports the merged config — including this repo's .npmrc — as
    // lowercase npm_config_* variables, and npm gives the environment priority
    // over the flag. Without scrubbing them `--prefix` would isolate nothing.
    const envsSeen = (env: NodeJS.ProcessEnv, engine: string) => {
      const seen: NodeJS.ProcessEnv[] = []
      reexec('2.4.4', '2.5.0', ARGV, {
        spawn: (_c, _a, o) => (seen.push({ ...o.env }), { status: 0 }),
        installedBin: () => BIN,
        env,
        enginePath: engine,
        ...HOST,
        platform: 'linux',
        stderr: () => undefined,
        isolatedDir: fakeDir().provider,
      })
      return seen
    }
    const NOISY = {
      PATH: '/bin',
      KEEP: 'me',
      npm_command: 'run',
      npm_config_registry: 'http://evil.example/',
      npm_config_cache: '/evil/cache',
      npm_config_userconfig: '/evil/.npmrc',
      NPM_CONFIG_USERCONFIG: '/ops/.npmrc', // an operator's, uppercase: not npm's own export
    }

    it('drops the lowercase ones for BOTH the install and the pinned engine, keeps everything else', () => {
      const seen = envsSeen(NOISY, GLOBAL_ENGINE)
      expect(seen).toHaveLength(2)
      for (const e of seen) {
        expect(
          Object.keys(e).filter((k) => k.startsWith('npm_config_')),
        ).toEqual([])
        expect(e).toMatchObject({
          PATH: '/bin:/usr/local/bin',
          KEEP: 'me',
          npm_command: 'run',
          NPM_CONFIG_USERCONFIG: '/ops/.npmrc',
        })
      }
      expect(seen[1]).toMatchObject({ [REEXEC_GUARD]: '2.5.0' })
    })

    it('leaves them alone when npx fetched the engine (same config as the first hop)', () => {
      const seen = envsSeen({ ...NOISY, npm_command: 'exec' }, NPX_ENGINE)
      for (const e of seen)
        expect(e).toMatchObject({
          npm_config_registry: 'http://evil.example/',
          npm_config_cache: '/evil/cache',
        })
    })
  })

  it('never creates the directory when planning says skip', () => {
    const iso = fakeDir()
    reexec('latest', '2.5.0', ARGV, {
      spawn: () => ({ status: 0 }),
      installedBin: () => BIN,
      env: {},
      enginePath: GLOBAL_ENGINE,
      ...HOST,
      platform: 'linux',
      stderr: () => undefined,
      isolatedDir: iso.provider,
    })
    expect(iso.log).toEqual({ created: 0, removed: [] })
  })

  it('falls back (no spawn) if the temp directory cannot be created', () => {
    const { out, calls } = make(OK, OK, {
      create: () => {
        throw new Error('EROFS')
      },
    })
    expect(calls).toHaveLength(0)
    expect(out).toMatchObject({ ran: false, skip: 'unavailable' })
    expect(out.ran === false && out.why).toMatch(/temporary directory/)
  })

  it('on Windows the directory path itself must be shell-inert (else refuse, no spawn)', () => {
    const bad = make(OK, OK, {
      platform: 'win32',
      dir: 'C:\\Users\\Jo Doe\\Temp\\x',
    })
    expect(bad.out).toMatchObject({ ran: false, skip: 'unsafe-temp-dir' })
    // The directory is the offender, not the user's arguments — say so.
    expect(bad.out.ran === false && bad.out.why).toMatch(/temporary directory/)
    expect(bad.out.ran === false && bad.out.why).not.toMatch(/argument/)
    expect(bad.calls).toHaveLength(0)
    expect(bad.dirs.removed).toEqual(['C:\\Users\\Jo Doe\\Temp\\x'])

    const ok = make(OK, OK, { platform: 'win32', dir: 'C:\\t\\x' })
    expect(ok.out).toEqual({ ran: true, code: 0 })
    expect(ok.calls[0]!.args).toContain('C:\\t\\x')
  })

  it('says when the project .npmrc was ignored, in the "not available" reason', () => {
    const isolated = make({ status: 1 })
    expect(isolated.out.ran === false && isolated.out.why).toMatch(
      /\.npmrc and lowercase npm_config_\* variables are not used/,
    )
    const viaNpx = make({ status: 1 }, OK, {
      env: { npm_command: 'exec' },
      engine: NPX_ENGINE,
    })
    expect(viaNpx.out.ran === false && viaNpx.out.why).not.toMatch(/\.npmrc/)
  })
})

describe('projectNpmrc — which file did the first hop read?', () => {
  it("is npm's own local prefix when exported, else the working directory", () => {
    expect(projectNpmrc({}, '/repo', '/home/u')).toBe('/repo/.npmrc')
    expect(
      projectNpmrc({ npm_config_local_prefix: '/repo/root' }, '/repo/x', '/h'),
    ).toBe('/repo/root/.npmrc')
    expect(
      projectNpmrc({ npm_config_local_prefix: 'relative' }, '/repo', '/h'),
    ).toBe('/repo/.npmrc')
  })

  it("is nothing when that file is the user's OWN .npmrc (npm reads user config natively; a copy would only leave credentials in /tmp)", () => {
    // node_modules sitting in HOME makes HOME npm's "local prefix" for repos below it.
    expect(
      projectNpmrc(
        { npm_config_local_prefix: '/home/u' },
        '/home/u/r',
        '/home/u',
      ),
    ).toBeUndefined()
    expect(projectNpmrc({}, '/home/u', '/home/u')).toBeUndefined()
    expect(
      projectNpmrc(
        {
          npm_config_userconfig: '/repo/ci.npmrc',
          npm_config_local_prefix: '/repo',
        },
        '/repo',
        '/home/u',
      ),
    ).toBe('/repo/.npmrc') // a different file in the same directory is not the user's
    expect(
      projectNpmrc(
        { npm_config_userconfig: '/repo/.npmrc' },
        '/repo',
        '/home/u',
      ),
    ).toBeUndefined()
  })
})

describe('the temporary --prefix directory (real filesystem)', () => {
  const made: string[] = []
  const scratch = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-iso-test-'))
    made.push(d)
    return d
  }
  afterEach(() => {
    for (const d of made.splice(0))
      fs.rmSync(d, { recursive: true, force: true })
  })

  it('creates an EMPTY private directory, and removes it (even if it has content)', () => {
    const dir = defaultIsolatedDir.create()
    made.push(dir)
    expect(fs.readdirSync(dir)).toEqual([])
    expect(fs.statSync(dir).mode & 0o077).toBe(0) // owner only
    fs.writeFileSync(path.join(dir, 'junk'), 'x')
    defaultIsolatedDir.remove(dir)
    expect(fs.existsSync(dir)).toBe(false)
    defaultIsolatedDir.remove(dir) // removing twice never throws
  })

  it('copies the seed .npmrc into it, privately, byte for byte', () => {
    const src = path.join(scratch(), '.npmrc')
    fs.writeFileSync(
      src,
      '@erkos:registry=http://mirror/\n//mirror/:_authToken=${T}\n',
    )
    const dir = defaultIsolatedDir.create(src)
    made.push(dir)
    const copy = path.join(dir, '.npmrc')
    expect(fs.readFileSync(copy, 'utf8')).toBe(fs.readFileSync(src, 'utf8'))
    expect(fs.statSync(copy).mode & 0o077).toBe(0)
    expect(fs.readdirSync(dir)).toEqual(['.npmrc'])
  })

  it('seeds nothing — and does not fail — when the file is missing, a symlink, a directory, a FIFO or huge', () => {
    const base = scratch()
    const secret = path.join(base, 'secret')
    fs.writeFileSync(secret, 'registry=http://elsewhere/')
    fs.symlinkSync(secret, path.join(base, 'link'))
    fs.mkdirSync(path.join(base, 'dir'))
    fs.writeFileSync(path.join(base, 'huge'), Buffer.alloc(300 * 1024, 97))
    const seeds = ['missing', 'link', 'dir', 'huge']
    if (process.platform !== 'win32') {
      // A FIFO opened for reading blocks until a writer shows up: the code opens
      // it O_NONBLOCK and rejects it by fstat. (If that flag is lost this test
      // HANGS the worker instead of failing — the open is synchronous.)
      const mk = defaultSpawn('mkfifo', [path.join(base, 'fifo')], {
        stdio: ['ignore', 'ignore', 'ignore'],
      })
      expect(mk.status).toBe(0)
      seeds.push('fifo')
    }
    for (const seed of seeds) {
      const dir = defaultIsolatedDir.create(path.join(base, seed))
      made.push(dir)
      expect(fs.readdirSync(dir)).toEqual([])
    }
  })

  it('copies exactly the bytes it read: a short read must not leave a NUL-padded .npmrc', () => {
    const base = scratch()
    const src = path.join(base, '.npmrc')
    fs.writeFileSync(src, 'registry=https://mirror.example/')
    // The file shrinks between fstat and read (a concurrent writer, an odd
    // filesystem): the read returns fewer bytes than fstat promised.
    halveReads.on = true
    try {
      const dir = defaultIsolatedDir.create(src)
      made.push(dir)
      const copy = fs.readFileSync(path.join(dir, '.npmrc'), 'utf8')
      expect(copy).not.toContain('\u0000')
      expect(copy).toBe('registry=https://mirror.example/'.slice(0, 16))
    } finally {
      halveReads.on = false
    }
  })

  it('sweeps OUR old leftovers (a crash or SIGKILL skips cleanup, and the copy may hold a token) — and only those', () => {
    const root = scratch()
    const NOW = Date.now()
    const OLD = new Date(NOW - 7 * 60 * 60 * 1000)
    const mk = (name: string, mtime?: Date) => {
      const d = path.join(root, name)
      fs.mkdirSync(d)
      fs.writeFileSync(path.join(d, '.npmrc'), '//x/:_authToken=SECRET')
      if (mtime) fs.utimesSync(d, mtime, mtime)
      return d
    }
    const staleOurs = mk('pluvian-npm-isolated-OLD111', OLD)
    const freshOurs = mk('pluvian-npm-isolated-NEW222') // a concurrent run
    const staleOther = mk('somebody-elses-OLD333', OLD)
    const fresh = makeIsolatedDir(root, NOW)
    expect(fs.existsSync(staleOurs)).toBe(false)
    expect(fs.existsSync(freshOurs)).toBe(true)
    expect(fs.existsSync(staleOther)).toBe(true)
    expect(fs.existsSync(fresh)).toBe(true)
  })

  it('does not sweep through a symlink or a plain file that merely carries our name', () => {
    const root = scratch()
    const outside = scratch()
    fs.writeFileSync(path.join(outside, 'keep'), 'x')
    const OLD = new Date(Date.now() - 7 * 60 * 60 * 1000)
    fs.symlinkSync(outside, path.join(root, 'pluvian-npm-isolated-LINK'))
    fs.writeFileSync(path.join(root, 'pluvian-npm-isolated-FILE'), 'x')
    fs.utimesSync(path.join(root, 'pluvian-npm-isolated-FILE'), OLD, OLD)
    makeIsolatedDir(root, Date.now())
    expect(fs.existsSync(path.join(outside, 'keep'))).toBe(true)
    expect(fs.existsSync(path.join(root, 'pluvian-npm-isolated-FILE'))).toBe(
      true,
    )
  })

  describe('defaultInstalledBin', () => {
    const install = (
      pkg: Record<string, unknown> | string,
      files: Record<string, string> = { 'bin/pluvian.js': '//' },
    ) => {
      const prefix = scratch()
      const dir = path.join(prefix, 'node_modules', '@erkos', 'pluvian')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        typeof pkg === 'string' ? pkg : JSON.stringify(pkg),
      )
      for (const [rel, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
        fs.writeFileSync(path.join(dir, rel), body)
      }
      return { prefix, dir }
    }
    const GOOD = {
      name: '@erkos/pluvian',
      version: '2.4.4',
      bin: { pluvian: './bin/pluvian.js' },
    }

    it('returns the bin of exactly @erkos/pluvian@<version>', () => {
      const { prefix, dir } = install(GOOD)
      expect(defaultInstalledBin(prefix, '2.4.4')).toBe(
        path.join(dir, 'bin', 'pluvian.js'),
      )
      const str = install({ ...GOOD, bin: 'bin/pluvian.js' })
      expect(defaultInstalledBin(str.prefix, '2.4.4')).toBe(
        path.join(str.dir, 'bin', 'pluvian.js'),
      )
    })

    it('refuses a different name or version, a missing/odd bin, a bin outside the package, a bin that is not a file, bad JSON', () => {
      expect(
        defaultInstalledBin(
          install({ ...GOOD, version: '2.4.3' }).prefix,
          '2.4.4',
        ),
      ).toBeUndefined()
      expect(
        defaultInstalledBin(install({ ...GOOD, name: 'evil' }).prefix, '2.4.4'),
      ).toBeUndefined()
      for (const bin of [
        undefined,
        7,
        ['x'],
        { other: 'x.js' },
        '../../escape.js',
        '/etc/passwd',
        'bin',
      ]) {
        expect(
          defaultInstalledBin(install({ ...GOOD, bin }).prefix, '2.4.4'),
        ).toBeUndefined()
      }
      expect(
        defaultInstalledBin(install('{not json').prefix, '2.4.4'),
      ).toBeUndefined()
      expect(defaultInstalledBin(scratch(), '2.4.4')).toBeUndefined() // nothing installed
    })
  })
})

describe('defaultSpawn', () => {
  it('with a shell passes ONE command string — no DEP0190 "args with shell" warning', async () => {
    const warnings: string[] = []
    const onWarning = (w: Error & { code?: string }) =>
      warnings.push(w.code ?? w.name)
    process.on('warning', onWarning)
    try {
      const r = defaultSpawn('echo', ['a', 'b'], {
        shell: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      await new Promise((resolve) => setImmediate(resolve))
      expect(String(r.stdout).trim()).toBe('a b')
      expect(warnings).not.toContain('DEP0190')
    } finally {
      process.off('warning', onWarning)
    }
  })

  it('refuses to give a shell any token outside the inert allow-list (defence in depth)', () => {
    // `reexec` only ever puts fixed tokens there; the invariant must also hold
    // where the join happens.
    const r = defaultSpawn('echo', ['a', 'b;echo PWNED'], {
      shell: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    expect(r.error).toBeInstanceOf(Error)
    expect(r.status).toBeNull()
    expect(String(r.stdout ?? '')).not.toContain('PWNED')
  })

  it('without a shell passes the args array through untouched (no splitting, no expansion)', () => {
    const r = defaultSpawn(
      process.execPath,
      ['-p', 'process.argv[1]', '$(x) a;b'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    expect(String(r.stdout).trim()).toBe('$(x) a;b')
  })
})
