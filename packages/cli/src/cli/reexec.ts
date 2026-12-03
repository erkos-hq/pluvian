import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/**
 * Pin re-exec (doc 03). `pluvian.json`'s `version` is the single source of
 * truth for which engine runs. When the engine that was launched is a
 * different version (e.g. CI says `npx @erkos/pluvian@2` and the repo pins
 * `2.4.4`), the CLI hands the run to exactly that version instead of
 * refusing — so a platform team bumping the pin never breaks everyone's CI.
 *
 * It takes two steps, on purpose NOT `npx`/`npm exec`:
 *   1. `npm install --prefix <empty temp dir> … @erkos/pluvian@<pin>`
 *   2. `<this node> <installed bin> <the same arguments>`
 * `npm exec` prepends `<cwd>/node_modules/.bin` and every ancestor's to the PATH
 * of what it runs (`sh -c`, the bin's `#!/usr/bin/env node`), so a file
 * committed there named `node` or `sh` would execute inside our gate — and
 * nothing we pass can switch that off. Installing first also tells "could not
 * fetch it" (a failed install) from "the pinned engine found violations" (its
 * own exit code, which `npx` shares with every npm failure).
 *
 * Everything here is deliberately conservative, because the pin is REPO
 * CONTENT and the result is a package fetched and executed:
 *  - only an EXACT semver is ever handed to npm (no tags, ranges, URLs, files);
 *  - the user's arguments never touch a shell (step 2 spawns node directly); on
 *    Windows only the fixed `npm install` tokens do, and those must be
 *    shell-inert (so must the temp directory's path);
 *  - a loop guard in the environment: the child never re-execs again;
 *  - `--prefix <empty dir>` always — the project directory must never be npm's
 *    local tree, or a committed `node_modules/@erkos/pluvian` of the pinned
 *    version would stand in for the fetch; `--ignore-scripts`: no lifecycle
 *    script of the package or its dependencies runs;
 *  - `npm` is looked up on a PATH stripped of repository-controlled entries
 *    (`trustedPath`): npm fills PATH with `<cwd>/node_modules/.bin` and every
 *    ancestor's, where a committed file named `npm` would win;
 *  - the re-run trusts the project's `.npmrc` only if the first hop already did
 *    (`npx` fetched this very engine: `startedViaNpx`), by COPYING it into the
 *    empty prefix. Any other first hop — global install, CI image, `npm run`, or
 *    an installed engine merely launched through `npx` — never trusted this
 *    repo's npm config, so nothing is copied AND the lowercase `npm_config_*`
 *    variables npm exports under `npm run` are dropped (the environment beats
 *    the flag): a hostile `.npmrc` could otherwise turn the old "refuse" into
 *    "fetch the attacker's package";
 *  - any reason not to re-exec falls back to the original refusal.
 */

export const REEXEC_GUARD = 'PLUVIAN_REEXEC_FROM'
export const REEXEC_OPT_OUT = 'PLUVIAN_NO_REEXEC'

const PACKAGE = '@erkos/pluvian'
const INSTALL_TIMEOUT_MS = 120_000
const MAX_PIN_LENGTH = 64
const MAX_NPMRC_BYTES = 256 * 1024
const ISOLATED_PREFIX = 'pluvian-npm-isolated-'
// A run that never got to clean up (SIGKILL, CI timeout) leaves its directory —
// and a copy of the project `.npmrc` — behind; the next run sweeps what is old.
const STALE_DIR_MS = 6 * 60 * 60 * 1000

// Strict semver MAJOR.MINOR.PATCH[-prerelease]: no build metadata (not part of a
// registry version) and no leading zeros. Dotted identifiers cannot backtrack
// into each other, and the length is capped before this runs.
const EXACT_SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/

// Under `shell: true` (Windows) Node joins args with spaces, unquoted: allow
// only characters cmd.exe treats as plain text.
const WINDOWS_INERT_ARG = /^[A-Za-z0-9_@+=:,./\\-]+$/

