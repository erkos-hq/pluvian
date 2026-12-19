# 03 — Distribution and CLI Specification

This document defines exactly how pluvian reaches a developer's machine
or a CI runner, how versioning is enforced, and how the (optional) Go
HCL parser subprocess is bundled without breaking macOS. Read
`/docs/specs/00-architecture-decision-record.md` first for *why* this
distribution model was chosen over every alternative.

## The invocation contract

```bash
npx @erkos/pluvian@2 check
```

This is the only command a developer or a CI pipeline needs to know.
Everything else — version resolution, platform-binary selection,
HCL-parser invocation — is invisible.

## Static analysis vs `terraform plan` — decided: static analysis is the
## default for local/pre-commit use

Two evaluation modes were considered:

1. **Static HCL analysis** — read `.tf` and `.tf.json` files directly as text/AST, no
   credentials, no state, no network. Reads the `.tfvars` files that
   Terraform loads by itself. Cannot resolve variables that come from
   `-var-file`, external modules, or CI-injected environment
   variables. **Catches the large majority of real violations in
   AI-generated code anyway** because generated code tends to use
   literal values rather than parameterized ones — see
   `/docs/specs/01-product-overview.md` §"The insight that makes
   AI-generated infrastructure governable."
2. **`terraform plan` analysis** — fully resolved values, requires
   credentials and state access, cannot run offline, 30s–several-minute
   latency. Necessary for rules that depend on resolved values (e.g.
   "no more than 3 large DB instances currently exist").

**Decision: static analysis is the default and only mode for the local
CLI and pre-commit hook.** `terraform plan` analysis is a CI-pipeline
concern only, where credentials are already present as a matter of
course. This keeps the local/pre-commit path fast (sub-second, no
credentials needed) which is required for developer adoption — a
pre-commit hook that takes 30+ seconds will be disabled by developers.

Do not build a `terraform plan`-dependent mode into the local CLI path
for v1.

## Version pinning — mandatory design, not optional

**Never rely on `@latest` in any automated context.** This is a hard
rule, not a preference, because for a governance tool specifically,
`@latest` causes:

- **Silent behavior change** — a check that passed yesterday fails today
  with no code change, because the tool itself changed underneath the
  developer.
- **CI/local drift** — a developer's cached `@latest` and a CI runner's
  freshly-resolved `@latest` can disagree, causing "works on my machine"
  failures in the opposite direction from usual (CI fails, local
  passes, or vice versa, unpredictably).
- **Audit trail collapse** — "what rules applied to this infrastructure
  change on March 15th" becomes unanswerable if the CI log just says
  `npx @erkos/pluvian@latest`.

### The `pluvian.json` mechanism

A file committed to the repository (ideally at the root of a monorepo —
see `/docs/specs/04-governance-model.md`) is the single source of truth
for which version must run:

```json
{
  "version": "1.3.0",
  "spec": ".pluvian/spec.ts",
  "terraform": "./terraform"
}
```

The file may also be in `.pluvian/`, and then paths in it start there. If both are
there, the check stops since 2.6.2 (`ConfigInvalid`, exit 2) and names both, as only one of
them can count. `init` adds no second one.

`terraform` may also be an **array of roots**, for per-environment or
multi-service layouts — each root is parsed independently with its **own**
`var`/`local` scope (no cross-root collisions), and findings report paths
relative to the project root so you can tell which root each came from:

```json
{
  "version": "1.3.0",
  "spec": ".pluvian/spec.ts",
  "terraform": ["./env/dev", "./env/stg", "./env/prd"]
}
```

`pluvian init` auto-detects this layout (every directory containing `.tf`
or `.tf.json` files directly becomes a root) and writes the array for you.

Only the files directly in a root are read, as in Terraform. A root with none is
an error (`NoTerraformFiles`, exit 2) that names up to ten folders below it that
have some. Before 2.5.1 such a check read nothing and passed, unless a rule was
about the project as a whole.

What `init` leaves in the `.terraform` folder of a root is not checked. But if
something in it can make Terraform or OpenTofu plan another module or file than the
one that pluvian reads, the check stops (`DataFolderInvalid`, exit 2): see
`/docs/specs/08-module-following.md` §"Which folder is planned".

