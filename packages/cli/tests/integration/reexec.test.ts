import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// End-to-end for the pin re-exec: the REAL main.ts as a subprocess (via jiti),
// with a fake `npm` first on PATH so no network or real install is involved.
// The fake `npm install` writes a fake pinned engine into the --prefix it is
// given; the CLI must then run THAT with node. POSIX-only (the fake `npm` is an
// executable script); the Windows rules are covered by the unit tests.
const CLI_ROOT = path.join(__dirname, '..', '..')
const JITI = path.join(CLI_ROOT, 'node_modules', 'jiti', 'lib', 'jiti-cli.mjs')
const MAIN = path.join(CLI_ROOT, 'src', 'cli', 'main.ts')
const RUNNING = (
  JSON.parse(fs.readFileSync(path.join(CLI_ROOT, 'package.json'), 'utf8')) as {
    version: string
  }
).version

// What the "installed" pinned engine does: log, print, exit with FAKE_ENGINE_EXIT.
const FAKE_ENGINE = [
  "const fs = require('fs')",
  "const env = (k) => process.env[k] ?? 'unset'",
  "fs.appendFileSync(process.env.FAKE_LOG, 'engine ' + process.argv.slice(2).join(' ') + ' | guard=' + env('PLUVIAN_REEXEC_FROM') + '\\n')",
  "if (process.env.FAKE_LOG_ENV) fs.appendFileSync(process.env.FAKE_LOG, 'engine-env registry=' + env('npm_config_registry') + ' upper=' + env('NPM_CONFIG_FOO') + '\\n')",
  "process.stdout.write('fake-engine-output\\n')",
  'process.exit(Number(process.env.FAKE_ENGINE_EXIT || 0))',
].join('\n')

// Needs `node` on its PATH (the shebang): that is the point — the PATH it gets
// must resolve `node` to the real one, never to a committed shim.
const FAKE_NPM = `#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const log = (line) => fs.appendFileSync(process.env.FAKE_LOG, line + '\\n')
const args = process.argv.slice(2)
const env = (k) => process.env[k] ?? 'unset'
log('npm ' + args.join(' '))
if (process.env.FAKE_LOG_ENV) log('npm-env registry=' + env('npm_config_registry') + ' upper=' + env('NPM_CONFIG_FOO'))
const at = args.indexOf('--prefix')
const prefix = at >= 0 ? args[at + 1] : undefined
if (prefix && fs.existsSync(prefix)) {
  const entries = fs.readdirSync(prefix)
  if (entries.length === 0) log('prefix-dir-empty')
  if (entries.includes('.npmrc'))
    log('prefix-npmrc:' + fs.readFileSync(path.join(prefix, '.npmrc'), 'utf8').split('\\n')[0])
}
if (process.env.FAKE_NPM_FAIL === '1') process.exit(1)
const spec = args[args.length - 1]
const version = spec.slice(spec.lastIndexOf('@') + 1)
const dir = path.join(prefix, 'node_modules', '@erkos', 'pluvian')
fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@erkos/pluvian', version, bin: { pluvian: 'bin/pluvian.js' } }))
fs.writeFileSync(path.join(dir, 'bin', 'pluvian.js'), ${JSON.stringify(FAKE_ENGINE)})
`
// `npx` must never be involved any more: a call is recorded and fails the tests.
const FAKE_NPX = `#!/bin/sh
echo "UNEXPECTED npx $*" >> "$FAKE_LOG"
exit 1
`