export type SkipReason =
  'opted-out' | 'already-reexeced' | 'pin-not-exact' | 'unsafe-temp-dir'

export interface Invocation {
  readonly command: string
  readonly args: readonly string[]
  readonly shell: boolean
}

export type ReexecPlan =
  | {
      readonly kind: 'run'
      /**
       * `true` unless `npx` fetched this engine (`startedViaNpx`): the project
       * `.npmrc` is then ignored — nothing is copied into the empty `--prefix`
       * directory and npm's own `npm_config_*` exports are dropped. (When
       * `false` the `.npmrc` is copied in and the environment is inherited.)
       */
      readonly isolate: boolean
      /**
       * `npm install … @erkos/pluvian@<pin>`; `reexec` inserts `--prefix <dir>`
       * after `install`. The run itself (this node + the installed bin + the
       * user's arguments) never goes through a shell, so it is not planned here.
       */
      readonly install: Invocation
    }
  | { readonly kind: 'skip'; readonly reason: SkipReason }

/** Any affirmative value opts out — a typo must not silently keep re-exec on. */
function isOptedOut(value: string | undefined): boolean {
  const v = (value ?? '').trim().toLowerCase()
  return v !== '' && !['0', 'false', 'no', 'off'].includes(v)
}

/**
 * Did the first hop fetch THIS engine through `npx`, using the project's npm
 * config? Two facts are needed: `npx` marks its children `npm_command=exec` —
 * but it does so even for an engine that was already installed (global or
 * local), where the registry is never consulted — so the engine must also
 * live in npm's npx cache (`…/_npx/<hash>/node_modules/…`), the one place
 * only a fetch puts it. Anything else is a first hop that never trusted the
 * repository's `.npmrc`. Fails safe: a layout we do not recognise isolates.
 */
export function startedViaNpx(
  env: NodeJS.ProcessEnv,
  enginePath: string,
): boolean {
  if (env.npm_command !== 'exec') return false
  const parts = enginePath.split(/[\\/]/)
  const i = parts.indexOf('_npx')
  return (
    i >= 0 && (parts[i + 1] ?? '') !== '' && parts[i + 2] === 'node_modules'
  )
}

/**
 * npm exports the merged config (this repo's `.npmrc` included) to scripts as
 * lowercase `npm_config_*` variables, and the environment outranks `--prefix`:
 * drop them, and let npm re-read the user-level config itself. An operator's
 * own uppercase `NPM_CONFIG_*` is left alone.
 */
function withoutNpmConfig(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => !k.startsWith('npm_config_')),
  )
}

/**
 * The PATH `npm` is looked up on (and the pinned engine inherits). npm puts
 * `<cwd>/node_modules/.bin` and every ancestor's on the PATH of what it runs, so
 * a file committed there named `npm` would be what we spawn — code execution
 * from repository data in a governance gate. Drop what the repository
 * controls: empty and relative entries (the current directory), any
 * `node_modules/.bin` (after normalising `.`/`..`; case-folded, since volumes
 * can be case-insensitive), anything inside the working directory. The running
 * node's own directory goes LAST (npm sits next to node), so the user's own
 * PATH keeps priority and a stripped PATH still finds npm. Lexical only: it
 * does not follow symlinks, and an operator's own PATH entry elsewhere in the
 * checkout (cwd a subdirectory, entry in a sibling) is kept — that is the
 * operator's decision, not something npm injected. Pure; uses the Windows or
 * POSIX path rules by `platform`.
 */