A root entry may also be an object that **declares its environment**, so
`.environment(X)` rule scoping is driven by the *folder* rather than by an
`environment` tag on each resource (see `/docs/specs/02-spec-dsl.md`):

```json
{
  "version": "1.3.0",
  "spec": ".pluvian/spec.ts",
  "terraform": [
    { "path": "./environment/sandbox",    "environment": "development" },
    { "path": "./environment/production",  "environment": "production" }
  ]
}
```

A declared `environment` **overrides** any `environment` tag on resources
in that root. Folder names are arbitrary; only the mapped value must be a
valid `Environment`. Since 2.9.0 that is `development`, `staging` or
`production`, or one of the short names that `init` knows (`dev`,
`sandbox`, `stg`, `stage`, `prd`, `prod`), in any letter case. Any other
text is refused (`ConfigInvalid`, exit 2): up to 2.8.2 it was taken, and
no rule with `.environment()` applied to that root.

**`pluvian init`'s mapping is only a best-effort guess — review and edit it
by hand.** It infers the environment from recognizable folder names
(`dev`/`stg`/`prd`, `sandbox`, …) and leaves anything it doesn't recognize
as a plain path for you to annotate. The mapping is a deliberate policy
decision, not something to accept blindly. For example, a company that
wants **staging held to the same rules as production** simply maps both
roots to `production` — overriding init's guess of `staging`:

```json
"terraform": [
  { "path": "./env/dev", "environment": "development" },
  { "path": "./env/stg", "environment": "production" },
  { "path": "./env/prd", "environment": "production" }
]
```

Now every `.environment(Production)` rule applies to staging *and*
production. (Conversely, mapping a folder to a *less* strict environment,
or leaving it unmapped, is equally valid — it's your call.)

On every invocation, the engine's very first action is the version gate.
As shipped it rides the `Result` failure track rather than calling
`process.exit` (see `06-engine-architecture.md` §"EngineError"):

```typescript
// src/version/config.ts (as shipped, abridged)
export function enforceVersion<T extends { version?: string }>(
  config: T,
  running: string,
): Result<T, EngineError> {
  if (!config.version) return ok(config)       // no pin configured, proceed
  if (config.version === running) return ok(config)
  return err({ kind: 'VersionMismatch', required: config.version, running })
}
// renderError prints the exact fix: `run: npx @erkos/pluvian@<required> check`
```

Since v2.1.0, embedders may pass `check(..., { enforcePin: false })` to
run despite a mismatch and surface it themselves (the VS Code extension
notifies and runs in-process; it never re-execs).

**Pin re-exec (v2.5.0).** The CLI no longer stops at the refusal. On
`VersionMismatch` it hands the run to the pinned version
(`src/cli/reexec.ts`):

```text
npm install --prefix <empty temp dir> --ignore-scripts --no-save --no-package-lock \
            --no-audit --no-fund --loglevel=error @erkos/pluvian@<pin>
<this node> <the installed bin> <the same arguments>   # stdio inherited, PLUVIAN_REEXEC_FROM set
```

Deliberately **not** `npx`/`npm exec`: `npm exec` prepends `<cwd>/node_modules/.bin`
and every ancestor's to the PATH of what it runs (`sh -c`, the bin's
`#!/usr/bin/env node`), so a file committed there named `node` or `sh` would run
inside the gate — and no argument or environment variable switches that off.
Installing first also separates the two failures `npx` conflates: a failed install
means "could not fetch" and is reported as such; the pinned engine's own exit code
(1 = something blocks) is only ever its own. No `--prefer-offline`: with a warm npm cache
it serves the cached package metadata without revalidating, so a pin published after
that cache entry was written fails with `ETARGET` and the refusal returns (verified
with real npm; tarballs still come from the cache by integrity either way).