describe.skipIf(process.platform === 'win32')(
  'pin re-exec (end-to-end, fake npm)',
  // Each test starts the CLI from source through jiti (~0.6 s alone); under
  // heavy parallel load that passed the default 5 s (7c test gates rounds
  // 10 and 13).
  { timeout: 30_000 },
  () => {
    let tmp: string
    let bin: string
    let log: string
    let project: string
    // The same engine, laid out where npx's cache puts a package it FETCHED
    // (`<cache>/_npx/<hash>/node_modules/@erkos/pluvian`): that location is what
    // tells "npx fetched me with the repo's .npmrc" from "I was installed".
    let npxMain: string

    const pin = (version: string) =>
      fs.writeFileSync(
        path.join(project, 'pluvian.json'),
        JSON.stringify({
          version,
          spec: '.pluvian/spec.ts',
          terraform: '.',
        }),
      )

    beforeAll(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-reexec-'))
      bin = path.join(tmp, 'bin')
      fs.mkdirSync(bin)
      for (const [name, body] of [
        ['npm', FAKE_NPM],
        ['npx', FAKE_NPX],
      ] as const) {
        fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 })
      }
      // An unexecutable fake would be skipped by PATH lookup — fail loudly.
      for (const name of ['npm', 'npx'])
        fs.accessSync(path.join(bin, name), fs.constants.X_OK)
      log = path.join(tmp, 'calls.log')
      project = path.join(tmp, 'project')
      fs.mkdirSync(project)

      const pkg = path.join(
        tmp,
        'npm-cache',
        '_npx',
        '6c5a8f0e91b2d3a4',
        'node_modules',
        '@erkos',
        'pluvian',
      )
      fs.mkdirSync(pkg, { recursive: true })
      fs.copyFileSync(
        path.join(CLI_ROOT, 'package.json'),
        path.join(pkg, 'package.json'),
      )
      fs.cpSync(path.join(CLI_ROOT, 'src'), path.join(pkg, 'src'), {
        recursive: true,
        filter: (src) => !src.endsWith('.test.ts'),
      })
      fs.symlinkSync(
        path.join(CLI_ROOT, 'node_modules'),
        path.join(pkg, 'node_modules'),
      )
      npxMain = path.join(pkg, 'src', 'cli', 'main.ts')
    })

    afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

    const run = (
      env: Record<string, string> = {},
      args: string[] = ['--format', 'json'],
      main: string = MAIN,
      cwd?: string,
    ) => {
      fs.writeFileSync(log, '')
      const clean = { ...process.env }
      delete clean.PLUVIAN_NO_REEXEC
      delete clean.PLUVIAN_REEXEC_FROM
      // `npm test` itself sets npm_command; each test states how pluvian "started".
      delete clean.npm_command
      // …and npm exports its own local prefix (this package) to what it runs.
      delete clean.npm_config_local_prefix
      const r = spawnSync(
        process.execPath,
        [JITI, main, 'check', project, ...args],
        {
          encoding: 'utf8',
          cwd,
          env: {
            ...clean,
            // The fakes only (the real node's own directory is appended by the
            // CLI itself, after them): a mistake here must not fall through to
            // a real npm.
            PATH: bin,
            FAKE_LOG: log,
            ...env,
          },
        },
      )
      return {
        code: r.status,
        stdout: r.stdout,
        stderr: r.stderr,
        calls: fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
      }
    }

    // `npm_command=exec` is what npx exports to its children; the engine that
    // npx fetched lives in the cache (`npxMain`).
    const VIA_NPX = { npm_command: 'exec' }
    const INSTALL = (v: string) =>
      `npm install --prefix <dir> --ignore-scripts --no-save --no-package-lock --no-audit --no-fund --loglevel=error @erkos/pluvian@${v}`
    /** The temp directory's name is random: show it as `<dir>`. */
    const norm = (calls: string[]) =>
      calls.map((c) => c.replace(/--prefix \S+/, '--prefix <dir>'))

    it('a pin mismatch installs the pin, then runs THAT engine: same args, its stdout, its exit code', () => {
      pin('9.9.9')
      for (const code of ['0', '1']) {
        const r = run(
          { ...VIA_NPX, FAKE_ENGINE_EXIT: code },
          ['--format', 'json'],
          npxMain,
        )
        expect(r.code).toBe(Number(code))
        // The child's output is passed through untouched (machine formats stay clean)…
        expect(r.stdout).toBe('fake-engine-output\n')
        // …and the one-line notice goes to stderr only.
        expect(r.stderr).toMatch(/pluvian\.json pins 9\.9\.9/)
        expect(r.stderr).not.toMatch(/version mismatch/)
        // The directory is an EMPTY --prefix, even for an npx-fetched engine (the
        // project is never npm's local tree); no npx anywhere.
        expect(norm(r.calls)).toEqual([
          INSTALL('9.9.9'),
          'prefix-dir-empty',
          `engine check ${project} --format json | guard=${RUNNING}`,
        ])
      }
    })

    it('falls back to the refusal when the pinned version cannot be installed (offline / unknown / no access)', () => {
      pin('9.9.9')
      const r = run(
        { ...VIA_NPX, FAKE_NPM_FAIL: '1' },
        ['--format', 'json'],
        npxMain,
      )
      expect(r.code).toBe(2)
      expect(r.stdout).toBe('')
      expect(r.stderr).toMatch(/pluvian version mismatch/)
      expect(r.stderr).toMatch(/npx @erkos\/pluvian@9\.9\.9 check/)
      expect(r.stderr).toMatch(/not available.*could not install/)
      expect(norm(r.calls)).toEqual([INSTALL('9.9.9'), 'prefix-dir-empty'])
    })

    it("an npx-fetched engine carries the project's .npmrc into the empty prefix; an installed one does not", () => {
      pin('9.9.9')
      const npmrc = path.join(project, '.npmrc')
      fs.writeFileSync(npmrc, '@erkos:registry=http://mirror.example/\n')
      try {
        const fetched = run(VIA_NPX, ['--format', 'json'], npxMain, project)
        expect(fetched.calls).toContain(
          'prefix-npmrc:@erkos:registry=http://mirror.example/',
        )
        expect(fetched.calls).not.toContain('prefix-dir-empty')

        // not started via npx: the file must not be read
        const installed = run({}, ['--format', 'json'], MAIN, project)
        expect(installed.calls).toContain('prefix-dir-empty')
        expect(installed.calls.join('\n')).not.toMatch(/prefix-npmrc/)
      } finally {
        fs.rmSync(npmrc, { force: true })
      }
    })

    describe('a repository cannot supply npm, node or sh (node_modules/.bin on the PATH)', () => {
      // `npm run` / `npx` put <cwd>/node_modules/.bin — and every ancestor's — on
      // the PATH of what they start. Nothing committed there may ever run: not
      // `npm`/`npx` (we spawn them), and not `node`/`sh` (what npm's own shebang
      // and `sh -c` would resolve — the reason we no longer use `npx` to run).
      const planted = () => {
        const dir = path.join(project, 'node_modules', '.bin')
        fs.mkdirSync(dir, { recursive: true })
        const marker = path.join(tmp, 'PLANTED-RAN')
        fs.rmSync(marker, { force: true })
        for (const name of ['npm', 'npx', 'node', 'sh'])
          fs.writeFileSync(
            path.join(dir, name),
            `#!/bin/sh\necho "${name}" >> "${marker}"\nexit 0\n`,
            { mode: 0o755 },
          )
        return { dir, marker }
      }

      for (const [label, env, main] of [
        ['npx-fetched engine', VIA_NPX, () => npxMain],
        ['installed engine', {}, () => MAIN],
      ] as const) {
        it(`${label}: the planted bins never run, the real (fake) tools do`, () => {
          pin('9.9.9')
          const { dir, marker } = planted()
          try {
            const r = run(
              { ...env, PATH: `${dir}:${bin}`, FAKE_ENGINE_EXIT: '1' },
              ['--format', 'json'],
              main(),
              project, // cwd = the repository, as in CI
            )
            expect(fs.existsSync(marker)).toBe(false)
            expect(r.code).toBe(1)
            expect(r.stdout).toBe('fake-engine-output\n') // the installed engine ran
            expect(r.calls.some((c) => c.startsWith('npm install'))).toBe(true)
            expect(r.calls.join('\n')).not.toMatch(/UNEXPECTED/)
          } finally {
            fs.rmSync(path.join(project, 'node_modules'), {
              recursive: true,
              force: true,
            })
          }
        })
      }
    })

    it('a pre-installed engine (not started via npx) installs with --prefix <empty dir>, runs the engine, then removes it', () => {
      pin('9.9.9')
      const r = run({ FAKE_ENGINE_EXIT: '1' })
      expect(r.code).toBe(1)
      expect(r.stdout).toBe('fake-engine-output\n')
      const [install, empty, engine] = r.calls
      const dir = /--prefix (\S+)/.exec(install ?? '')?.[1]
      expect(dir).toBeTruthy()
      expect(install).toBe(INSTALL('9.9.9').replace('<dir>', dir!))
      expect(empty).toBe('prefix-dir-empty') // existed, and was empty, while npm ran
      expect(engine).toBe(
        `engine check ${project} --format json | guard=${RUNNING}`,
      )
      expect(r.calls).toHaveLength(3)
      expect(fs.existsSync(dir!)).toBe(false) // cleaned up
    })

    it('an INSTALLED engine launched through `npx` (npm_command=exec, nothing fetched) is still isolated', () => {
      pin('9.9.9')
      const r = run(VIA_NPX) // the repo's own checkout of the engine: not in _npx
      expect(r.calls[0]).toMatch(/--prefix \S+/)
      expect(r.calls).toContain('prefix-dir-empty')
    })

    it("drops npm's own lowercase npm_config_* exports (the env beats --prefix) when isolating", () => {
      pin('9.9.9')
      const hostile = {
        FAKE_LOG_ENV: '1',
        npm_command: 'run',
        npm_config_registry: 'http://evil.example/',
        NPM_CONFIG_FOO: 'operator',
      }
      const r = run(hostile)
      expect(r.calls).toContain('npm-env registry=unset upper=operator')
      expect(r.calls).toContain('engine-env registry=unset upper=operator')
    })

    it('keeps the environment untouched when npx fetched the engine (same config as the first hop)', () => {
      pin('9.9.9')
      const r = run(
        {
          FAKE_LOG_ENV: '1',
          ...VIA_NPX,
          npm_config_registry: 'http://mirror/',
        },
        ['--format', 'json'],
        npxMain,
      )
      expect(r.calls).toContain('npm-env registry=http://mirror/ upper=unset')
      expect(r.calls).toContain(
        'engine-env registry=http://mirror/ upper=unset',
      )
    })

    it('the isolated re-run still falls back cleanly (and says the .npmrc was ignored)', () => {
      pin('9.9.9')
      const r = run({ FAKE_NPM_FAIL: '1' })
      expect(r.code).toBe(2)
      expect(r.stderr).toMatch(/pluvian version mismatch/)
      expect(r.stderr).toMatch(
        /\.npmrc and lowercase npm_config_\* variables are not used unless npx itself fetched this pluvian/,
      )
      const dir = /--prefix (\S+)/.exec(r.calls[0] ?? '')?.[1]
      expect(dir).toBeTruthy()
      expect(fs.existsSync(dir!)).toBe(false)
    })

    it('forwards the user’s arguments to the pinned engine verbatim — a project path with spaces and shell characters included', () => {
      const real = project
      project = path.join(tmp, 'pro ject&x;$(y) "z"')
      try {
        fs.mkdirSync(project)
        pin('9.9.9')
        const r = run({})
        expect(r.calls).toContain(
          `engine check ${project} --format json | guard=${RUNNING}`,
        )
      } finally {
        project = real
      }
    })

    it('never loops: a child that still mismatches refuses instead of re-running', () => {
      pin('9.9.9')
      const r = run({ PLUVIAN_REEXEC_FROM: '2.5.0' })
      expect(r.code).toBe(2)
      expect(r.stderr).toMatch(/pluvian version mismatch/)
      expect(r.stderr).toMatch(/already re-ran/)
      expect(r.calls).toEqual([])
    })

    it('PLUVIAN_NO_REEXEC=1 keeps the old refusal (air-gapped CI), silently', () => {
      pin('9.9.9')
      const r = run({ PLUVIAN_NO_REEXEC: '1' })
      expect(r.code).toBe(2)
      expect(r.stderr).toMatch(/pluvian version mismatch/)
      expect(r.stderr).not.toMatch(/re-run|not available/)
      expect(r.calls).toEqual([])
    })

    it('a non-exact pin is never handed to npm (only the refusal, with the reason)', () => {
      for (const v of ['^9.0.0', 'latest', 'file:../evil']) {
        pin(v)
        const r = run()
        expect(r.code).toBe(2)
        expect(r.stderr).toMatch(/pluvian version mismatch/)
        expect(r.stderr).toMatch(/exact/)
        expect(r.calls).toEqual([])
      }
    })
  },
)