export function trustedPath(input: {
  readonly pathValue: string | undefined
  readonly cwd: string
  readonly execPath: string
  readonly platform: NodeJS.Platform
}): string {
  const win = input.platform === 'win32'
  const mod = win ? path.win32 : path.posix
  const inCwd = (dir: string) => {
    const rel = mod.relative(input.cwd, dir)
    return (
      rel === '' ||
      (rel !== '..' && !rel.startsWith('..' + mod.sep) && !mod.isAbsolute(rel))
    )
  }
  const hasNodeModulesBin = (dir: string) => {
    const parts = mod
      .normalize(dir)
      .split(/[\\/]+/)
      .map((part) => part.toLowerCase())
    return parts.some(
      (part, i) => part === 'node_modules' && parts[i + 1] === '.bin',
    )
  }
  const kept = (input.pathValue ?? '')
    .split(win ? ';' : ':')
    .filter(
      (dir) =>
        dir !== '' &&
        mod.isAbsolute(dir) &&
        !hasNodeModulesBin(dir) &&
        !inCwd(dir),
    )
  const nodeDir = mod.dirname(input.execPath)
  const own = hasNodeModulesBin(nodeDir) ? [] : [nodeDir]
  return [...new Set([...kept, ...own])].join(win ? ';' : ':')
}

/** The key PATH lives under: Windows spells it `Path` and ignores case. */
function pathKey(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return 'PATH'
  return Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path'
}

/** Pure: decide whether, and how, to hand the run to the pinned version. */
export function planReexec(input: {
  readonly required: string
  readonly env: NodeJS.ProcessEnv
  /** Where the running engine is installed (decides `isolate`). */
  readonly enginePath: string
  readonly platform: NodeJS.Platform
}): ReexecPlan {
  const { required, env, enginePath, platform } = input
  if (isOptedOut(env[REEXEC_OPT_OUT]))
    return { kind: 'skip', reason: 'opted-out' }
  if (env[REEXEC_GUARD]) return { kind: 'skip', reason: 'already-reexeced' }
  // `pluvian.json` is unvalidated JSON: `version` may not even be a string
  // (an array would coerce through the regex and dodge the length cap).
  if (
    typeof required !== 'string' ||
    required.length > MAX_PIN_LENGTH ||
    !EXACT_SEMVER.test(required)
  )
    return { kind: 'skip', reason: 'pin-not-exact' }

  return {
    kind: 'run',
    isolate: !startedViaNpx(env, enginePath),
    install: {
      command: 'npm',
      args: [
        'install',
        '--ignore-scripts',
        '--no-save',
        '--no-package-lock',
        '--no-audit',
        '--no-fund',
        '--loglevel=error',
        `${PACKAGE}@${required}`,
      ],
      shell: platform === 'win32',
    },
  }
}

export interface ReexecSpawnOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly stdio?: 'inherit' | readonly ('ignore' | 'pipe' | 'inherit')[]
  readonly shell?: boolean
  readonly timeout?: number
  readonly killSignal?: 'SIGKILL'
  readonly encoding?: 'utf8'
  readonly windowsHide?: boolean
}

export interface ReexecSpawnResult {
  readonly status: number | null
  readonly stdout?: string | Buffer | null
  readonly error?: Error
}

export type ReexecSpawn = (
  command: string,
  args: readonly string[],
  options: ReexecSpawnOptions,
) => ReexecSpawnResult

export const defaultSpawn: ReexecSpawn = (command, args, options) => {
  const opts = { ...options, stdio: options.stdio as 'inherit' | undefined }
  // With a shell (Windows: `npm` is a .cmd) Node would concatenate an args
  // array anyway — and warns (DEP0190). `reexec` only ever passes the fixed
  // `npm install` tokens there, proven shell-inert; join them ourselves into
  // the one command string.
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- no shell: argv array; the command is a fixed literal (npm) or this process's own node, `args` an exact-semver spec plus the user's own CLI arguments.
  if (!options.shell) return spawnSync(command, [...args], opts)
  // Defence in depth: the invariant "every token is shell-inert" is established
  // by `reexec`, but the join is where it matters — enforce it here too.
  const tokens = [command, ...args]
  if (!tokens.every((t) => WINDOWS_INERT_ARG.test(t)))
    return {
      status: null,
      error: new Error('refusing to pass a non-inert token to a shell'),
    }
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- the shell path (Windows `.cmd` shims only): every token was just proven to match the inert allow-list above.
  return spawnSync(tokens.join(' '), opts)
}