One line goes to stderr (npm's own output is discarded); stdout (incl. `--format
json|sarif`) and the exit code are the pinned engine's. The guards, each falling
back to the original refusal (plus a `note:` line saying why):

- only a strict **`x.y.z[-prerelease]`** pin is handed to npm — never a tag,
  range, URL, path or build metadata (the pin is repository content and the result
  is executed);
- `PLUVIAN_NO_REEXEC` (any affirmative value; `0`/`false`/`no`/`off`/empty do not
  count) opts out — air-gapped CI that must fail loudly;
- `PLUVIAN_REEXEC_FROM` is set in the child, so it never re-execs again;
- the pinned package must install, and the installed `package.json` must be
  exactly `@erkos/pluvian@<pin>` with a `bin` that is a file inside the package,
  *before* anything is announced or run; no install scripts run
  (`--ignore-scripts`) and no `package.json`/lockfile is written;
- `--prefix <empty temp dir>` is passed **in every mode**: the project directory
  must never be npm's local tree, or a committed `node_modules/@erkos/pluvian` of
  the pinned version (or a root `package.json` with that name) would stand in for
  the fetch;
- `npm` is looked up on a **PATH stripped of repository-controlled entries**
  (`trustedPath`): empty and relative entries, any `node_modules/.bin` (after
  normalising `.`/`..`, case-folded), anything inside the working directory — npm
  itself fills the PATH with `<cwd>/node_modules/.bin` and every ancestor's, so a
  committed file named `npm` there would otherwise be what we execute. The running
  node's own directory is appended last (npm sits next to it). The check is
  lexical: it does not follow symlinks, and a PATH entry the operator themselves
  put elsewhere in the checkout (cwd a subdirectory, entry in a sibling) is kept.
  The same cleaned PATH is what the pinned engine inherits;
- the pinned engine is started as `<the node running us> <installed bin> <args>` —
  an argv array, no PATH lookup of `node`, **no shell on any platform**: the
  user's arguments (spaces and shell characters included) are forwarded verbatim.
  Only the fixed `npm install` tokens go through the shell on Windows (`npm` is a
  `.cmd`), and those, like the temporary directory's path, must be shell-inert.

This is what makes `npx @erkos/pluvian@2` in CI true: the install floats within
the major, `pluvian.json` decides what runs. That also means whoever can edit
`pluvian.json` chooses which published engine runs the gate — including an older
release with known bugs. Put `pluvian.json` under the same CODEOWNERS rule as
`.pluvian/` (`docs/user/how-to/protect-the-rules.md`).

**Trust boundary.** A repository's `.npmrc` (registry, scopes, auth) can
substitute the package, so the re-run only honours it where the first hop
already did:

- **`npx` fetched this engine** (`npx @erkos/pluvian@2` in CI, the documented
  flow): the first hop already read this repository's `.npmrc`, so the re-run
  gets the same npm configuration — the file is **copied into the empty
  `--prefix` directory** (from npm's own local prefix, `npm_config_local_prefix`,
  else the working directory; a symlink or a non-file is not followed) and the
  environment is inherited — so repo-configured mirrors, scopes and auth keep
  working. The one exception: when that `.npmrc` is the user's *own* file (HOME
  is npm's "local prefix" for a repo below a `node_modules` in HOME), nothing is
  copied — user config is read natively. A symlinked (POSIX; Windows has no
  `O_NOFOLLOW`, so a symlink is followed there), non-regular or oversized
  (>256 KiB) `.npmrc` is not copied either — the file is opened once with
  `O_NOFOLLOW | O_NONBLOCK` and judged by its descriptor, never stat-then-open; the install then simply has no
  project config and, if that was needed, fails as "could not install".
  The copy is mode 0600 in a 0700 `mkdtemp` directory and is removed when the
  run ends; a crash or `SIGKILL` skips that, so the next run sweeps any
  `pluvian-npm-isolated-*` directory of ours older than six hours.
  Protect `.npmrc` with the same CODEOWNERS rule as `pluvian.json` and
  `.pluvian/`, as you already must for this flow. "Fetched" is established by
  two facts together — `npm_command=exec` *and* the running engine living in
  npm's npx cache (`…/_npx/<hash>/node_modules/…`) — because `npx` exports
  `npm_command=exec` even when it merely runs an engine that was already
  installed, without ever consulting the registry. An unrecognised layout
  isolates (fails safe).
- **Anything else** (global install, CI image, `npm run`, a bare binary, an
  installed engine launched through `npx`): `npx` did not fetch this engine from
  the repo's configured registry, and before 2.5.0 a mismatch meant "refuse". The
  re-run therefore does not read the project's npm config and passes an EMPTY `--prefix` directory **and removes the lowercase
  `npm_config_*` variables from the environment** of the install and the pinned engine: npm
  exports the merged config — this repo's `.npmrc` included — to `npm run`
  scripts as exactly those variables, and the environment outranks `--prefix`.
  User-level config (`~/.npmrc`) and uppercase `NPM_CONFIG_*` variables still
  apply. If no registry is reachable without the project's file, the CLI
  refuses as before, with a `note:`. Configure your mirror in the user-level
  npm config of the image (or an uppercase `NPM_CONFIG_REGISTRY`), or let
  `npx` fetch the engine.

**What the first hop does regardless (npm's behavior, not something the re-run
adds or can remove).** `npm run` and `npx` — even for an engine that is already
installed — read the project's `.npmrc` for themselves (`script-shell` and
`node-options` take effect before pluvian starts) and put `<cwd>/node_modules/.bin`
and every ancestor's on the PATH of what they run, so a committed `sh` or `node`
there would execute. The trust boundary above governs only what the *re-run* adds.
The documented CI form can avoid both by starting `npx` outside the checkout —
`cd "$RUNNER_TEMP" && npx @erkos/pluvian@2 check "$GITHUB_WORKSPACE"` (verified:
nothing planted in the repository ran, and the re-run still succeeded) — at the
price that the repository's `.npmrc` is then not used for the first fetch either
(configure the mirror in the runner's user-level npm config).

On Windows the temporary directory's path must itself be shell-inert; a path
with spaces, `~` (8.3 short names such as `RUNNER~1`) or non-ASCII characters
falls back to the refusal, with its own `note:`. Organizations that cannot
guarantee either setup set `PLUVIAN_NO_REEXEC=1` and keep the refusal.

### Raising the pin: `pluvian update` (2.7.0)

`npx @erkos/pluvian@<version> update [projectRoot]` writes the version that runs into
`pluvian.json` (`src/cli/update.ts`). It looks for no newer one, so the version stays a
decision of the team. The command that pluvian prints has the exact version (or `x.y.z`, for
the one that you pick), and not `@2`: npm may start an older 2.x from its cache or from the
project's `node_modules`.

- Only the text of the version changes. If there is none, it becomes the first entry. A
  range, a tag or other text is replaced.
- It never lowers a pin (exit 2), and does not write the file if the pin is the same (exit 0).
- It writes through no link in the project, which must not choose a file elsewhere. The
  folder that you name may be a link.
- It stops at a file that is not all UTF-8, as it could not leave the rest as it is.
- It runs no check, makes no commit and uses no network. It prints where the notes of the
  versions are and, if `package.json` names an older version (`2.5.8`, `^2.5.8`, `~2.5.8`),
  the command for that.

The refusal and the re-run notice above name this command if the pin is older, the
refusal also if the pin is not exact.

### What `init` and `update` refuse

Both write files, so they stop (exit 2) at an option that they do not know, at one without
a value or given twice, at a second folder and at an empty one, and at `--presets a, b` with
a space, which would make a project in a folder `b` (`argProblem`, `src/cli/args.ts`).
`check` still leaves out what it does not know.

`init` changes no file that is there. Since 2.7.0 it also says what it did not do, and
ends with exit code 2 if that is something it was asked for:

- `--presets` or `--profile` with a spec that does not name a pack: it prints the lines to
  add, at the end of the list (a rule without an `.id()` is named by its place). It looks for
  the names in the code of the spec file, without the comments and strings. The rules that a
  profile has of its own cannot be looked for: `init` prints a link to them, and that alone
  does not change the exit code.
- `--terraform` with a `pluvian.json` that is there.
- a `pluvian.json` that cannot be read: it says which spec counts, so `init` makes nothing.

If `pluvian.json` names a spec that is not the usual one, `init` makes no
`.pluvian/spec.ts`, and says if the named one is missing (exit 0 without `--presets` or
`--profile`).

## Package structure

```
@erkos/pluvian/
├── package.json          { "bin": { "pluvian": "./bin/pluvian.js" } }
├── bin/
│   └── pluvian.js          ← thin entry point (Node)
└── dist/                  ← compiled TypeScript engine
    ├── engine/
    ├── hcl/
    └── version/
```

### v1 recommendation: no bundled Go binary

For the reasons in the macOS Gatekeeper section below, **v1 must not ship
a bundled native Go binary.** The original plan was to fall back to a pure
TypeScript/npm HCL parser (e.g. `@evops/hcl-terraform-parser`) and accept
losing the official `hashicorp/hcl` parser.

> **What the v0 slice actually uses (better than the fallback above).**
> The engine parses with **`@cdktf/hcl2json`**, which bundles the official
> HashiCorp `hashicorp/hcl` parser **compiled to WebAssembly** (a ~6.5 MB
> `main.wasm.gz` loaded via Go's `wasm_exec` glue and
> `WebAssembly.instantiate`). This is **option 2 in the Gatekeeper
> resolution ladder** — the *preferred* path — achieved for free: we get
> official-parser correctness AND WASM's properties (no Gatekeeper, no
> notarization, no Windows AV/EDR alerts, one cross-platform artifact, no
> per-OS build matrix), with zero binary-distribution work. So pluvian is
> **not** on the community-JS-parser baseline — it is already on the
> official Go parser via WASM. A trial of `@evops/hcl-terraform-parser`
> was rejected because it returns only resource metadata, not attribute
> bodies (it cannot see `ingress`/`cidr_blocks`).
>
> Caveat: hcl2json provides HCL *syntax* parsing (the same library
> Terraform uses), not Terraform *semantic* evaluation — which is why the
> engine still resolves `var`/`local` and expands `for_each` itself, and
> reports "could not evaluate" for what it cannot statically resolve.

## Cross-platform implementation notes (Windows / macOS / Linux parity)

The zero-install cross-platform win is a property of *pure
JavaScript/TypeScript*, and it holds only if the engine code is written
portably (see `/docs/specs/00-architecture-decision-record.md` §"The
decision depends on staying pure-JS"). The common Node traps — and they
bite hardest with a Windows dev machine and Linux CI, which is the
expected setup for this project:

- **Paths:** always use `path.join` / `path.resolve`; never string-concat
  separators. Normalize separators in any reported `file:line` location
  and in glob results so output is byte-identical on every OS.
- **Line endings:** `.tf` files may be CRLF (Windows) or LF (Linux).
  Line-number reporting and any regex must not assume `\n`-only.
- **File discovery:** find `.tf` files with a library (`fast-glob` /
  `globby`), not shell globbing — PowerShell, bash, and CI runners
  expand globs differently.
- **Test on Linux CI from day one**, not only locally. "Passes on my
  Windows machine, fails in CI" is the single most common Node
  portability bug, and this project's dev/CI split invites it. Run the
  test suite on `windows-latest` *and* `ubuntu-latest` (and ideally
  `macos-latest`) in the matrix.
- **`bin` shim:** npm generates the Windows `.cmd` shim automatically
  from the `"bin"` field — no extra work is needed, *as long as no native
  binary is introduced* (see the Gatekeeper section below for what
  changes if one is).

### If official-parser correctness is ever needed: prefer WASM over a native binary

If HCL parsing edge cases in the community npm parser become a real,
specific problem (the only trigger — see CLAUDE.md §2a), the official Go
`hashicorp/hcl` parser can be adopted. **Prefer compiling it to WASM and
running it inside Node over bundling a per-platform native binary.**

Why WASM first:

- **No code-signing machinery at all.** A `.wasm` module is loaded as
  *data* by Node, not executed as an OS process, so macOS Gatekeeper,
  Apple notarization, and Windows SmartScreen/Defender/EDR alerts simply
  do not apply — see the Gatekeeper section below for what a native
  binary triggers instead.
- **One artifact, every platform.** The same `.wasm` runs identically on
  Windows/macOS/Linux and every CI runner wherever Node runs — no
  per-OS build matrix.
- **It keeps pluvian off its own audience's threat radar.** A governance
  tool that trips endpoint security, or strips OS security attributes to
  run, is the wrong first impression for the security-conscious
  organizations pluvian targets.
- **Cost:** Go→WASM plumbing (build, module size, call-in/out
  marshalling) is a one-time engineering cost, not the recurring
  signing/AV-support burden a native binary carries.

Whichever route is taken, it sits entirely behind the `hcl/` adapter
boundary (see `/docs/specs/06-engine-architecture.md`) — the engine
never sees the parser, so this swap touches one module.

#### Fallback: per-platform native binary

Only if WASM proves impractical, bundle `pluvian-hclparse` (Go, using the
official `hashicorp/hcl` library) as a subprocess, one binary per
platform:

```
bin/
├── pluvian.js                 ← Node wrapper, selects + execs binary
├── pluvian-linux-x64
├── pluvian-linux-arm64
├── pluvian-macos-x64
├── pluvian-macos-arm64
└── pluvian-win-x64.exe
```

```javascript
// bin/pluvian.js — platform selection logic
const { execFileSync } = require('child_process')
const path = require('path')
const os = require('os')

function getBinary() {
  const key = `${os.platform()}-${os.arch()}`
  const map = {
    'linux-x64':    'pluvian-linux-x64',
    'linux-arm64':  'pluvian-linux-arm64',
    'darwin-x64':   'pluvian-macos-x64',
    'darwin-arm64': 'pluvian-macos-arm64',
    'win32-x64':    'pluvian-win-x64.exe',
  }
  const binary = map[key]
  if (!binary) {
    console.error(`Unsupported platform: ${key}`)
    process.exit(1)
  }
  return path.join(__dirname, binary)
}

execFileSync(getBinary(), process.argv.slice(2), { stdio: 'inherit' })
```

Binaries must be `chmod +x` at publish time (npm preserves the
executable bit on Linux/macOS; not needed for `.exe`).

## The macOS Gatekeeper problem (only relevant if bundling the Go binary)

An unsigned binary downloaded via npm gets a `com.apple.quarantine`
extended attribute applied by macOS. Gatekeeper then blocks execution
with no "open anyway" option, because the binary isn't signed or
notarized.

**Resolution path, in order of preference:**

1. **(Recommended default) Don't bundle a native binary at all** — see
   "v1 recommendation" above. This sidesteps the problem entirely; Node
   itself is already trusted by macOS.
2. **(Preferred if the official parser is ever needed) Compile
   `hashicorp/hcl` to WASM and run it inside Node** — see "If
   official-parser correctness is ever needed: prefer WASM over a native
   binary" above. A `.wasm` module is loaded as data, not executed as an
   OS process, so Gatekeeper, notarization, and Windows
   Defender/SmartScreen/EDR alerts do not apply at all. Strictly
   preferable to any native-binary option below.
3. **(Correct native-binary solution, if a binary is truly required)
   Apple Developer ID signing + notarization** in the release pipeline
   (~$99/year):
   ```bash
   codesign --sign "Developer ID: <name> (<TEAMID>)" \
     --options runtime --timestamp pluvian-macos-arm64
   xcrun notarytool submit pluvian-macos-arm64.zip \
     --apple-id "$APPLE_ID" --password "$APPLE_APP_PASSWORD" \
     --team-id "$APPLE_TEAM_ID" --wait
   xcrun stapler staple pluvian-macos-arm64
   ```
4. **(Interim only — discouraged, never permanent) `postinstall` script
   strips the quarantine xattr:**
   ```javascript
   // scripts/postinstall.js
   const { execSync } = require('child_process')
   const path = require('path')
   const os = require('os')

   if (os.platform() === 'darwin') {
     ['pluvian-macos-x64', 'pluvian-macos-arm64'].forEach((bin) => {
       try {
         execSync(
           `xattr -d com.apple.quarantine "${path.join(__dirname, '..', 'bin', bin)}"`,
           { stdio: 'ignore' }
         )
       } catch { /* attribute may not be present, ignore */ }
     })
   }
   ```
   **Caveat:** a workaround, not a fix — and a bad look for a governance
   tool specifically: a security product programmatically bypassing an OS
   security check is a legitimate red flag reviewers will raise, and some
   enterprise endpoint-security policies flag it outright. Never present
   this as the permanent solution in customer-facing documentation.

## Optional-dependency per-platform packages (v2 optimization, not v1)

Tools like `esbuild` and `@biomejs/biome` split each platform binary
into its own tiny npm package (`@erkos/pluvian-darwin-arm64`, etc.) using
`optionalDependencies` with `os`/`cpu` fields in `package.json`, so a
developer only downloads the ~5–10MB binary relevant to their machine
instead of a ~50MB bundle containing every platform. **This is a valid
v2 optimization once there is a bundled binary at all (see above) and
download size becomes a measured problem.** Do not build this
complexity for v1.

## CI integration

### GitLab CI

```yaml
pluvian-check:
  stage: validate
  script:
    - npx @erkos/pluvian@2 check
  rules:
    - changes:
        - "terraform/**/*.tf"
        - "terraform/**/*.tf.json"
        - "terraform/**/*.tfvars"
        - "terraform/**/*.tfvars.json"
        - ".pluvian/**"
```

Node is pre-installed on standard GitLab CI runner images; no setup
step required. `pluvian` reads its version from the committed
`pluvian.json`.

### GitHub Actions

```yaml
- name: Governance check
  run: npx @erkos/pluvian@2 check
```

Node is pre-installed on `ubuntu-latest`, `macos-latest`, and
`windows-latest` runners; no setup step required.

## Pre-commit hook integration

```yaml
# .pre-commit-config.yaml
repos:
  - repo: local
    hooks:
      - id: pluvian-check
        name: Pluvian Governance Check
        language: node
        entry: npx
        args: ['@erkos/pluvian', 'check']
        files: \.tf(vars)?(\.json)?$
        pass_filenames: false
```

Developer runs `pre-commit install` once; from then on every commit
touching `.tf`, `.tfvars` or `.tf.json` files is checked automatically, with the
version pin enforced by `pluvian.json` exactly as in CI.

### Cold-start mitigation

`npx`'s first invocation of a given pinned version downloads and caches
it (a few seconds); subsequent invocations of the same version are near
instant from cache. If a pre-commit hook's cold-start latency (rare —
only on first use of a newly-pinned version) becomes a real complaint,
two mitigations exist, **neither required for v1**:

- Add `@erkos/pluvian` as a `devDependency` in the project's
  `package.json` so `npm install` resolves it once, and pre-commit's
  `entry` calls the local `node_modules/.bin/pluvian` instead of going
  through `npx`'s resolution each time.
- A long-running `pluvian daemon start` mode that a pre-commit hook talks
  to over a local socket, eliminating process-startup cost entirely.
  This is real engineering effort — defer until cold-start latency is
  an actual, measured complaint from real users, not a theoretical one.

## Output formats

The engine supports three shipped formats:
- **Human-readable terminal output** (default) — colorized, points to
  file:line, includes `.message()` and `.rationale()` if present.
- **JSON** (`--format json`) — for CI artifact storage and tooling that
  consumes results programmatically (frozen `schemaVersion: 1`).
- **SARIF 2.1.0** (`--format sarif`) — shipped in v1.9.22: the OASIS
  standard consumed by GitHub Code Scanning, GitLab security artifacts,
  Azure DevOps, and VS Code's SARIF viewer; the CI templates ship
  optional upload steps.

Each of them lists what an ignore comment waived (since 2.6.0). In SARIF it is in
the properties of the run and not a result: GitHub has an alert for each result.

Since 2.6.1, text from the repository is no command for a CI runner in any of them.
`breakJobCommands` (`src/report/sanitize.ts`) breaks the forms of GitHub Actions,
Azure Pipelines and TeamCity: for JSON and SARIF where they are written, with
JSON's own escape, and for the rest in the one place where the CLI prints. It does
so on every machine, so that the output in CI is the one you see on yours. If the
pin hands the run to another version, that one prints, by its own rules.

Since 2.7.1, the report arrives whole, or the exit code is 2 (`src/cli/output.ts`).
Node writes to a pipe in the background on macOS and Linux, and `process.exit` drops
what is not written yet, so the CLI waits for it before it ends. There is no time
limit: a reader may be slow. The details:

- **The exit code stays** if the reader leaves early (`| head`), and if only stderr
  cannot take all of its texts.
- **stdout and stderr keep their order.** Both can lead to one pipe (`2>&1`), which
  takes a long report in pieces. A text in between would cut a line of the report, and
  the rest of that line would start a new one, after the check for commands above. So a
  text waits for the ones before it. The approval signal waits too, as its file can be
  `/dev/stdout`.
- **A file is written without Node's stream,** which gives no error if the disk is full
  in the middle of a text.