/** The directory handed to `--prefix`: empty, or holding only a copied `.npmrc`. */
export interface IsolatedDir {
  /** `seedNpmrc`: a project `.npmrc` to copy in (the first hop's own config). */
  create(seedNpmrc?: string): string
  remove(dir: string): void
}

function ownedByUs(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid()
}

/** Remove old leftovers of OUR directories (a crash/SIGKILL skips the cleanup). */
function sweepStale(root: string, now: number): void {
  try {
    for (const name of fs.readdirSync(root)) {
      if (!name.startsWith(ISOLATED_PREFIX)) continue
      const full = path.join(root, name)
      try {
        const st = fs.lstatSync(full)
        if (
          st.isDirectory() &&
          ownedByUs(st.uid) &&
          now - st.mtimeMs > STALE_DIR_MS
        )
          fs.rmSync(full, { recursive: true, force: true })
      } catch {
        // vanished, or not ours to remove
      }
    }
  } catch {
    // unreadable temp root: nothing to sweep
  }
}

/**
 * Copy `.npmrc` privately. Nothing but a plain file of sane size is copied: a
 * missing file, a symlink, a FIFO or a directory is skipped (never followed,
 * never blocked on) — then the re-run simply has no project config. On Windows
 * `O_NOFOLLOW` does not exist, so a symlinked `.npmrc` is followed there (it
 * can only point the copy at another file the same user can read; it is parsed
 * as npm config in a private directory and never executed).
 *
 * There is no stat-then-open by path (a race: the file could be swapped in
 * between). The open itself refuses a symlink (`O_NOFOLLOW`) and cannot block
 * on a FIFO (`O_NONBLOCK`: a read-only FIFO open returns at once instead of
 * waiting for a writer); what was opened is then judged through its
 * descriptor, which cannot be swapped.
 */
function seedNpmrc(dir: string, file: string): void {
  let fd: number | undefined
  try {
    const c = fs.constants as { O_NOFOLLOW?: number; O_NONBLOCK?: number }
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (c.O_NOFOLLOW ?? 0) | (c.O_NONBLOCK ?? 0),
    )
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size > MAX_NPMRC_BYTES) return
    const content = Buffer.alloc(st.size)
    // Copy what was actually read: a file that shrank since fstat must not
    // leave a NUL-padded config behind.
    const read = fs.readSync(fd, content, 0, st.size, 0)
    fs.writeFileSync(path.join(dir, '.npmrc'), content.subarray(0, read), {
      mode: 0o600,
    })
  } catch {
    // no project .npmrc (or unreadable): nothing to carry over
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // already closed
      }
    }
  }
}

export function makeIsolatedDir(
  root: string,
  now: number,
  seed?: string,
): string {
  sweepStale(root, now)
  const dir = fs.mkdtempSync(path.join(root, ISOLATED_PREFIX))
  if (seed !== undefined) seedNpmrc(dir, seed)
  return dir
}

export const defaultIsolatedDir: IsolatedDir = {
  create: (seed) => makeIsolatedDir(os.tmpdir(), Date.now(), seed),
  remove: (dir) => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // best effort — never let cleanup replace the result
    }
  },
}

/**
 * The installed package's executable, or `undefined` unless it really is
 * `@erkos/pluvian@<version>` with a `bin` that is a file inside the package.
 */
export function defaultInstalledBin(
  prefix: string,
  version: string,
): string | undefined {
  try {
    const dir = path.join(prefix, 'node_modules', '@erkos', 'pluvian')
    const pkg = JSON.parse(
      fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
    ) as { name?: unknown; version?: unknown; bin?: unknown }
    if (pkg.name !== PACKAGE || pkg.version !== version) return undefined
    const rel =
      typeof pkg.bin === 'string'
        ? pkg.bin
        : (pkg.bin as { pluvian?: unknown } | undefined)?.pluvian
    if (typeof rel !== 'string') return undefined
    const bin = path.resolve(dir, rel)
    if (!bin.startsWith(dir + path.sep) || !fs.statSync(bin).isFile())
      return undefined
    return bin
  } catch {
    return undefined
  }
}

/**
 * The `.npmrc` the first hop read: npm's own local prefix if it said, else the
 * cwd's. `undefined` when that file is the user's OWN `.npmrc` (home dir, or
 * `npm_config_userconfig`): the re-run reads user config natively, and a copy of
 * it would only leave credentials in a temp directory.
 */
export function projectNpmrc(
  env: NodeJS.ProcessEnv,
  cwd: string,
  home: string,
): string | undefined {
  const prefix = env.npm_config_local_prefix
  const file = path.join(
    prefix && path.isAbsolute(prefix) ? prefix : cwd,
    '.npmrc',
  )
  const own = [path.join(home, '.npmrc'), env.npm_config_userconfig]
    .filter((p): p is string => typeof p === 'string' && p !== '')
    .map((p) => path.resolve(p))
  return own.includes(path.resolve(file)) ? undefined : file
}

export interface ReexecDeps {
  readonly isolatedDir: IsolatedDir
  readonly spawn: ReexecSpawn
  /** Where `npm install` put the pinned package's executable (see defaultInstalledBin). */
  readonly installedBin: (prefix: string, version: string) => string | undefined
  readonly env: NodeJS.ProcessEnv
  /** Directory of the running engine (see `startedViaNpx`). */
  readonly enginePath: string
  /** The working directory (a PATH entry inside it is repository-controlled). */
  readonly cwd: string
  /** The running node binary: it also runs the pinned engine. */
  readonly execPath: string
  readonly platform: NodeJS.Platform
  readonly stderr: (text: string) => void
}

export type ReexecOutcome =
  | { readonly ran: true; readonly code: number }
  | {
      readonly ran: false
      readonly skip: SkipReason | 'unavailable'
      /** Why we did not re-exec (shown under the refusal, except `opted-out`). */
      readonly why: string
    }

/** `npm`/`node` could not be started: say which, and why (timeout, missing, other). */
function describeSpawnError(e: Error, tool: string): string {
  const code = (e as NodeJS.ErrnoException).code
  if (code === 'ETIMEDOUT') return `${tool} timed out`
  if (code === 'ENOENT') return `${tool} was not found`
  return `could not run ${tool}`
}

const IGNORED_NPMRC =
  "; the project's .npmrc and lowercase npm_config_* variables are not used unless npx itself fetched this pluvian"

function skipMessage(reason: SkipReason, required: string): string {
  switch (reason) {
    case 'opted-out':
      return `re-running is disabled by ${REEXEC_OPT_OUT}`
    case 'already-reexeced':
      return `pluvian already re-ran itself once (${REEXEC_GUARD} is set) — not looping`
    case 'pin-not-exact':
      return `the pin ${JSON.stringify(required)} is not an exact version (x.y.z) — not re-running automatically`
    case 'unsafe-temp-dir':
      return 'the temporary directory path cannot be passed safely through the Windows shell (set TMP to a plain path such as C:\\Temp) — not re-running automatically'
  }
}

/**
 * On a pin mismatch, install the pinned engine and run it, returning its exit
 * code — or say why we did not (the caller then prints the original refusal).
 * The child writes straight to our stdout/stderr (`stdio: inherit`), so
 * `--format json|sarif` output passes through untouched; npm's own output is
 * discarded and our one notice goes to stderr.
 */
export function reexec(
  required: string,
  running: string,
  argv: readonly string[],
  deps: ReexecDeps,
): ReexecOutcome {
  const plan = planReexec({
    required,
    env: deps.env,
    enginePath: deps.enginePath,
    platform: deps.platform,
  })
  if (plan.kind === 'skip')
    return {
      ran: false,
      skip: plan.reason,
      why: skipMessage(plan.reason, required),
    }

  const spec = `${PACKAGE}@${required}`
  const configured = plan.isolate ? withoutNpmConfig(deps.env) : { ...deps.env }
  const pathName = pathKey(configured, deps.platform)
  // Windows: cmd.exe resolves a bare `npm` from the CURRENT directory first — a
  // planted npm.cmd in the repo would win. Switch that off.
  const baseEnv: NodeJS.ProcessEnv = {
    ...configured,
    [pathName]: trustedPath({
      pathValue: configured[pathName],
      cwd: deps.cwd,
      execPath: deps.execPath,
      platform: deps.platform,
    }),
    ...(plan.install.shell ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}),
  }
  const unavailable = (detail: string): ReexecOutcome => ({
    ran: false,
    skip: 'unavailable',
    why: `${spec} is not available (${detail}${plan.isolate ? IGNORED_NPMRC : ''}) — not re-running`,
  })

  // ALWAYS an empty directory (see the header): when `npx` fetched this engine
  // the first hop's `.npmrc` is copied into it, otherwise nothing is.
  let prefix: string
  try {
    prefix = deps.isolatedDir.create(
      plan.isolate ? undefined : projectNpmrc(deps.env, deps.cwd, os.homedir()),
    )
  } catch {
    return unavailable('could not create a temporary directory')
  }
  try {
    if (plan.install.shell && !WINDOWS_INERT_ARG.test(prefix))
      return {
        ran: false,
        skip: 'unsafe-temp-dir',
        why: skipMessage('unsafe-temp-dir', required),
      }

    // Install first. A failure here is "could not fetch" — unlike an exit code
    // from `npx`, it can never be the pinned engine reporting violations.
    const [verb, ...rest] = plan.install.args
    // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- `shell` is true only on Windows (npm is a .cmd shim); `defaultSpawn` then refuses any token outside the inert allow-list, and the tokens are fixed flags, an exact-semver spec and our own temp dir.
    const install = deps.spawn(
      plan.install.command,
      [verb ?? 'install', '--prefix', prefix, ...rest],
      {
        env: baseEnv,
        stdio: ['ignore', 'ignore', 'ignore'], // npm's chatter must not reach machine output
        shell: plan.install.shell,
        timeout: INSTALL_TIMEOUT_MS,
        killSignal: 'SIGKILL', // SIGTERM can be trapped; the timeout must be real
        windowsHide: true,
      },
    )
    if (install.error)
      return unavailable(describeSpawnError(install.error, 'npm'))
    if (install.status !== 0)
      return unavailable(
        'npm could not install it — offline, no such version, or no access to the registry',
      )
    const bin = deps.installedBin(prefix, required)
    if (bin === undefined) return unavailable(`npm did not install ${spec}`)

    deps.stderr(
      `pluvian ${running}: pluvian.json pins ${required} — re-running with ${spec} (set ${REEXEC_OPT_OUT}=1 to refuse instead)\n`,
    )
    // No shell, ever: the user's arguments go to node as an argv array, and the
    // same node that runs us runs the pinned engine (no PATH lookup of `node`).
    const child = deps.spawn(deps.execPath, [bin, ...argv], {
      env: { ...baseEnv, [REEXEC_GUARD]: running },
      stdio: 'inherit',
      windowsHide: true,
    })
    if (child.error) return unavailable(describeSpawnError(child.error, 'node'))
    // A signal-killed child (status null) is an operational error, never a pass.
    if (child.status === null)
      deps.stderr(`pluvian: ${spec} was terminated before it finished\n`)
    return { ran: true, code: child.status ?? 2 }
  } finally {
    deps.isolatedDir.remove(prefix)
  }
}
